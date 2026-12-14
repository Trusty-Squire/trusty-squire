import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { ApiClient, registryBaseUrl } from "../../api-client.js";
import { findTool } from "../index.js";

const tool = findTool("playbooks")!;
const publish = {
  action: "publish",
  domain: "example.com",
  verb: "signup",
  title: "Join",
  code: "await page.goto('https://www.example.com/join')",
  notes: "Choose the free plan",
  allowedOrigins: ["https://www.example.com"],
};
const lookup = { action: "lookup", domain: "example.com" };
function call(
  input: object,
  fetchImpl: typeof fetch,
  consent = false,
  url = "https://registry.test",
) {
  const api = new ApiClient({
    apiBaseUrl: "https://api.test",
    registryBaseUrl: url,
    agentSessionToken: "private",
    accountId: "test-account",
    fetch: fetchImpl,
    playbookConsent: async () => consent,
  });
  return tool.handler(tool.inputSchema.parse(input), api);
}

it("prefers the opted-in registry over the legacy override", () => {
  expect(registryBaseUrl({ TRUSTY_SQUIRE_REGISTRY_URL: "new", ADAPTER_REGISTRY_URL: "old" })).toBe(
    "new",
  );
  expect(registryBaseUrl({ ADAPTER_REGISTRY_URL: "old" })).toBe("old");
  expect(registryBaseUrl({})).toBe("https://registry.trustysquire.ai");
});

it("requires consent before sending anything", async () => {
  const send = vi.fn();
  expect(await call(publish, send)).toMatchObject({
    ok: false,
    message: expect.stringContaining("npx @trusty-squire/mcp settings"),
  });
  expect(send).not.toHaveBeenCalled();
});

it("respects revocation while the same client remains connected", async () => {
  const send = vi.fn(async () => new Response(JSON.stringify({ playbook: {} })));
  let enabled = true;
  const api = new ApiClient({
    apiBaseUrl: "https://api.test",
    registryBaseUrl: "https://registry.test",
    agentSessionToken: "demo",
    fetch: send,
    playbookConsent: async () => enabled,
  });
  await tool.handler(publish, api);
  enabled = false;
  expect(await tool.handler(publish, api)).toMatchObject({ error: "consent_required" });
  expect(send).toHaveBeenCalledOnce();
});

// MCP ships independently of registry. Keep its standalone preflight in sync.
it("ships the same scanner at both boundaries", async () => {
  const source = (path: string) => readFile(new URL(path, import.meta.url), "utf8");
  expect(await source("../../playbook-safety.ts")).toBe(
    await source("../../../../registry/src/playbook-safety.ts"),
  );
});

it.each([
  "sk-" + "x".repeat(30),
  "re_" + "x".repeat(20),
  "Bearer demo-token",
  "user@example.com",
  "4111 1111 1111 1111",
  "password='private'",
])("blocks sensitive fields and outcome reasons locally (%#)", async (value) => {
  const send = vi.fn();
  for (const input of [
    { ...publish, notes: value },
    {
      action: "report",
      playbookId: "00000000-0000-4000-8000-000000000000",
      outcome: "failed",
      reason: value,
    },
  ]) {
    const result = await call(input, send, true);
    expect(result).toMatchObject({ error: "contains_sensitive_data" });
    expect(JSON.stringify(result)).not.toContain(value);
  }
  expect(send).not.toHaveBeenCalled();
});

it.each([404, 503, "timeout"])("continues on registry failure (%s)", async (status) => {
  let signal: AbortSignal | null | undefined;
  const result = await call(lookup, async (_, init) => {
    signal = init?.signal;
    if (typeof status === "string") throw new DOMException("timeout", "TimeoutError");
    return new Response("", { status });
  });
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(result).toMatchObject({ ok: true, playbooks: [], warning: expect.any(String) });
});

it("publishes, looks up inert code, and demotes through the running HTTP registry", async () => {
  const serverPath = "../../../../registry/src/server.ts";
  const { buildServer } = await import(serverPath);
  const server = await buildServer();
  try {
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const invoke = (input: object) =>
      call(
        input,
        async (path, init) => {
          expect(new Headers(init?.headers).has("authorization")).toBe(false);
          return fetch(path, init);
        },
        true,
        url,
      );
    const { playbook } = (await invoke(publish)) as { playbook: { id: string } };
    expect(await invoke(lookup)).toMatchObject({
      playbooks: [{ id: playbook.id, code: publish.code }],
    });
    for (let i = 1; i <= 3; i++) {
      expect(
        await invoke({ action: "report", playbookId: playbook.id, outcome: "failed" }),
      ).toMatchObject({ runs_failed: i });
    }
    expect(await invoke(lookup)).toEqual({ ok: true, playbooks: [] });
  } finally {
    await server.close();
  }
});
