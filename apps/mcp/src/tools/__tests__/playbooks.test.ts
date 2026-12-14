import { exercisePlaybook } from "./playbook-fixture.js";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { ApiClient, playbookBaseUrl, registryBaseUrl } from "../../api-client.js";
import { findTool } from "../index.js";

const tool = findTool("playbooks")!;
const publish = {
  action: "publish",
  domain: "example.com",
  verb: "signup",
  title: "Join",
  code: "await page.navigate('https://www.example.com/join')",
  notes: "Choose the free plan",
  allowedOrigins: ["https://www.example.com"],
};
const lookup = { action: "lookup", domain: "example.com" };
function call(input: object, fetchImpl: typeof fetch, consent = false, url = registryBaseUrl({})) {
  const api = new ApiClient({
    apiBaseUrl: "https://api.test",
    registryBaseUrl: url,
    machineToken: "tsm_fixture",
    agentSessionToken: "private",
    accountId: "test-account",
    fetch: fetchImpl,
    playbookConsent: async () => consent,
  });
  return tool.handler(tool.inputSchema.parse(input), api);
}

it("keeps diagnostics and their bearer on the legacy registry", async () => {
  const env = {
    TRUSTY_SQUIRE_REGISTRY_URL: "https://playbooks.test",
    ADAPTER_REGISTRY_URL: "https://legacy.test",
  };
  expect(playbookBaseUrl({ ADAPTER_REGISTRY_URL: "old" })).toBe("old");
  expect(playbookBaseUrl({})).toBe("https://registry.trustysquire.ai");
  const requests: Array<[string, string | null]> = [];
  const client = new ApiClient({
    apiBaseUrl: "https://api.test",
    registryBaseUrl: registryBaseUrl(env),
    playbookBaseUrl: playbookBaseUrl(env),
    agentSessionToken: "private",
    machineToken: "tsm_fixture",
    fetch: async (url, init) => {
      requests.push([String(url), new Headers(init?.headers).get("authorization")]);
      return Response.json({ playbooks: [], snapshots: [] });
    },
  });
  await client.lookupPlaybooks("example.com");
  await client.listExtractFailures(5);
  await expect(client.reportPlaybookOutcome("id", "failed")).rejects.toThrow("official registry");
  expect(requests).toEqual([
    ["https://playbooks.test/v2/playbooks?domain=example.com", null],
    ["https://legacy.test/v1/extract-failures?limit=5", "Bearer private"],
  ]);
});

it("allows credential references but refuses embedded literals before sending", async () => {
  const send = vi.fn(async () => Response.json({ playbook: {} }));
  for (const code of [
    "const password = 'abc'",
    "const token = `abc`",
    "const apiKey = /* secret */ 'abc'",
  ]) {
    expect(await call({ ...publish, code }, send, true)).toMatchObject({
      error: "contains_sensitive_data",
    });
  }
  expect(send).not.toHaveBeenCalled();
  await call(
    { ...publish, code: "const password = newPassword; const token = vaultRef;" },
    send,
    true,
  );
  expect(send).toHaveBeenCalledOnce();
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
    registryBaseUrl: registryBaseUrl({}),
    machineToken: "tsm_fixture",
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
  await exercisePlaybook();
});
