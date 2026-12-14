import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { ensureSharedMcp } from "./bot/broker/discovery.js";
import { sharedMcpSocketPath } from "./bot/broker/mcp-socket-path.js";
import { encodeRelayIdentity, isRelayProfileAck } from "./bot/broker/mcp-relay-identity.js";
import { PROFILE_ENV_VAR, resolveProfileFromEnv } from "./profile-env.js";
import { VERSION } from "./version.js";

type RpcFrame = { id?: string | number; method?: string; error?: unknown };

function frames(chunk: Buffer, buffered: Buffer, receive: (line: string) => void): Buffer {
  let input = Buffer.concat([buffered, chunk]);
  for (;;) {
    const end = input.indexOf(10);
    if (end < 0) return input;
    receive(input.subarray(0, end).toString("utf8"));
    input = input.subarray(end + 1);
  }
}

/** Keep the agent's stdio MCP connection alive across broker restarts. */
export async function runRelay(): Promise<void> {
  process.stderr.write(`[trusty-squire] server v${VERSION}\n`);
  const agentId = (process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "unknown").trim();
  if (!agentId || agentId.length > 128 || agentId.includes("\n") || agentId.includes("\r"))
    throw new Error("TRUSTY_SQUIRE_AGENT_IDENTITY must be a single line of at most 128 characters");
  // A relay pinned to a named profile waits for the broker to acknowledge it
  // before forwarding anything, so it never runs against the default account.
  const profile = resolveProfileFromEnv();
  const accountId = (process.env.TRUSTY_SQUIRE_ACCOUNT_ID ?? "").trim();
  const identityLine = encodeRelayIdentity({
    agentId,
    ...(profile !== undefined ? { profile } : {}),
    ...(accountId.length > 0 ? { accountId } : {}),
  });

  const controller = new AbortController();
  let failStartup: (error: Error) => void = () => undefined;
  let startupTimer: NodeJS.Timeout | undefined;
  let socket: Socket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let input: Buffer = Buffer.alloc(0);
  let output: Buffer = Buffer.alloc(0);
  let initialize: string | undefined;
  let initialized: string | undefined;
  let replayId: string | undefined;
  let delayMs = 100;
  let stopped = false;
  let connectedOnce = false;
  let ready = false;
  let connecting = false;
  let allowOnDemandStart = false;
  const pending = new Map<string, string | number>();
  const queued: string[] = [];

  const flush = () => {
    while (queued.length) {
      const line = queued.shift()!;
      const frame = JSON.parse(line) as RpcFrame;
      if (frame.id !== undefined && frame.method) pending.set(JSON.stringify(frame.id), frame.id);
      socket?.write(`${line}\n`);
    }
  };
  const reconnect = () => {
    if (stopped || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      connect();
    }, delayMs);
    delayMs = Math.min(delayMs * 2, 1_000);
  };
  const connect = () => {
    if (stopped || connecting || socket) return;
    connecting = true;
    if (retry) {
      clearTimeout(retry);
      retry = undefined;
    }
    if (!connectedOnce && startupTimer === undefined) {
      startupTimer = setTimeout(
        () =>
          failStartup(
            new Error(
              "Trusty Squire broker not running: initial socket unavailable after 10 seconds. Start or repair the broker user service, or re-run connect to install it",
            ),
          ),
        10_000,
      );
    }
    void ensureSharedMcp(undefined, controller.signal, { onDemand: allowOnDemandStart })
      .then(() => {
        if (stopped) {
          connecting = false;
          return;
        }
        attach(createConnection(sharedMcpSocketPath()));
        connecting = false;
      })
      .catch((error: unknown) => {
        connecting = false;
        if (stopped) return;
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[trusty-squire] relay: ${message}\n`);
        if (!connectedOnce) failStartup(new Error(message));
        else reconnect();
      });
  };
  const attach = (peer: Socket) => {
    if (stopped) {
      peer.destroy();
      return;
    }
    if (socket !== undefined && socket !== peer) socket.destroy();
    socket = peer;
    output = Buffer.alloc(0);
    let awaitingAck = profile !== undefined;
    let ackTimer: NodeJS.Timeout | undefined;
    const refuse = (message: string) => {
      if (ackTimer) clearTimeout(ackTimer);
      process.stderr.write(`[trusty-squire] relay: ${message}\n`);
      if (!connectedOnce) failStartup(new Error(message));
      peer.destroy();
    };
    const start = () => {
      if (connectedOnce && initialize) {
        replayId = `trusty-squire-relay-${randomUUID()}`;
        const frame = JSON.parse(initialize) as RpcFrame;
        peer.write(JSON.stringify({ ...frame, id: replayId }) + "\n");
      } else {
        ready = true;
        flush();
      }
      connectedOnce = true;
      if (startupTimer) clearTimeout(startupTimer);
    };
    peer.once("connect", () => {
      delayMs = 100;
      peer.write(`${identityLine}\n`);
      if (!awaitingAck) {
        start();
        return;
      }
      ackTimer = setTimeout(
        () =>
          refuse(
            `the running Trusty Squire broker did not acknowledge ${PROFILE_ENV_VAR}=${profile}; ` +
              "upgrade and restart the broker service. Refusing to fall back to the default profile.",
          ),
        5_000,
      );
    });
    peer.on("data", (chunk: Buffer) => {
      output = frames(chunk, output, (line) => {
        if (peer.destroyed) return;
        const frame = JSON.parse(line) as RpcFrame;
        if (awaitingAck) {
          if (!isRelayProfileAck(frame, profile!)) {
            refuse(
              `the running Trusty Squire broker does not support ${PROFILE_ENV_VAR}=${profile}; ` +
                "upgrade and restart the broker service. Refusing to fall back to the default profile.",
            );
            return;
          }
          awaitingAck = false;
          if (ackTimer) clearTimeout(ackTimer);
          start();
          return;
        }
        if (replayId !== undefined && frame.id === replayId) {
          replayId = undefined;
          if (frame.error) {
            peer.destroy(new Error("broker rejected relay initialization"));
            return;
          }
          if (initialized) peer.write(`${initialized}\n`);
          ready = true;
          flush();
          return;
        }
        if (frame.id !== undefined && !frame.method) pending.delete(JSON.stringify(frame.id));
        process.stdout.write(`${line}\n`);
      });
    });
    peer.on("error", (error) => {
      if (!stopped) process.stderr.write(`[trusty-squire] relay: ${error.message}\n`);
    });
    peer.once("close", () => {
      if (ackTimer) clearTimeout(ackTimer);
      if (socket !== peer || stopped) return;
      socket = undefined;
      ready = false;
      allowOnDemandStart = false;
      replayId = undefined;
      for (const id of pending.values()) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "Trusty Squire broker connection lost" },
          }) + "\n",
        );
      }
      pending.clear();
      reconnect();
    });
  };

  process.stdin.on("data", (chunk: Buffer) => {
    input = frames(chunk, input, (line) => {
      const frame = JSON.parse(line) as RpcFrame;
      if (frame.method === "initialize") initialize = line;
      if (frame.method === "notifications/initialized") initialized = line;
      queued.push(line);
      if (!ready) {
        allowOnDemandStart = true;
        connect();
      }
      if (ready) flush();
    });
  });
  await new Promise<void>((resolve, reject) => {
    const close = (error?: Error) => {
      if (stopped) return;
      stopped = true;
      controller.abort();
      if (retry) clearTimeout(retry);
      if (startupTimer) clearTimeout(startupTimer);
      socket?.destroy();
      process.stdin.pause();
      process.stdout.end(() => (error ? reject(error) : resolve()));
    };
    failStartup = (error) => {
      for (const line of queued.splice(0)) {
        const frame = JSON.parse(line) as RpcFrame;
        if (frame.id !== undefined)
          process.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: frame.id,
              error: { code: -32000, message: error.message },
            }) + "\n",
          );
      }
      close(error);
    };
    process.stdin.once("end", () => close());
    process.stdin.once("close", () => close());
    process.once("SIGHUP", () => close());
    process.once("SIGTERM", () => close());
    process.once("SIGINT", () => close());
    process.stdin.resume();
  });
}
