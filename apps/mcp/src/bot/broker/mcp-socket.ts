import { randomUUID } from "node:crypto";
import { createConnection, createServer, type Server as NetServer, type Socket } from "node:net";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ApiClient, playbookBaseUrl, registryBaseUrl } from "../../api-client.js";
import { ApprovalDecisionClaims } from "../../approval-decided-notifier.js";
import { buildServer, createServerCallAdmission, runBoundedServerCleanup } from "../../server.js";
import { shutdownDeadlineMs } from "../../server.js";
import type { SessionData } from "../../session.js";
import { createSessionGuard, type SessionGuard } from "../../session-guard.js";
import { normalizeProfileSelection } from "../profile-path.js";
import type { OperatorBroker } from "./operator.js";
import { InProcessOperatorPrincipal } from "./mcp-principal.js";
import { sharedMcpSocketPath } from "./mcp-socket-path.js";
import { decodeRelayIdentity, relayProfileAck } from "./mcp-relay-identity.js";

export { sharedMcpSocketPath } from "./mcp-socket-path.js";

async function liveListener(path: string): Promise<boolean> {
  return await new Promise((resolve) => {
    const probe = createConnection(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => {
      probe.destroy();
      resolve(false);
    });
  });
}

async function bind(server: NetServer, path: string): Promise<void> {
  const attempt = async () =>
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      server.once("listening", onListening);
      server.once("error", onError);
      server.listen(path);
    });
  try {
    await attempt();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || (await liveListener(path)))
      throw error;
    await unlink(path);
    await attempt();
  }
}

/** Separate from broker election and Chrome custody: one listener, one MCP Server per socket. */
export async function listenSharedMcp(
  operator: OperatorBroker,
  path = sharedMcpSocketPath(),
  makeGuard: (options: {
    profile: string | null;
    profileDirectory: (profile?: string) => string;
  }) => SessionGuard = createSessionGuard,
): Promise<{ close(): Promise<void> }> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const stat = await lstat(parent);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("MCP socket directory must be owned by this user with mode 0700");
  const sockets = new Set<Socket>();
  const approvalClaims = new ApprovalDecisionClaims();
  const cleanup = new Set<Promise<void>>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    let prefix = Buffer.alloc(0);
    let retire: (() => Promise<void>) | undefined;
    socket.once("close", () => {
      sockets.delete(socket);
      if (retire) {
        const task = retire().catch(() => undefined);
        cleanup.add(task);
        void task.finally(() => cleanup.delete(task));
      }
    });
    const readIdentity = (chunk: Buffer) => {
      prefix = Buffer.concat([prefix, chunk]);
      const end = prefix.indexOf(10);
      if (end < 0 && prefix.length > 4096) {
        socket.destroy();
        return;
      }
      if (end < 0) return;
      socket.pause();
      socket.off("data", readIdentity);
      const identity = decodeRelayIdentity(prefix.subarray(0, end).toString("utf8").trim());
      const agentId = identity?.agentId.trim() ?? "";
      const handshakeProfile = identity?.profile;
      const selectedProfile = normalizeProfileSelection(handshakeProfile);
      const profile = selectedProfile === "default" ? undefined : selectedProfile;
      const rest = prefix.subarray(end + 1);
      prefix = Buffer.alloc(0);
      if (agentId.length === 0 || agentId.length > 128 || agentId.includes("\r")) {
        socket.destroy();
        return;
      }
      if (rest.length) socket.unshift(rest);
      void (async () => {
        // All tools use the account bound to their effective browser profile.
        const guardForProfile = (name: string) => makeGuard({
          profile: name === "default" ? null : name,
          profileDirectory: (requested) => operator.profileDirectory(requested),
        });
        const guard = guardForProfile(profile ?? "default");
        if (handshakeProfile !== undefined) socket.write(`${relayProfileAck(handshakeProfile)}\n`);
        const owner = new InProcessOperatorPrincipal(
          { agentId, clientId: randomUUID() },
          operator,
          guard,
          profile,
        );
        const loadApi = async (session: SessionData | null, callGuard = guard) => {
          if (!session?.agent_session_token) return null;
          const client: ApiClient = new ApiClient({
            apiBaseUrl: session.api_base_url,
            registryBaseUrl: registryBaseUrl(),
            playbookBaseUrl: playbookBaseUrl(),
            playbookConsent: async (): Promise<boolean> => {
              const current = await callGuard.bind().catch(() => null);
              if (current?.account_id !== session.account_id) return false;
              try {
                const res = await client.getAccountPreferences({ timeoutMs: 3_000 });
                return res?.preferences?.registry_enabled === true;
              } catch {
                return false;
              }
            },
            agentSessionToken: session.agent_session_token,
            agentIdentity: agentId,
            ...(session.account_id ? { accountId: session.account_id } : {}),
            ...(session.machine_token ? { machineToken: session.machine_token } : {}),
          });
          return client;
        };
        const admission = createServerCallAdmission();
        const connection = new AbortController();
        const server = await buildServer(
          null,
          admission,
          loadApi,
          guard,
          owner,
          agentId,
          connection.signal,
          approvalClaims,
          undefined,
          profile,
          guardForProfile,
        );
        const transport = new StdioServerTransport(socket, socket);
        let retired = false;
        retire = async () => {
          if (retired) return;
          retired = true;
          connection.abort();
          const drained = admission.closeAndDrain();
          await runBoundedServerCleanup(
            Promise.allSettled([owner.disconnect(), drained]).then(() => undefined),
            async () => await server.close(),
            shutdownDeadlineMs(),
          );
        };
        if (socket.destroyed) {
          await retire();
          return;
        }
        transport.onclose = () => {
          socket.destroy();
        };
        await server.connect(transport);
        socket.resume();
      })().catch((error) => {
        process.stderr.write(
          `[browser-broker] MCP connection failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        socket.destroy();
      });
    };
    socket.on("data", readIdentity);
    socket.resume();
  });
  await bind(listener, path);
  await chmod(path, 0o600);
  const identity = await lstat(path);
  return {
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      await Promise.all(cleanup);
      approvalClaims.close();
      const current = await lstat(path).catch(() => null);
      if (current?.ino === identity.ino && current.dev === identity.dev) await unlink(path);
    },
  };
}
