// Locks the single-tier invariant: every install is account-bound.
//
// Verified here:
//   1. A buildServer(null) gates every valid tool call with instructions to
//      connect the install to an account.
//   2. Malformed arguments are rejected locally before auth checks.

import { describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { buildServer } from "../server.js";
import type { ApiClient } from "../api-client.js";

describe("single-tier account gate", () => {
  it("tells an unbound install to connect after validating arguments", async () => {
    const server = await buildServer(null);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "single-tier-test", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain("repl");
      expect(names).toContain("list_credentials");
      expect(names).not.toContain("operate_start");
      expect(names).not.toContain("inject_card");
      expect(names).not.toContain("provision");
      expect(names).not.toContain("check_provision_status");

      const malformed = await client.callTool({ name: "repl", arguments: {} });
      const malformedError = JSON.parse(
        (malformed.content as Array<{ text: string }>)[0]!.text,
      ).error;
      expect(malformedError.code).toBe("invalid_arguments");

      const unauthenticated = await client.callTool({
        name: "list_payment_cards",
        arguments: {},
      });
      const unauthenticatedError = JSON.parse(
        (unauthenticated.content as Array<{ text: string }>)[0]!.text,
      ).error;
      expect(unauthenticatedError.code).toBe("reconnect_required");
      expect(unauthenticatedError.message).toBe(
        "This install isn't bound to an account. Run `npx @trusty-squire/mcp connect` to connect it.",
      );
    } finally {
      await client.close();
    }
  });

  it("reloads the account-bound session published after the server started", async () => {
    const recoveredApi = {
      setRequestingAgent: vi.fn(),
      listPaymentCards: vi.fn().mockResolvedValue([]),
    };
    const loadPersistedSession = vi.fn(async () => recoveredApi as unknown as ApiClient);
    const server = await buildServer(null, undefined, loadPersistedSession);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "post-install-test", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: "list_payment_cards", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(loadPersistedSession).toHaveBeenCalledTimes(1);
      expect(recoveredApi.listPaymentCards).toHaveBeenCalledTimes(1);
    } finally {
      await client.close();
    }
  });
});

describe("MCP client identity", () => {
  it("uses initialize clientInfo.name as the requesting agent", async () => {
    const setRequestingAgent = vi.fn();
    const api = {
      setRequestingAgent,
      listPaymentCards: vi.fn().mockResolvedValue([]),
    } as unknown as ApiClient;
    const server = await buildServer(api);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "Hermes", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      await client.callTool({ name: "list_payment_cards", arguments: {} });
      expect(setRequestingAgent).toHaveBeenCalledWith("Hermes");
    } finally {
      await client.close();
    }
  });
});

describe("MCP tool argument validation", () => {
  it("rejects malformed repl arguments cleanly", async () => {
    const api = { setRequestingAgent: vi.fn() } as unknown as ApiClient;
    const server = await buildServer(api);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "validation-test", version: "1.0.0" });
    await client.connect(clientTransport);

    try {
      const result = await client.callTool({ name: "repl", arguments: { code: "" } });
      expect(result.isError).toBe(true);
      const { error } = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
      expect(error.code).toBe("invalid_arguments");
    } finally {
      await client.close();
    }
  });
});
