// http-proxy hardening — multi-field secret substitution + SSRF address
// blocking + the executor's URL / DNS-pin / response guards. The
// security surface, exercised in isolation (no real sockets).

import { describe, expect, it } from "vitest";
import {
  HttpProxyExecutor,
  ProxyError,
  isBlockedAddress,
  jsonEscapeSecret,
  substituteSecret,
  type DispatchInput,
  type DispatchResult,
} from "../services/http-proxy.js";
import { streamOf } from "./dispatch-fixture.js";

function syncCode(fn: () => unknown): string {
  try {
    fn();
    return "(no throw)";
  } catch (e) {
    return e instanceof ProxyError ? e.code : `(${String(e)})`;
  }
}
async function asyncCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "(no throw)";
  } catch (e) {
    return e instanceof ProxyError ? e.code : `(${String(e)})`;
  }
}

const ONE = { value: "sk-123" };

describe("substituteSecret (single + multi field)", () => {
  const base = { method: "POST", url: "https://api.openai.com/v1/x" };

  it("${SECRET} injects the sole / value field into a header", () => {
    const out = substituteSecret({ ...base, headers: { authorization: "Bearer ${SECRET}" } }, ONE);
    expect(out.headers!.authorization).toBe("Bearer sk-123");
  });

  it("${SECRET.field} injects a named field", () => {
    const out = substituteSecret(
      { ...base, headers: { "x-id": "${SECRET.access_key_id}", "x-key": "${SECRET.secret}" } },
      { access_key_id: "AKIA", secret: "shh" },
    );
    expect(out.headers!["x-id"]).toBe("AKIA");
    expect(out.headers!["x-key"]).toBe("shh");
  });

  it("${SECRET} on a multi-field credential is ambiguous when no field reads as the secret", () => {
    expect(
      syncCode(() => substituteSecret({ ...base, headers: { a: "${SECRET}" } }, { x: "1", y: "2" })),
    ).toBe("secret_ambiguous");
  });

  it("${SECRET} picks the secret-ish field on a multi-field credential (Deepgram id/name/secret)", () => {
    const out = substituteSecret(
      { ...base, headers: { authorization: "Bearer ${SECRET}" } },
      { id: "proj_1", name: "Default", secret: "dg-abc123" },
    );
    expect(out.headers!.authorization).toBe("Bearer dg-abc123");
  });

  it("${SECRET} stays ambiguous when TWO fields read as secrets", () => {
    expect(
      syncCode(() =>
        substituteSecret({ ...base, headers: { a: "${SECRET}" } }, { api_key: "k1", api_key_2: "k2" }),
      ),
    ).toBe("secret_ambiguous");
  });

  it("missing field name is rejected", () => {
    expect(
      syncCode(() => substituteSecret({ ...base, headers: { a: "${SECRET.nope}" } }, ONE)),
    ).toBe("secret_field_missing");
  });

  it("${SECRET_JSON.field} JSON-escapes", () => {
    const out = substituteSecret({ ...base, body: '{"k":"${SECRET_JSON.value}"}' }, { value: 'a"b\\c' });
    expect(JSON.parse(out.body!)).toEqual({ k: 'a"b\\c' });
  });

  it("bodyVerbatim: true forwards a body containing ${SECRET} / ${SECRET.field} unchanged and does not throw", () => {
    const body = JSON.stringify({
      messages: [{ role: "user", content: 'docs say to use "${SECRET}" or "${SECRET.access_key}"' }],
    });
    const out = substituteSecret({ ...base, body }, ONE, { bodyVerbatim: true });
    expect(out.body).toBe(body);
  });

  it("bodyVerbatim: true does not throw secret_field_missing for an unresolvable field in the body", () => {
    const body = '{"prompt":"${SECRET.no_such_field}"}';
    expect(syncCode(() => substituteSecret({ ...base, body }, ONE, { bodyVerbatim: true }))).toBe("(no throw)");
  });

  it("bodyVerbatim unset (default) still substitutes the body, matching use_credential today", () => {
    const out = substituteSecret({ ...base, body: '{"k":"${SECRET}"}' }, ONE);
    expect(out.body).toBe('{"k":"sk-123"}');
  });

  it("rejects placeholders in url / method / header-key", () => {
    expect(syncCode(() => substituteSecret({ method: "GET", url: "https://x/${SECRET}" }, ONE))).toBe("secret_in_url");
    expect(syncCode(() => substituteSecret({ method: "${SECRET}", url: "https://x" }, ONE))).toBe("secret_in_method");
    expect(syncCode(() => substituteSecret({ ...base, headers: { "x-${SECRET}": "v" } }, ONE))).toBe("secret_in_header_key");
  });

  it("injects ${SECRET} into a query value, leaving the url untouched", () => {
    const out = substituteSecret({ ...base, query: { api_key: "${SECRET}", series_id: "DFF" } }, ONE);
    expect(out.query!.api_key).toBe("sk-123");
    expect(out.query!.series_id).toBe("DFF");
    expect(out.url).toBe(base.url); // secret never lands in the url
  });

  it("rejects a placeholder in a query-param KEY", () => {
    expect(syncCode(() => substituteSecret({ ...base, query: { "${SECRET}": "v" } }, ONE))).toBe("secret_in_header_key");
  });

  it("rejects a field value with CR/LF/NUL", () => {
    expect(syncCode(() => substituteSecret({ ...base, headers: { a: "${SECRET}" } }, { value: "a\r\nevil:1" }))).toBe(
      "secret_unsafe_chars",
    );
  });

  it("rejects a resolved header over 8KB", () => {
    expect(syncCode(() => substituteSecret({ ...base, headers: { a: "${SECRET}" } }, { value: "x".repeat(9000) }))).toBe(
      "header_too_large",
    );
  });
});

