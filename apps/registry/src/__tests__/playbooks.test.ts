import { generateKeyPairSync, verify } from "node:crypto";
import canonicalize from "canonicalize";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildServer } from "../server.js";
import { ManifestSigner } from "../signer.js";

const url = "/v2/playbooks";
const sample = {
  domain: "App.Example.co.uk",
  verb: "signup",
  title: "Join",
  notes: "Use the free plan",
  allowed_origins: ["https://www.example.co.uk", "https://github.com"],
  code: "await page.goto('https://example.co.uk'); // https://accounts.google.com/ https://login.microsoftonline.com/",
};
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let app: Awaited<ReturnType<typeof buildServer>>;
beforeEach(async () => {
  app = await buildServer({ signer: ManifestSigner.fromKeyObject(privateKey, "test") });
});
afterEach(async () => {
  await app.close();
});
const publish = (patch: object = {}, account = "a") =>
  app.inject({
    method: "POST",
    url,
    headers: { "x-account-id": account },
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
  "https://example.co.uk/callback?code=private",
  "phone: '555-123-4567'",
  "page.fill('#password','secret')",
])("rejects secrets without reflecting input (%#)", async (code) => {
  const res = await publish({ code });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({ error: "contains_sensitive_data", category: expect.any(String) });
  expect(res.body).not.toContain(code);
});
it.each([
  { code: "https://other.co.uk/" },
  { code: "await page.goto('https://example.co.uk\t.evil.test')" },
  { code: "await page.goto('//other.co.uk')" },
  { code: "https://github.com.evil.test" },
  { code: String.raw`https:\/\/evil.test` },
  { code: "https://example.co.uk/?next=https://evil.test" },
  { allowed_origins: ["https://other.co.uk"] },
  { allowed_origins: ["https://example.co.uk/login"] },
  { domain: "a.github.io", allowed_origins: [], code: "https://b.github.io" },
  { domain: "co.uk" },
  { verb: "bad verb" },
  { notes: "é".repeat(2049) },
  { code: "x".repeat(32769) },
])("rejects foreign domains and malformed drafts (%#)", async (patch) => {
  expect((await publish(patch)).statusCode).toBe(400);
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
      await app.inject({ method: "POST", url: url + "/" + id + "/outcome", payload: { outcome } })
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
    payload: { outcome: "failed", reason: "Account user@example.com failed" },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({ error: "contains_sensitive_data", category: "email" });
  expect((await lookup())[0].runs_failed).toBe(0);
});

it("limits publishing by account", async () => {
  for (let n = 0; n < 20; n++) expect((await publish()).statusCode).toBe(201);
  expect((await publish()).statusCode).toBe(429);
  expect((await publish({}, "b")).statusCode).toBe(201);
});
