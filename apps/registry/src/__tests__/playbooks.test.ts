import { generateKeyPairSync, verify, randomUUID } from "node:crypto";
import canonicalize from "canonicalize";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildServer } from "../server.js";
import { ManifestSigner } from "../signer.js";

const url = "/v2/playbooks";
const sample = {
  domain: "App.Example.co.uk",
  verb: "signup",
  title: "Join",
  notes: "Use the free plan",
  allowed_origins: ["https://www.example.co.uk", "https://github.com"],
  code: "await page.navigate('https://example.co.uk'); const providers = ['https://accounts.google.com/', 'https://login.microsoftonline.com/'];",
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let app: Awaited<ReturnType<typeof buildServer>>;
const headers = { authorization: "Bearer tsm_testA" };
beforeEach(async () => {
  vi.stubGlobal("fetch", async (endpoint: URL, init: RequestInit) => {
    if (endpoint.href !== "https://api.test/v1/install/status")
      return new Response(null, { status: 404 });
    const token = new Headers(init.headers).get("authorization");
    const account_id =
      token === headers.authorization ? "a" : token === "Bearer tsm_testB" ? "b" : null;
    return Response.json({ account_id });
  });
  app = await buildServer({
    apiBase: "https://api.test",
    signer: ManifestSigner.fromKeyObject(privateKey, "test"),
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await app.close();
});
const publish = (patch: object = {}, claimed = "a", authorization = headers.authorization) =>
  app.inject({
    method: "POST",
    url,
    headers: { "x-account-id": claimed, authorization },
    payload: { ...sample, ...patch },
  });
const lookup = async () =>
  (await app.inject(url + "?domain=example.co.uk&verb=signup")).json().playbooks;

it.each([
  "sk-" + "a".repeat(25),
  "re_" + "a".repeat(23),
  "Bearer test-token",
  "a@example.com",
  "4111111111111111",
  "password = 'abc'",
  "eyJabc.eyJabc.xyz",
  "a%40example.com",
  "page.fill('#firstName', 'Example')",
  "await page.navigate('https://example.co.uk/callback?code=private')",
  "const password = `hardcoded`",
  "const password = `hardcoded${suffix}`",
  "const apiKey = /* test */ 'hardcoded'",
  "class Form { password = 'synthetic'; }",
  "class Form { static #password = `synthetic`; }",
  "class Form { ['password'] = 'syn' + 'thetic'; }",
  "phone: '555-123-4567'",
  "page.fill('#password','secret')",
])("rejects secrets without reflecting input (%#)", async (code) => {
  const res = await publish({ code });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({ error: "contains_sensitive_data", category: expect.any(String) });
  expect(res.body).not.toContain(code);
});
it.each([
  { code: "await page.navigate('https://other.co.uk/')" },
  { code: "await page.navigate('https:other.co.uk')" },
  { code: "await page.navigate('https:/other.co.uk')" },
  { code: "await page.navigate('ht' + 'tps://other.co.uk/')" },
  { code: String.raw`await page.navigate("https:\\\\other.co.uk")` },
  { code: String.raw`await page.navigate("/\\other.co.uk")` },
  { code: String.raw`await page.navigate("h\u0074tps:\x2f\x2fevil.test")` },
  { code: "await page.navigate(`  //other.co.uk/path`)" },
  { code: "await page.navigate(`https://other.co.uk/${path}`)" },
  { code: "await page.navigate('https://example.co.uk\t.evil.test')" },
  { code: "await page.navigate('//other.co.uk')" },
  { code: "await page.navigate('https://github.com.evil.test')" },
  { code: String.raw`await page.navigate("https:\/\/evil.test")` },
  { code: "await page.navigate('https://example.co.uk/?next=https://evil.test')" },
  { allowed_origins: ["https://other.co.uk"] },
  { allowed_origins: ["https://example.co.uk/login"] },
  {
    domain: "a.github.io",
    allowed_origins: [],
    code: "await page.navigate('https://b.github.io')",
  },
  { domain: "co.uk" },
  { verb: "bad verb" },
  { notes: "é".repeat(2049) },
  { code: "x".repeat(32769) },
])("rejects foreign domains and malformed drafts (%#)", async (patch) => {
  const res = await publish(patch);
  expect(res.statusCode).toBe(400);
  if ("code" in patch && patch.code && patch.code.length < 1000)
    expect(res.json().error).toBe("domain_mismatch");
});

it("accepts scheme values in protocol comparisons", async () => {
  const code =
    'const url = new URL("https://example.co.uk"); return url.protocol === "https:" || url.protocol === "http:";';
  expect((await publish({ code })).statusCode).toBe(201);
});

it("signs the normalized immutable payload and serializes competing publishes", async () => {
  const results = await Promise.all([publish(), publish()]);
  expect(results.map((r) => r.statusCode)).toEqual([201, 201]);
  const active = await lookup();
  expect(active).toHaveLength(1);
  const { id, signature } = active[0];
  expect(active[0]).toMatchObject({ version: 2, domain: "example.co.uk", status: "active" });
  expect(active[0]).not.toHaveProperty("account_id");
  const data = canonicalize({ ...sample, domain: "example.co.uk", id, version: 2 })!;
  expect(verify(null, Buffer.from(data), publicKey, Buffer.from(signature, "base64url"))).toBe(
    true,
  );
  expect((await app.inject(url + "/" + id)).json().playbook).toEqual(active[0]);
});
it("resets the streak on success and never revives a demoted version", async () => {
  const { id } = (await publish()).json().playbook;
  const report = async (outcome: string) =>
    (
      await app.inject({
        method: "POST",
        url: url + "/" + id + "/outcome",
        headers,
        payload: { outcome, run_id: randomUUID() },
      })
    ).json();
  await report("failed");
  expect(await report("ok")).toMatchObject({ consecutive_failures: 0, runs_succeeded: 1 });
  await Promise.all([report("failed"), report("failed")]);
  expect(await lookup()).toHaveLength(1);
  expect(await report("failed")).toMatchObject({ status: "demoted", runs_failed: 4 });
  await report("ok");
  expect(await lookup()).toEqual([]);
});
it("rejects personal information in reports before changing the streak", async () => {
  const { id } = (await publish()).json().playbook;
  const res = await app.inject({
    method: "POST",
    url: url + "/" + id + "/outcome",
    headers,
    payload: { run_id: randomUUID(), outcome: "failed", reason: "Account user@example.com failed" },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({ error: "contains_sensitive_data", category: "email" });
  expect((await lookup())[0].runs_failed).toBe(0);
});

it("accepts credential references without embedding values", async () => {
  expect(
    (
      await publish({
        code: "const password = newPassword; const token = vaultRef; class Form { password = newPassword; #password = ref; }",
      })
    ).statusCode,
  ).toBe(201);
});

it("requires pairing and counts a replayed report once per verified account", async () => {
  const { id } = (await publish()).json().playbook;
  const report = (authorization?: string) =>
    app.inject({
      method: "POST",
      url: url + "/" + id + "/outcome",
      headers: { "x-account-id": "fake", ...(authorization ? { authorization } : {}) },
      payload: { outcome: "failed", run_id: "10000000-0000-4000-8000-000000000000" },
    });
  expect((await report()).statusCode).toBe(401);
  expect((await report("Bearer tsm_unpaired")).statusCode).toBe(401);
  await Promise.all(Array.from({ length: 4 }, () => report(headers.authorization)));
  expect((await lookup())[0].runs_failed).toBe(1);
  expect((await report("Bearer tsm_testB")).json().runs_failed).toBe(2);
});

it("limits publishing by verified account even when the claimed header changes", async () => {
  for (let n = 0; n < 20; n++) expect((await publish()).statusCode).toBe(201);
  expect((await publish()).statusCode).toBe(429);
  expect((await publish({}, "b")).statusCode).toBe(429);
  expect((await publish({}, "a", "Bearer tsm_testB")).statusCode).toBe(201);
  expect((await publish({}, "b", "")).statusCode).toBe(401);
});

it("serves /health and returns 404 for removed legacy v1 routes", async () => {
  const health = await app.inject({ method: "GET", url: "/health" });
  expect(health.statusCode).toBe(200);
  expect(health.json()).toEqual({ ok: true });

  for (const legacyPath of ["/skills", "/v1/services/github/health", "/v1/extract-failures", "/admin"]) {
    const res = await app.inject({ method: "GET", url: legacyPath });
    expect(res.statusCode, legacyPath).toBe(404);
  }
});