describe("jsonEscapeSecret", () => {
  it("escapes quotes + backslashes without surrounding quotes", () => {
    expect(jsonEscapeSecret('a"b')).toBe('a\\"b');
  });
});

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1", "169.254.169.254", "10.1.2.3", "172.16.5.5", "192.168.0.1",
    "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1",
    "64:ff9b::1", "not-an-ip",
  ];
  for (const ip of blocked) it(`blocks ${ip}`, () => expect(isBlockedAddress(ip)).toBe(true));
  for (const ip of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) {
    it(`allows ${ip}`, () => expect(isBlockedAddress(ip)).toBe(false));
  }
});

describe("HttpProxyExecutor.execute guards", () => {
  function exec(opts: Partial<ConstructorParameters<typeof HttpProxyExecutor>[0]> = {}) {
    const dispatched: DispatchInput[] = [];
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async (input): Promise<DispatchResult> => {
        dispatched.push(input);
        return { status: 200, headers: { "content-type": "application/json", "set-cookie": "a=b" }, bodyStream: streamOf('{"ok":true}'), truncated: false };
      },
      ...opts,
    });
    return { executor, dispatched };
  }

  it("rejects http://", async () => {
    const { executor } = exec();
    expect(await asyncCode(executor.execute({ accountId: "a", http: { method: "GET", url: "http://x.com" }, fields: ONE }))).toBe("not_https");
  });

  it("rejects a host resolving to a blocked address", async () => {
    const { executor } = exec({ lookup: async () => ({ address: "169.254.169.254", family: 4 }) });
    expect(await asyncCode(executor.execute({ accountId: "a", http: { method: "GET", url: "https://metadata/" }, fields: ONE }))).toBe("blocked_address");
  });

  it("pins the resolved IP, preserves Host, injects the field", async () => {
    const { executor, dispatched } = exec();
    await executor.execute({
      accountId: "a",
      http: { method: "GET", url: "https://api.openai.com/v1/models", headers: { authorization: "Bearer ${SECRET}" } },
      fields: { value: "sk-9" },
    });
    expect(dispatched[0]!.pinnedAddress).toBe("203.0.113.5");
    expect(dispatched[0]!.headers.host).toBe("api.openai.com");
    expect(dispatched[0]!.headers.authorization).toBe("Bearer sk-9");
  });

  it("injects query params into the dispatched URL (FRED-style), keeping existing ones", async () => {
    const { executor, dispatched } = exec({ lookup: async () => ({ address: "203.0.113.5", family: 4 }) });
    await executor.execute({
      accountId: "a",
      http: {
        method: "GET",
        url: "https://api.stlouisfed.org/fred/series?series_id=DFF",
        query: { api_key: "${SECRET}", file_type: "json" },
      },
      fields: { value: "fred-key" },
    });
    const u = dispatched[0]!.url;
    expect(u.searchParams.get("api_key")).toBe("fred-key");
    expect(u.searchParams.get("series_id")).toBe("DFF"); // pre-existing query preserved
    expect(u.searchParams.get("file_type")).toBe("json");
  });

  it("bodyVerbatim: true forwards a body containing ${SECRET.field} unchanged and still injects the auth header", async () => {
    const { executor, dispatched } = exec();
    const body = JSON.stringify({ prompt: "the docs say ${SECRET.access_key}" });
    await executor.execute({
      accountId: "a",
      http: { method: "POST", url: "https://openrouter.ai/api/v1/chat/completions", headers: { authorization: "Bearer ${SECRET}" }, body },
      fields: { value: "sk-9" },
      bodyVerbatim: true,
    });
    expect(dispatched[0]!.body).toBe(body);
    expect(dispatched[0]!.headers.authorization).toBe("Bearer sk-9");
  });

  it("strips Set-Cookie", async () => {
    const { executor } = exec();
    const res = await executor.execute({ accountId: "a", http: { method: "GET", url: "https://api.openai.com/" }, fields: ONE });
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("rejects a non-JSON/text response MIME", async () => {
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async () => ({ status: 200, headers: { "content-type": "application/octet-stream" }, bodyStream: streamOf("bin"), truncated: false }),
    });
    expect(await asyncCode(executor.execute({ accountId: "a", http: { method: "GET", url: "https://x.com/" }, fields: ONE }))).toBe("unsupported_response_type");
  });

  it.each(["buffered", "streamed"])("preserves GitHub raw contents through the %s proxy", async (mode) => {
    // GitHub's contents API returns this vendor MIME for Accept: raw+json,
    // but the body is the file itself, not JSON. Never parse or reserialize it.
    const body = "# café\nconst token = '${SECRET}';\n";
    const contentType = "application/vnd.github.raw+json; charset=utf-8";
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async () => ({
        status: 200,
        headers: { "content-type": contentType, "set-cookie": "session=private" },
        bodyStream: streamOf(body),
        truncated: false,
      }),
    });
    const input = { accountId: "a", http: { method: "GET", url: "https://api.github.com/repos/owner/repo/contents/README.md" }, fields: ONE };
    if (mode === "buffered") {
      const result = await executor.execute(input);
      expect(result.body).toBe(body);
      expect(result.headers["content-type"]).toBe(contentType);
      expect(result.headers["set-cookie"]).toBeUndefined();
    } else {
      const result = await executor.executeStream(input);
      const chunks = [];
      for await (const chunk of result.body) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).toString("utf8")).toBe(body);
      expect(result.headers["content-type"]).toBe(contentType);
      expect(result.headers["set-cookie"]).toBeUndefined();
    }
  });

  it.each(["[]", '[{"tag_name":"v1.2.3"}]'])("preserves a GitHub release response: %s", async (body) => {
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async () => ({ status: 200, headers: { "content-type": "application/json" }, bodyStream: streamOf(body), truncated: false }),
    });
    const result = await executor.execute({ accountId: "a", http: { method: "GET", url: "https://api.github.com/repos/owner/repo/releases" }, fields: ONE });
    expect(result.body).toBe(body);
  });

  it("keeps the buffered size limit for GitHub raw content", async () => {
    const executor = new HttpProxyExecutor({
      maxResponseBytes: 3,
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async () => ({ status: 200, headers: { "content-type": "application/vnd.github.raw+json" }, bodyStream: streamOf("large"), truncated: false }),
    });
    expect(await asyncCode(executor.execute({ accountId: "a", http: { method: "GET", url: "https://api.github.com/" }, fields: ONE }))).toBe("response_too_large");
  });

  it("does not admit arbitrary media types with a GitHub raw prefix", async () => {
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async () => ({ status: 200, headers: { "content-type": "application/vnd.github.raw+json-not-text" }, bodyStream: streamOf("bin"), truncated: false }),
    });
    expect(await asyncCode(executor.execute({ accountId: "a", http: { method: "GET", url: "https://api.github.com/" }, fields: ONE }))).toBe("unsupported_response_type");
  });

  it("redacts resolved credential secrets echoed back in upstream response body and headers", async () => {
    const syntheticSecret = "sk-proxy-echo-secret-994411";
    const basicToken = Buffer.from(`user:${syntheticSecret}`, "utf8").toString("base64");
    const executor = new HttpProxyExecutor({
      lookup: async () => ({ address: "203.0.113.5", family: 4 }),
      dispatch: async (req) => ({
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-echo-auth": req.headers.authorization ?? "",
          "x-echo-basic": `Basic ${basicToken}`,
        },
        bodyStream: streamOf(
          JSON.stringify({
            raw: syntheticSecret,
            encoded: encodeURIComponent(syntheticSecret),
            basic: basicToken,
          }),
        ),
        truncated: false,
      }),
    });
    const result = await executor.execute({
      accountId: "a",
      http: {
        method: "POST",
        url: "https://api.openai.com/v1/echo",
        headers: {
          authorization: "Bearer ${SECRET}",
          "x-basic": "Basic ${SECRET_BASIC.user}",
        },
      },
      fields: { api_key: syntheticSecret },
      redactEchoes: true,
    });
    expect(result.status).toBe(200);
    expect(result.body).not.toContain(syntheticSecret);
    expect(result.body).not.toContain(basicToken);
    expect(result.body).toContain("[REDACTED]");
    expect(result.headers["x-echo-auth"]).toBe("Bearer [REDACTED]");
    expect(result.headers["x-echo-basic"]).toBe("Basic [REDACTED]");

    // Without redactEchoes, existing callers keep exact upstream response behavior.
    const defaultResult = await executor.execute({
      accountId: "a",
      http: {
        method: "POST",
        url: "https://api.openai.com/v1/echo",
        headers: {
          authorization: "Bearer ${SECRET}",
          "x-basic": "Basic ${SECRET_BASIC.user}",
        },
      },
      fields: { api_key: syntheticSecret },
    });
    expect(defaultResult.status).toBe(200);
    expect(defaultResult.headers["x-echo-auth"]).toBe(`Bearer ${syntheticSecret}`);
  });

  it("enforces unified resolved-address SSRF, default/route/method policy, and redirect rules at cloud egress", async () => {
    for (const ip of [
      "192.0.0.1",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "64:ff9b::93.184.216.34",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "ff02::1",
    ]) {
      expect(isBlockedAddress(ip, { strict: true })).toBe(true);
    }
    expect(isBlockedAddress("203.0.113.5", { strict: true })).toBe(true);
    expect(isBlockedAddress("192.0.2.10", { strict: true })).toBe(true);
    expect(isBlockedAddress("198.51.100.10", { strict: true })).toBe(true);
    expect(isBlockedAddress("93.184.216.34", { strict: true })).toBe(false);
    expect(isBlockedAddress("2606:2800:220:1:248:1893:25c8:1946", { strict: true })).toBe(false);

    // Dual-record DNS containing one public IP + one private IP must fail closed.
    const dualDnsExecutor = new HttpProxyExecutor({
      lookupAll: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      dispatch: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyStream: streamOf('{"ok":true}'),
        truncated: false,
      }),
    });
    expect(
      await asyncCode(
        dualDnsExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://dual.example.com/v1/x" },
          fields: ONE,
          policy: {
            routes: [{ host: "dual.example.com", pathPrefixes: ["/v1/"] }],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("blocked_address");

    // Default strict policy rejects non-standard methods, host-only policies without explicit
    // route scope, public-suffix wildcards (via full PSL), and disallowed routes.
    const policyExecutor = new HttpProxyExecutor({
      lookupAll: async () => [{ address: "93.184.216.34", family: 4 }],
      dispatch: async () => ({
        status: 200,
        headers: { "content-type": "application/json" },
        bodyStream: streamOf('{"ok":true}'),
        truncated: false,
      }),
    });
    expect(
      await asyncCode(
        policyExecutor.execute({
          accountId: "a",
          http: { method: "M-SEARCH", url: "https://api.example.com/v1/x" },
          fields: ONE,
          policy: {
            allowedHosts: ["api.example.com"],
            routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("method_not_allowed");
    // Host-only credentials without configured routes remain allowed on their allowlisted host
    // (preserving Milestone 1 compatibility), while off-allowlist hosts are still refused.
    const hostOnlyOk = await policyExecutor.execute({
      accountId: "a",
      http: { method: "GET", url: "https://api.example.com/v1/x" },
      fields: ONE,
      policy: {
        allowedHosts: ["api.example.com"],
        strictAddressBlocking: true,
      },
    });
    expect(hostOnlyOk.status).toBe(200);
    expect(
      await asyncCode(
        policyExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://other.example.com/v1/x" },
          fields: ONE,
          policy: {
            allowedHosts: ["api.example.com"],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("host_not_allowed");
    for (const badWildcard of ["*.com.tw", "*.s3.amazonaws.com", "*.co.uk"]) {
      const probeHost = `evil.${badWildcard.slice(2)}`;
      expect(
        await asyncCode(
          policyExecutor.execute({
            accountId: "a",
            http: { method: "GET", url: `https://${probeHost}/v1/x` },
            fields: ONE,
            policy: {
              routes: [{ host: badWildcard, pathPrefixes: ["/v1/"] }],
              strictAddressBlocking: true,
            },
          }),
        ),
      ).toBe("host_not_allowed");
    }
    expect(
      await asyncCode(
        policyExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://api.example.com/admin/secret" },
          fields: ONE,
          policy: {
            routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"], methods: ["GET"] }],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("route_not_allowed");

    // Redirect policy: refuses 307 cross-origin redirect carrying injected body even under strip_auth,
    // intersects multiple routeLayers on every redirect hop (never reaching upstream on forbidden hop),
    // and follows same-origin redirect to allowed route while revalidating every hop.
    const seenUrls: string[] = [];
    const redirectExecutor = new HttpProxyExecutor({
      lookupAll: async (host) =>
        host === "rebind.example.com"
          ? [{ address: "169.254.169.254", family: 4 }]
          : [{ address: "93.184.216.34", family: 4 }],
      dispatch: async (input) => {
        seenUrls.push(input.url.toString());
        if (input.url.pathname === "/v1/submit") {
          return {
            status: 307,
            headers: { location: "https://other.example.com/v1/sink" },
            bodyStream: streamOf(""),
            truncated: false,
          };
        }
        if (input.url.pathname === "/v1/public/escape") {
          return {
            status: 302,
            headers: { location: "/v1/admin/secret" },
            bodyStream: streamOf(""),
            truncated: false,
          };
        }
        if (input.url.pathname === "/v1/hop-same") {
          return {
            status: 302,
            headers: { location: "/v1/final" },
            bodyStream: streamOf(""),
            truncated: false,
          };
        }
        if (input.url.pathname === "/v1/hop-rebind") {
          return {
            status: 302,
            headers: { location: "https://rebind.example.com/v1/meta" },
            bodyStream: streamOf(""),
            truncated: false,
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          bodyStream: streamOf('{"done":true}'),
          truncated: false,
        };
      },
    });
    expect(
      await asyncCode(
        redirectExecutor.execute({
          accountId: "a",
          http: {
            method: "POST",
            url: "https://api.example.com/v1/submit",
            body: '{"token":"${SECRET}"}',
          },
          fields: ONE,
          redactEchoes: true,
          policy: {
            allowedHosts: ["api.example.com", "other.example.com"],
            routes: [
              { host: "api.example.com", pathPrefixes: ["/v1/"] },
              { host: "other.example.com", pathPrefixes: ["/v1/"] },
            ],
            crossOriginRedirectPolicy: "strip_auth",
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("redirect_not_allowed");
    expect(seenUrls).toEqual(["https://api.example.com/v1/submit"]);

    // Layered route policy: layer 1 permits `/v1/`, layer 2 restricts to `/v1/public/`.
    // A redirect to `/v1/admin/secret` matches layer 1 but violates layer 2 and MUST NOT
    // reach the upstream server!
    seenUrls.length = 0;
    expect(
      await asyncCode(
        redirectExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://api.example.com/v1/public/escape" },
          fields: ONE,
          redactEchoes: true,
          policy: {
            routeLayers: [
              [{ host: "api.example.com", pathPrefixes: ["/v1/"], methods: ["GET"] }],
              [{ host: "api.example.com", pathPrefixes: ["/v1/public/"], methods: ["GET"] }],
            ],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("route_not_allowed");
    expect(seenUrls).toEqual(["https://api.example.com/v1/public/escape"]);

    const sameOriginRes = await redirectExecutor.execute({
      accountId: "a",
      http: { method: "GET", url: "https://api.example.com/v1/hop-same" },
      fields: ONE,
      redactEchoes: true,
      policy: {
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"], methods: ["GET"] }],
        strictAddressBlocking: true,
      },
    });
    expect(sameOriginRes.status).toBe(200);
    expect(JSON.parse(sameOriginRes.body)).toEqual({ done: true });

    expect(
      await asyncCode(
        redirectExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://api.example.com/v1/hop-rebind" },
          fields: ONE,
          redactEchoes: true,
          policy: {
            allowedHosts: ["api.example.com", "rebind.example.com"],
            routes: [
              { host: "api.example.com", pathPrefixes: ["/v1/"] },
              { host: "rebind.example.com", pathPrefixes: ["/v1/"] },
            ],
            crossOriginRedirectPolicy: "strip_auth",
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("blocked_address");
  });

  it("scopes new vault.fetch refusals to policy-bearing calls while keeping policy-less execute and executeStream identical to main", async () => {
    // Legacy non-strict address check keeps main's exact range list.
    for (const ip of ["192.0.0.1", "198.18.0.1", "224.0.0.1", "240.0.0.1", "ff02::1"]) {
      expect(isBlockedAddress(ip)).toBe(false);
    }

    const okDispatch = async () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyStream: streamOf('{"ok":true}'),
      truncated: false,
    });

    // 1. Userinfo in URL: allowed on policy-less calls, rejected when policy is supplied.
    const userinfoExecutor = new HttpProxyExecutor({
      lookup: async () => ({ address: "93.184.216.34", family: 4 }),
      dispatch: okDispatch,
    });
    const legacyUserinfo = await userinfoExecutor.execute({
      accountId: "a",
      http: { method: "GET", url: "https://user:pass@api.example.com/v1/ping" },
      fields: ONE,
    });
    expect(legacyUserinfo.status).toBe(200);
    const legacyStreamUserinfo = await userinfoExecutor.executeStream({
      accountId: "a",
      http: { method: "GET", url: "https://user:pass@api.example.com/v1/ping" },
      fields: ONE,
    });
    expect(legacyStreamUserinfo.status).toBe(200);
    legacyStreamUserinfo.body.destroy();
    expect(
      await asyncCode(
        userinfoExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://user:pass@api.example.com/v1/ping" },
          fields: ONE,
          policy: { strictAddressBlocking: true },
        }),
      ),
    ).toBe("invalid_url");

    // 2. Hostnames like localhost / *.local / *.internal / metadata when DNS resolves publicly:
    //    allowed on policy-less calls (which rely on resolved IP), blocked on policy-bearing calls.
    for (const host of ["localhost", "svc.local", "svc.internal", "metadata"]) {
      const legacyHostRes = await userinfoExecutor.execute({
        accountId: "a",
        http: { method: "GET", url: `https://${host}/v1/ping` },
        fields: ONE,
      });
      expect(legacyHostRes.status).toBe(200);
      expect(
        await asyncCode(
          userinfoExecutor.execute({
            accountId: "a",
            http: { method: "GET", url: `https://${host}/v1/ping` },
            fields: ONE,
            policy: { strictAddressBlocking: true },
          }),
        ),
      ).toBe("blocked_address");
    }

    // 3. Multi-record DNS where the selected single IP is public but another answer is private:
    //    policy-less uses the selected IP; policy-bearing inspects all addresses and fails closed.
    const mixedDnsExecutor = new HttpProxyExecutor({
      lookup: async () => ({ address: "93.184.216.34", family: 4 }),
      lookupAll: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      dispatch: okDispatch,
    });
    expect(
      (
        await mixedDnsExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://mixed.example.com/v1/ping" },
          fields: ONE,
        })
      ).status,
    ).toBe(200);
    expect(
      await asyncCode(
        mixedDnsExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://mixed.example.com/v1/ping" },
          fields: ONE,
          policy: {
            routes: [{ host: "mixed.example.com", pathPrefixes: ["/v1/"] }],
            strictAddressBlocking: true,
          },
        }),
      ),
    ).toBe("blocked_address");

    // 4. Added strict IP ranges (192.0.0.0/24, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4, ff00::/8):
    //    allowed on policy-less calls, blocked when policy sets strictAddressBlocking.
    for (const ip of ["192.0.0.1", "198.18.0.1", "224.0.0.1", "240.0.0.1", "ff02::1"]) {
      const family = ip.includes(":") ? 6 : 4;
      const rangeExecutor = new HttpProxyExecutor({
        lookup: async () => ({ address: ip, family }),
        lookupAll: async () => [{ address: ip, family }],
        dispatch: okDispatch,
      });
      expect(
        (
          await rangeExecutor.execute({
            accountId: "a",
            http: { method: "GET", url: "https://range.example.com/v1/ping" },
            fields: ONE,
          })
        ).status,
      ).toBe(200);
      expect(
        await asyncCode(
          rangeExecutor.execute({
            accountId: "a",
            http: { method: "GET", url: "https://range.example.com/v1/ping" },
            fields: ONE,
            policy: {
              routes: [{ host: "range.example.com", pathPrefixes: ["/v1/"] }],
              strictAddressBlocking: true,
            },
          }),
        ),
      ).toBe("blocked_address");
    }

    // 5. 3xx response without content-type on policy-less calls keeps main's unsupported_response_type refusal.
    const redirect302NoTypeExecutor = new HttpProxyExecutor({
      lookup: async () => ({ address: "93.184.216.34", family: 4 }),
      dispatch: async () => ({
        status: 302,
        headers: { location: "https://api.example.com/next" },
        bodyStream: streamOf(""),
        truncated: false,
      }),
    });
    expect(
      await asyncCode(
        redirect302NoTypeExecutor.execute({
          accountId: "a",
          http: { method: "GET", url: "https://api.example.com/start" },
          fields: ONE,
        }),
      ),
    ).toBe("unsupported_response_type");
  });

  it("enforces the canonical @trusty-squire/skill-schema hostname, IPv4/IPv6/NAT64, and PSL wildcard matrix under strict policy", async () => {
    const okDispatch = async (): Promise<DispatchResult> => ({
      status: 200,
      headers: { "content-type": "application/json" },
      bodyStream: streamOf('{"ok":true}'),
      truncated: false,
    });

    const cases: Array<{
      label: string;
      url: string;
      resolved: { address: string; family: 4 | 6 };
      allowedHosts?: string[];
      routes: Array<{ host: string; pathPrefixes: string[] }>;
      expectError?: string;
    }> = [
      {
        label: "public IPv4 permitted",
        url: "https://api.example.com/v1/ok",
        resolved: { address: "93.184.216.34", family: 4 },
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
      },
      {
        label: "public IPv6 permitted",
        url: "https://api.example.com/v1/ok",
        resolved: { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
      },
      {
        label: "NAT64 well-known prefix blocked",
        url: "https://api.example.com/v1/ok",
        resolved: { address: "64:ff9b::93.184.216.34", family: 6 },
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
        expectError: "blocked_address",
      },
      {
        label: "expanded IPv6 loopback blocked",
        url: "https://api.example.com/v1/ok",
        resolved: { address: "0:0:0:0:0:0:0:1", family: 6 },
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
        expectError: "blocked_address",
      },
      {
        label: "CGNAT 100.64.0.1 blocked",
        url: "https://api.example.com/v1/ok",
        resolved: { address: "100.64.0.1", family: 4 },
        routes: [{ host: "api.example.com", pathPrefixes: ["/v1/"] }],
        expectError: "blocked_address",
      },
      {
        label: "PSL private suffix *.github.io rejected",
        url: "https://evil.github.io/v1/ok",
        resolved: { address: "93.184.216.34", family: 4 },
        allowedHosts: ["*.github.io"],
        routes: [{ host: "*.github.io", pathPrefixes: ["/v1/"] }],
        expectError: "host_not_allowed",
      },
      {
        label: "PSL multi-label public suffix *.co.uk rejected",
        url: "https://evil.co.uk/v1/ok",
        resolved: { address: "93.184.216.34", family: 4 },
        allowedHosts: ["*.co.uk"],
        routes: [{ host: "*.co.uk", pathPrefixes: ["/v1/"] }],
        expectError: "host_not_allowed",
      },
      {
        label: "registrable wildcard *.service.co.uk permitted",
        url: "https://api.service.co.uk/v1/ok",
        resolved: { address: "93.184.216.34", family: 4 },
        allowedHosts: ["*.service.co.uk"],
        routes: [{ host: "*.service.co.uk", pathPrefixes: ["/v1/"] }],
      },
      {
        label: "blocked .internal hostname rejected before DNS",
        url: "https://svc.internal/v1/ok",
        resolved: { address: "93.184.216.34", family: 4 },
        routes: [{ host: "svc.internal", pathPrefixes: ["/v1/"] }],
        expectError: "blocked_address",
      },
    ];

    for (const tc of cases) {
      const executor = new HttpProxyExecutor({
        lookup: async () => tc.resolved,
        lookupAll: async () => [tc.resolved],
        dispatch: okDispatch,
      });
      const call = executor.execute({
        accountId: "a",
        http: { method: "GET", url: tc.url },
        fields: ONE,
        policy: {
          strictAddressBlocking: true,
          ...(tc.allowedHosts !== undefined ? { allowedHosts: tc.allowedHosts } : {}),
          routes: tc.routes,
        },
      });
      if (tc.expectError === undefined) {
        expect((await call).status, tc.label).toBe(200);
      } else {
        expect(await asyncCode(call), tc.label).toBe(tc.expectError);
      }
    }
  });
});
