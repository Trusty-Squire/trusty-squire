import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server.js";
import { buildInMemoryDeps, type ApiDeps } from "../services/deps.js";
import { issueSession, signSessionJwt } from "../auth/session.js";
import { issueAgentSession } from "../auth/agent.js";

async function makeWebCookie(deps: ApiDeps, accountId: string): Promise<string> {
  const { record, jwt } = issueSession({
    account_id: accountId,
    ip: "127.0.0.1",
    user_agent: "vitest",
    now: new Date(),
  });
  await deps.sessionStore.insert(record);
  return signSessionJwt(jwt, deps.sessionSecret);
}

async function makeAgentBearer(deps: ApiDeps, accountId: string): Promise<string> {
  const { raw_token, record } = issueAgentSession({
    account_id: accountId,
    agent_identity: "claude-code",
    agent_version: "1.0.0",
    now: new Date(),
  });
  await deps.agentSessionStore.insert(record);
  return raw_token;
}

describe("/v1/account/proxy", () => {
  let app: FastifyInstance;
  let deps: ApiDeps;
  let accountId: string;
  let webCookie: string;
  let agentToken: string;

  beforeEach(async () => {
    deps = buildInMemoryDeps({
      sessionSecret: "test-secret-not-used",
      pollIntervalMs: 1,
    });
    app = await buildServer({ deps });
    const account = await deps.accountStore.createAccount("owner@example.com", "Owner");
    accountId = account.id;
    webCookie = await makeWebCookie(deps, accountId);
    agentToken = await makeAgentBearer(deps, accountId);
  });

  afterEach(async () => {
    await app.close();
  });

  it("returns unconfigured state by default without leaking proxy_url to web sessions", async () => {
    const webRes = await app.inject({
      method: "GET",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
    });
    expect(webRes.statusCode).toBe(200);
    expect(webRes.json()).toEqual({
      configured: false,
      display_server: null,
      has_credentials: false,
    });
    expect(webRes.json()).not.toHaveProperty("proxy_url");

    const agentRes = await app.inject({
      method: "GET",
      url: "/v1/account/proxy",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentRes.statusCode).toBe(200);
    expect(agentRes.json()).toEqual({
      configured: false,
      display_server: null,
      has_credentials: false,
      proxy_url: null,
    });
  });

  it("encrypts at rest via LocalKMS, returns redacted summary to web, and delivers full proxy_url to agent bearer", async () => {
    const secret = "s3cr3t-proxy-pass";
    const fullUrl = `http://alice:${secret}@donymac:8080`;

    const putRes = await app.inject({
      method: "PUT",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
      payload: { proxy_url: fullUrl },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json()).toEqual({
      configured: true,
      display_server: "http://donymac:8080",
      has_credentials: true,
    });
    expect(putRes.body).not.toContain(secret);
    expect(putRes.body).not.toContain("alice");

    // Stored column is encrypted — never contains plaintext URL or password.
    const stored = await deps.accountStore.findAccountById(accountId);
    expect(stored?.browser_proxy_url_enc).toBeTypeOf("string");
    expect(stored?.browser_proxy_url_enc).not.toContain("donymac");
    expect(stored?.browser_proxy_url_enc).not.toContain(secret);

    // Web GET returns redacted summary only (no proxy_url, no credentials).
    const webGet = await app.inject({
      method: "GET",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
    });
    expect(webGet.statusCode).toBe(200);
    expect(webGet.json()).toEqual({
      configured: true,
      display_server: "http://donymac:8080",
      has_credentials: true,
    });
    expect(webGet.body).not.toContain(secret);
    expect(webGet.body).not.toContain("proxy_url");

    // Agent bearer GET returns full proxy_url so the broker can authenticate HTTP 407 proxies.
    const agentGet = await app.inject({
      method: "GET",
      url: "/v1/account/proxy",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(agentGet.statusCode).toBe(200);
    expect(agentGet.json()).toEqual({
      configured: true,
      display_server: "http://donymac:8080",
      has_credentials: true,
      proxy_url: fullUrl,
    });
  });

  it("supports http, https, socks4, socks5, and socks5h and clears idempotently via DELETE", async () => {
    for (const url of [
      "http://proxy.example:8080",
      "https://proxy.example:8443",
      "socks4://10.0.0.1:1080",
      "socks5://donymac:1080",
      "socks5h://donymac:1080",
    ]) {
      const res = await app.inject({
        method: "PUT",
        url: "/v1/account/proxy",
        cookies: { ts_session: webCookie },
        payload: { proxy_url: url },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        configured: true,
        display_server: url,
        has_credentials: false,
      });
    }

    const del1 = await app.inject({
      method: "DELETE",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
    });
    expect(del1.statusCode).toBe(204);

    // Idempotent second DELETE.
    const del2 = await app.inject({
      method: "DELETE",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
    });
    expect(del2.statusCode).toBe(204);

    const getAfter = await app.inject({
      method: "GET",
      url: "/v1/account/proxy",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect(getAfter.statusCode).toBe(200);
    expect(getAfter.json()).toEqual({
      configured: false,
      display_server: null,
      has_credentials: false,
      proxy_url: null,
    });
  });

  it("rejects malformed or unsupported proxy URLs with 400 without echoing credentials", async () => {
    const secret = "never-echo-this-secret";
    for (const bad of [
      "",
      "   ",
      "donymac:1080",
      `ftp://alice:${secret}@donymac:21`,
      "javascript:alert(1)",
      `http://${secret}@`,
      "socks5://",
    ]) {
      const res = await app.inject({
        method: "PUT",
        url: "/v1/account/proxy",
        cookies: { ts_session: webCookie },
        payload: { proxy_url: bad },
      });
      expect(res.statusCode, `expected 400 for ${bad}`).toBe(400);
      expect(res.body).not.toContain(secret);
      expect(res.body).not.toContain("alice");
    }

    const missingField = await app.inject({
      method: "PUT",
      url: "/v1/account/proxy",
      cookies: { ts_session: webCookie },
      payload: {},
    });
    expect(missingField.statusCode).toBe(400);
  });

  it("rejects agent bearer on PUT and DELETE and unauthenticated callers on all methods", async () => {
    const agentPut = await app.inject({
      method: "PUT",
      url: "/v1/account/proxy",
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { proxy_url: "socks5://donymac:1080" },
    });
    expect([401, 403]).toContain(agentPut.statusCode);

    const agentDel = await app.inject({
      method: "DELETE",
      url: "/v1/account/proxy",
      headers: { authorization: `Bearer ${agentToken}` },
    });
    expect([401, 403]).toContain(agentDel.statusCode);

    for (const method of ["GET", "PUT", "DELETE"] as const) {
      const anon = await app.inject({
        method,
        url: "/v1/account/proxy",
        ...(method === "PUT" ? { payload: { proxy_url: "socks5://donymac:1080" } } : {}),
      });
      expect(anon.statusCode).toBe(401);
    }
  });
});
