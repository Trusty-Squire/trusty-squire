// Agent & manual vault writes: store is create-only per (account, service, label).
// Storing into an occupied slot returns 409 credential_already_exists instead of
// silently overwriting. Direct rotate/delete routes stay web-only; approved agent
// metadata edits/deletes use the separate vouch flow.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { issueSession, SESSION_COOKIE_NAME, signSessionJwt } from "../auth/session.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import { buildServer } from "../server.js";

const SESSION_SECRET = "dev-test-secret-do-not-use-anywhere-else";

interface Harness {
  server: FastifyInstance;
  deps: ApiDeps;
}

async function setup(): Promise<Harness> {
  const deps = buildInMemoryDeps({ sessionSecret: SESSION_SECRET });
  const server = await buildServer({ deps });
  return { server, deps };
}

async function agentToken(deps: ApiDeps, accountId: string): Promise<string> {
  const { raw_token, record } = issueAgentSession({
    account_id: accountId,
    agent_identity: "claude-code",
    agent_version: "test",
    now: new Date(),
  });
  await deps.agentSessionStore.insert(record);
  return raw_token;
}

async function webCookie(deps: ApiDeps, accountId: string): Promise<string> {
  const { record, jwt } = issueSession({
    account_id: accountId,
    ip: null,
    user_agent: null,
    now: new Date(),
  });
  await deps.sessionStore.insert(record);
  return `${SESSION_COOKIE_NAME}=${signSessionJwt(jwt, SESSION_SECRET)}`;
}

describe("agent & manual store (create-only, no silent overwrite)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await setup();
  });
  afterEach(async () => {
    await h.server.close();
  });

  it("first store creates (201) with field_names + allowed_hosts", async () => {
    const account = await h.deps.accountStore.createAccount("u@example.test", "U");
    const token = await agentToken(h.deps, account.id);
    const res = await h.server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { service: "OpenAI", value: "sk-x", type: "api_key" },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as {
      service: string;
      label: string;
      field_names: string[];
      allowed_hosts: string[];
      updated: boolean;
    };
    expect(body.service).toBe("OpenAI");
    expect(body.label).toBe("default");
    expect(body.field_names).toEqual(["value"]);
    expect(body.allowed_hosts).toEqual(["api.openai.com"]);
    expect(body.updated).toBe(false);
  });

  it("re-store of the same service+label is rejected (409) without overwriting", async () => {
    const account = await h.deps.accountStore.createAccount("u@example.test", "U");
    const token = await agentToken(h.deps, account.id);
    const post = (value: string, label?: string) =>
      h.server.inject({
        method: "POST",
        url: "/v1/vault/credentials",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: { service: "OpenAI", value, ...(label !== undefined ? { label } : {}) },
      });
    const first = await post("sk-old");
    const second = await post("sk-new");
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      error: "credential_already_exists",
      service: "OpenAI",
      label: "default",
    });

    const list = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${token}` },
    });
    expect((list.json() as { credentials: unknown[] }).credentials).toHaveLength(1);
    const original = await h.deps.credentialStore.findActive(
      (first.json() as { reference: string }).reference,
    );
    expect(original?.rotated_at).toBeNull();

    // Choosing a distinct label succeeds and keeps both entries side-by-side.
    const distinct = await post("sk-new", "sandbox");
    expect(distinct.statusCode).toBe(201);
    const listAfter = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${token}` },
    });
    expect((listAfter.json() as { credentials: unknown[] }).credentials).toHaveLength(2);
  });

  it("manual web store rejects duplicate (service, label) with 409 and preserves original (R1)", async () => {
    const account = await h.deps.accountStore.createAccount("lulu@example.test", "Lulu");
    const cookie = await webCookie(h.deps, account.id);
    const token = await agentToken(h.deps, account.id);
    const postManual = (payload: Record<string, unknown>) =>
      h.server.inject({
        method: "POST",
        url: "/v1/vault/credentials/manual",
        headers: { cookie, "content-type": "application/json" },
        payload,
      });

    const sandbox = await postManual({
      service: "Lulu.com",
      fields: { "Client id": "sandbox-id", "Client secret": "sandbox-secret" },
      observed_hosts: ["api.sandbox.lulu.com"],
    });
    expect(sandbox.statusCode).toBe(201);

    const dup = await postManual({
      service: "lulu.com",
      fields: { "Client id": "prod-id", "Client secret": "prod-secret" },
      observed_hosts: ["api.lulu.com"],
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json()).toMatchObject({
      error: "credential_already_exists",
      service: "lulu.com",
      label: "default",
    });

    // Adding the production pair under a distinct label keeps both keys intact.
    const prod = await postManual({
      service: "Lulu.com",
      label: "prod",
      fields: { "Client id": "prod-id", "Client secret": "prod-secret" },
      observed_hosts: ["api.lulu.com"],
    });
    expect(prod.statusCode).toBe(201);

    const list = await h.server.inject({
      method: "GET",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${token}` },
    });
    const creds = (list.json() as { credentials: Array<{ label: string; allowed_hosts: string[] }> })
      .credentials;
    expect(creds).toHaveLength(2);
    expect(creds.map((c) => c.label).sort()).toEqual(["default", "prod"]);
  });

  it("stores a multi-field credential", async () => {
    const account = await h.deps.accountStore.createAccount("u@example.test", "U");
    const token = await agentToken(h.deps, account.id);
    const res = await h.server.inject({
      method: "POST",
      url: "/v1/vault/credentials",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: { service: "AWS", fields: { access_key_id: "AKIA", secret_access_key: "shh" } },
    });
    expect(res.statusCode).toBe(201);
    expect((res.json() as { field_names: string[] }).field_names.sort()).toEqual([
      "access_key_id",
      "secret_access_key",
    ]);
  });

  it("the removed agent rotate/delete routes are gone (404)", async () => {
    const account = await h.deps.accountStore.createAccount("u@example.test", "U");
    const token = await agentToken(h.deps, account.id);
    for (const url of ["/v1/vault/credentials/rotate", "/v1/vault/credentials/delete"]) {
      const res = await h.server.inject({
        method: "POST",
        url,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: { reference: "vault://x", new_value: "y" },
      });
      expect(res.statusCode).toBe(404);
    }
  });
});
