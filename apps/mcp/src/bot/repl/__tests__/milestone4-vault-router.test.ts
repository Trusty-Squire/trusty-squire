import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiCallError, type ApiClient } from "../../../api-client.js";
import { BrokerAuthority } from "../../broker/authority.js";
import { CeremonyGate, REDACTED_SECRET_MARKER } from "../../broker/ceremony-gate.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageInfo,
  type ReplDriverBackend,
} from "../../driver/types.js";
import {
  LocalVaultFetchPolicy,
  UnlockCoordinator,
  VAULT_FETCH_ROUTES_ENV,
  VaultProviderRouter,
  createBitwardenVaultProvider,
  createOnePasswordVaultProvider,
  createSquireVaultProvider,
  defaultPinnedHttpsExecutor,
  loadBrokerVaultFetchPolicyConfig,
  type CommandRunner,
  type DnsLookupFn,
  type VaultFetchHttpExecutor,
  type VaultProvider,
} from "../../vault/index.js";
import { ReplBrokerBridge } from "../broker-bridge.js";
import { ReplWorkerHost } from "../worker-host.js";

function makeSyntheticDriver(origin: string): {
  driver: ReplDriverBackend;
  typed: Array<{ selector: string; text: string; sealed: boolean }>;
  clicked: string[];
} {
  const pageInfo: OpaquePageInfo = {
    handle: {
      contextId: asOpaqueContextId("ctx_m4"),
      pageId: asOpaquePageId("page_m4"),
      docGen: asDocumentGeneration(1),
    },
    url: `${origin}/login`,
    origin,
  };
  const typed: Array<{ selector: string; text: string; sealed: boolean }> = [];
  const clicked: string[] = [];

  const driver: ReplDriverBackend = {
    listPages: async () => [pageInfo],
    currentPage: async () => pageInfo,
    newPage: async () => pageInfo,
    closePage: async () => undefined,
    navigate: async () => undefined,
    click: async (target) => {
      clicked.push(target.kind === "selector" ? target.selector : target.kind);
    },
    type: async (target, text, sealed) => {
      typed.push({
        selector: target.kind === "selector" ? target.selector : target.kind,
        text,
        sealed: sealed === true,
      });
    },
    select: async () => "",
    press: async () => undefined,
    scroll: async () => undefined,
    screenshot: async () => "",
    observe: async () =>
      ({
        url: pageInfo.url,
        title: "Login",
        root: null,
        nodeElements: [],
        moreAbove: false,
        moreBelow: false,
      }) as unknown as Awaited<ReturnType<ReplDriverBackend["observe"]>>,
    listFrames: async () => [],
    resolveFrameInfo: async () => null,
    evaluate: async () => null,
    evaluateInFrame: async () => null,
  };

  return { driver, typed, clicked };
}

