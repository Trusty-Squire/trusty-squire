// Server crash hardening: malformed / erroring MCP tool calls must come back
// as clean per-call tool errors, and the server must keep serving the NEXT call.
// The process-level unhandledRejection backstop is covered in bin-smoke.test.ts
// against the built artifact.

import { describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv-provider.js";
import type { JsonSchemaType } from "@modelcontextprotocol/sdk/validation/types.js";
import { ForwardedResultError, type OperatorForwarder } from "../bot/broker/forwarder.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { BROKER_CAPABILITIES } from "../bot/broker/protocol.js";
import { replTool } from "../tools/repl.js";
import { buildServer } from "../server.js";
import type { ApiClient } from "../api-client.js";

function makeStubForwarder(overrides: Partial<OperatorForwarder> = {}): OperatorForwarder {
  return {
    capabilities: vi.fn(async () => BROKER_CAPABILITIES),
    assertRpcV1: vi.fn(async () => undefined),
    rpc: vi.fn(async () => ({
      rpcVersion: 1 as const,
      ok: true,
      value: {},
      receipt: { method: "page.observe" as const, durationMs: 1 },
    })),
    abortRpc: vi.fn(async () => undefined),
    createRpcClient: vi.fn(async () => ({
      call: vi.fn(async () => ({
        rpcVersion: 1 as const,
        ok: true,
        value: {},
        receipt: { method: "page.observe" as const, durationMs: 1 },
      })),
      abort: vi.fn(async () => undefined),
    })),
    openReplSession: vi.fn(async () => ({
      sessionId: "repl-session-1",
      observation: { session_id: "repl-session-1" },
    })),
    closeReplSession: vi.fn(async () => ({ closed: true })),
    hasSession: vi.fn(() => true),
    defaultSessionId: vi.fn(() => "repl-session-1"),
    close: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as OperatorForwarder;
}

async function connectedClient(forwarder?: OperatorForwarder): Promise<{
  client: Client;
  server: Awaited<ReturnType<typeof buildServer>>;
}> {
  const api = {
    setRequestingAgent: vi.fn(),
    listCredentials: vi.fn(async () => ({ credentials: [] })),
  } as unknown as ApiClient;
  const server = await buildServer(
    api,
    undefined,
    undefined,
    undefined,
    forwarder ?? makeStubForwarder(),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "resilience-test", version: "1.0.0" });
  await client.connect(clientTransport);
  return { client, server };
}

function resultText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? "").join(" ");
}

describe("bad MCP tool input is a per-call error, never a server failure", () => {
  it("reports removed legacy operate_* and inject_card tools as unknown_tool and keeps serving", async () => {
    const { client, server } = await connectedClient();
    try {
      for (const removed of ["operate_start", "operate_click", "operate_drive", "inject_card"]) {
        const result = await client.callTool({ name: removed, arguments: {} });
        expect(result.isError).toBe(true);
        expect(JSON.parse(resultText(result)).error).toMatchObject({
          code: "unknown_tool",
        });
      }
      const next = await client.callTool({ name: "list_credentials", arguments: {} });
      expect(next.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("surfaces broker refusal and ForwardedResultError from repl as structured MCP error results", async () => {
    const forwarder = makeStubForwarder({
      openReplSession: vi.fn(async () => {
        throw new ForwardedResultError("Broker omitted the startup observation", {
          session_id: "recoverable-session",
          cleanup: "open",
          closed: false,
        });
      }),
    });
    const { client, server } = await connectedClient(forwarder);
    try {
      const response = await client.callTool({
        name: "repl",
        arguments: { code: "return 1;", url: "https://fixture.test" },
      });
      expect(response.isError).toBe(true);
      expect(JSON.parse(resultText(response)).error).toMatchObject({
        code: "invalid_broker_result",
        message: "Broker omitted the startup observation",
        session_id: "recoverable-session",
        cleanup: "open",
        closed: false,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("surfaces broker_upgrade_required cleanly when connected to an older broker", async () => {
    const forwarder = makeStubForwarder({
      assertRpcV1: vi.fn(async () => {
        throw new BrokerRefusal("broker_upgrade_required", "Upgrade broker");
      }),
    });
    const { client, server } = await connectedClient(forwarder);
    try {
      const response = await client.callTool({
        name: "repl",
        arguments: { code: "return 1;" },
      });
      expect(response.isError).toBe(true);
      expect(JSON.parse(resultText(response)).error).toMatchObject({
        code: "broker_upgrade_required",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("rejects malformed repl and vault tool arguments before handler dispatch", async () => {
    const forwarder = makeStubForwarder();
    const { client, server } = await connectedClient(forwarder);
    try {
      const badRepl = await client.callTool({
        name: "repl",
        arguments: { code: "" },
      });
      expect(badRepl.isError).toBe(true);
      expect(JSON.parse(resultText(badRepl)).error.code).toBe("invalid_arguments");
      expect(forwarder.openReplSession).not.toHaveBeenCalled();

      const badUse = await client.callTool({
        name: "use_credential",
        arguments: { credential_id: 123 },
      });
      expect(badUse.isError).toBe(true);
      expect(JSON.parse(resultText(badUse)).error.code).toBe("invalid_arguments");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("a burst of erroring calls leaves the server reachable", async () => {
    const { client, server } = await connectedClient();
    try {
      const burst = await Promise.all(
        Array.from({ length: 15 }, (_, i) =>
          client.callTool({
            name: "repl",
            arguments: { code: i },
          }),
        ),
      );
      for (const result of burst) expect(result.isError).toBe(true);

      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toContain("repl");
      const listed = await client.callTool({ name: "list_credentials", arguments: {} });
      expect(listed.isError).not.toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("propagates client cancellation to an in-flight repl broker call", async () => {
    let seenSignal: AbortSignal | undefined;
    const forwarder = makeStubForwarder({
      assertRpcV1: vi.fn(
        async (signal?: AbortSignal) =>
          await new Promise<void>((_resolve, reject) => {
            seenSignal = signal;
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      ),
    });
    const { client, server } = await connectedClient(forwarder);
    const controller = new AbortController();
    try {
      const response = client.callTool(
        {
          name: "repl",
          arguments: { code: "return 1;", url: "https://example.test/" },
        },
        undefined,
        { signal: controller.signal },
      );
      await vi.waitFor(() => expect(forwarder.assertRpcV1).toHaveBeenCalledOnce());
      controller.abort();
      await expect(response).rejects.toThrow();
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("publishes a repl JSON Schema matching the runtime Zod validator", async () => {
    const { client, server } = await connectedClient();
    try {
      const listed = await client.listTools();
      const published = listed.tools.find((candidate) => candidate.name === "repl")!;
      const validate = new AjvJsonSchemaValidator().getValidator(
        published.inputSchema as JsonSchemaType,
      );
      for (const [args, accepted] of [
        [{ code: "return 1;" }, true],
        [{ code: "return 1;", url: "https://example.test", ephemeral: true }, true],
        [{ code: "" }, false],
        [{}, false],
      ] as const) {
        expect(validate(args).valid, JSON.stringify(args)).toBe(accepted);
        expect(replTool.inputSchema.safeParse(args).success, JSON.stringify(args)).toBe(accepted);
      }
    } finally {
      await client.close();
      await server.close();
    }
  });
});
