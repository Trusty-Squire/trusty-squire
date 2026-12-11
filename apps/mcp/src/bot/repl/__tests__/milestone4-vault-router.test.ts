import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../api-client.js";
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
  VaultProviderRouter,
  createBitwardenVaultProvider,
  createKeychainVaultProvider,
  createOnePasswordVaultProvider,
  createSquireVaultProvider,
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

  it("rejects mismatched provider/scheme and unknown providers before invoking any adapter", async () => {
    const squireSpy = vi.fn(async () => null);
    const opSpy = vi.fn(async () => null);
    const kcSpy = vi.fn(async () => null);
    const bwSpy = vi.fn(async () => null);

    const makeSpyProvider = (
      id: "squire" | "1password" | "keychain" | "bitwarden",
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
        keychain: makeSpyProvider("keychain", kcSpy),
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
      provider: "keychain",
      url: "https://api.github.com/user",
    });
    expect(mismatchFetch.ok).toBe(false);
    expect(mismatchFetch.error?.code).toBe("provider_mismatch");

    // Unknown provider name
    const unknownList = await bridge.dispatch("call_unk_1", "vault.list", {
      provider: "lastpass",
    });
    expect(unknownList.ok).toBe(false);
    expect(unknownList.error?.code).toBe("invalid_provider");

    // Unknown reference scheme
    const unknownScheme = await bridge.dispatch("call_unk_2", "vault.fetch", {
      credentialId: "lastpass://Work/Item",
      url: "https://api.github.com/user",
    });
    expect(unknownScheme.ok).toBe(false);
    expect(unknownScheme.error?.code).toBe("invalid_provider");

    // None of the adapters were invoked!
    expect(squireSpy).not.toHaveBeenCalled();
    expect(opSpy).not.toHaveBeenCalled();
    expect(kcSpy).not.toHaveBeenCalled();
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
        const item = opts.args[2];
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
    expect(val.opErr.message).toContain(REDACTED_SECRET_MARKER);

    // Explicit `provider: "1password"` on `vault.grant` never silently falls back to squire!
    expect(val.grantErr.code).toBe("approval_kind_not_supported");
  });

  it("routes cleanly across squire, 1password, keychain (macOS & Linux), and bitwarden (with env-only BW_SESSION)", async () => {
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

    // 1. Keychain (macOS security CLI)
    const kcDarwinRunner: CommandRunner = async (_cmd, opts) => {
      if (opts.args[0] === "show-keychain-info") return { exitCode: 0, stdout: "", stderr: "" };
      if (opts.args[0] === "dump-keychain") {
        return {
          exitCode: 0,
          stdout: `keychain: "/Users/me/Library/Keychains/login.keychain-db"\n    "acct"<blob>="alice"\n    "svce"<blob>="api.keychain.example"\n`,
          stderr: "",
        };
      }
      if (opts.args[0] === "find-generic-password") {
        return { exitCode: 0, stdout: "kc-secret-token-5555\n", stderr: "" };
      }
      return { exitCode: 44, stdout: "", stderr: "not found" };
    };
    const keychainProvider = createKeychainVaultProvider({
      platform: "darwin",
      runner: kcDarwinRunner,
      fetchPolicy,
      ceremonyGate: gate,
    });

    // 2. Bitwarden (`bw` CLI — verifies BW_SESSION is passed ONLY via env, NEVER in args)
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
              uris: [{ uri: "https://app.bitwarden.example/login" }],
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

    // 3. Squire provider stub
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
        keychain: keychainProvider,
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

    // Keychain list + login + fetch
    const kcList = await router.list({ provider: "keychain" });
    expect(kcList).toHaveLength(1);
    expect(kcList[0]).toMatchObject({
      id: "keychain://api.keychain.example/alice",
      provider: "keychain",
      usernameHint: "alice",
    });
    const kcLogin = await router.resolveLoginSecret(
      "keychain://api.keychain.example/alice",
      "https://api.keychain.example",
    );
    expect(kcLogin).toEqual({ username: "alice", password: "kc-secret-token-5555" });
    const kcFetch = await router.fetch({
      credentialId: "keychain://api.keychain.example/alice",
      url: "https://api.keychain.example/v1/profile",
    });
    expect(kcFetch.status).toBe(200);
    expect(kcFetch.body).not.toContain("kc-secret-token-5555");
    expect(kcFetch.body).toContain(REDACTED_SECRET_MARKER);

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

    // Keychain unlock denial on Linux secret-tool returns typed `vault_unlock_denied`
    const kcLinuxDenied = createKeychainVaultProvider({
      platform: "linux",
      runner: async () => ({ exitCode: 1, stdout: "", stderr: "user canceled keychain unlock" }),
    });
    await expect(kcLinuxDenied.list()).rejects.toMatchObject({ code: "vault_unlock_denied" });

    // Keychain unsupported platform returns typed `provider_unavailable`
    const kcUnsupported = createKeychainVaultProvider({
      platform: "win32",
    });
    await expect(kcUnsupported.list()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(await kcUnsupported.status!()).toMatchObject({ available: false, unlocked: false });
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
      if (opts.args[0] === "read" && opts.args[1] === "op://Work/DirectOnly/api_key") {
        return { exitCode: 0, stdout: `${DIRECT_TOKEN}\n`, stderr: "" };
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

    // With explicit `fetchPolicyConfig.allowedHosts`, direct `op read` succeeds & scrubs secret.
    const opWithHosts = createOnePasswordVaultProvider({
      runner: opRunner,
      fetchPolicy,
      fetchPolicyConfig: { allowedHosts: ["api.direct.example"] },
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
});