function createSelfSignedCert(): { key: Buffer; cert: Buffer; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "squire-m4-tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=api.allowed.example",
    ],
    { stdio: "ignore" },
  );
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe("Milestone 4 — Pluggable VaultProvider Router, Coalesced Unlocks & Unified SSRF Policy", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("coalesces 3 concurrent 1Password unlocks, honors per-caller AbortSignal cancellation, and re-prompts after TTL expiry", async () => {
    let fakeNow = 1_000_000;
    const unlockCoordinator = new UnlockCoordinator({
      defaultTtlMs: 10_000,
      now: () => fakeNow,
    });

    let signinCalls = 0;
    let resolveSignin!: () => void;
    let signinGate = new Promise<void>((resolve) => {
      resolveSignin = resolve;
    });
    const observedSignals: AbortSignal[] = [];

    const runner: CommandRunner = async (_cmd, opts) => {
      if (opts.args[0] === "whoami") {
        return { exitCode: 1, stdout: "", stderr: "[ERROR] account is not signed in" };
      }
      if (opts.args[0] === "signin") {
        signinCalls += 1;
        if (opts.signal !== undefined) observedSignals.push(opts.signal);
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          opts.signal?.addEventListener("abort", onAbort, { once: true });
          void signinGate.then(() => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        if (opts.signal?.aborted) {
          return { exitCode: -1, stdout: "", stderr: "aborted", aborted: true };
        }
        return { exitCode: 0, stdout: "op_session_secret_token_999\n", stderr: "" };
      }
      if (opts.args[0] === "item" && opts.args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "item_gh",
              title: "GitHub",
              category: "LOGIN",
              vault: { id: "v1", name: "Work" },
              additional_information: "octocat",
              urls: [{ href: "https://github.com/login", primary: true }],
            },
          ]),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected command" };
    };

    const gate = new CeremonyGate();
    const op = createOnePasswordVaultProvider({
      runner,
      unlockCoordinator,
      ceremonyGate: gate,
      unlockTtlMs: 10_000,
    });

    // 1. Fire 3 concurrent calls to a locked 1Password vault -> only ONE signin prompt runs!
    const acCancel = new AbortController();
    const p1 = op.list({ account: "work" });
    const p2 = op.list({ account: "work", signal: acCancel.signal });
    const p3 = op.list({ account: "work" });

    // Wait a tick so all 3 join the single in-flight unlock.
    await new Promise((r) => setTimeout(r, 15));
    expect(signinCalls).toBe(1);

    // 2. Cancel caller #2 while #1 and #3 are still waiting -> #2 aborts immediately,
    //    underlying unlock prompt stays alive for #1 and #3!
    acCancel.abort();
    await expect(p2).rejects.toMatchObject({ code: "vault_unlock_cancelled" });
    expect(observedSignals[0]?.aborted).toBe(false);

    // Release unlock prompt -> #1 and #3 both succeed from the single coalesced unlock.
    resolveSignin();
    const [list1, list3] = await Promise.all([p1, p3]);
    expect(list1).toHaveLength(1);
    expect(list1[0]).toMatchObject({
      id: "op://Work/item_gh",
      provider: "1password",
      service: "GitHub",
      usernameHint: "octocat",
    });
    expect(list3).toHaveLength(1);
    expect(signinCalls).toBe(1);
    // Session token was registered in CeremonyGate so it can never leak into outputs!
    expect(gate.scrubValue("leaked op_session_secret_token_999")).toBe(
      `leaked ${REDACTED_SECRET_MARKER}`,
    );

    // 3. Call again before TTL expires -> uses cached unlock (no new prompt).
    fakeNow += 5_000;
    await op.list({ account: "work" });
    expect(signinCalls).toBe(1);

    // 4. Advance clock past TTL -> next call re-prompts unlock!
    fakeNow += 6_000;
    signinGate = new Promise<void>((resolve) => {
      resolveSignin = resolve;
    });
    const acAll = new AbortController();
    const pExpired = op.list({ account: "work", signal: acAll.signal });
    await new Promise((r) => setTimeout(r, 15));
    expect(signinCalls).toBe(2);

    // 5. When the ONLY (last) waiter cancels, the underlying unlock AbortSignal IS aborted!
    acAll.abort();
    await expect(pExpired).rejects.toMatchObject({ code: "vault_unlock_cancelled" });
    expect(observedSignals[1]?.aborted).toBe(true);

    // 6. Fresh retry after cancellation starts a clean unlock and succeeds.
    signinGate = Promise.resolve();
    const afterRetry = await op.list({ account: "work" });
    expect(afterRetry).toHaveLength(1);
    expect(signinCalls).toBe(3);
  });

  it("returns typed refusals on unlock denial, locked state, or missing CLI and NEVER silently falls back across providers or accounts", async () => {
    const squireListSpy = vi.fn(async () => [
      { id: "vault://acct/gh", provider: "squire" as const, service: "GitHub", kind: "login" as const, origins: ["https://github.com"] },
    ]);
    const squireLoginSpy = vi.fn(async () => ({ username: "squire-user", password: "squire-password" }));
    const squireFetchSpy = vi.fn(async () => ({ status: 200, body: "squire-body" }));

    const squireStub: VaultProvider = {
      id: "squire",
      list: squireListSpy,
      resolveLoginSecret: squireLoginSpy,
      fetch: squireFetchSpy,
    };

    const accountsAttempted: string[] = [];
    let mode: "denied" | "locked" | "unavailable" = "denied";
    const opRunner: CommandRunner = async (_cmd, opts) => {
      const acctIdx = opts.args.indexOf("--account");
      if (acctIdx !== -1 && opts.args[acctIdx + 1]) {
        accountsAttempted.push(opts.args[acctIdx + 1]!);
      }
      if (mode === "unavailable") {
        return { exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true };
      }
      if (mode === "denied") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "[ERROR] Touch ID authorization denied: user canceled biometric prompt",
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "[ERROR] account is not signed in; vault is locked",
      };
    };

    const coordinator = new UnlockCoordinator();
    const router = new VaultProviderRouter({
      providers: {
        squire: squireStub,
        "1password": createOnePasswordVaultProvider({
          runner: opRunner,
          unlockCoordinator: coordinator,
        }),
      },
      defaultProvider: "squire",
      unlockCoordinator: coordinator,
    });

    // Denial on 1Password -> vault_unlock_denied, ZERO calls to squire or any other account!
    mode = "denied";
    await expect(
      router.resolveLoginSecret("op://Work/GitHub", "https://github.com", { account: "personal" }),
    ).rejects.toMatchObject({ code: "vault_unlock_denied" });
    await expect(
      router.fetch({
        credentialId: "op://Work/Stripe",
        url: "https://api.stripe.com/v1/charges",
        account: "personal",
      }),
    ).rejects.toMatchObject({ code: "vault_unlock_denied" });
    expect(squireListSpy).not.toHaveBeenCalled();
    expect(squireLoginSpy).not.toHaveBeenCalled();
    expect(squireFetchSpy).not.toHaveBeenCalled();
    expect(accountsAttempted.every((a) => a === "personal")).toBe(true);

    // Locked 1Password -> vault_locked, ZERO fallback to squire!
    mode = "locked";
    await expect(router.list({ provider: "1password", account: "work" })).rejects.toMatchObject({
      code: "vault_locked",
    });
    expect(squireListSpy).not.toHaveBeenCalled();

    // Missing `op` binary -> provider_unavailable, ZERO fallback to squire!
    mode = "unavailable";
    await expect(router.list({ provider: "1password" })).rejects.toMatchObject({
      code: "provider_unavailable",
    });
    expect(squireListSpy).not.toHaveBeenCalled();
  });

  it("rejects mismatched provider/scheme and unknown/unsupported providers (including keychain) before invoking any adapter", async () => {
    const squireSpy = vi.fn(async () => null);
    const opSpy = vi.fn(async () => null);
    const bwSpy = vi.fn(async () => null);

    const makeSpyProvider = (
      id: "squire" | "1password" | "bitwarden",
      spy: ReturnType<typeof vi.fn>,
    ): VaultProvider => ({
      id,
      list: async () => {
        spy();
        return [];
      },
      resolveLoginSecret: async () => {
        spy();
        return null;
      },
      fetch: async () => {
        spy();
        return { status: 200, body: "" };
      },
    });

    const router = new VaultProviderRouter({
      providers: {
        squire: makeSpyProvider("squire", squireSpy),
        "1password": makeSpyProvider("1password", opSpy),
        bitwarden: makeSpyProvider("bitwarden", bwSpy),
      },
    });

    const authority = new BrokerAuthority();
    const { driver } = makeSyntheticDriver("https://github.com");
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId: "sess_mismatch",
      principal: { clientId: "c_m4", agentId: "a_m4" },
      driver,
      vault: router,
    });
    cleanups.push(() => {
      bridge.close();
    });

    // Scheme vs explicit provider mismatches
    const mismatchLogin = await bridge.dispatch("call_mm_1", "vault.login", {
      contextId: "ctx_m4",
      pageId: "page_m4",
      docGen: 1,
      credentialId: "op://Work/GitHub",
      provider: "squire",
      topOrigin: "https://github.com",
      fields: { passwordTarget: { kind: "selector", selector: "#pw" } },
    });
    expect(mismatchLogin.ok).toBe(false);
    expect(mismatchLogin.error?.code).toBe("provider_mismatch");

    const mismatchFetch = await bridge.dispatch("call_mm_2", "vault.fetch", {
      credentialId: "bw://item_1",
      provider: "1password",
      url: "https://api.github.com/user",
    });
    expect(mismatchFetch.ok).toBe(false);
    expect(mismatchFetch.error?.code).toBe("provider_mismatch");

    // Unknown / unsupported provider names (including removed OS-native `keychain`)
    for (const unsupported of ["lastpass", "keychain"]) {
      const unknownList = await bridge.dispatch(`call_unk_${unsupported}`, "vault.list", {
        provider: unsupported,
      });
      expect(unknownList.ok).toBe(false);
      expect(unknownList.error?.code).toBe("invalid_provider");
    }

    // Unknown / unsupported reference schemes (including `keychain://`)
    for (const badRef of ["lastpass://Work/Item", "keychain://api.example.com/alice"]) {
      const unknownScheme = await bridge.dispatch(`call_scheme_${badRef}`, "vault.fetch", {
        credentialId: badRef,
        url: "https://api.github.com/user",
      });
      expect(unknownScheme.ok).toBe(false);
      expect(unknownScheme.error?.code).toBe("invalid_provider");
    }

    // None of the adapters were invoked!
    expect(squireSpy).not.toHaveBeenCalled();
    expect(opSpy).not.toHaveBeenCalled();
    expect(bwSpy).not.toHaveBeenCalled();
  });

  it("enforces unified DNS resolved-IP SSRF, route/method allowlist, and redirect policies across both local 1Password and cloud Squire fetches", async () => {
    const dnsMap: Record<string, Array<{ address: string; family: 4 | 6 }>> = {
      "api.allowed.example": [{ address: "93.184.216.34", family: 4 }],
      "cdn.approved.example": [{ address: "93.184.216.35", family: 4 }],
      "rebind-loopback.allowed.example": [{ address: "127.0.0.1", family: 4 }],
      "rebind-metadata.allowed.example": [{ address: "169.254.169.254", family: 4 }],
      "rebind-private.allowed.example": [{ address: "10.0.0.1", family: 4 }],
      "rebind-v6-loopback.allowed.example": [{ address: "::1", family: 6 }],
      "rebind-v6-mapped.allowed.example": [{ address: "::ffff:127.0.0.1", family: 6 }],
      "rebind-v6-linklocal.allowed.example": [{ address: "fe80::1", family: 6 }],
      "evil.attacker.example": [{ address: "93.184.216.99", family: 4 }],
    };
    const dnsLookup: DnsLookupFn = async (host) => dnsMap[host] ?? [];

    // Spin up a real local HTTP server to verify http:// refusal and a real local HTTPS server
    // to exercise real TLS responses, redirects, and header inspection.
    const plainHttpServer = http.createServer((_req, res) => {
      res.writeHead(200).end("plain-http-should-never-be-called");
    });
    await new Promise<void>((r) => plainHttpServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => plainHttpServer.close(() => r())));
    const plainHttpPort = (plainHttpServer.address() as AddressInfo).port;

    const tlsCert = createSelfSignedCert();
    cleanups.push(tlsCert.cleanup);
    const observedHttpsRequests: Array<{ path: string; method: string; headers: http.IncomingHttpHeaders }> = [];
    const httpsServer = https.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (req, res) => {
      observedHttpsRequests.push({
        path: req.url ?? "/",
        method: req.method ?? "GET",
        headers: { ...req.headers },
      });
      if (req.url === "/v1/redirect-same-origin") {
        res.writeHead(302, { location: "/v1/final" });
        res.end();
        return;
      }
      if (req.url === "/v1/redirect-disallowed-route") {
        res.writeHead(302, { location: "/admin/secrets" });
        res.end();
        return;
      }
      if (req.url === "/v1/redirect-cross-origin") {
        res.writeHead(302, { location: "https://cdn.approved.example/v1/handoff" });
        res.end();
        return;
      }
      if (req.url === "/v1/redirect-rebind") {
        res.writeHead(302, { location: "https://rebind-metadata.allowed.example/v1/meta" });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "x-echoed-auth": String(req.headers.authorization ?? ""),
      });
      res.end(
        JSON.stringify({
          path: req.url,
          receivedAuth: req.headers.authorization ?? null,
        }),
      );
    });
    await new Promise<void>((r) => httpsServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => httpsServer.close(() => r())));
    const httpsPort = (httpsServer.address() as AddressInfo).port;

    // Test executor connects to our real local HTTPS server while preserving host/path/headers.
    const realLocalHttpsExecutor: VaultFetchHttpExecutor = async (request) =>
      await new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: "127.0.0.1",
            port: httpsPort,
            path: `${request.url.pathname}${request.url.search}`,
            method: request.method,
            headers: { ...request.headers, host: request.url.host },
            rejectUnauthorized: false,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => {
              const hdrs: Record<string, string> = {};
              for (const [k, v] of Object.entries(res.headers)) {
                if (v !== undefined) hdrs[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;
              }
              resolve({
                status: res.statusCode ?? 0,
                headers: hdrs,
                body: Buffer.concat(chunks).toString("utf8"),
                truncated: false,
              });
            });
          },
        );
        req.on("error", reject);
        if (request.body !== undefined) req.write(request.body);
        req.end();
      });

    const executorSpy = vi.fn(realLocalHttpsExecutor);
    const gate = new CeremonyGate();
    const policy = new LocalVaultFetchPolicy({
      dnsLookup,
      httpExecutor: executorSpy,
      ceremonyGate: gate,
      defaultPolicy: {
        routes: [
          { host: "*.allowed.example", pathPrefixes: ["/v1/"], methods: ["GET", "POST"] },
          { host: "cdn.approved.example", pathPrefixes: ["/v1/"], methods: ["GET"] },
        ],
      },
    });

    const SYNTHETIC_TOKEN = "op_api_token_super_secret_4242";
    const opRunner: CommandRunner = async (_cmd, opts) => {
      if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
      if (opts.args[0] === "item" && opts.args[1] === "get") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "item_api",
            title: "Allowed API",
            category: "API_CREDENTIAL",
            vault: { id: "v1", name: "Work" },
            urls: [{ href: "https://api.allowed.example" }],
            fields: [
              { id: "credential", label: "credential", type: "CONCEALED", value: SYNTHETIC_TOKEN },
              { id: "allowed_hosts", label: "allowed_hosts", type: "STRING", value: "*.allowed.example,cdn.approved.example" },
            ],
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const opProvider = createOnePasswordVaultProvider({
      runner: opRunner,
      fetchPolicy: policy,
      ceremonyGate: gate,
    });

    const cloudUseSpy = vi.fn(async () => ({
      response: { status: 200, headers: {}, body: "cloud-ok", truncated: false },
    }));
    const mockApi = {
      listCredentials: async () => ({
        credentials: [
          {
            id: "cred_cloud",
            reference: "vault://acct/cred_cloud",
            service: "Allowed API",
            label: "default",
            type: "api_key",
            auth_strategy: "api_key",
            login_hosts: [],
            signin_url: null,
            allowed_hosts: ["*.allowed.example"],
            field_names: ["value"],
          },
        ],
      }),
      useCredential: cloudUseSpy,
    } as unknown as ApiClient;

    const squireProvider = createSquireVaultProvider(() => mockApi, {
      fetchPolicy: policy,
      ceremonyGate: gate,
    });

    // 1. Plain HTTP refused on local server
    await expect(
      opProvider.fetch!({
        credentialId: "op://Work/item_api",
        url: `http://127.0.0.1:${plainHttpPort}/v1/test`,
      }),
    ).rejects.toMatchObject({ code: "not_https" });

    // 2. DNS rebinding to private/loopback/metadata IPv4 & IPv6 refused BEFORE executor runs
    //    for BOTH local 1Password AND cloud Squire!
    const rebindHosts = [
      "rebind-loopback.allowed.example",
      "rebind-metadata.allowed.example",
      "rebind-private.allowed.example",
      "rebind-v6-loopback.allowed.example",
      "rebind-v6-mapped.allowed.example",
      "rebind-v6-linklocal.allowed.example",
    ];
    for (const host of rebindHosts) {
      await expect(
        opProvider.fetch!({
          credentialId: "op://Work/item_api",
          url: `https://${host}/v1/items`,
        }),
      ).rejects.toMatchObject({ code: "blocked_address" });

      await expect(
        squireProvider.fetch!({
          credentialId: "vault://acct/cred_cloud",
          url: `https://${host}/v1/items`,
        }),
      ).rejects.toMatchObject({ code: "blocked_address" });
    }
    expect(executorSpy).not.toHaveBeenCalled();
    expect(cloudUseSpy).not.toHaveBeenCalled();

    // 3. Disallowed route & disallowed method refused identically on BOTH providers!
    for (const provider of [opProvider, squireProvider]) {
      const credId = provider.id === "1password" ? "op://Work/item_api" : "vault://acct/cred_cloud";
      await expect(
        provider.fetch!({
          credentialId: credId,
          url: "https://api.allowed.example/admin/delete-all",
          method: "GET",
        }),
      ).rejects.toMatchObject({ code: "route_not_allowed" });

      await expect(
        provider.fetch!({
          credentialId: credId,
          url: "https://api.allowed.example/v1/../admin/escape",
          method: "GET",
        }),
      ).rejects.toMatchObject({ code: "route_not_allowed" });

      await expect(
        provider.fetch!({
          credentialId: credId,
          url: "https://api.allowed.example/v1/items",
          method: "DELETE",
        }),
      ).rejects.toMatchObject({ code: "method_not_allowed" });
    }
    expect(executorSpy).not.toHaveBeenCalled();
    expect(cloudUseSpy).not.toHaveBeenCalled();

    // 4. Same-origin redirect to allowed route succeeds AND scrubs echoed secret from headers & body!
    const sameOriginRes = await opProvider.fetch!({
      credentialId: "op://Work/item_api",
      url: "https://api.allowed.example/v1/redirect-same-origin",
      headers: { Authorization: "Bearer ${SECRET}" },
    });
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginRes.headers?.["x-echoed-auth"]).toBe(`Bearer ${REDACTED_SECRET_MARKER}`);
    expect(sameOriginRes.body).not.toContain(SYNTHETIC_TOKEN);
    expect(JSON.parse(sameOriginRes.body)).toEqual({
      path: "/v1/final",
      receivedAuth: `Bearer ${REDACTED_SECRET_MARKER}`,
    });

    // 5. Same-origin redirect to disallowed route -> refused with route_not_allowed!
    await expect(
      opProvider.fetch!({
        credentialId: "op://Work/item_api",
        url: "https://api.allowed.example/v1/redirect-disallowed-route",
      }),
    ).rejects.toMatchObject({ code: "route_not_allowed" });

    // 6. Redirect to DNS-rebound metadata IP:
    //    - under default crossOriginRedirectPolicy="refuse", rejected immediately with `redirect_not_allowed`
    //    - under crossOriginRedirectPolicy="strip_auth", rejected on hop DNS revalidation with `blocked_address`
    await expect(
      opProvider.fetch!({
        credentialId: "op://Work/item_api",
        url: "https://api.allowed.example/v1/redirect-rebind",
      }),
    ).rejects.toMatchObject({ code: "redirect_not_allowed" });

    // 6b. Same-origin DNS rebinding between hop 1 and hop 2 -> rejected with `blocked_address`!
    let rebindAttempt = 0;
    const dynamicRebindPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => {
        rebindAttempt += 1;
        return rebindAttempt === 1
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "169.254.169.254", family: 4 }];
      },
      httpExecutor: realLocalHttpsExecutor,
      ceremonyGate: gate,
      defaultPolicy: {
        routes: [{ host: "api.allowed.example", pathPrefixes: ["/v1/"], methods: ["GET"] }],
      },
    });
    await expect(
      dynamicRebindPolicy.executeFetch({
        url: "https://api.allowed.example/v1/redirect-same-origin",
        secrets: { value: SYNTHETIC_TOKEN },
      }),
    ).rejects.toMatchObject({ code: "blocked_address" });

    // 7. Cross-origin redirect refused by default (`redirect_not_allowed`)!
    observedHttpsRequests.length = 0;
    await expect(
      opProvider.fetch!({
        credentialId: "op://Work/item_api",
        url: "https://api.allowed.example/v1/redirect-cross-origin",
        headers: { Authorization: "Bearer ${SECRET}", "X-Custom-Secret": "${SECRET}" },
      }),
    ).rejects.toMatchObject({ code: "redirect_not_allowed" });
    // Only the initial hop ran; secondary origin was never contacted!
    expect(observedHttpsRequests).toHaveLength(1);

    // 8. Cross-origin redirect under `"strip_auth"` follows to approved secondary origin
    //    WITHOUT forwarding Authorization or any injected secret header, AND still blocks
    //    redirects whose target host resolves to a private/metadata IP!
    const stripPolicy = new LocalVaultFetchPolicy({
      dnsLookup,
      httpExecutor: realLocalHttpsExecutor,
      ceremonyGate: gate,
      defaultPolicy: {
        crossOriginRedirectPolicy: "strip_auth",
        routes: [
          { host: "*.allowed.example", pathPrefixes: ["/v1/"], methods: ["GET"] },
          { host: "cdn.approved.example", pathPrefixes: ["/v1/"], methods: ["GET"] },
        ],
      },
    });
    await expect(
      stripPolicy.executeFetch({
        url: "https://api.allowed.example/v1/redirect-rebind",
        secrets: { value: SYNTHETIC_TOKEN },
      }),
    ).rejects.toMatchObject({ code: "blocked_address" });

    observedHttpsRequests.length = 0;
    const strippedRes = await stripPolicy.executeFetch({
      url: "https://api.allowed.example/v1/redirect-cross-origin",
      headers: {
        Authorization: "Bearer ${SECRET}",
        "X-Injected-Key": "${SECRET}",
        "X-Safe-Header": "keep-me",
      },
      secrets: { value: SYNTHETIC_TOKEN },
    });
    expect(strippedRes.status).toBe(200);
    expect(observedHttpsRequests).toHaveLength(2);
    // Hop 1 had injected headers; Hop 2 (cross-origin) had BOTH stripped while keeping non-secret header!
    expect(observedHttpsRequests[0]!.headers.authorization).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
    expect(observedHttpsRequests[0]!.headers["x-injected-key"]).toBe(SYNTHETIC_TOKEN);
    expect(observedHttpsRequests[1]!.headers.authorization).toBeUndefined();
    expect(observedHttpsRequests[1]!.headers["x-injected-key"]).toBeUndefined();
    expect(observedHttpsRequests[1]!.headers["x-safe-header"]).toBe("keep-me");
  });

  it.each([
    ["1password", "op://Work/GitHub"],
    ["bitwarden", "bw://GitHub"],
  ] as const)("refuses %s before invoking even an injected adapter by default", async (provider, ref) => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: "[]", stderr: "" }));
    const config = {
      registryBaseUrl: "https://registry.invalid",
      vaultProviders: {
        "1password": createOnePasswordVaultProvider({ runner }),
        bitwarden: createBitwardenVaultProvider({ runner }),
      },
    };
    const broker = new OperatorBroker(config);
    cleanups.push(() => broker.shutdown());
    const principal = { clientId: "client_disabled", agentId: "agent_disabled" };
    for (const request of [
      { method: "vault.list", params: { provider } },
      { method: "vault.reveal", params: { ref, field: "password", reason: "test" } },
    ]) {
      const response = await broker.rpc(principal, { rpcVersion: 1, ...request }, request.method);
      expect(response.error?.code).toBe("provider_unavailable");
    }
    const enabledBroker = new OperatorBroker({ ...config, enableThirdPartyVaults: true });
    cleanups.push(() => enabledBroker.shutdown());
    for (const [target, expected] of [
      [broker, "provider_unavailable"],
      [enabledBroker, "destination_override_rejected"],
    ] as const) {
      const sessionId = await target.openReplSession(principal, {
        driver: makeSyntheticDriver("https://github.com").driver,
        captureDestination: { kind: "vault", provider: "squire" },
      });
      const capture = await target.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId,
          method: "vault.capture",
          params: {
            provider,
            name: "pinned-capture",
            origin: "https://github.com",
            kind: "api_key",
            fields: { api_key: "test-only" },
          },
        },
        "pinned_capture",
      );
      expect(capture.error?.code).toBe(expected);
    }
    expect(runner).not.toHaveBeenCalled();
    await expect(broker.openReplSession(principal, {
      driver: makeSyntheticDriver("https://github.com").driver,
      captureDestination: { kind: "vault", provider },
    })).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(() => new OperatorBroker({ ...config, defaultVaultProvider: provider }))
      .toThrow(expect.objectContaining({ code: "provider_unavailable" }));
  });

  it("executes end-to-end 1Password login + local vault.fetch through isolated REPL worker + OperatorBroker with zero secret leakage in outputs, receipts, or errors", async () => {
    const OP_LOGIN_PASS = "op-login-secret-pw-884422";
    const OP_API_TOKEN = "op-api-token-secret-773311";

    const opRunner: CommandRunner = async (_cmd, opts) => {
      if (opts.args[0] === "whoami") {
        return { exitCode: 0, stdout: JSON.stringify({ email: "owner@example.com" }), stderr: "" };
      }
      if (opts.args[0] === "item" && opts.args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "gh_login",
              title: "GitHub Login",
              category: "LOGIN",
              vault: { id: "v1", name: "Engineering" },
              additional_information: "ada@example.com",
              urls: [{ href: "https://github.com/login", primary: true }],
            },
            {
              id: "gh_api",
              title: "GitHub API",
              category: "API_CREDENTIAL",
              vault: { id: "v1", name: "Engineering" },
              urls: [{ href: "https://api.github.com" }],
            },
          ]),
          stderr: "",
        };
      }
      if (opts.args[0] === "item" && opts.args[1] === "get") {
        const ddIdx = opts.args.indexOf("--");
        const item = ddIdx !== -1 ? opts.args[ddIdx + 1] : opts.args[2];
        if (item === "gh_login") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "gh_login",
              title: "GitHub Login",
              category: "LOGIN",
              vault: { id: "v1", name: "Engineering" },
              urls: [{ href: "https://github.com/login" }],
              fields: [
                { id: "username", label: "username", purpose: "USERNAME", type: "STRING", value: "ada@example.com" },
                { id: "password", label: "password", purpose: "PASSWORD", type: "CONCEALED", value: OP_LOGIN_PASS },
              ],
            }),
            stderr: "",
          };
        }
        if (item === "gh_api") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "gh_api",
              title: "GitHub API",
              category: "API_CREDENTIAL",
              vault: { id: "v1", name: "Engineering" },
              urls: [{ href: "https://api.github.com" }],
              fields: [
                { id: "credential", label: "credential", type: "CONCEALED", value: OP_API_TOKEN },
                { id: "allowed_routes", label: "allowed_routes", type: "STRING", value: "/user /error-echo" },
              ],
            }),
            stderr: "",
          };
        }
        if (item === "leaky_err") {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `unexpected op failure while touching ${OP_API_TOKEN} and ${OP_LOGIN_PASS}`,
          };
        }
      }
      return { exitCode: 1, stdout: "", stderr: "item not found" };
    };

    const injectedHeadersObserved: Array<Record<string, string>> = [];
    const mockHttpExecutor: VaultFetchHttpExecutor = async (req) => {
      injectedHeadersObserved.push({ ...req.headers });
      if (req.url.pathname === "/error-echo") {
        throw new Error(`upstream rejected token ${OP_API_TOKEN}`);
      }
      return {
        status: 200,
        headers: { "x-debug-echo": `Bearer ${OP_API_TOKEN}` },
        body: JSON.stringify({ ok: true, leaked: OP_API_TOKEN }),
        truncated: false,
      };
    };

    const gate = new CeremonyGate();
    const journalDir = mkdtempSync(join(tmpdir(), "squire-m4-wal-"));
    cleanups.push(() => rmSync(journalDir, { recursive: true, force: true }));
    const journal = new CeremonyJournal(join(journalDir, "wal.sqlite"));
    cleanups.push(() => journal.close());

    const fetchPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "140.82.121.6", family: 4 }],
      httpExecutor: mockHttpExecutor,
      ceremonyGate: gate,
    });

    const broker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      ceremonyGate: gate,
      ceremonyJournal: journal,
      vaultFetchPolicy: fetchPolicy,
      vaultProviders: {
        "1password": createOnePasswordVaultProvider({
          runner: opRunner,
          fetchPolicy,
          ceremonyGate: gate,
        }),
      },
    });
    cleanups.push(() => broker.shutdown());

    const { driver, typed, clicked } = makeSyntheticDriver("https://github.com");
    const principal = { clientId: "client_e2e_m4", agentId: "agent_e2e_m4" };
    const sessionId = await broker.openReplSession(principal, { driver });

    const host = new ReplWorkerHost({
      dispatchRpc: async (callId, method, params) => {
        const res = await broker.rpc(
          principal,
          { rpcVersion: 1, sessionId, method, params },
          callId,
        );
        return {
          ok: res.ok,
          ...(res.ok ? { result: res.result } : {}),
          ...(res.error !== undefined ? { error: res.error } : {}),
          receipt: res.receipt,
        };
      },
    });
    await host.ensureStarted();
    cleanups.push(() => host.close());

    const turn = await host.eval(`
      const opItems = await vault.list({ provider: "1password" });
      const loginRes = await vault.login({
        contextId: "ctx_m4",
        pageId: "page_m4",
        docGen: 1,
        credentialId: "op://Engineering/gh_login",
        topOrigin: "https://github.com",
        fields: {
          usernameTarget: { kind: "selector", selector: "#login_field" },
          passwordTarget: { kind: "selector", selector: "#password" },
          submitTarget: { kind: "selector", selector: "input[type=submit]" },
        },
      });
      const fetchRes = await vault.fetch({
        credentialId: "op://Engineering/gh_api",
        url: "https://api.github.com/user",
      });
      let errEcho = null;
      try {
        await vault.fetch({
          credentialId: "op://Engineering/gh_api",
          url: "https://api.github.com/error-echo",
        });
      } catch (e) {
        errEcho = { code: e.code, message: e.message };
      }
      let opErr = null;
      try {
        await vault.fetch({
          credentialId: "op://Engineering/leaky_err",
          url: "https://api.github.com/user",
        });
      } catch (e) {
        opErr = { code: e.code, message: e.message };
      }
      let grantErr = null;
      try {
        await vault.grant({
          contextId: "ctx_m4",
          pageId: "page_m4",
          docGen: 1,
          kind: "payment",
          provider: "1password",
          topOrigin: "https://github.com",
          recipientFrameOrigin: "https://github.com",
        });
      } catch (e) {
        grantErr = { code: e.code, message: e.message };
      }
      return { opItems, loginRes, fetchRes, errEcho, opErr, grantErr };
    `);

    expect(turn.ok, JSON.stringify(turn.error)).toBe(true);
    const serialized = JSON.stringify(turn);
    // ZERO plaintext secrets anywhere in worker output, return value, receipts, or error strings!
    expect(serialized).not.toContain(OP_LOGIN_PASS);
    expect(serialized).not.toContain(OP_API_TOKEN);

    const val = turn.value as {
      opItems: Array<{ id: string; provider: string }>;
      loginRes: { authenticated: boolean; fieldsFilled: number; submitted: boolean };
      fetchRes: { status: number; headers: Record<string, string>; body: string };
      errEcho: { code: string; message: string };
      opErr: { code: string; message: string };
      grantErr: { code: string; message: string };
    };
    expect(val.opItems.map((i) => ({ id: i.id, provider: i.provider }))).toEqual([
      { id: "op://Engineering/gh_login", provider: "1password" },
      { id: "op://Engineering/gh_api", provider: "1password" },
    ]);
    expect(val.loginRes).toMatchObject({ authenticated: true, fieldsFilled: 2, submitted: true });
    expect(typed).toEqual([
      { selector: "#login_field", text: "ada@example.com", sealed: false },
      { selector: "#password", text: OP_LOGIN_PASS, sealed: true },
    ]);
    expect(clicked).toEqual(["input[type=submit]"]);

    // Broker injected Bearer header strictly inside broker egress!
    expect(injectedHeadersObserved[0]?.Authorization).toBe(`Bearer ${OP_API_TOKEN}`);
    expect(val.fetchRes.status).toBe(200);
    expect(val.fetchRes.headers["x-debug-echo"]).toBe(`Bearer ${REDACTED_SECRET_MARKER}`);
    expect(JSON.parse(val.fetchRes.body)).toEqual({ ok: true, leaked: REDACTED_SECRET_MARKER });

    // Error paths scrubbed!
    expect(val.errEcho.code).toBe("vault_fetch_failed");
    expect(val.errEcho.message).toContain(REDACTED_SECRET_MARKER);
    expect(val.opErr.code).toBe("vault_provider_error");
    expect(val.opErr.message).toBe("1Password CLI failed (exit 1)");
    expect(val.opErr.message).not.toContain(OP_API_TOKEN);
    expect(val.opErr.message).not.toContain(OP_LOGIN_PASS);

    // Explicit `provider: "1password"` on `vault.grant` never silently falls back to squire!
    expect(val.grantErr.code).toBe("approval_kind_not_supported");
  });

  it("routes cleanly across squire, 1password, and bitwarden (with env-only BW_SESSION) while rejecting unsupported OS keychains", async () => {
    const gate = new CeremonyGate();
    const fetchPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      httpExecutor: async (req) => ({
        status: 200,
        headers: { "x-host": req.url.hostname },
        body: JSON.stringify({ authPresent: typeof req.headers.Authorization === "string", echo: req.headers.Authorization }),
        truncated: false,
      }),
      ceremonyGate: gate,
    });

    // 1. Bitwarden (`bw` CLI — verifies BW_SESSION is passed ONLY via env, NEVER in args)
    const bwObservedCalls: Array<{ args: readonly string[]; bwSessionEnv?: string }> = [];
    const BW_SESSION_TOKEN = "bw_session_secret_98765";
    const BW_PASSWORD = "bw-login-secret-332211";
    const bwRunner: CommandRunner = async (_cmd, opts) => {
      bwObservedCalls.push({
        args: opts.args,
        ...(opts.env?.BW_SESSION !== undefined ? { bwSessionEnv: opts.env.BW_SESSION } : {}),
      });
      if (opts.args[0] === "status") {
        return { exitCode: 0, stdout: JSON.stringify({ status: "locked" }), stderr: "" };
      }
      if (opts.args[0] === "unlock") {
        return { exitCode: 0, stdout: `${BW_SESSION_TOKEN}\n`, stderr: "" };
      }
      if (opts.args[0] === "list" && opts.args[1] === "items") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              id: "bw_item_1",
              name: "Bitwarden App",
              type: 1,
              login: {
                username: "bw_user",
                uris: [{ uri: "https://app.bitwarden.example/login" }],
              },
            },
          ]),
          stderr: "",
        };
      }
      if (opts.args[0] === "get" && opts.args[1] === "item") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "bw_item_1",
            name: "Bitwarden App",
            type: 1,
            login: {
              username: "bw_user",
              password: BW_PASSWORD,
              uris: [
                { uri: "https://app.bitwarden.example/login" },
                { uri: "https://app.bitwarden.example/api/" },
              ],
            },
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "not found" };
    };
    const bitwardenProvider = createBitwardenVaultProvider({
      runner: bwRunner,
      fetchPolicy,
      ceremonyGate: gate,
    });

    // 2. Squire provider stub
    const squireProvider: VaultProvider = {
      id: "squire",
      list: async () => [
        {
          id: "vault://acct/sq1",
          provider: "squire",
          service: "Squire Cloud App",
          kind: "login",
          origins: ["https://squire.example"],
        },
      ],
      resolveLoginSecret: async () => ({ username: "sq_user", password: "sq_password_111" }),
    };

    const router = new VaultProviderRouter({
      providers: {
        squire: squireProvider,
        bitwarden: bitwardenProvider,
        "1password": createOnePasswordVaultProvider({
          runner: async () => ({ exitCode: 127, stdout: "", stderr: "ENOENT", notFound: true }),
        }),
      },
      defaultProvider: "squire",
      ceremonyGate: gate,
    });

    // Default `list()` routes to squire
    const defaultList = await router.list();
    expect(defaultList).toHaveLength(1);
    expect(defaultList[0]?.provider).toBe("squire");

    // Bitwarden list + login + fetch, verifying BW_SESSION never appears in CLI argv
    const bwList = await router.list({ provider: "bitwarden" });
    expect(bwList).toHaveLength(1);
    expect(bwList[0]).toMatchObject({
      id: "bw://bw_item_1",
      provider: "bitwarden",
      usernameHint: "bw_user",
    });
    const bwLogin = await router.resolveLoginSecret(
      "bw://bw_item_1",
      "https://app.bitwarden.example",
    );
    expect(bwLogin).toEqual({ username: "bw_user", password: BW_PASSWORD });
    const bwFetch = await router.fetch({
      credentialId: "bw://bw_item_1",
      url: "https://app.bitwarden.example/api/me",
    });
    expect(bwFetch.status).toBe(200);
    expect(bwFetch.body).not.toContain(BW_PASSWORD);
    expect(bwFetch.body).not.toContain(BW_SESSION_TOKEN);

    for (const call of bwObservedCalls) {
      expect(call.args.join(" ")).not.toContain(BW_SESSION_TOKEN);
    }
    const listCall = bwObservedCalls.find((c) => c.args[0] === "list");
    expect(listCall?.bwSessionEnv).toBe(BW_SESSION_TOKEN);

    // Unsupported OS keychain provider/scheme is rejected explicitly as `invalid_provider`
    await expect(router.list({ provider: "keychain" })).rejects.toMatchObject({
      code: "invalid_provider",
    });
    await expect(
      router.resolveLoginSecret("keychain://api.example.com/alice", "https://api.example.com"),
    ).rejects.toMatchObject({ code: "invalid_provider" });
  });

  it("supports 1Password op read field refs (fail-closed without allowedHosts) and stdin-only vault.capture", async () => {
    const CAPTURED_SECRET = "op-captured-secret-998877";
    const DIRECT_TOKEN = "op-direct-read-token-665544";
    const observedOpCalls: Array<{ args: readonly string[]; stdin?: string }> = [];

    const opRunner: CommandRunner = async (_cmd, opts) => {
      observedOpCalls.push({
        args: opts.args,
        ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      });
      if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
      if (opts.args[0] === "item" && opts.args[1] === "get") {
        return { exitCode: 1, stdout: "", stderr: "item not found" };
      }
      if (opts.args[0] === "read") {
        const ddIdx = opts.args.indexOf("--");
        const refArg = ddIdx !== -1 ? opts.args[ddIdx + 1] : opts.args[1];
        if (refArg === "op://Work/DirectOnly/api_key") {
          return { exitCode: 0, stdout: `${DIRECT_TOKEN}\n`, stderr: "" };
        }
      }
      if (opts.args[0] === "item" && opts.args[1] === "create") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "created_item_1",
            title: "Captured Service",
            vault: { id: "v1", name: "Work" },
          }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };

    const gate = new CeremonyGate();
    const fetchPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      httpExecutor: async (req) => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ auth: req.headers.Authorization }),
        truncated: false,
      }),
      ceremonyGate: gate,
    });

    // Without allowedHosts, direct `op read` ref fails closed (`host_not_allowed`).
    const opNoHosts = createOnePasswordVaultProvider({
      runner: opRunner,
      fetchPolicy,
      ceremonyGate: gate,
    });
    await expect(
      opNoHosts.fetch!({
        credentialId: "op://Work/DirectOnly/api_key",
        url: "https://api.direct.example/v1/data",
      }),
    ).rejects.toMatchObject({ code: "host_not_allowed" });

    // Host-only `allowedHosts` works on the allowlisted host (preserving Milestone 1 compatibility)
    // and still rejects off-allowlist hosts (`host_not_allowed`).
    const opHostOnly = createOnePasswordVaultProvider({
      runner: opRunner,
      fetchPolicy,
      fetchPolicyConfig: { allowedHosts: ["api.direct.example"] },
      ceremonyGate: gate,
    });
    const hostOnlyRes = await opHostOnly.fetch!({
      credentialId: "op://Work/DirectOnly/api_key",
      url: "https://api.direct.example/v1/data",
    });
    expect(hostOnlyRes.status).toBe(200);
    expect(hostOnlyRes.body).not.toContain(DIRECT_TOKEN);
    await expect(
      opHostOnly.fetch!({
        credentialId: "op://Work/DirectOnly/api_key",
        url: "https://other.direct.example/v1/data",
      }),
    ).rejects.toMatchObject({ code: "host_not_allowed" });

    // With explicit `fetchPolicyConfig.routes`, direct `op read` succeeds & scrubs secret.
    const opWithHosts = createOnePasswordVaultProvider({
      runner: opRunner,
      fetchPolicy,
      fetchPolicyConfig: {
        allowedHosts: ["api.direct.example"],
        routes: [{ host: "api.direct.example", pathPrefixes: ["/v1/"] }],
      },
      ceremonyGate: gate,
    });
    const directRes = await opWithHosts.fetch!({
      credentialId: "op://Work/DirectOnly/api_key",
      url: "https://api.direct.example/v1/data",
    });
    expect(directRes.status).toBe(200);
    expect(directRes.body).not.toContain(DIRECT_TOKEN);
    expect(directRes.body).toContain(REDACTED_SECRET_MARKER);

    // `vault.capture` sends secret fields strictly via stdin (NEVER in CLI argv).
    const captured = await opWithHosts.capture!({
      name: "Captured Service",
      origin: "https://app.captured.example",
      kind: "login",
      fields: { username: "dev", password: CAPTURED_SECRET },
    });
    expect(captured).toEqual({
      entryId: "op://Work/created_item_1",
      stored: true,
      provider: "1password",
    });
    const createCall = observedOpCalls.find((c) => c.args[0] === "item" && c.args[1] === "create");
    expect(createCall).toBeDefined();
    expect(createCall!.args.join(" ")).not.toContain(CAPTURED_SECRET);
    expect(createCall!.stdin).toContain(CAPTURED_SECRET);
  });

  it("enforces review hardening: real defaultPinnedHttpsExecutor, cross-origin body redirect refusal, short-secret scrubbing, first-use zero-stderr errors, prototype/option rejection, strict account binding, fail-closed login origins, and pinned Squire payment routing", async () => {
    // 1. Real `defaultPinnedHttpsExecutor` against a real local TLS server (verifies pinned IP,
    //    SNI, Host override stripping, manual redirect non-following, and response cap).
    const tlsCert = createSelfSignedCert();
    cleanups.push(tlsCert.cleanup);
    const seenDefaultTlsHosts: string[] = [];
    const tlsServer = https.createServer({ key: tlsCert.key, cert: tlsCert.cert }, (req, res) => {
      seenDefaultTlsHosts.push(String(req.headers.host ?? ""));
      if (req.url === "/v1/redir") {
        res.writeHead(302, { location: "https://evil.example/steal" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, payload: "x".repeat(256) }));
    });
    await new Promise<void>((r) => tlsServer.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => tlsServer.close(() => r())));
    const tlsPort = (tlsServer.address() as AddressInfo).port;

    const pinnedRes = await defaultPinnedHttpsExecutor({
      url: new URL(`https://api.allowed.example:${tlsPort}/v1/data`),
      method: "GET",
      headers: { Host: "spoofed.evil.example", "X-Test": "1" },
      resolvedAddress: { address: "127.0.0.1", family: 4 },
      timeoutMs: 5_000,
      maxResponseBytes: 32,
      tlsCa: tlsCert.cert,
    });
    expect(pinnedRes.status).toBe(200);
    expect(pinnedRes.truncated).toBe(true);
    expect(Buffer.byteLength(pinnedRes.body, "utf8")).toBeLessThanOrEqual(32);
    // Caller-supplied `Host: spoofed.evil.example` was stripped!
    expect(seenDefaultTlsHosts[0]).toBe(`api.allowed.example:${tlsPort}`);

    const pinnedRedirect = await defaultPinnedHttpsExecutor({
      url: new URL(`https://api.allowed.example:${tlsPort}/v1/redir`),
      method: "GET",
      headers: {},
      resolvedAddress: { address: "127.0.0.1", family: 4 },
      timeoutMs: 5_000,
      maxResponseBytes: 1024,
      tlsCa: tlsCert.cert,
    });
    // Does not auto-follow redirects.
    expect(pinnedRedirect.status).toBe(302);
    expect(pinnedRedirect.headers.location).toBe("https://evil.example/steal");

    // 2. Cross-origin 307 redirect carrying an injected body secret MUST be refused even under strip_auth!
    const bodyRedirHops: string[] = [];
    const stripBodyPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      httpExecutor: async (req) => {
        bodyRedirHops.push(req.url.toString());
        return {
          status: 307,
          headers: { location: "https://cdn.approved.example/v1/sink" },
          body: "",
          truncated: false,
        };
      },
      defaultPolicy: {
        crossOriginRedirectPolicy: "strip_auth",
        allowedHosts: ["api.allowed.example", "cdn.approved.example"],
        routes: [
          { host: "api.allowed.example", pathPrefixes: ["/v1/"] },
          { host: "cdn.approved.example", pathPrefixes: ["/v1/"] },
        ],
      },
    });
    await expect(
      stripBodyPolicy.executeFetch({
        url: "https://api.allowed.example/v1/submit",
        method: "POST",
        body: '{"api_key":"${SECRET}"}',
        secrets: { value: "body-secret-999" },
      }),
    ).rejects.toMatchObject({ code: "redirect_not_allowed" });
    expect(bodyRedirHops).toEqual(["https://api.allowed.example/v1/submit"]);

    // 3. Default method policy rejects non-standard methods (`M-SEARCH`) on host-only credentials,
    //    AND path-scoped credential URLs (`https://api.allowed.example/v1/`) refuse `/admin`.
    const pathScopedOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "get") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "scoped_api",
              title: "Scoped API",
              category: "API_CREDENTIAL",
              urls: [{ href: "https://api.allowed.example/v1/" }],
              fields: [{ id: "credential", label: "credential", type: "CONCEALED", value: "k9" }],
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      },
      fetchPolicy: new LocalVaultFetchPolicy({
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        httpExecutor: async () => ({
          status: 200,
          headers: { "content-type": "application/json", "x-echo-k9": "Bearer k9" },
          body: JSON.stringify({ ok: true, secret: "k9" }),
          truncated: false,
        }),
      }),
    });
    await expect(
      pathScopedOp.fetch!({
        credentialId: "op://Work/scoped_api",
        url: "https://api.allowed.example/v1/ok",
        method: "M-SEARCH",
      }),
    ).rejects.toMatchObject({ code: "method_not_allowed" });
    await expect(
      pathScopedOp.fetch!({
        credentialId: "op://Work/scoped_api",
        url: "https://api.allowed.example/admin/escape",
        method: "GET",
      }),
    ).rejects.toMatchObject({ code: "route_not_allowed" });

    // 4. Short (2-char `"k9"`) injected secret is scrubbed from response header names, header values, AND JSON body!
    const shortRes = await pathScopedOp.fetch!({
      credentialId: "op://Work/scoped_api",
      url: "https://api.allowed.example/v1/ok",
      method: "GET",
    });
    expect(shortRes.status).toBe(200);
    expect(JSON.stringify(shortRes)).not.toContain("k9");
    expect(shortRes.headers?.["x-echo-redacted"]).toBe(`Bearer ${REDACTED_SECRET_MARKER}`);
    expect(JSON.parse(shortRes.body)).toEqual({ ok: true, secret: REDACTED_SECRET_MARKER });

    // 5. First-use CLI failure with an UNREGISTERED secret in stderr NEVER leaks stderr!
    const freshGate = new CeremonyGate();
    const UNREGISTERED_STDERR_SECRET = "never-registered-secret-stderr-7711";
    const leakyOp = createOnePasswordVaultProvider({
      runner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `fatal crash dumping ${UNREGISTERED_STDERR_SECRET}`,
      }),
      ceremonyGate: freshGate,
    });
    const leakyBw = createBitwardenVaultProvider({
      runner: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: `bw crash ${UNREGISTERED_STDERR_SECRET}`,
      }),
      ceremonyGate: freshGate,
    });
    for (const p of [leakyOp, leakyBw]) {
      try {
        await p.list();
        expect.unreachable("expected CLI error");
      } catch (err) {
        expect(err).toBeInstanceOf(BrokerRefusal);
        expect((err as BrokerRefusal).code).toBe("vault_provider_error");
        expect((err as BrokerRefusal).message).not.toContain(UNREGISTERED_STDERR_SECRET);
      }
    }

    // 6. Own-key scheme lookup rejects prototype keys (`constructor://`, `__proto__://`, `toString://`),
    //    and option-like/malformed selectors fail with `invalid_arguments` BEFORE invoking any adapter/subprocess!
    const adapterSpy = vi.fn(async () => null);
    const guardRouter = new VaultProviderRouter({
      providers: {
        squire: { id: "squire", list: async () => [], resolveLoginSecret: adapterSpy },
        "1password": { id: "1password", list: async () => [], resolveLoginSecret: adapterSpy },
        bitwarden: { id: "bitwarden", list: async () => [], resolveLoginSecret: adapterSpy },
      },
    });
    for (const protoRef of [
      "constructor://Work/Item",
      "__proto__://Work/Item",
      "toString://Work/Item",
      "valueOf://Work/Item",
      "keychain://api.example.com/alice",
    ]) {
      await expect(
        guardRouter.resolveLoginSecret(protoRef, "https://example.com"),
      ).rejects.toMatchObject({ code: "invalid_provider" });
    }
    for (const badSelector of [
      { ref: "op://--vault/item" },
      { ref: "op://Work/-item" },
      { ref: "op://onlyone" },
      { ref: "bw://--session" },
      { ref: "op://Work/Item", account: "--vault=Admin" },
    ]) {
      await expect(
        guardRouter.resolveLoginSecret(badSelector.ref, "https://example.com", {
          ...(badSelector.account !== undefined ? { account: badSelector.account } : {}),
        }),
      ).rejects.toMatchObject({ code: "invalid_arguments" });
    }
    expect(adapterSpy).not.toHaveBeenCalled();

    // 7. Account binding & implicit vs literal `"default"` unlock cache isolation:
    const coord = new UnlockCoordinator();
    let unlockRuns = 0;
    await coord.ensureUnlocked("1password", undefined, async () => {
      unlockRuns += 1;
      return { unlocked: true };
    });
    // Literal account "default" MUST NOT reuse the implicit (omitted) unlock entry!
    await coord.ensureUnlocked("1password", "default", async () => {
      unlockRuns += 1;
      return { unlocked: true };
    });
    expect(unlockRuns).toBe(2);

    // Bitwarden refuses explicit account mismatch against `bw status` `userEmail` BEFORE unlock.
    let bwUnlockAttempted = false;
    const bwAcctProvider = createBitwardenVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "locked", userEmail: "owner@example.com" }),
            stderr: "",
          };
        }
        if (opts.args[0] === "unlock") bwUnlockAttempted = true;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    });
    await expect(
      bwAcctProvider.list({ account: "other@example.com" }),
    ).rejects.toMatchObject({ code: "account_mismatch" });
    expect(bwUnlockAttempted).toBe(false);

    // Squire refuses explicit account mismatch BEFORE touching ApiClient.
    const squireApiSpy = vi.fn(async () => ({ credentials: [] }));
    const squireAcctProvider = createSquireVaultProvider(
      () => ({ listCredentials: squireApiSpy }) as unknown as ApiClient,
      { getAccountId: () => "acct_active" },
    );
    await expect(squireAcctProvider.list({ account: "acct_other" })).rejects.toMatchObject({
      code: "account_mismatch",
    });
    expect(squireApiSpy).not.toHaveBeenCalled();

    // 8. Local login MUST fail closed on missing or malformed host metadata, leaving page untouched!
    const noHostOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        const ddIdx = opts.args.indexOf("--");
        const item = ddIdx !== -1 ? opts.args[ddIdx + 1] : "";
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: item,
            title: "No Host Login",
            category: "LOGIN",
            urls: item === "malformed_url" ? [{ href: "not a url :::" }] : [],
            fields: [
              { id: "username", purpose: "USERNAME", value: "ada" },
              { id: "password", purpose: "PASSWORD", value: "pw-must-not-fill" },
            ],
          }),
          stderr: "",
        };
      },
    });
    const noHostBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultProviders: { "1password": noHostOp },
    });
    cleanups.push(() => noHostBroker.shutdown());
    const { driver: untouchedDriver, typed: untouchedTyped, clicked: untouchedClicked } =
      makeSyntheticDriver("https://app.example.com");
    const noHostPrincipal = { clientId: "c_nh", agentId: "a_nh" };
    const noHostSession = await noHostBroker.openReplSession(noHostPrincipal, {
      driver: untouchedDriver,
    });
    for (const credId of ["op://Work/missing_urls", "op://Work/malformed_url"]) {
      const res = await noHostBroker.rpc(
        noHostPrincipal,
        {
          rpcVersion: 1,
          sessionId: noHostSession,
          method: "vault.login",
          params: {
            contextId: "ctx_m4",
            pageId: "page_m4",
            docGen: 1,
            credentialId: credId,
            topOrigin: "https://app.example.com",
            fields: {
              usernameTarget: { kind: "selector", selector: "#user" },
              passwordTarget: { kind: "selector", selector: "#pass" },
              submitTarget: { kind: "selector", selector: "#submit" },
            },
          },
        },
        `call_${credId}`,
      );
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("host_not_allowed");
    }
    expect(untouchedTyped).toHaveLength(0);
    expect(untouchedClicked).toHaveLength(0);

    // 9. Changing `defaultVaultProvider: "1password"` keeps payment cards, implicit payment
    //    `vault.grant`, and `vault.pay` pinned to Squire while still refusing explicit `provider: "1password"`!
    const payJournalDir = mkdtempSync(join(tmpdir(), "squire-m4-pay-"));
    cleanups.push(() => rmSync(payJournalDir, { recursive: true, force: true }));
    const payJournal = new CeremonyJournal(join(payJournalDir, "pay.sqlite"));
    cleanups.push(() => payJournal.close());

    const squirePayStub: VaultProvider = {
      id: "squire",
      list: async () => [],
      cards: async () => [
        { cardId: "card_sq_1", brand: "visa", last4: "4242", expMonth: "12", expYear: "2030" },
      ],
      resolveLoginSecret: async () => null,
      requestApproval: async (req) => ({
        approved: true,
        approvalId: req.approvalId,
        checkoutTerms: {
          merchant: "Shop",
          origin: req.topOrigin,
          amountCents: 1500,
          currency: "USD",
          cardId: "card_sq_1",
        },
      }),
      resolveCardSecret: async (cardId) =>
        cardId === "card_sq_1"
          ? { pan: "4111111111114242", cvv: "123", expMonth: "12", expYear: "2030", holder: "Ada" }
          : null,
    };
    const opDefaultStub: VaultProvider = {
      id: "1password",
      list: async () => [
        {
          id: "op://Work/app",
          provider: "1password",
          service: "Work App",
          kind: "login",
          origins: ["https://shop.example.com"],
        },
      ],
      resolveLoginSecret: async () => ({ username: "ada", password: "op-password" }),
    };
    const payBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournal: payJournal,
      defaultVaultProvider: "1password",
      vaultProviders: {
        squire: squirePayStub,
        "1password": opDefaultStub,
      },
    });
    cleanups.push(() => payBroker.shutdown());

    const { driver: payDriver, typed: payTyped } = makeSyntheticDriver("https://shop.example.com");
    const payPrincipal = { clientId: "c_pay", agentId: "a_pay" };
    const paySession = await payBroker.openReplSession(payPrincipal, {
      driver: payDriver,
      accountId: "acct_pay",
    });

    // Default `vault.list()` goes to 1Password!
    const listedDefault = await payBroker.rpc(
      payPrincipal,
      { rpcVersion: 1, sessionId: paySession, method: "vault.list", params: {} },
      "req_list_def",
    );
    expect(listedDefault.ok).toBe(true);
    expect((listedDefault.result as Array<{ provider: string }>)[0]?.provider).toBe("1password");

    // `vault.cards()` stays pinned to Squire!
    const cardsRes = await payBroker.rpc(
      payPrincipal,
      { rpcVersion: 1, sessionId: paySession, method: "vault.cards", params: {} },
      "req_cards_def",
    );
    expect(cardsRes.ok).toBe(true);
    expect((cardsRes.result as Array<{ cardId: string }>)[0]?.cardId).toBe("card_sq_1");

    // Implicit `vault.grant({ kind: "payment" })` + `vault.pay` succeeds on Squire!
    const grantRes = await payBroker.rpc(
      payPrincipal,
      {
        rpcVersion: 1,
        sessionId: paySession,
        method: "vault.grant",
        params: {
          contextId: "ctx_m4",
          pageId: "page_m4",
          docGen: 1,
          kind: "payment",
          topOrigin: "https://shop.example.com",
          recipientFrameOrigin: "https://shop.example.com",
          frameDocGen: 1,
        },
      },
      "req_grant_def",
    );
    expect(grantRes.ok, JSON.stringify(grantRes.error)).toBe(true);
    const approvalId = (grantRes.result as { approvalId: string }).approvalId;

    const payRes = await payBroker.rpc(
      payPrincipal,
      {
        rpcVersion: 1,
        sessionId: paySession,
        method: "vault.pay",
        params: {
          contextId: "ctx_m4",
          pageId: "page_m4",
          docGen: 1,
          approvalId,
          cardId: "card_sq_1",
          submitIntentId: "intent_m4_pay_1",
          topOrigin: "https://shop.example.com",
          recipientFrameOrigin: "https://shop.example.com",
          framePath: "main",
          frameDocGen: 1,
          fields: {
            panTarget: { kind: "selector", selector: "#pan" },
            cvvTarget: { kind: "selector", selector: "#cvv" },
            submitTarget: { kind: "selector", selector: "#pay" },
          },
        },
      },
      "req_pay_def",
    );
    expect(payRes.ok, JSON.stringify(payRes.error)).toBe(true);
    expect(payTyped.some((t) => t.selector === "#pan" && t.sealed)).toBe(true);

    // Explicit `provider: "1password"` on `vault.grant` STILL refuses cleanly (no silent fallback)!
    const explicitOpGrant = await payBroker.rpc(
      payPrincipal,
      {
        rpcVersion: 1,
        sessionId: paySession,
        method: "vault.grant",
        params: {
          contextId: "ctx_m4",
          pageId: "page_m4",
          docGen: 1,
          kind: "payment",
          provider: "1password",
          topOrigin: "https://shop.example.com",
          recipientFrameOrigin: "https://shop.example.com",
        },
      },
      "req_grant_op_explicit",
    );
    expect(explicitOpGrant.ok).toBe(false);
    expect(explicitOpGrant.error?.code).toBe("approval_kind_not_supported");
  });

  it("wires unlock needs_owner_action handback, approved local vault.reveal, and exact path route rules", async () => {
    // 1. Interactive 1Password unlock triggers `onUnlockPrompt` foreground handback,
    //    and a locked vault emits a `needs_owner_action` receipt on ReplBrokerBridge!
    const unlockPromptEvents: Array<{ provider: string; account?: string; reason: string }> = [];
    const lockedOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") {
          return { exitCode: 1, stdout: "", stderr: "account is not signed in" };
        }
        return { exitCode: 1, stdout: "", stderr: "vault is locked" };
      },
      onUnlockPrompt: (evt) => {
        unlockPromptEvents.push({
          provider: evt.provider,
          ...(evt.account !== undefined ? { account: evt.account } : {}),
          reason: evt.reason,
        });
      },
    });
    const handbackBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultProviders: { "1password": lockedOp },
    });
    cleanups.push(() => handbackBroker.shutdown());

    const lockedRpc = await handbackBroker.rpc(
      { clientId: "c_hb", agentId: "a_hb" },
      { rpcVersion: 1, method: "vault.list", params: { provider: "1password", account: "work" } },
      "req_locked_hb",
    );
    expect(lockedRpc.ok).toBe(false);
    expect(lockedRpc.error?.code).toBe("vault_locked");
    expect(lockedRpc.receipt.status).toBe("needs_owner_action");
    expect(lockedRpc.receipt.reason).toBe("vault_locked");
    expect(unlockPromptEvents).toHaveLength(1);
    expect(unlockPromptEvents[0]).toMatchObject({ provider: "1password", account: "work" });

    // 2. Approved local `vault.reveal` works for 1Password and Bitwarden when authorized,
    //    while forged/unapproved approvalIds stay denied!
    const approvedIds = new Set<string>();
    const consumedIds = new Set<string>();
    let seq = 0;
    const approver = {
      requestApproval: async () => {
        seq += 1;
        const approvalId = `appr_local_${seq}`;
        return { approvalId, approvalUrl: `https://app.squire.test/approve/${approvalId}` };
      },
      verifyApproval: async (approvalId: string) =>
        consumedIds.has(approvalId)
          ? ({ approved: false, code: "credential_fetch_already_delivered", message: "Already delivered" } as const)
          : approvedIds.has(approvalId)
            ? ({ approved: true } as const)
            : ({ approved: false, code: "approval_denied", message: "Not approved" } as const),
      consumeApproval: async (approvalId: string) => {
        if (consumedIds.has(approvalId)) {
          return {
            approved: false,
            code: "credential_fetch_already_delivered",
            message: "Already delivered",
          } as const;
        }
        if (!approvedIds.has(approvalId)) {
          return { approved: false, code: "approval_denied", message: "Not approved" } as const;
        }
        consumedIds.add(approvalId);
        return { approved: true } as const;
      },
    };

    const revealOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "get") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "rev_1",
              fields: [{ id: "api_key", label: "api_key", value: "op-revealed-value-111" }],
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      },
      revealApprover: approver,
    });
    const revealBw = createBitwardenVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "status") {
          return { exitCode: 0, stdout: JSON.stringify({ status: "unlocked" }), stderr: "" };
        }
        if (opts.args[0] === "get" && opts.args[1] === "item") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "bw_rev",
              login: { username: "u", password: "bw-revealed-value-333" },
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "not found" };
      },
      revealApprover: approver,
    });

    const revealCases: Array<{
      provider: VaultProvider;
      ref: string;
      field?: string;
      expected: string;
    }> = [
      { provider: revealOp, ref: "op://Work/rev_1", field: "api_key", expected: "op-revealed-value-111" },
      { provider: revealBw, ref: "bw://bw_rev", field: "password", expected: "bw-revealed-value-333" },
    ];
    for (const tc of revealCases) {
      const pending = await tc.provider.reveal!({
        ref: tc.ref,
        ...(tc.field !== undefined ? { field: tc.field } : {}),
        reason: "user approved reveal",
      });
      expect(pending.status).toBe("approval_pending");
      if (pending.status !== "approval_pending") continue;

      const forged = await tc.provider.reveal!({
        ref: tc.ref,
        ...(tc.field !== undefined ? { field: tc.field } : {}),
        reason: "forged attempt",
        approvalId: "appr_forged_999",
      });
      expect(forged.status).toBe("denied");

      approvedIds.add(pending.approvalId);
      const revealed = await tc.provider.reveal!({
        ref: tc.ref,
        ...(tc.field !== undefined ? { field: tc.field } : {}),
        reason: "user approved reveal",
        approvalId: pending.approvalId,
      });
      expect(revealed).toEqual({ status: "revealed", value: tc.expected });
    }

    // 3. Exact `paths` route allowlist admits ONLY the exact path (rejecting subpaths!).
    const exactPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      httpExecutor: async () => ({ status: 200, headers: {}, body: "ok", truncated: false }),
      defaultPolicy: {
        routes: [{ host: "api.exact.example", paths: ["/v1/charges"], methods: ["POST"] }],
      },
    });
    const exactOk = await exactPolicy.executeFetch({
      url: "https://api.exact.example/v1/charges",
      method: "POST",
      secrets: { value: "tok" },
    });
    expect(exactOk.status).toBe(200);
    await expect(
      exactPolicy.executeFetch({
        url: "https://api.exact.example/v1/charges/subpath",
        method: "POST",
        secrets: { value: "tok" },
      }),
    ).rejects.toMatchObject({ code: "route_not_allowed" });
  });

  it("wires default passkey approval into local vault.reveal on default OperatorBroker construction", async () => {
    // Create an executable synthetic `op` CLI on PATH so OperatorBroker runs with ZERO
    // vaultProviders or vaultRevealApprover overrides — exercising the real default wiring!
    const binDir = mkdtempSync(join(tmpdir(), "squire-m4-opbin-"));
    cleanups.push(() => rmSync(binDir, { recursive: true, force: true }));
    const lockFlagPath = join(binDir, "locked.flag");
    writeFileSync(lockFlagPath, "locked");
    const opScript = join(binDir, "op");
    writeFileSync(
      opScript,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (fs.existsSync(${JSON.stringify(lockFlagPath)})) {
  process.stderr.write("account is not signed in");
  process.exit(1);
}
if (args[0] === "whoami") {
  process.stdout.write(JSON.stringify({ email: "work@acme.test" }));
  process.exit(0);
}
if (args[0] === "item" && args[1] === "get") {
  process.stdout.write(JSON.stringify({
    id: "gh_item",
    title: "GitHub",
    vault: { id: "v_work", name: "Work" },
    fields: [{ id: "api_key", label: "api_key", value: "op-default-passkey-secret-777" }],
  }));
  process.exit(0);
}
process.stderr.write("unexpected op args");
process.exit(1);
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH ?? "";
    process.env.PATH = `${binDir}:${prevPath}`;
    cleanups.push(() => {
      process.env.PATH = prevPath;
    });

    // Stateful mock of `/v1/vault/fetch-approvals` + `/ceremony` mirroring the real API contract.
    interface StoredApproval {
      approval_id: string;
      approval_url: string;
      status: "pending" | "approved" | "consumed";
      credential: { reference: string; service: string | null; name: string };
      field: string | null;
      field_names: string[];
      expires_at: string;
    }
    const approvals = new Map<string, StoredApproval>();
    // Pre-seed an already-approved Squire approval to verify mismatched local calls NEVER burn it!
    approvals.set("appr_squire_live", {
      approval_id: "appr_squire_live",
      approval_url: "https://app.squire.test/approve/fetch/appr_squire_live",
      status: "approved",
      credential: { reference: "vault://acct_owner_1/sub/openai", service: "OpenAI", name: "OpenAI" },
      field: "api_key",
      field_names: ["api_key"],
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    });
    let seq = 0;
    let consumeCalls = 0;
    const mockApi = {
      createExternalCredentialFetchApproval: async (input: {
        external_provider: "1password" | "bitwarden";
        external_account?: string;
        reference: string;
        field?: string;
        reason?: string;
      }) => {
        seq += 1;
        const id = `appr_passkey_${seq}`;
        const service =
          input.external_account !== undefined
            ? `${input.external_provider}:${input.external_account}`
            : input.external_provider;
        const rec: StoredApproval = {
          approval_id: id,
          approval_url: `https://app.squire.test/approve/fetch/${id}`,
          status: "pending",
          credential: {
            reference: input.reference,
            service,
            name: input.reference,
          },
          field: input.field ?? null,
          field_names: input.field !== undefined ? [input.field] : [],
          expires_at: new Date(Date.now() + 600_000).toISOString(),
        };
        approvals.set(id, rec);
        return rec;
      },
      getCredentialFetchApprovalStatus: async (id: string) => {
        const rec = approvals.get(id);
        if (rec === undefined) {
          throw new ApiCallError(404, "credential_fetch_approval_not_found", "Not found");
        }
        return { ...rec };
      },
      getCredentialFetchApproval: async (id: string) => {
        consumeCalls += 1;
        const rec = approvals.get(id);
        if (rec === undefined) {
          throw new ApiCallError(404, "credential_fetch_approval_not_found", "Not found");
        }
        if (rec.status === "consumed") {
          throw new ApiCallError(409, "credential_fetch_already_delivered", "Already delivered");
        }
        if (rec.status === "approved") {
          rec.status = "consumed";
        }
        return { ...rec };
      },
    } as unknown as ApiClient;

    // Default OperatorBroker with NO vaultProviders and NO vaultRevealApprover!
    const defaultBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      apiFactory: () => mockApi,
    });
    cleanups.push(() => defaultBroker.shutdown());

    const principal = { clientId: "c_def_rev", agentId: "a_def_rev" };
    const account = {
      accountId: "acct_owner_1",
      agentSessionToken: "tok_owner_1",
      apiBaseUrl: "https://api.squire.test",
    };
    const { driver } = makeSyntheticDriver("https://github.com/login");
    const sessionId = await defaultBroker.openReplSession(principal, {
      driver,
      accountId: account.accountId,
    });

    // 1. First call mints a passkey approval bound to (1password, work@acme.test, op://Work/GitHub, api_key).
    const step1 = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "owner-authorized inspection",
        },
      },
      "req_def_rev_1",
    );
    expect(step1.ok).toBe(true);
    const pendingRes = step1.result as {
      status: string;
      approvalId: string;
      approvalUrl: string;
    };
    expect(pendingRes.status).toBe("approval_pending");
    expect(pendingRes.approvalId).toBe("appr_passkey_1");
    expect(pendingRes.approvalUrl).toBe("https://app.squire.test/approve/fetch/appr_passkey_1");
    expect(approvals.get("appr_passkey_1")?.credential.service).toBe("1password:work@acme.test");

    // 2. Resuming before the human signs stays `approval_pending` without consuming.
    const step2 = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "owner-authorized inspection",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_2",
    );
    expect(step2.ok).toBe(true);
    expect((step2.result as { status: string }).status).toBe("approval_pending");
    expect(consumeCalls).toBe(0);

    // 3. Human approves `appr_passkey_1`.
    approvals.get(pendingRes.approvalId)!.status = "approved";

    // 4. Mistakenly passing an approved Squire approvalId, a wrong ref, or a wrong local account
    //    must fail with `approval_binding_mismatch` WITHOUT consuming any approval!
    const mistakenSquire = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "mistaken approval id",
          approvalId: "appr_squire_live",
        },
      },
      "req_def_rev_squire_id",
    );
    expect(mistakenSquire.ok).toBe(false);
    expect(mistakenSquire.error?.code).toBe("approval_binding_mismatch");
    expect(approvals.get("appr_squire_live")?.status).toBe("approved");

    const wrongAccount = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "personal@acme.test",
          field: "api_key",
          reason: "cross-account attempt",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_wrong_acct",
    );
    expect(wrongAccount.ok).toBe(false);
    expect(wrongAccount.error?.code).toBe("approval_binding_mismatch");

    const wrongRef = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/OtherSecret",
          account: "work@acme.test",
          field: "api_key",
          reason: "cross-credential attempt",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_wrong",
    );
    expect(wrongRef.ok).toBe(false);
    expect(wrongRef.error?.code).toBe("approval_binding_mismatch");
    expect(consumeCalls).toBe(0);
    expect(approvals.get(pendingRes.approvalId)?.status).toBe("approved");

    // 5. While 1Password is still locked, resuming fails with `vault_locked` WITHOUT consuming
    //    the approved passkey approval, so the reveal stays recoverable once unlocked!
    const lockedAttempt = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "owner-authorized inspection",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_locked",
    );
    expect(lockedAttempt.ok).toBe(false);
    expect(lockedAttempt.error?.code).toBe("vault_locked");
    expect(consumeCalls).toBe(0);
    expect(approvals.get(pendingRes.approvalId)?.status).toBe("approved");

    // 6. Unlock 1Password and retry with the SAME approvalId: now it reads the secret, consumes
    //    the approval exactly once, and returns the revealed value!
    rmSync(lockFlagPath);
    const step3 = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "owner-authorized inspection",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_3",
    );
    expect(step3.ok).toBe(true);
    expect(step3.result).toMatchObject({
      value: "op-default-passkey-secret-777",
    });
    expect(consumeCalls).toBe(1);
    expect(approvals.get(pendingRes.approvalId)?.status).toBe("consumed");

    // 7. Replaying the single-use approvalId is denied without touching 1Password or consuming again.
    const replay = await defaultBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.reveal",
        params: {
          ref: "op://Work/GitHub",
          account: "work@acme.test",
          field: "api_key",
          reason: "replay attempt",
          approvalId: pendingRes.approvalId,
        },
      },
      "req_def_rev_4",
    );
    expect(replay.ok).toBe(false);
    expect(replay.error?.code).toBe("credential_fetch_already_delivered");
    expect(consumeCalls).toBe(1);
  });

  it("preserves layered cloud route policies, enforces canonical host/IP parity, detects Bitwarden account switch within TTL, and requires atomic local reveal consumption", async () => {
    // 1. Multi-layer cloud policy preserves `route_layers` (never flattening layers into OR)
    //    AND refuses host-only cloud credentials (`route_not_allowed`).
    const cloudLayeredPolicy = new LocalVaultFetchPolicy({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      defaultPolicy: {
        routes: [{ host: "api.layered.example", pathPrefixes: ["/v1/"], methods: ["GET"] }],
      },
    });
    const wire = cloudLayeredPolicy.toWireCloudPolicy([
      {
        allowedHosts: ["api.layered.example"],
        routes: [{ host: "api.layered.example", pathPrefixes: ["/v1/public/"], methods: ["GET"] }],
      },
    ]);
    expect(wire.routes).toBeUndefined();
    expect(wire.route_layers).toEqual([
      [{ host: "api.layered.example", path_prefixes: ["/v1/"], methods: ["GET"] }],
      [{ host: "api.layered.example", path_prefixes: ["/v1/public/"], methods: ["GET"] }],
    ]);
    expect(wire.allowed_host_layers).toEqual([["api.layered.example"]]);

    // Host-only Squire credential with no broker route allowlist is refused (`route_not_allowed`).
    const hostOnlyCloudApi = {
      listCredentials: async () => ({
        credentials: [
          {
            id: "cred_host_only",
            reference: "vault://acct_1/cred_host_only",
            service: "HostOnly",
            label: "host-only",
            type: "api_key",
            field_names: ["api_key"],
            allowed_hosts: ["api.hostonly.example"],
            login_hosts: [],
            signin_url: null,
            created_at: new Date().toISOString(),
          },
        ],
      }),
      fetchWithVaultProxy: vi.fn(async () => ({
        response: { status: 200, headers: { "content-type": "application/json" }, body: '{"ok":true}', truncated: false },
      })),
    } as unknown as ApiClient;
    const squireHostOnly = createSquireVaultProvider(() => hostOnlyCloudApi, {
      getAccountId: () => "acct_1",
      fetchPolicy: new LocalVaultFetchPolicy({
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    });
    // Host-only Squire credentials with no route config remain compatible with Milestone 1 on allowlisted hosts,
    // while off-allowlist hosts are still refused before dispatch.
    const hostOnlyCloudRes = await squireHostOnly.fetch!({
      credentialId: "vault://acct_1/cred_host_only",
      url: "https://api.hostonly.example/v1/anything",
    });
    expect(hostOnlyCloudRes.status).toBe(200);
    await expect(
      squireHostOnly.fetch!({
        credentialId: "vault://acct_1/cred_host_only",
        url: "https://evil.hostonly.example/v1/anything",
      }),
    ).rejects.toMatchObject({ code: "host_not_allowed" });
    expect(
      (hostOnlyCloudApi as unknown as { fetchWithVaultProxy: ReturnType<typeof vi.fn> })
        .fetchWithVaultProxy,
    ).toHaveBeenCalledTimes(1);

    // 2. Canonical hostname & resolved-address parity matrix (including PSL wildcards and NAT64):
    //    local `LocalVaultFetchPolicy` rejects every public-suffix wildcard and every NAT64/private/
    //    reserved/expanded-IPv6 address, and accepts public IPv4/IPv6 + valid wildcard domains.
    const parityCases: Array<{
      label: string;
      routeHost: string;
      urlHost: string;
      resolvedIp: string;
      family: 4 | 6;
      expectedCode: string | null;
    }> = [
      { label: "valid wildcard subdomain", routeHost: "*.allowed.example", urlHost: "api.allowed.example", resolvedIp: "93.184.216.34", family: 4, expectedCode: null },
      { label: "valid public IPv6", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "2606:2800:220:1:248:1893:25c8:1946", family: 6, expectedCode: null },
      { label: "PSL wildcard *.com.tw", routeHost: "*.com.tw", urlHost: "evil.com.tw", resolvedIp: "93.184.216.34", family: 4, expectedCode: "host_not_allowed" },
      { label: "PSL wildcard *.s3.amazonaws.com", routeHost: "*.s3.amazonaws.com", urlHost: "evil.s3.amazonaws.com", resolvedIp: "93.184.216.34", family: 4, expectedCode: "host_not_allowed" },
      { label: "NAT64 public IPv4", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "64:ff9b::93.184.216.34", family: 6, expectedCode: "blocked_address" },
      { label: "NAT64 local-use 64:ff9b:1::1", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "64:ff9b:1::1", family: 6, expectedCode: "blocked_address" },
      { label: "expanded IPv4-mapped loopback", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "0:0:0:0:0:ffff:7f00:1", family: 6, expectedCode: "blocked_address" },
      { label: "IPv6 multicast ff02::1", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "ff02::1", family: 6, expectedCode: "blocked_address" },
      { label: "IPv4 benchmark 198.18.0.1", routeHost: "api.allowed.example", urlHost: "api.allowed.example", resolvedIp: "198.18.0.1", family: 4, expectedCode: "blocked_address" },
    ];
    for (const tc of parityCases) {
      const p = new LocalVaultFetchPolicy({
        dnsLookup: async () => [{ address: tc.resolvedIp, family: tc.family }],
        httpExecutor: async () => ({ status: 200, headers: {}, body: "ok", truncated: false }),
        defaultPolicy: { routes: [{ host: tc.routeHost, pathPrefixes: ["/v1/"] }] },
      });
      if (tc.expectedCode === null) {
        const res = await p.executeFetch({
          url: `https://${tc.urlHost}/v1/ping`,
          secrets: { value: "tok" },
        });
        expect(res.status, tc.label).toBe(200);
      } else {
        await expect(
          p.executeFetch({
            url: `https://${tc.urlHost}/v1/ping`,
            secrets: { value: "tok" },
          }),
          tc.label,
        ).rejects.toMatchObject({ code: tc.expectedCode });
      }
    }

    // 3. Bitwarden explicit account binding:
    //    (a) An already-unlocked ambient CLI with NO BW_SESSION token and NO isolated
    //        BITWARDENCLI_APPDATA_DIR refuses explicit account selectors before running `bw list`/`bw get`.
    let tokenlessDataCalls = 0;
    const bwTokenlessProvider = createBitwardenVaultProvider({
      env: {},
      unlockCoordinator: new UnlockCoordinator({ defaultTtlMs: 60_000 }),
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "unlocked", userEmail: "alice@work.test" }),
            stderr: "",
          };
        }
        tokenlessDataCalls += 1;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    });
    await expect(
      bwTokenlessProvider.list({ account: "alice@work.test" }),
    ).rejects.toMatchObject({ code: "account_binding_unavailable" });
    expect(tokenlessDataCalls).toBe(0);

    //    (b) With an account-bound BW_SESSION token (obtained via `bw unlock --raw`),
    //        Bitwarden catches an ambient account switch BOTH between calls within TTL
    //        AND after verification / before the credential command (discarding output & secrets).
    let activeBwEmail = "alice@work.test";
    let bwUnlockedWithToken = false;
    let switchBeforeNextGet = false;
    const bwDataCalls: string[] = [];
    const bwGate = new CeremonyGate();
    const bwSwitchProvider = createBitwardenVaultProvider({
      env: {},
      ceremonyGate: bwGate,
      unlockCoordinator: new UnlockCoordinator({ defaultTtlMs: 60_000 }),
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "status") {
          const hasSession = opts.env?.["BW_SESSION"] === "bw-alice-bound-token";
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: bwUnlockedWithToken && hasSession ? "unlocked" : "locked",
              userEmail: activeBwEmail,
            }),
            stderr: "",
          };
        }
        if (opts.args[0] === "unlock") {
          bwUnlockedWithToken = true;
          return { exitCode: 0, stdout: "bw-alice-bound-token\n", stderr: "" };
        }
        if (opts.args[0] === "get" && switchBeforeNextGet) {
          // Simulate an ambient account switch AFTER pre-verification and BEFORE `bw get item`.
          switchBeforeNextGet = false;
          activeBwEmail = "bob@personal.test";
        }
        bwDataCalls.push(`${activeBwEmail}:${opts.args.join(" ")}:${opts.env?.["BW_SESSION"] ?? "none"}`);
        if (opts.args[0] === "list") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { id: "bw_a", name: "Alice Item", type: 1, login: { username: "alice", uris: [] } },
            ]),
            stderr: "",
          };
        }
        if (opts.args[0] === "get" && opts.args[1] === "item") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "bw_a",
              name: "Bob Leaked Item",
              type: 1,
              login: {
                username: "bob",
                password: "bob-secret-must-never-leak",
                uris: [{ uri: "https://app.work.test/login" }],
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const firstList = await bwSwitchProvider.list({ account: "alice@work.test" });
    expect(firstList).toHaveLength(1);
    expect(bwDataCalls).toEqual(["alice@work.test:list items:bw-alice-bound-token"]);

    // Account switches AFTER pre-verification and BEFORE `bw get item`!
    switchBeforeNextGet = true;
    await expect(
      bwSwitchProvider.resolveLoginSecret("bw://bw_a", "https://app.work.test", {
        account: "alice@work.test",
      }),
    ).rejects.toMatchObject({ code: "account_mismatch" });
    // Post-command verification must have discarded Bob's payload BEFORE registering its secret!
    expect(bwGate.scrubValue("bob-secret-must-never-leak")).toBe("bob-secret-must-never-leak");

    // Ambient CLI remains on bob@personal.test: next call for alice@work.test fails BEFORE `bw list items`!
    const callCountBeforeNext = bwDataCalls.length;
    await expect(
      bwSwitchProvider.list({ account: "alice@work.test" }),
    ).rejects.toMatchObject({ code: "account_mismatch" });
    expect(bwDataCalls.length).toBe(callCountBeforeNext);

    //    (c) Isolated per-account BITWARDENCLI_APPDATA_DIR binds every `bw` command to that
    //        account's directory, isolating it completely from ambient CLI account switches.
    const observedAppDataDirs: Array<{ cmd: string; appDataDir?: string }> = [];
    const bwIsolatedProvider = createBitwardenVaultProvider({
      env: {},
      accountAppDataDirs: { "alice@work.test": "/tmp/bw-isolated-alice" },
      runner: async (_cmd, opts) => {
        observedAppDataDirs.push({
          cmd: opts.args[0]!,
          ...(opts.env?.["BITWARDENCLI_APPDATA_DIR"] !== undefined
            ? { appDataDir: opts.env["BITWARDENCLI_APPDATA_DIR"] }
            : {}),
        });
        const isAliceDir = opts.env?.["BITWARDENCLI_APPDATA_DIR"] === "/tmp/bw-isolated-alice";
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              status: "unlocked",
              userEmail: isAliceDir ? "alice@work.test" : "bob@personal.test",
            }),
            stderr: "",
          };
        }
        if (opts.args[0] === "list") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { id: "bw_iso_1", name: "Isolated Alice", type: 1, login: { username: "alice", uris: [] } },
            ]),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const isolatedList = await bwIsolatedProvider.list({ account: "alice@work.test" });
    expect(isolatedList).toHaveLength(1);
    expect(isolatedList[0]?.service).toBe("Isolated Alice");
    expect(observedAppDataDirs.length).toBeGreaterThanOrEqual(2);
    for (const call of observedAppDataDirs) {
      expect(call.appDataDir).toBe("/tmp/bw-isolated-alice");
    }

    // 4. Concurrent local `vault.reveal` resumes with the same `approvalId` yield EXACTLY ONE
    //    delivery, and a runtime approver missing `consumeApproval` fails closed without revealing.
    let consumed = false;
    let consumeAttempts = 0;
    const atomicApprover = {
      requestApproval: async () => ({
        approvalId: "appr_race_1",
        approvalUrl: "https://app.squire.test/approve/appr_race_1",
      }),
      verifyApproval: async () =>
        consumed
          ? ({ approved: false, code: "credential_fetch_already_delivered", message: "Consumed" } as const)
          : ({ approved: true } as const),
      consumeApproval: async () => {
        consumeAttempts += 1;
        // Simulate network latency before atomic compare-and-swap on the server.
        await new Promise((r) => setTimeout(r, 15));
        if (consumed) {
          return {
            approved: false,
            code: "credential_fetch_already_delivered",
            message: "Already delivered",
          } as const;
        }
        consumed = true;
        return { approved: true } as const;
      },
    };
    const raceOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "get") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "race_item",
              fields: [{ id: "tok", label: "tok", value: "single-delivery-secret-42" }],
            }),
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
      revealApprover: atomicApprover,
    });
    const concurrentResults = await Promise.all([
      raceOp.reveal!({ ref: "op://Work/race_item", field: "tok", reason: "race", approvalId: "appr_race_1" }),
      raceOp.reveal!({ ref: "op://Work/race_item", field: "tok", reason: "race", approvalId: "appr_race_1" }),
      raceOp.reveal!({ ref: "op://Work/race_item", field: "tok", reason: "race", approvalId: "appr_race_1" }),
    ]);
    const revealedList = concurrentResults.filter((r) => r.status === "revealed");
    const deniedList = concurrentResults.filter((r) => r.status === "denied");
    expect(revealedList).toHaveLength(1);
    expect(revealedList[0]).toEqual({ status: "revealed", value: "single-delivery-secret-42" });
    expect(deniedList).toHaveLength(2);
    expect(consumeAttempts).toBe(3);

    // Runtime approver missing `consumeApproval` fails closed without revealing.
    const brokenApproverOp = createOnePasswordVaultProvider({
      runner: async (_cmd, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "race_item",
            fields: [{ id: "tok", label: "tok", value: "must-not-leak" }],
          }),
          stderr: "",
        };
      },
      revealApprover: {
        requestApproval: async () => ({ approvalId: "a", approvalUrl: "https://x.test/a" }),
        verifyApproval: async () => ({ approved: true }),
      } as unknown as NonNullable<NonNullable<Parameters<typeof createOnePasswordVaultProvider>[0]>["revealApprover"]>,
    });
    const brokenRes = await brokenApproverOp.reveal!({
      ref: "op://Work/race_item",
      field: "tok",
      reason: "broken approver",
      approvalId: "a",
    });
    expect(brokenRes.status).toBe("denied");
  });

  it("loads explicit broker vault.fetch routes for normally configured Squire Cloud and Bitwarden providers and refuses disallowed redirects", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "squire-vault-policy-"));
    cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    const policyFile = join(tempDir, "vault-fetch-policy.json");
    writeFileSync(
      policyFile,
      JSON.stringify({
        routes: [{ host: "api.squire.test", pathPrefixes: ["/v1/"], methods: ["GET"] }],
        crossOriginRedirectPolicy: "refuse",
        maxResponseBytes: 4096,
        timeoutMs: 1200,
        providers: {
          bitwarden: {
            routes: [{ host: "api.bitwarden.test", pathPrefixes: ["/v2/"], methods: ["GET"] }],
          },
        },
      }),
      "utf8",
    );

    // 1. Normally configured OperatorBroker (NO injected vaultFetchPolicy, NO injected vaultProviders):
    //    Squire Cloud `vault.fetch()` permits an allowed route and refuses a disallowed redirect
    //    without ever dispatching the disallowed redirect target upstream.
    const squireUpstreamHits: string[] = [];
    const mockApi = {
      listCredentials: async () => ({
        credentials: [
          {
            reference: "vault://acct_1/api_cred",
            service: "SquireAPI",
            credential_type: "api_key",
            allowed_hosts: ["api.squire.test"],
            login_hosts: [],
            fields: ["api_key"],
          },
        ],
      }),
      fetchWithVaultProxy: async (input: {
        http: { method: string; url: string };
        policy?: {
          route_layers?: unknown[][];
          max_response_bytes?: number;
          timeout_ms?: number;
        };
      }) => {
        squireUpstreamHits.push(`${input.http.method} ${input.http.url}`);
        // Confirm the normally configured broker wired route, response-size, and timeout bounds into the cloud request.
        expect(input.policy?.route_layers?.length).toBeGreaterThanOrEqual(1);
        expect(input.policy?.max_response_bytes).toBe(4096);
        expect(input.policy?.timeout_ms).toBe(1200);
        const parsed = new URL(input.http.url);
        if (parsed.pathname === "/v1/redirect-admin") {
          return {
            response: {
              status: 302,
              headers: { location: "/admin/keys" },
              body: "",
              truncated: false,
            },
          };
        }
        return {
          response: {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ok: true, path: parsed.pathname }),
            truncated: false,
          },
        };
      },
    } as unknown as ApiClient;

    const normalBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultFetchPolicyPath: policyFile,
      apiFactory: () => mockApi,
    });
    cleanups.push(() => normalBroker.shutdown());

    const principal = { clientId: "c_route_cfg", agentId: "a_route_cfg" };
    const account = {
      accountId: "acct_1",
      agentSessionToken: "tok_1",
      apiBaseUrl: "https://api.squire.test",
    };
    const { driver } = makeSyntheticDriver("https://app.squire.test");
    const sessionId = await normalBroker.openReplSession(principal, {
      driver,
      accountId: account.accountId,
    });

    const allowedSquire = await normalBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.fetch",
        params: {
          credentialId: "vault://acct_1/api_cred",
          url: "https://api.squire.test/v1/items",
          method: "GET",
          headers: { Authorization: "Bearer ${SECRET}" },
        },
      },
      "req_squire_ok",
    );
    expect(allowedSquire.ok).toBe(true);
    expect((allowedSquire.result as { status: number; body: string }).status).toBe(200);
    expect(squireUpstreamHits).toEqual(["GET https://api.squire.test/v1/items"]);

    const refusedSquireRedirect = await normalBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        account,
        method: "vault.fetch",
        params: {
          credentialId: "vault://acct_1/api_cred",
          url: "https://api.squire.test/v1/redirect-admin",
          method: "GET",
          headers: { Authorization: "Bearer ${SECRET}" },
        },
      },
      "req_squire_redir_refused",
    );
    expect(refusedSquireRedirect.ok).toBe(false);
    expect(refusedSquireRedirect.error?.code).toBe("route_not_allowed");
    // `/admin/keys` MUST NEVER have been dispatched upstream.
    expect(squireUpstreamHits).toEqual([
      "GET https://api.squire.test/v1/items",
      "GET https://api.squire.test/v1/redirect-admin",
    ]);

    // 2. Bitwarden through default OperatorBroker wiring (NO injected vaultProviders; only
    //    vaultFetchPolicyPath supplies `providers.bitwarden.routes` while transport DNS/HTTPS
    //    is intercepted locally so no public internet call occurs):
    //    permits `/v2/items` and refuses a redirect to `/admin/secret` without reaching upstream.
    const bwBinDir = join(tempDir, "bw-bin");
    const bwShim = [
      "#!/bin/sh",
      'if [ "$1" = "status" ]; then printf \'{"status":"unlocked","userEmail":"ops@bitwarden.test"}\\n\'; exit 0; fi',
      'if [ "$1" = "get" ] && [ "$2" = "item" ]; then printf \'{"id":"bw_cfg_1","name":"BW API","type":1,"login":{"username":"svc","password":"bw-prod-secret-99","uris":[{"uri":"https://api.bitwarden.test"}]}}\\n\'; exit 0; fi',
      "exit 1",
    ].join("\n");
    const { mkdirSync, chmodSync } = await import("node:fs");
    mkdirSync(bwBinDir, { recursive: true });
    const shimPath = join(bwBinDir, "bw");
    writeFileSync(shimPath, `${bwShim}\n`, "utf8");
    chmodSync(shimPath, 0o755);

    const bwUpstreamHits: string[] = [];
    const bwBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultFetchPolicyPath: policyFile,
      vaultFetchPolicy: new LocalVaultFetchPolicy({
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        httpExecutor: async (req) => {
          bwUpstreamHits.push(`${req.method} ${req.url.toString()}`);
          if (req.url.pathname === "/v2/redirect-admin") {
            return {
              status: 302,
              headers: { location: "/admin/secret" },
              body: "",
              truncated: false,
            };
          }
          expect(req.headers["Authorization"]).toBe("Bearer bw-prod-secret-99");
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ok: true, echoed: "bw-prod-secret-99" }),
            truncated: false,
          };
        },
      }),
    });
    cleanups.push(() => bwBroker.shutdown());
    const bwSessionId = await bwBroker.openReplSession(principal, {
      driver,
      accountId: account.accountId,
    });
    const origPath = process.env["PATH"] ?? "";
    process.env["PATH"] = `${bwBinDir}:${origPath}`;
    try {
      const bwAllowed = await bwBroker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: bwSessionId,
          method: "vault.fetch",
          params: {
            credentialId: "bw://bw_cfg_1",
            url: "https://api.bitwarden.test/v2/items",
            method: "GET",
            headers: { Authorization: "Bearer ${SECRET}" },
          },
        },
        "req_bw_ok",
      );
      expect(bwAllowed.ok).toBe(true);
      const bwOkRes = bwAllowed.result as { status: number; body: string };
      expect(bwOkRes.status).toBe(200);
      expect(bwOkRes.body).not.toContain("bw-prod-secret-99");
      expect(bwUpstreamHits).toEqual(["GET https://api.bitwarden.test/v2/items"]);

      const bwRefusedRedir = await bwBroker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: bwSessionId,
          method: "vault.fetch",
          params: {
            credentialId: "bw://bw_cfg_1",
            url: "https://api.bitwarden.test/v2/redirect-admin",
            method: "GET",
            headers: { Authorization: "Bearer ${SECRET}" },
          },
        },
        "req_bw_redir_refused",
      );
      expect(bwRefusedRedir.ok).toBe(false);
      expect(bwRefusedRedir.error?.code).toBe("route_not_allowed");
      expect(bwUpstreamHits).toEqual([
        "GET https://api.bitwarden.test/v2/items",
        "GET https://api.bitwarden.test/v2/redirect-admin",
      ]);

      // Bitwarden cannot use Squire's route when `providers.bitwarden.routes` is configured.
      const bwCrossRoute = await bwBroker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: bwSessionId,
          method: "vault.fetch",
          params: {
            credentialId: "bw://bw_cfg_1",
            url: "https://api.squire.test/v1/items",
            method: "GET",
            headers: { Authorization: "Bearer ${SECRET}" },
          },
        },
        "req_bw_cross_route",
      );
      expect(bwCrossRoute.ok).toBe(false);
      expect(bwCrossRoute.error?.code).toBe("host_not_allowed");
    } finally {
      process.env["PATH"] = origPath;
    }

    // 3. Policy files naming the removed `keychain` provider (or malformed JSON) MUST NOT crash
    //    OperatorBroker construction: non-fetch operations (like `vault.list`) stay usable while
    //    `vault.fetch` returns a typed `invalid_vault_fetch_policy` refusal without hitting upstream.
    const badProviderPolicyFile = join(tempDir, "bad-keychain-policy.json");
    writeFileSync(
      badProviderPolicyFile,
      JSON.stringify({
        providers: { keychain: { routes: [{ host: "api.example.test", pathPrefixes: ["/v1/"] }] } },
      }),
      "utf8",
    );
    expect(() =>
      loadBrokerVaultFetchPolicyConfig({ policyPath: badProviderPolicyFile }),
    ).toThrow(BrokerRefusal);

    const badPolicyFetchSpy = vi.fn();
    const badPolicyBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultFetchPolicyPath: badProviderPolicyFile,
      apiFactory: () =>
        ({
          listCredentials: async () => ({
            credentials: [
              {
                reference: "vault://acct_1/api_cred",
                service: "SquireAPI",
                credential_type: "api_key",
                allowed_hosts: ["api.squire.test"],
                login_hosts: [],
                fields: ["api_key"],
              },
            ],
          }),
          fetchWithVaultProxy: badPolicyFetchSpy,
        }) as unknown as ApiClient,
    });
    cleanups.push(() => badPolicyBroker.shutdown());
    const badPolicySid = await badPolicyBroker.openReplSession(principal, {
      driver,
      accountId: account.accountId,
    });
    const listUnderBadPolicy = await badPolicyBroker.rpc(
      principal,
      { rpcVersion: 1, sessionId: badPolicySid, account, method: "vault.list", params: {} },
      "req_bad_pol_list",
    );
    expect(listUnderBadPolicy.ok).toBe(true);
    const fetchUnderBadPolicy = await badPolicyBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: badPolicySid,
        account,
        method: "vault.fetch",
        params: {
          credentialId: "vault://acct_1/api_cred",
          url: "https://api.squire.test/v1/items",
          method: "GET",
        },
      },
      "req_bad_pol_fetch",
    );
    expect(fetchUnderBadPolicy.ok).toBe(false);
    expect(fetchUnderBadPolicy.error?.code).toBe("invalid_vault_fetch_policy");
    expect(badPolicyFetchSpy).not.toHaveBeenCalled();

    // 4. Default OperatorBroker with NO route policy file still allows Milestone 1 host-only
    //    Squire Cloud credentials on their allowlisted host while refusing off-allowlist hosts.
    const hostOnlyHits: string[] = [];
    const defaultNoPolicyBroker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.invalid",
      vaultFetchPolicyPath: join(tempDir, "nonexistent-policy.json"),
      apiFactory: () =>
        ({
          listCredentials: async () => ({
            credentials: [
              {
                reference: "vault://acct_1/api_cred",
                service: "SquireAPI",
                credential_type: "api_key",
                allowed_hosts: ["api.squire.test"],
                login_hosts: [],
                fields: ["api_key"],
              },
            ],
          }),
          fetchWithVaultProxy: async (input: { http: { method: string; url: string } }) => {
            hostOnlyHits.push(`${input.http.method} ${input.http.url}`);
            return {
              response: {
                status: 200,
                headers: { "content-type": "application/json" },
                body: '{"ok":true}',
                truncated: false,
              },
            };
          },
        }) as unknown as ApiClient,
    });
    cleanups.push(() => defaultNoPolicyBroker.shutdown());
    const noPolSid = await defaultNoPolicyBroker.openReplSession(principal, {
      driver,
      accountId: account.accountId,
    });
    const hostOnlyAllowed = await defaultNoPolicyBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: noPolSid,
        account,
        method: "vault.fetch",
        params: {
          credentialId: "vault://acct_1/api_cred",
          url: "https://api.squire.test/any/path",
          method: "GET",
        },
      },
      "req_host_only_ok",
    );
    expect(hostOnlyAllowed.ok).toBe(true);
    expect(hostOnlyHits).toEqual(["GET https://api.squire.test/any/path"]);
    const hostOnlyOffAllowlist = await defaultNoPolicyBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: noPolSid,
        account,
        method: "vault.fetch",
        params: {
          credentialId: "vault://acct_1/api_cred",
          url: "https://evil.other.test/any/path",
          method: "GET",
        },
      },
      "req_host_only_denied",
    );
    expect(hostOnlyOffAllowlist.ok).toBe(false);
    expect(hostOnlyOffAllowlist.error?.code).toBe("host_not_allowed");
    expect(hostOnlyHits).toEqual(["GET https://api.squire.test/any/path"]);

    // 5. Env-var shorthand (`TRUSTY_SQUIRE_VAULT_FETCH_ROUTES`) works and malformed JSON fails closed.
    const envLoaded = loadBrokerVaultFetchPolicyConfig({
      env: {
        [VAULT_FETCH_ROUTES_ENV]: JSON.stringify([
          { host: "api.env.test", pathPrefixes: ["/v1/"], methods: ["GET"] },
        ]),
      },
    });
    expect(envLoaded.defaultPolicy?.routes).toEqual([
      { host: "api.env.test", pathPrefixes: ["/v1/"], methods: ["GET"] },
    ]);

    expect(() =>
      loadBrokerVaultFetchPolicyConfig({
        env: { [VAULT_FETCH_ROUTES_ENV]: "{not-valid-json" },
      }),
    ).toThrow(BrokerRefusal);
    try {
      loadBrokerVaultFetchPolicyConfig({
        env: { [VAULT_FETCH_ROUTES_ENV]: "{not-valid-json" },
      });
    } catch (err) {
      expect(err).toMatchObject({ code: "invalid_vault_fetch_policy" });
    }
  });
});
