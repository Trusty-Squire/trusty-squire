import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { ForwardedResultError, OperatorForwarder } from "../broker/forwarder.js";
import { BROKER_CAPABILITIES, type BrokerCapabilities } from "../broker/protocol.js";
import { listenBroker } from "../broker/transport.js";
import { BrokerRefusal } from "../broker/refusal.js";
import type { SessionGuard } from "../../session-guard.js";

const guard = {
  bind: async () => ({
    account_id: "account",
    agent_session_token: "test",
    api_base_url: "http://unused.test",
    saved_at: "",
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "account",
} as unknown as SessionGuard;

async function withBroker<T>(
  prefix: string,
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  run: (path: string) => Promise<T>,
  capabilities: BrokerCapabilities = BROKER_CAPABILITIES,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const path = join(root, "b.sock");
  const broker = await listenBroker(path, {
    connected: () => ({ capabilities }),
    call: async (_principal, method, params) => await call(method, params),
    disconnect: async () => undefined,
  });
  try {
    return await run(path);
  } finally {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  }
}

describe("MCP broker forwarding over the Unix socket wire", () => {
  it("opens a REPL session, tracks it, forwards rpc calls, and closes cleanly", async () => {
    const seen: { method: string; params: Record<string, unknown> }[] = [];
    await withBroker(
      "ts-forward-open-",
      async (method, params) => {
        seen.push({ method, params });
        if (method === "open") {
          return { sessionId: "session-one", observation: { session_id: "session-one" } };
        }
        if (method === "rpc") {
          return {
            rpcVersion: 1,
            ok: true,
            result: { url: "https://service.test" },
            receipt: { method: params.method, durationMs: 1 },
          };
        }
        if (method === "close") {
          return { closed: true, result: { closed: true } };
        }
        return {};
      },
      async (path) => {
        const forwarder = new OperatorForwarder(path, guard);
        try {
          const opened = await forwarder.openReplSession("https://service.test", "open-1");
          expect(opened).toEqual({
            sessionId: "session-one",
            observation: { session_id: "session-one" },
          });
          expect(forwarder.sessionCount()).toBe(1);
          expect(forwarder.hasSession("session-one")).toBe(true);
          expect(forwarder.defaultSessionId()).toBe("session-one");

          const rpcRes = await forwarder.rpc(
            {
              sessionId: "session-one",
              method: "page.observe",
              params: { mode: "ax" },
            },
            "rpc-1",
          );
          expect(rpcRes.ok).toBe(true);
          expect(rpcRes.result).toEqual({ url: "https://service.test" });

          const closed = await forwarder.closeReplSession("session-one", "close-1");
          expect(closed).toEqual({ closed: true });
          expect(forwarder.sessionCount()).toBe(0);
          expect(forwarder.hasSession("session-one")).toBe(false);

          expect(seen.map((s) => s.method)).toEqual(["open", "rpc", "close"]);
          expect(seen[0]?.params).toMatchObject({
            serviceUrl: "https://service.test",
            repl: true,
          });
          expect(seen[1]?.params).toMatchObject({
            rpcVersion: 1,
            sessionId: "session-one",
            method: "page.observe",
            params: { mode: "ax" },
          });
          expect(seen[2]?.params).toMatchObject({
            sessionId: "session-one",
          });
        } finally {
          await forwarder.close();
        }
      },
    );
  });

  it("refuses rpc for a session id this connection does not own without touching the wire", async () => {
    let calls = 0;
    await withBroker(
      "ts-forward-foreign-",
      async () => {
        calls += 1;
        throw new BrokerRefusal("stale_lease", "Session does not name an owned live session");
      },
      async (path) => {
        const forwarder = new OperatorForwarder(path, guard);
        try {
          await expect(
            forwarder.rpc(
              { sessionId: "not-mine", method: "page.observe", params: {} },
              "rpc-foreign",
            ),
          ).rejects.toMatchObject({ code: "stale_lease" });
          expect(calls).toBe(0);
        } finally {
          await forwarder.close();
        }
      },
    );
  });

  it("rejects rpc and assertRpcV1 with broker_upgrade_required against a broker lacking rpcV1", async () => {
    await withBroker(
      "ts-forward-legacy-",
      async () => ({}),
      async (path) => {
        const forwarder = new OperatorForwarder(path, guard);
        try {
          await expect(forwarder.assertRpcV1()).rejects.toMatchObject({
            code: "broker_upgrade_required",
          });
          await expect(
            forwarder.rpc({ method: "vault.list", params: {} }, "rpc-old"),
          ).rejects.toMatchObject({ code: "broker_upgrade_required" });
        } finally {
          await forwarder.close();
        }
      },
      {},
    );
  });

  it("rejects a malformed open reply and malformed rpc reply with ForwardedResultError", async () => {
    await withBroker(
      "ts-forward-badreply-",
      async (method) => {
        if (method === "open") {
          return { sessionId: "session-one", observation: { session_id: "other-session" } };
        }
        return { notAnRpcReply: true };
      },
      async (path) => {
        const forwarder = new OperatorForwarder(path, guard);
        try {
          await expect(
            forwarder.openReplSession("https://service.test", "bad-open"),
          ).rejects.toBeInstanceOf(ForwardedResultError);
          await expect(
            forwarder.rpc({ method: "vault.list", params: {} }, "bad-rpc"),
          ).rejects.toBeInstanceOf(ForwardedResultError);
        } finally {
          await forwarder.close();
        }
      },
    );
  });

  it("keeps matching request ids on separate connections independent", async () => {
    await withBroker(
      "ts-forward-namespace-",
      async () => ({
        sessionId: "session-one",
        observation: { session_id: "session-one" },
      }),
      async (path) => {
        const first = new OperatorForwarder(path, guard);
        const second = new OperatorForwarder(path, guard);
        try {
          const [a, b] = await Promise.all([
            first.openReplSession("https://service.test", "same-id"),
            second.openReplSession("https://service.test", "same-id"),
          ]);
          expect(a.sessionId).toBe("session-one");
          expect(b.sessionId).toBe("session-one");
        } finally {
          await first.close();
          await second.close();
        }
      },
    );
  });

  it("drops a handed-off session from local ownership", async () => {
    await withBroker(
      "ts-forward-handoff-",
      async (method) => {
        if (method === "open") {
          return { sessionId: "session-one", observation: { session_id: "session-one" } };
        }
        if (method === "handoff") {
          return { sessionId: "session-one", resumeToken: "tok-123", handedOff: true };
        }
        return {};
      },
      async (path) => {
        const forwarder = new OperatorForwarder(path, guard);
        try {
          await forwarder.openReplSession("https://service.test", "open-h");
          expect(forwarder.hasSession("session-one")).toBe(true);
          const handoff = await forwarder.handoffSession("session-one", "handoff-1");
          expect(handoff).toEqual({
            sessionId: "session-one",
            resumeToken: "tok-123",
            handedOff: true,
          });
          expect(forwarder.hasSession("session-one")).toBe(false);
          expect(forwarder.sessionCount()).toBe(0);
        } finally {
          await forwarder.close();
        }
      },
    );
  });

  it("reports broker loss on an in-flight call without replaying it", async () => {
    const root = await mkdtemp(join(tmpdir(), "ts-forward-lost-"));
    const path = join(root, "b.sock");
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const broker = await listenBroker(path, {
      connected: () => ({ capabilities: BROKER_CAPABILITIES }),
      call: async () => {
        entered();
        return await new Promise<never>(() => undefined);
      },
      disconnect: async () => undefined,
    });
    const forwarder = new OperatorForwarder(path, guard);
    try {
      const call = forwarder.openReplSession("https://service.test", "open-lost");
      const rejected = expect(call).rejects.toMatchObject({ code: "broker_lost" });
      await started;
      await broker.close();
      await rejected;
    } finally {
      await forwarder.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
