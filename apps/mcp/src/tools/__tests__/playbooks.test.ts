import { createHash, randomBytes, randomUUID } from "node:crypto";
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

it("uses TRUSTY_SQUIRE_REGISTRY_URL for playbook reads and rejects unpinned custom writes", async () => {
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
      return Response.json({ playbooks: [] });
    },
  });
  await client.lookupPlaybooks("example.com");
  await expect(client.reportPlaybookOutcome("id", randomUUID(), "failed")).rejects.toThrow(
    "registry",
  );
  expect(requests).toEqual([
    ["https://playbooks.test/v2/playbooks?domain=example.com", null],
  ]);
});

it("allows credential references but refuses embedded literals before sending", async () => {
  const send = vi.fn(async () => Response.json({ playbook: {} }));
  for (const code of [
    "const password = 'abc'",
    "const token = `abc`",
    "const apiKey = /* secret */ 'abc'",
    "class Form { password = 'synthetic'; }",
    "class Form { static #password = `synthetic`; }",
    "class Form { ['password'] = 'syn' + 'thetic'; }",
  ]) {
    expect(await call({ ...publish, code }, send, true)).toMatchObject({
      error: "contains_sensitive_data",
    });
  }
  expect(send).not.toHaveBeenCalled();
  await call(
    {
      ...publish,
      code: "const password = newPassword; const token = vaultRef; class Form { password = newPassword; #password = ref; }",
    },
    send,
    true,
  );
  expect(send).toHaveBeenCalledOnce();
});

it("requires consent before sending anything", async () => {
  const send = vi.fn();
  const res = await call(publish, send);
  expect(res).toMatchObject({
    ok: false,
    error: "consent_required",
    message: expect.stringContaining("https://trustysquire.ai/vault/settings"),
  });
  expect((res as { message: string }).message).toContain("npx @trusty-squire/mcp settings");
  expect(send).not.toHaveBeenCalled();
});

it.each([
  { label: "enabled", prefResponse: () => Response.json({ preferences: { registry_enabled: true, consent_operator_inbox_otp: true, revision: 1 } }), allowed: true },
  { label: "disabled", prefResponse: () => Response.json({ preferences: { registry_enabled: false, consent_operator_inbox_otp: true, revision: 2 } }), allowed: false },
  { label: "404", prefResponse: () => new Response("{}", { status: 404 }), allowed: false },
  { label: "malformed", prefResponse: () => new Response("not-json", { status: 200 }), allowed: false },
  { label: "invalid-string-revision-missing-otp", prefResponse: () => Response.json({ preferences: { registry_enabled: true, revision: "3" } }), allowed: false },
  { label: "invalid-negative-revision", prefResponse: () => Response.json({ preferences: { registry_enabled: true, consent_operator_inbox_otp: true, revision: -1 } }), allowed: false },
  { label: "invalid-missing-otp", prefResponse: () => Response.json({ preferences: { registry_enabled: true, revision: 3 } }), allowed: false },
  { label: "timeout", prefResponse: () => Promise.reject(new DOMException("timeout", "TimeoutError")), allowed: false },
])("enforces live GET /v1/mcp/install/preferences for publish ($label)", async ({ prefResponse, allowed }) => {
  const registryCalls: string[] = [];
  const api = new ApiClient({
    apiBaseUrl: "https://api.test",
    registryBaseUrl: registryBaseUrl({}),
    machineToken: "tsm_fixture",
    agentSessionToken: "agent-tok",
    accountId: "test-account",
    fetch: async (input) => {
      const url = String(input);
      if (url === "https://api.test/v1/mcp/install/preferences") {
        return await prefResponse();
      }
      registryCalls.push(url);
      return Response.json({ playbook: { id: "pb_1" } });
    },
  });
  const res = await tool.handler(tool.inputSchema.parse(publish), api);
  if (allowed) {
    expect(res).toMatchObject({ ok: true, playbook: { id: "pb_1" } });
    expect(registryCalls).toHaveLength(1);
  } else {
    expect(res).toMatchObject({
      ok: false,
      error: "consent_required",
      message: expect.stringContaining("https://trustysquire.ai/vault/settings"),
    });
    expect(registryCalls).toHaveLength(0);
  }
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
  "tspb_" + "x".repeat(43),
  "user@example.com",
  "4111 1111 1111 1111",
  "password='private'",
])("blocks sensitive fields and outcome reasons locally (%#)", async (value) => {
  const send = vi.fn();
  for (const input of [
    { ...publish, notes: value },
    {
      action: "report",
      runId: randomUUID(),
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

it("counts a retried MCP report once after the HTTP registry commits and the response is lost", async () => {
  await exercisePlaybook();
});

it("authenticates custom writes only for the pinned registry and account", async () => {
  const origin = "https://private.test";
  const token = "tspb_" + randomBytes(32).toString("base64url");
  const digest = createHash("sha256").update(token).digest("hex");
  vi.stubEnv("PLAYBOOK_TOKEN_ACCOUNTS", JSON.stringify({ [digest]: "writer" }));
  vi.stubEnv("TRUSTY_SQUIRE_PLAYBOOK_AUTH", JSON.stringify({ origin, accountId: "writer", token }));
  const serverPath = "../../../../registry/src/server.ts";
  const { buildServer } = await import(serverPath);
  const server = await buildServer();
  try {
    const url = await server.listen({ host: "127.0.0.1", port: 0 });
    const requests: string[] = [];
    const client = (base = origin, accountId = "writer") =>
      new ApiClient({
        apiBaseUrl: "https://api.test",
        registryBaseUrl: "https://legacy.test",
        playbookBaseUrl: base,
        agentSessionToken: "private",
        machineToken: "tsm_fixture",
        accountId,
        playbookConsent: async () => true,
        fetch: async (path, init) => {
          const target = new URL(String(path));
          requests.push(target.pathname);
          expect(target.origin).toBe(origin);
          expect(init?.redirect).toBe("error");
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe(
            init?.method === "POST" ? "Bearer " + token : null,
          );
          expect(headers.has("x-machine-token")).toBe(false);
          return fetch(url + target.pathname + target.search, init);
        },
      });
    const invoke = (args: object, api = client()) =>
      tool.handler(tool.inputSchema.parse(args), api);
    await expect(invoke(publish, client("https://private.test.other.test"))).rejects.toThrow();
    await expect(invoke(publish, client(origin, "other"))).rejects.toThrow();
    expect(requests).toHaveLength(0);
    expect(await invoke(publish)).toMatchObject({ ok: true });
    const {
      playbooks: [entry],
    } = (await invoke(lookup)) as { playbooks: [{ id: string; runId: string }] };
    expect(
      await invoke({ action: "report", playbookId: entry.id, runId: entry.runId, outcome: "ok" }),
    ).toMatchObject({ runs_succeeded: 1 });
    expect(requests).toHaveLength(3);
    vi.stubEnv(
      "TRUSTY_SQUIRE_PLAYBOOK_AUTH",
      JSON.stringify({ origin, accountId: "writer", token: "tsm_fixture" }),
    );
    await expect(invoke(publish)).rejects.toThrow();
    expect(requests).toHaveLength(3);
    const invalid = await fetch(url + "/v2/playbooks", {
      method: "POST",
      headers: { Authorization: "Bearer tspb_" + "x".repeat(43) },
    });
    expect(invalid.status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
    await server.close();
  }
});
