import { execFileSync, spawn } from "node:child_process";
import { constants, createHash, generateKeyPairSync, publicEncrypt } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { canonicalize as vouchflowCanonicalize } from "@vouchflow/web";
import { exportJWK, SignJWT } from "jose";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ApiClient } from "../../../api-client.js";
import { CLI_EXIT_OK, CLI_EXIT_RUNTIME_ERROR } from "../../../cli/repl-cli.js";
import { buildServer } from "../../../server.js";
import type { SessionGuard } from "../../../session-guard.js";
import { z, type Tool } from "../../../tools/index.js";
import { BrowserController } from "../../browser.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { OperatorBroker } from "../../broker/operator.js";
import { listenBroker } from "../../broker/transport.js";
import { sealToRecipient } from "../../payment-hpke.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../../session/lifecycle.js";

const SYNTHETIC_LOGIN_USER = "alex@m1.example";
const SYNTHETIC_LOGIN_PASS = "SuperSecretLogin!2026";
const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";
const MCP_PKG_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DIST_BIN = join(MCP_PKG_ROOT, "dist", "bin.js");

function resolveLocalChromiumExecutable(): string | undefined {
  try {
    const bundled = chromium.executablePath();
    if (existsSync(bundled)) return bundled;
  } catch {
    // Fall through to system Chrome/Chromium paths.
  }
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const CHROMIUM_EXECUTABLE = resolveLocalChromiumExecutable();

async function listenHttpServer(
  handler: RequestListener,
): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

function spawnCompiledCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  stdinInput?: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST_BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: [stdinInput !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    if (stdinInput !== undefined && child.stdin !== null) {
      child.stdin.write(stdinInput);
      child.stdin.end();
    }
    child.once("exit", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

const guard: SessionGuard = {
  bind: async () => ({
    account_id: "acct_m1_real",
    agent_session_token: "tok_m1_real",
    api_base_url: "https://api.m1.test",
    saved_at: new Date().toISOString(),
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "acct_m1_real",
} as unknown as SessionGuard;

/**
 * Stand-in for the Trusty Squire API + Vouchflow JWKS backing the REAL default
 * shipped `OperatorBroker` vault provider (no `replVaultProviderFactory` override!):
 * - persists `storeCredential` (`vault.capture`) in memory
 * - serves `listCredentials` & RSA-OAEP encrypted `browserFillCredential` (`vault.login`)
 * - serves `listPaymentCards`, `createPaymentApproval`, `getPaymentApproval` (signed
 *   with real Vouchflow RS256 JWS + real X25519 HPKE `sealToRecipient`), and
 *   `confirmPaymentApproval` (`vault.grant` -> `vault.pay`)!
 */
async function createDefaultBrokerApiHarness(merchantOrigin: string) {
  const { publicKey: vfPublicKey, privateKey: vfPrivateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const vfJwk = await exportJWK(vfPublicKey);

  const storedCredentials = new Map<
    string,
    {
      id: string;
      reference: string;
      service: string;
      label: string;
      type: string;
      auth_strategy: string;
      signin_url: string | null;
      login_hosts: string[];
      allowed_hosts: string[];
      fields: Record<string, string>;
    }
  >();

  let approvalSeq = 0;
  const approvals = new Map<
    string,
    {
      id: string;
      merchant: string;
      checkout_origin: string;
      amount_cents: number;
      currency: string;
      nonce: string;
      card_ref: string;
      operator_pubkey: string;
      account_binding: string;
      item: string;
      reason: string;
      agent: string;
      expires_at: string;
      confirmed: boolean;
      pollCount: number;
      candidate?: { jws: string; sealed_card: string };
    }
  >();

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url === "https://vouchflow.m1.test/.well-known/jwks.json") {
      return Response.json({ keys: [{ ...vfJwk, alg: "RS256", use: "sig", kid: "m1-key" }] });
    }
    if (url.endsWith("/v1/pay/config") && method === "GET") {
      return Response.json({ vouchflow_audience: "customer_m1_test" });
    }
    if (url.endsWith("/v1/vault/credentials") && method === "GET") {
      return Response.json({
        credentials: [...storedCredentials.values()].map((c) => ({
          id: c.id,
          reference: c.reference,
          service: c.service,
          label: c.label,
          type: c.type,
          field_names: Object.keys(c.fields),
          allowed_hosts: c.allowed_hosts,
          login_hosts: c.login_hosts,
          auth_strategy: c.auth_strategy,
          signin_url: c.signin_url,
          created_at: new Date().toISOString(),
        })),
      });
    }
    if (url.endsWith("/v1/vault/credentials") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        service: string;
        label?: string;
        type?: string;
        auth_strategy?: string;
        signin_url?: string;
        login_hosts?: string[];
        observed_hosts?: string[];
        fields?: Record<string, string>;
      };
      const id = `cred_${storedCredentials.size + 1}`;
      const reference = `vault://acct_m1_real/${id}`;
      storedCredentials.set(reference, {
        id,
        reference,
        service: body.service,
        label: body.label ?? "default",
        type: body.type ?? "login",
        auth_strategy: body.auth_strategy ?? "username_password",
        signin_url: body.signin_url ?? null,
        login_hosts: body.login_hosts ?? [],
        allowed_hosts: body.observed_hosts ?? [],
        fields: body.fields ?? {},
      });
      return Response.json(
        {
          reference,
          service: body.service,
          label: body.label ?? "default",
          field_names: Object.keys(body.fields ?? {}),
          auth_strategy: body.auth_strategy ?? "username_password",
          signin_url: body.signin_url ?? null,
          login_hosts: body.login_hosts ?? [],
          allowed_hosts: body.observed_hosts ?? [],
          updated: false,
        },
        { status: 201 },
      );
    }
    if (url.endsWith("/v1/vault/browser-fill") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        reference?: string;
        service?: string;
        current_host: string;
        fields: string[];
        encrypted_response_public_key: string;
      };
      const entry =
        (body.reference ? storedCredentials.get(body.reference) : undefined) ??
        [...storedCredentials.values()].find(
          (c) => body.service && c.service.toLowerCase() === body.service.toLowerCase(),
        );
      if (!entry) {
        return Response.json({ error: "credential_not_found" }, { status: 404 });
      }
      const currentHost = new URL(body.current_host).hostname;
      if (entry.login_hosts.length > 0 && !entry.login_hosts.includes(currentHost)) {
        return Response.json({ error: "host_not_allowed" }, { status: 403 });
      }
      const missing = body.fields.filter((field) => entry.fields[field] === undefined);
      if (missing.length > 0) {
        return Response.json({ error: "missing_fields", fields: missing }, { status: 400 });
      }
      const encrypted_fields: Record<string, string> = {};
      for (const field of body.fields) {
        const val = entry.fields[field]!;
        encrypted_fields[field] = publicEncrypt(
          {
            key: body.encrypted_response_public_key,
            padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          Buffer.from(val, "utf8"),
        ).toString("base64");
      }
      return Response.json({ reference: entry.reference, encrypted_fields });
    }
    if (url.endsWith("/v1/vault/e2e") && method === "GET") {
      return Response.json([
        { id: "card_m1_visa", label: "M1 Test Visa", last4: "4242", brand: "visa" },
      ]);
    }
    if (url.endsWith("/v1/pay/approvals") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        merchant: string;
        checkout_origin: string;
        amount_cents: number;
        currency: string;
        card_ref: string;
        operator_pubkey: string;
        item: string;
        reason: string;
      };
      approvalSeq += 1;
      const id = `appr_real_default_${approvalSeq}`;
      const nonce = `nonce_${approvalSeq}`;
      const agent = "m1-real-agent";
      const account_binding = "acct_m1_real";
      const expires_at = new Date(Date.now() + 60_000).toISOString();
      approvals.set(id, {
        id,
        merchant: body.merchant,
        checkout_origin: body.checkout_origin,
        amount_cents: body.amount_cents,
        currency: body.currency,
        nonce,
        card_ref: body.card_ref,
        operator_pubkey: body.operator_pubkey,
        account_binding,
        item: body.item,
        reason: body.reason,
        agent,
        expires_at,
        confirmed: false,
        pollCount: 0,
      });
      return Response.json({ id, nonce, agent, account_binding, expires_at }, { status: 201 });
    }
    const getMatch = /\/v1\/pay\/approvals\/([^/?]+)(?:\?.*)?$/.exec(url);
    if (getMatch !== null && method === "GET") {
      const rec = approvals.get(decodeURIComponent(getMatch[1]!));
      if (!rec) return Response.json({ error: "not_found" }, { status: 404 });
      rec.pollCount += 1;
      // Simulate a delayed human passkey approval: the first resumed poll is still
      // pending with no JWS/sealed card, and the second poll delivers the signed release.
      if (rec.pollCount < 2 && !rec.confirmed) {
        return Response.json({
          id: rec.id,
          status: "pending",
          merchant: rec.merchant,
          checkout_origin: rec.checkout_origin,
          amount_cents: rec.amount_cents,
          currency: rec.currency,
          nonce: rec.nonce,
          card_ref: rec.card_ref,
          operator_pubkey: rec.operator_pubkey,
          account_binding: rec.account_binding,
          jws: null,
          sealed_card: null,
          expires_at: rec.expires_at,
        });
      }
      if (!rec.candidate) {
        const pubkeyHash = createHash("sha256")
          .update(Buffer.from(rec.operator_pubkey, "base64url"))
          .digest("base64url");
        const payload = {
          account_binding: rec.account_binding,
          approval_id: rec.id,
          merchant: rec.merchant,
          checkout_origin: rec.checkout_origin,
          amount_cents: rec.amount_cents,
          currency: rec.currency,
          nonce: rec.nonce,
          card_ref: rec.card_ref,
          recipient_pubkey_hash: pubkeyHash,
          item: rec.item,
          reason: rec.reason,
          agent: rec.agent,
        };
        const canonical = vouchflowCanonicalize(payload);
        const aadBuf = createHash("sha256").update(canonical, "utf8").digest();
        const jws = await new SignJWT({
          payload_sha256: aadBuf.toString("base64url"),
          context: "purchase",
          confidence: "high",
          mandate_id: `mandate_${rec.id}`,
        })
          .setProtectedHeader({ alg: "RS256", kid: "m1-key" })
          .setIssuer("https://vouchflow.dev")
          .setAudience("customer_m1_test")
          .sign(vfPrivateKey);
        const sealed_card = await sealToRecipient(
          rec.operator_pubkey,
          new TextEncoder().encode(
            JSON.stringify({
              pan: SYNTHETIC_PAN,
              exp_month: "12",
              exp_year: "2029",
              name: "Alex Buyer",
              cvv: SYNTHETIC_CVV,
              billing: {
                line1: "123 Market St",
                city: "Testville",
                postal_code: "10001",
                country: "US",
              },
            }),
          ),
          new Uint8Array(aadBuf),
        );
        rec.candidate = { jws, sealed_card };
      }
      return Response.json({
        id: rec.id,
        status: rec.confirmed ? "approved" : "pending",
        merchant: rec.merchant,
        checkout_origin: rec.checkout_origin,
        amount_cents: rec.amount_cents,
        currency: rec.currency,
        nonce: rec.nonce,
        card_ref: rec.card_ref,
        operator_pubkey: rec.operator_pubkey,
        account_binding: rec.account_binding,
        jws: rec.candidate.jws,
        sealed_card: rec.candidate.sealed_card,
        expires_at: rec.expires_at,
      });
    }
    const confirmMatch = /\/v1\/pay\/approvals\/([^/?]+)\/confirm$/.exec(url);
    if (confirmMatch !== null && method === "POST") {
      const rec = approvals.get(decodeURIComponent(confirmMatch[1]!));
      if (!rec) return Response.json({ error: "not_found" }, { status: 404 });
      rec.confirmed = true;
      return Response.json({ status: "approved" });
    }
    return Response.json({ error: "not_found", url, merchantOrigin }, { status: 404 });
  }) as typeof fetch;

  const makeApi = () =>
    new ApiClient({
      apiBaseUrl: "https://api.m1.test",
      registryBaseUrl: "https://registry.m1.test",
      agentSessionToken: "tok_m1_real",
      accountId: "acct_m1_real",
      fetch: fetchMock,
    });

  return {
    fetchMock,
    makeApi,
    storedCredentials,
    cardReleaseOverrides: {
      fetch: fetchMock,
      vouchflowApiBase: "https://vouchflow.m1.test",
      vouchflowExpectedAudience: "customer_m1_test",
      pollIntervalMs: 10,
    },
  };
}

describe("Milestone 1 real-Chromium default-provider signup/login/checkout & compiled CLI session resume proof", () => {
  let sharedBrowser: Browser | undefined;
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    execFileSync("pnpm", ["build"], { cwd: MCP_PKG_ROOT, stdio: "pipe" });
    if (!existsSync(DIST_BIN)) {
      throw new Error(`build did not produce ${DIST_BIN}`);
    }
    if (CHROMIUM_EXECUTABLE !== undefined) {
      sharedBrowser = await chromium.launch({
        headless: true,
        executablePath: CHROMIUM_EXECUTABLE,
        args: ["--no-sandbox"],
      });
    }
  }, 120_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await sharedBrowser?.close();
  });

  it.runIf(CHROMIUM_EXECUTABLE !== undefined)(
    "completes real-Chromium signup capture, encrypted login, passkey HPKE checkout through the DEFAULT broker provider, and resumes a session across two compiled dist/bin.js CLI invocations",
    async () => {
      expect(sharedBrowser).toBeDefined();

      // 1. Cross-origin PCI server + merchant fixture server (login + checkout + same-origin iframe).
      const pciSubmissions: Array<{ pan: string; cvv: string }> = [];
      const pci = await listenHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/submit") {
          let body = "";
          req.on("data", (c: Buffer) => {
            body += c.toString("utf8");
          });
          req.on("end", () => {
            pciSubmissions.push(JSON.parse(body) as { pan: string; cvv: string });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ paid: true }));
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head>
    <style>
      html, body { margin: 0; padding: 12px; background: #ffffff; }
      input { display: block; width: 240px; height: 36px; font-size: 18px; margin-bottom: 10px; }
      button { display: block; width: 120px; height: 36px; }
    </style>
  </head>
  <body>
    <input id="pan" autocomplete="cc-number" />
    <input id="cvv" autocomplete="cc-csc" />
    <button id="pay" type="button">Pay</button>
    <script>
      document.getElementById("pay").addEventListener("click", async () => {
        const pan = document.getElementById("pan").value;
        const cvv = document.getElementById("cvv").value;
        await fetch("/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pan, cvv }),
        });
        document.body.dataset.paid = "1";
      });
    </script>
  </body>
</html>`);
      });
      cleanups.push(() => new Promise((r) => pci.server.close(() => r())));

      const loginSubmissions: Array<{ email: string; password: string }> = [];
      const merchant = await listenHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/api/login") {
          let body = "";
          req.on("data", (c: Buffer) => {
            body += c.toString("utf8");
          });
          req.on("end", () => {
            loginSubmissions.push(JSON.parse(body) as { email: string; password: string });
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ signedIn: true }));
          });
          return;
        }
        if (req.url === "/summary") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            `<!doctype html><html><body><div id="promo-price">Member credit value: $19.99</div><div id="total">$19.99</div></body></html>`,
          );
          return;
        }
        if (req.url === "/checkout") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html>
<html>
  <head>
    <title>M1 Checkout</title>
    <style>
      html, body { margin: 0; padding: 0; background: rgb(24, 48, 96); }
      #summary-frame { position: fixed; left: 20px; top: 10px; width: 200px; height: 40px; border: 0; }
      #pci-frame { position: fixed; left: 20px; top: 70px; width: 320px; height: 220px; border: 0; }
    </style>
  </head>
  <body>
    <h1 id="heading">Checkout Ready</h1>
    <iframe id="summary-frame" name="order-summary" src="/summary"></iframe>
    <iframe id="pci-frame" name="pci-card" src="${pci.origin}/card"></iframe>
  </body>
</html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head><title>M1 Login</title></head>
  <body>
    <input id="email" type="email" />
    <input id="password" type="password" />
    <button id="signin" type="button">Sign In</button>
    <script>
      document.getElementById("signin").addEventListener("click", async () => {
        const email = document.getElementById("email").value;
        const password = document.getElementById("password").value;
        await fetch("/api/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password }),
        });
        document.body.dataset.signedIn = "1";
      });
    </script>
  </body>
</html>`);
      });
      cleanups.push(() => new Promise((r) => merchant.server.close(() => r())));

      // 2. Real OperatorBroker using the DEFAULT shipped `createBrokerApiVaultProvider`
      //    (NO `replVaultProviderFactory` override!).
      const apiHarness = await createDefaultBrokerApiHarness(merchant.origin);

      let latestRealPage!: Awaited<
        ReturnType<Awaited<ReturnType<Browser["newContext"]>>["newPage"]>
      >;
      const makeControllerForPage = (
        ctx: Awaited<ReturnType<Browser["newContext"]>>,
        page: typeof latestRealPage,
      ) => {
        const ctrl = new BrowserController({ humanize: false });
        (ctrl as unknown as { processOwner: { context: unknown } }).processOwner.context = ctx;
        ctrl.page = page;
        ctrl.primaryPage = page;
        return ctrl;
      };

      const dir = mkdtempSync(join(tmpdir(), "ts-m1-real-default-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const walPath = join(dir, "m1.wal.sqlite");
      const createdInternalIds: string[] = [];

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.m1.test",
        ceremonyJournalPath: walPath,
        apiFactory: () => apiHarness.makeApi(),
        cardReleaseOverrides: apiHarness.cardReleaseOverrides,
      });

      const realStartTool: Tool = {
        name: "operate_start",
        description: "Real-Chromium operate_start for M1",
        inputSchema: z.object({ service_url: z.string() }).passthrough(),
        handler: async (args: Record<string, unknown>) => {
          const ctx = await sharedBrowser!.newContext({ viewport: { width: 640, height: 480 } });
          cleanups.push(() => ctx.close().catch(() => undefined));
          const page = await ctx.newPage();
          latestRealPage = page;
          const started = await startHarnessProvisionSession(
            {
              browser: makeControllerForPage(ctx, page),
              serviceUrl: String(args.service_url),
              initialObservation: "drive",
            },
            {
              observeSession: async () => {
                throw new Error("unused");
              },
              compactV2StartMetadata: () => ({}),
            },
          );
          createdInternalIds.push(started.session_id);
          return started;
        },
      } as unknown as Tool;
      const realFinishTool: Tool = {
        name: "operate_finish",
        description: "Real-Chromium operate_finish for M1",
        inputSchema: z
          .object({ session_id: z.string().optional(), outcome: z.string().optional() })
          .passthrough(),
        handler: async (args: Record<string, unknown>) => {
          const sid = String(args.session_id ?? "");
          if (sid) await finishProvisionSession(sid).catch(() => undefined);
          return { closed: true };
        },
      } as unknown as Tool;
      Object.defineProperty(broker, "tools", { value: [realStartTool, realFinishTool] });

      const listener = await listenBroker(sockPath, broker);
      cleanups.push(async () => {
        await listener.close();
        await broker.shutdown();
        for (const id of createdInternalIds) {
          await finishProvisionSession(id).catch(() => undefined);
        }
      });

      const forwarder = new OperatorForwarder(sockPath, guard);
      cleanups.push(() => forwarder.close());

      const server = await buildServer(
        apiHarness.makeApi(),
        undefined,
        undefined,
        guard,
        forwarder,
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "m1-real-default", version: "1.0.0" });
      await server.connect(serverTransport);
      await mcpClient.connect(clientTransport);
      cleanups.push(async () => {
        await mcpClient.close();
        await server.close();
      });

      const parseRepl = (res: Awaited<ReturnType<Client["callTool"]>>) =>
        JSON.parse(((res.content as Array<{ text: string }>)[0]?.text ?? "{}")) as {
          ok: boolean;
          sessionId?: string;
          value?: unknown;
          error?: { code: string; message: string };
          output: string;
          outputTruncated: boolean;
          receipts: Array<{ method: string; status: string }>;
          closed: boolean;
        };

      // 3. Turn 1 via MCP `repl` on DEFAULT broker provider:
      //    - Signup capture (`vault.capture`) persists credentials to API (`storeCredential`)
      //    - `vault.list()` sees persisted credential
      //    - `vault.login()` retrieves RSA-OAEP encrypted credentials via `browserFillCredential` and submits form!
      //    - Unsupported `vault.otp()` fails explicitly with `vault_otp_not_supported`!
      const turn1 = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: {
            url: `${merchant.origin}/login`,
            code: `
              const p = await browser.currentPage();
              const title = await page.evaluate("document.title");
              const captured = await vault.capture({
                name: "M1 Shop",
                origin: p.origin,
                kind: "login",
                fields: {
                  login: ${JSON.stringify(SYNTHETIC_LOGIN_USER)},
                  password: ${JSON.stringify(SYNTHETIC_LOGIN_PASS)},
                },
              });
              const creds = await vault.list({ service: "M1 Shop" });
              const loginRes = await vault.login({
                contextId: p.contextId,
                pageId: p.pageId,
                docGen: p.docGen,
                credentialId: creds[0].id,
                topOrigin: p.origin,
                fields: {
                  usernameTarget: { kind: "selector", selector: "#email" },
                  passwordTarget: { kind: "selector", selector: "#password" },
                  submitTarget: { kind: "selector", selector: "#signin" },
                },
              });
              let otpErr = null;
              try {
                await vault.otp({
                  contextId: p.contextId,
                  pageId: p.pageId,
                  docGen: p.docGen,
                  topOrigin: p.origin,
                  target: { kind: "selector", selector: "#email" },
                });
              } catch (e) {
                otpErr = e.code;
              }
              return { title, captured, credsCount: creds.length, loginRes, otpErr };
            `,
          },
        }),
      );
      expect(turn1.ok, JSON.stringify(turn1.error)).toBe(true);
      expect(turn1.sessionId).toBeTruthy();
      expect(turn1.value).toMatchObject({
        title: "M1 Login",
        captured: { stored: true },
        credsCount: 1,
        loginRes: { authenticated: true, fieldsFilled: 2, submitted: true },
        otpErr: "vault_otp_not_supported",
      });
      expect(apiHarness.storedCredentials.size).toBe(1);
      expect(JSON.stringify(turn1)).not.toContain(SYNTHETIC_LOGIN_PASS);

      await latestRealPage.waitForFunction(() => document.body.dataset.signedIn === "1", null, {
        timeout: 5_000,
      });
      expect(loginSubmissions).toEqual([
        { email: SYNTHETIC_LOGIN_USER, password: SYNTHETIC_LOGIN_PASS },
      ]);

      // 4. Turn 2 via MCP `repl` on DEFAULT broker provider:
      //    - Same-origin `page.evaluate()` and same-origin `frame.evaluate()` allowed (no taintedByEval!)
      //    - Cross-origin PCI `frame.evaluate()` blocked (`cross_origin_frame_evaluate_blocked`)
      //    - `vault.grant` runs REAL `executeCardReleaseApproval` (Vouchflow RS256 JWS + X25519 HPKE!)
      //    - `vault.pay` consumes the single-use released card and submits real cross-origin PCI iframe!
      const turn2 = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: {
            sessionId: turn1.sessionId!,
            url: `${merchant.origin}/checkout`,
            code: `
              const p = await browser.currentPage();
              const heading = await page.evaluate('document.getElementById("heading").textContent');
              const frames = await page.frames();
              const summary = frames.find((f) => f.frameUrl.includes("/summary"));
              const pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)});
              if (!summary || !pci) throw new Error("expected_frames_missing");

              const summaryTotal = await page.frame({ frameId: summary.frameId, framePath: summary.framePath })
                .evaluate('document.getElementById("total").textContent');

              let xoErrCode = null;
              try {
                await page.frame({ frameId: pci.frameId, framePath: pci.framePath }).evaluate("document.cookie");
              } catch (e) {
                xoErrCode = e.code;
              }

              const cards = await vault.cards();
              const baseGrantArgs = {
                kind: "payment",
                contextId: p.contextId,
                pageId: p.pageId,
                docGen: p.docGen,
                topOrigin: ${JSON.stringify(merchant.origin)},
                recipientFrameOrigin: pci.frameOrigin,
                frameId: pci.frameId,
                frameDocGen: pci.frameDocGen,
                detail: {
                  merchant: "M1 Shop",
                  amountCents: 1999,
                  currency: "USD",
                  cardId: cards[0].cardId,
                  item: "M1 Test Order",
                  reason: "Milestone 1 default provider checkout",
                  pollBudgetMs: 5000,
                },
              };
              const payFields = {
                panTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#pan",
                },
                cvvTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#cvv",
                },
                submitTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#pay",
                },
              };

              // A. Delayed passkey approval: first vault.grant returns pending link immediately
              //    without blocking, then resumed vault.grant waits boundedly for approval.
              const pending1 = await vault.grant(baseGrantArgs);
              if (pending1.approved !== false || pending1.status !== "approval_pending" || !pending1.approvalUrl) {
                throw new Error("expected_immediate_pending_link: " + JSON.stringify(pending1));
              }
              const granted1 = await vault.grant({ ...baseGrantArgs, approvalId: pending1.approvalId });

              // B1. Unreadable live payable total on the SAME page ("Calculating...") alongside
              //     an unrelated matching price ($19.99 in #promo-price) MUST refuse BEFORE card fill!
              await page.frame({ frameId: summary.frameId, framePath: summary.framePath })
                .evaluate('document.getElementById("total").textContent = "Calculating..."');
              let unreadableTotalCode = null;
              try {
                await vault.pay({
                  approvalId: granted1.approvalId,
                  cardId: cards[0].cardId,
                  submitIntentId: "intent_m1_unreadable_total",
                  contextId: p.contextId,
                  pageId: p.pageId,
                  docGen: p.docGen,
                  topOrigin: ${JSON.stringify(merchant.origin)},
                  recipientFrameOrigin: pci.frameOrigin,
                  frameId: pci.frameId,
                  framePath: pci.framePath,
                  frameDocGen: pci.frameDocGen,
                  amountCents: 1999,
                  currency: "USD",
                  fields: payFields,
                });
              } catch (e) {
                unreadableTotalCode = e.code;
              }
              return {
                heading,
                summaryTotal,
                xoErrCode,
                pending1,
                checkoutTerms: granted1.checkoutTerms,
                unreadableTotalCode,
              };
            `,
          },
        }),
      );
      expect(turn2.ok, JSON.stringify(turn2.error)).toBe(true);
      expect(JSON.stringify(turn2)).not.toContain(SYNTHETIC_PAN);
      const val2a = turn2.value as {
        heading: string;
        summaryTotal: string;
        xoErrCode: string;
        pending1: { approved: boolean; status: string; approvalId: string; approvalUrl: string };
        checkoutTerms: {
          merchant: string;
          origin: string;
          amountCents: number;
          currency: string;
          cardId: string;
        };
        unreadableTotalCode: string;
      };
      expect(val2a.heading).toBe("Checkout Ready");
      expect(val2a.summaryTotal).toBe("$19.99");
      expect(val2a.xoErrCode).toBe("cross_origin_frame_evaluate_blocked");
      expect(val2a.pending1.approved).toBe(false);
      expect(val2a.pending1.status).toBe("approval_pending");
      expect(val2a.pending1.approvalUrl).toContain(val2a.pending1.approvalId);
      expect(val2a.checkoutTerms).toMatchObject({
        merchant: "M1 Shop",
        origin: merchant.origin,
        amountCents: 1999,
        currency: "USD",
        cardId: "card_m1_visa",
      });
      expect(val2a.unreadableTotalCode).toBe("checkout_terms_mismatch");

      // Directly inspect the live Chromium PCI iframe DOM after unreadable total:
      // NO card fields were written and NO submit occurred!
      const livePciFrameAfterUnreadable = latestRealPage
        .frames()
        .find((f) => f.url().startsWith(pci.origin));
      expect(livePciFrameAfterUnreadable).toBeDefined();
      expect(await livePciFrameAfterUnreadable!.locator("#pan").inputValue()).toBe("");
      expect(await livePciFrameAfterUnreadable!.locator("#cvv").inputValue()).toBe("");
      expect(pciSubmissions).toHaveLength(0);

      // 4a-2. B2: Changed live payable total ($29.99) alongside an unrelated matching price
      //       ($19.99 in #promo-price) while keeping original RPC arguments (1999 USD)
      //       MUST refuse BEFORE card fill or submit!
      const turn2ChangedTotal = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: {
            sessionId: turn1.sessionId!,
            code: `
              const p = await browser.currentPage();
              const frames = await page.frames();
              const summary = frames.find((f) => f.frameUrl.includes("/summary"));
              const pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)});
              if (!summary || !pci) throw new Error("expected_frames_missing");
              await page.frame({ frameId: summary.frameId, framePath: summary.framePath })
                .evaluate('document.getElementById("total").textContent = "$19.99"');
              const cards = await vault.cards();
              const grantArgs = {
                kind: "payment",
                contextId: p.contextId,
                pageId: p.pageId,
                docGen: p.docGen,
                topOrigin: ${JSON.stringify(merchant.origin)},
                recipientFrameOrigin: pci.frameOrigin,
                frameId: pci.frameId,
                frameDocGen: pci.frameDocGen,
                detail: {
                  merchant: "M1 Shop",
                  amountCents: 1999,
                  currency: "USD",
                  cardId: cards[0].cardId,
                  item: "M1 Test Order",
                  reason: "Milestone 1 changed total with unrelated matching price",
                  pollBudgetMs: 5000,
                },
              };
              const pending = await vault.grant(grantArgs);
              const granted = await vault.grant({ ...grantArgs, approvalId: pending.approvalId });
              // Mutate payable total to $29.99 while #promo-price still shows "$19.99".
              await page.frame({ frameId: summary.frameId, framePath: summary.framePath })
                .evaluate('document.getElementById("total").textContent = "$29.99"');
              let changedTotalCode = null;
              try {
                await vault.pay({
                  approvalId: granted.approvalId,
                  cardId: cards[0].cardId,
                  submitIntentId: "intent_m1_changed_total_with_promo",
                  contextId: p.contextId,
                  pageId: p.pageId,
                  docGen: p.docGen,
                  topOrigin: ${JSON.stringify(merchant.origin)},
                  recipientFrameOrigin: pci.frameOrigin,
                  frameId: pci.frameId,
                  framePath: pci.framePath,
                  frameDocGen: pci.frameDocGen,
                  amountCents: 1999,
                  currency: "USD",
                  fields: {
                    panTarget: {
                      kind: "frame",
                      frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                      selector: "#pan",
                    },
                    cvvTarget: {
                      kind: "frame",
                      frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                      selector: "#cvv",
                    },
                    submitTarget: {
                      kind: "frame",
                      frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                      selector: "#pay",
                    },
                  },
                });
              } catch (e) {
                changedTotalCode = e.code;
              }
              return { changedTotalCode };
            `,
          },
        }),
      );
      expect(turn2ChangedTotal.ok, JSON.stringify(turn2ChangedTotal.error)).toBe(true);
      expect((turn2ChangedTotal.value as { changedTotalCode: string }).changedTotalCode).toBe(
        "checkout_terms_mismatch",
      );
      const livePciFrameAfterDrift = latestRealPage
        .frames()
        .find((f) => f.url().startsWith(pci.origin));
      expect(livePciFrameAfterDrift).toBeDefined();
      expect(await livePciFrameAfterDrift!.locator("#pan").inputValue()).toBe("");
      expect(await livePciFrameAfterDrift!.locator("#cvv").inputValue()).toBe("");
      expect(pciSubmissions).toHaveLength(0);

      // 4b. Restore live checkout total ($19.99), verify URL drift refusal, then complete valid payment.
      const turn2b = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: {
            sessionId: turn1.sessionId!,
            code: `
              const p = await browser.currentPage();
              const frames = await page.frames();
              const summary = frames.find((f) => f.frameUrl.includes("/summary"));
              const pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)});
              if (!summary || !pci) throw new Error("expected_frames_missing");
              await page.frame({ frameId: summary.frameId, framePath: summary.framePath })
                .evaluate('document.getElementById("total").textContent = "$19.99"');
              const cards = await vault.cards();
              const baseGrantArgs = {
                kind: "payment",
                contextId: p.contextId,
                pageId: p.pageId,
                docGen: p.docGen,
                topOrigin: ${JSON.stringify(merchant.origin)},
                recipientFrameOrigin: pci.frameOrigin,
                frameId: pci.frameId,
                frameDocGen: pci.frameDocGen,
                detail: {
                  merchant: "M1 Shop",
                  amountCents: 1999,
                  currency: "USD",
                  cardId: cards[0].cardId,
                  item: "M1 Test Order",
                  reason: "Milestone 1 default provider checkout",
                  pollBudgetMs: 5000,
                },
              };
              const payFields = {
                panTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#pan",
                },
                cvvTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#cvv",
                },
                submitTarget: {
                  kind: "frame",
                  frame: { frameId: pci.frameId, framePath: pci.framePath, frameOrigin: pci.frameOrigin, frameUrl: pci.frameUrl, frameDocGen: pci.frameDocGen },
                  selector: "#pay",
                },
              };

              // C. Live checkout URL change between grant and pay MUST refuse before card release!
              const pending2 = await vault.grant(baseGrantArgs);
              const granted2 = await vault.grant({ ...baseGrantArgs, approvalId: pending2.approvalId });
              await page.navigate(${JSON.stringify(`${merchant.origin}/checkout?order=tampered`)});
              let urlDriftCode = null;
              try {
                await vault.pay({
                  approvalId: granted2.approvalId,
                  cardId: cards[0].cardId,
                  submitIntentId: "intent_m1_url_drift",
                  contextId: p.contextId,
                  pageId: p.pageId,
                  docGen: p.docGen,
                  topOrigin: ${JSON.stringify(merchant.origin)},
                  recipientFrameOrigin: pci.frameOrigin,
                  frameId: pci.frameId,
                  framePath: pci.framePath,
                  frameDocGen: pci.frameDocGen,
                  amountCents: 1999,
                  currency: "USD",
                  fields: payFields,
                });
              } catch (e) {
                urlDriftCode = e.code;
              }
              await page.navigate(${JSON.stringify(`${merchant.origin}/checkout`)});

              // D. Valid checkout with matching signed terms succeeds through default provider!
              const pFinal = await page.handle();
              let pciFinal = null;
              for (let i = 0; i < 30; i += 1) {
                const finalFrames = await page.frames();
                pciFinal = finalFrames.find((f) => f.framePath !== "main" && f.frameOrigin === ${JSON.stringify(pci.origin)});
                if (pciFinal) break;
                await new Promise((r) => setTimeout(r, 100));
              }
              if (!pciFinal) throw new Error("missing_pci_frame_after_restore");
              const finalGrantArgs = {
                ...baseGrantArgs,
                contextId: pFinal.contextId,
                pageId: pFinal.pageId,
                docGen: pFinal.docGen,
                recipientFrameOrigin: pciFinal.frameOrigin,
                frameId: pciFinal.frameId,
                frameDocGen: pciFinal.frameDocGen,
              };
              const finalPayFields = {
                panTarget: {
                  kind: "frame",
                  frame: { frameId: pciFinal.frameId, framePath: pciFinal.framePath, frameOrigin: pciFinal.frameOrigin, frameUrl: pciFinal.frameUrl, frameDocGen: pciFinal.frameDocGen },
                  selector: "#pan",
                },
                cvvTarget: {
                  kind: "frame",
                  frame: { frameId: pciFinal.frameId, framePath: pciFinal.framePath, frameOrigin: pciFinal.frameOrigin, frameUrl: pciFinal.frameUrl, frameDocGen: pciFinal.frameDocGen },
                  selector: "#cvv",
                },
                submitTarget: {
                  kind: "frame",
                  frame: { frameId: pciFinal.frameId, framePath: pciFinal.framePath, frameOrigin: pciFinal.frameOrigin, frameUrl: pciFinal.frameUrl, frameDocGen: pciFinal.frameDocGen },
                  selector: "#pay",
                },
              };
              const pending3 = await vault.grant(finalGrantArgs);
              const grant = await vault.grant({ ...finalGrantArgs, approvalId: pending3.approvalId });
              const paid = await vault.pay({
                approvalId: grant.approvalId,
                cardId: cards[0].cardId,
                submitIntentId: "intent_m1_default_checkout",
                contextId: pFinal.contextId,
                pageId: pFinal.pageId,
                docGen: pFinal.docGen,
                topOrigin: ${JSON.stringify(merchant.origin)},
                recipientFrameOrigin: pciFinal.frameOrigin,
                frameId: pciFinal.frameId,
                framePath: pciFinal.framePath,
                frameDocGen: pciFinal.frameDocGen,
                amountCents: 1999,
                currency: "USD",
                fields: finalPayFields,
              });
              const shot = await page.screenshot();
              return {
                checkoutTerms: grant.checkoutTerms,
                urlDriftCode,
                approvalId: grant.approvalId,
                paid,
                shotBase64: shot.image,
              };
            `,
          },
        }),
      );
      expect(turn2b.ok, JSON.stringify(turn2b.error)).toBe(true);
      expect(JSON.stringify(turn2b)).not.toContain(SYNTHETIC_PAN);
      const val = turn2b.value as {
        checkoutTerms: {
          merchant: string;
          origin: string;
          amountCents: number;
          currency: string;
          cardId: string;
        };
        urlDriftCode: string;
        approvalId: string;
        paid: { submitted: boolean; approvalId: string; dispatchCount: number };
        shotBase64: string;
      };
      const nonImageText = JSON.stringify({
        heading: val2a.heading,
        summaryTotal: val2a.summaryTotal,
        xoErrCode: val2a.xoErrCode,
        pending1: val2a.pending1,
        checkoutTerms: val.checkoutTerms,
        unreadableTotalCode: val2a.unreadableTotalCode,
        urlDriftCode: val.urlDriftCode,
        approvalId: val.approvalId,
        paid: val.paid,
        output: turn2b.output,
        error: turn2b.error,
        receiptMessages: turn2b.receipts.map((r) => (r as { message?: string }).message ?? ""),
      });
      expect(nonImageText).not.toContain(SYNTHETIC_PAN);
      expect(nonImageText).not.toContain(SYNTHETIC_CVV);
      expect(["checkout_terms_mismatch", "stale_doc_gen"]).toContain(val.urlDriftCode);
      expect(val.approvalId).toMatch(/^appr_real_default_/);
      expect(val.paid).toMatchObject({
        submitted: true,
        approvalId: val.approvalId,
        dispatchCount: 1,
      });

      const realPciFrame = latestRealPage.frames().find((f) => f.url().startsWith(pci.origin));
      expect(realPciFrame).toBeDefined();
      await realPciFrame!.waitForFunction(() => document.body.dataset.paid === "1", null, {
        timeout: 5_000,
      });
      expect(pciSubmissions).toEqual([{ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV }]);

      // Verify PNG screenshot masked card fields cleanly.
      const pngBuf = Buffer.from(val.shotBase64, "base64");
      const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });
      const sampleRgb = (x: number, y: number): [number, number, number] => {
        const idx = (Math.round(y) * info.width + Math.round(x)) * info.channels;
        return [data[idx]!, data[idx + 1]!, data[idx + 2]!];
      };
      const panBox = await realPciFrame!.locator("#pan").boundingBox();
      expect(panBox).not.toBeNull();
      expect(sampleRgb(panBox!.x + panBox!.width / 2, panBox!.y + panBox!.height / 2)).toEqual([
        232, 232, 232,
      ]);
      expect(sampleRgb(5, 5)).toEqual([24, 48, 96]);

      // Close MCP session cleanly.
      const turn3 = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: { sessionId: turn1.sessionId!, code: "return 'bye';", close: true },
        }),
      );
      expect(turn3.ok).toBe(true);
      expect(turn3.closed).toBe(true);

      // 5. Two compiled `dist/bin.js` CLI invocations proving broker-authorized `--session` handoff & resume!
      const cliHome = mkdtempSync(join(tmpdir(), "ts-m1-cli-resume-"));
      tempDirs.push(cliHome);
      const cfgDir = join(cliHome, ".config", "trusty-squire");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        join(cfgDir, "session.json"),
        JSON.stringify({
          account_id: "acct_m1_real",
          agent_session_token: "tok_m1_real",
          api_base_url: "https://api.m1.test",
          saved_at: new Date().toISOString(),
        }),
      );
      const cliEnv = {
        HOME: cliHome,
        XDG_CONFIG_HOME: join(cliHome, ".config"),
        TRUSTY_SQUIRE_AGENT_IDENTITY: "cli-resume-agent",
      };

      // Invocation 1: compiled `dist/bin.js repl --url` opens session, mutates live page state, hands off on exit.
      const cli1 = await spawnCompiledCli(
        [
          "repl",
          "--url",
          `${merchant.origin}/checkout`,
          "-e",
          `
            await page.evaluate('window.__m1ResumeMarker = "persisted-across-cli-processes"');
            return { step: 1 };
          `,
          "--json",
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(cli1.exitCode, cli1.stderr || cli1.stdout).toBe(CLI_EXIT_OK);
      const cli1Json = JSON.parse(cli1.stdout) as {
        ok: boolean;
        sessionId: string;
        resumeToken: string;
        closed: boolean;
        value: { step: number };
      };
      expect(cli1Json.ok).toBe(true);
      expect(cli1Json.closed).toBe(false);
      expect(cli1Json.sessionId).toBeTruthy();
      expect(cli1Json.resumeToken).toBeTruthy();

      // Same agent & account WITHOUT `--resume-token` MUST be refused!
      const missingTokenResume = await spawnCompiledCli(
        [
          "repl",
          "--session",
          cli1Json.sessionId,
          "-e",
          "return 1;",
          "--json",
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(missingTokenResume.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(missingTokenResume.stdout).error.code).toBe("unauthorized_principal");

      // Same agent & account WITH INVALID `--resume-token` MUST be refused!
      const invalidTokenResume = await spawnCompiledCli(
        [
          "repl",
          "--session",
          cli1Json.sessionId,
          "--resume-token",
          "invalid-resume-token",
          "-e",
          "return 1;",
          "--json",
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(invalidTokenResume.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(invalidTokenResume.stdout).error.code).toBe("unauthorized_principal");

      // Unauthorized caller (different agent identity, even with valid token) MUST be refused!
      const unauthorizedResume = await spawnCompiledCli(
        [
          "repl",
          "--session",
          cli1Json.sessionId,
          "--resume-token",
          cli1Json.resumeToken,
          "-e",
          "return 1;",
          "--json",
          "--socket",
          sockPath,
        ],
        { ...cliEnv, TRUSTY_SQUIRE_AGENT_IDENTITY: "different-agent" },
      );
      expect(unauthorizedResume.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(unauthorizedResume.stdout).error.code).toBe("unauthorized_principal");

      // Invocation 2: compiled `dist/bin.js repl --session <id> --close` resumes EXACT live Chromium page!
      const cli2 = await spawnCompiledCli(
        [
          "repl",
          "--session",
          cli1Json.sessionId,
          "--resume-token",
          cli1Json.resumeToken,
          "-e",
          `
            const marker = await page.evaluate('window.__m1ResumeMarker');
            const heading = await page.evaluate('document.getElementById("heading").textContent');
            return { marker, heading };
          `,
          "--close",
          "--json",
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(cli2.exitCode, cli2.stderr || cli2.stdout).toBe(CLI_EXIT_OK);
      const cli2Json = JSON.parse(cli2.stdout) as {
        ok: boolean;
        closed: boolean;
        value: { marker: string; heading: string };
      };
      expect(cli2Json.ok).toBe(true);
      expect(cli2Json.closed).toBe(true);
      expect(cli2Json.value).toEqual({
        marker: "persisted-across-cli-processes",
        heading: "Checkout Ready",
      });

      // Invocation 3: attempting to resume after `--close` fails cleanly with `stale_lease`.
      const cli3 = await spawnCompiledCli(
        ["repl", "--session", cli1Json.sessionId, "-e", "return 1;", "--json", "--socket", sockPath],
        cliEnv,
      );
      expect(cli3.exitCode).toBe(CLI_EXIT_RUNTIME_ERROR);
      expect(JSON.parse(cli3.stdout).error.code).toBe("stale_lease");

      // 6. Plain-text and interactive compiled `dist/bin.js` CLI sessions emit usable handoff
      //    details (`--session` + `--resume-token`) that a subsequent invocation can resume!
      const plain1 = await spawnCompiledCli(
        [
          "repl",
          "--url",
          `${merchant.origin}/checkout`,
          "-e",
          `
            await page.evaluate('window.__m1PlainMarker = "plain-then-interactive"');
            return "plain-step-1";
          `,
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(plain1.exitCode, plain1.stderr || plain1.stdout).toBe(CLI_EXIT_OK);
      expect(plain1.stdout.trim()).toBe("plain-step-1");
      const plainMatch = plain1.stderr.match(/--session\s+(\S+)\s+--resume-token\s+(\S+)/);
      expect(plainMatch, `Expected plain-text handoff details in stderr: ${plain1.stderr}`).not.toBeNull();
      const plainSessionId = plainMatch![1]!;
      const plainResumeToken = plainMatch![2]!;

      // Resume in interactive compiled `dist/bin.js repl -i` (plain-text interactive mode),
      // read/update the live page marker, exit cleanly, and parse the NEW handoff token!
      const interactive1 = await spawnCompiledCli(
        [
          "repl",
          "-i",
          "--session",
          plainSessionId,
          "--resume-token",
          plainResumeToken,
          "--socket",
          sockPath,
        ],
        cliEnv,
        `await page.evaluate('window.__m1PlainMarker += ":interactive-ok"')\nreturn await page.evaluate('window.__m1PlainMarker')\n.exit\n`,
      );
      expect(interactive1.exitCode, interactive1.stderr || interactive1.stdout).toBe(CLI_EXIT_OK);
      expect(interactive1.stdout).toContain("plain-then-interactive:interactive-ok");
      const interactiveMatch = interactive1.stderr.match(
        /--session\s+(\S+)\s+--resume-token\s+(\S+)/,
      );
      expect(
        interactiveMatch,
        `Expected interactive handoff details in stderr: ${interactive1.stderr}`,
      ).not.toBeNull();
      const interactiveSessionId = interactiveMatch![1]!;
      const interactiveResumeToken = interactiveMatch![2]!;
      expect(interactiveSessionId).toBe(plainSessionId);
      expect(interactiveResumeToken).not.toBe(plainResumeToken);

      // Final compiled invocation resumes using the interactive handoff details and closes!
      const afterInteractive = await spawnCompiledCli(
        [
          "repl",
          "--session",
          interactiveSessionId,
          "--resume-token",
          interactiveResumeToken,
          "-e",
          `return await page.evaluate('window.__m1PlainMarker');`,
          "--close",
          "--socket",
          sockPath,
        ],
        cliEnv,
      );
      expect(
        afterInteractive.exitCode,
        afterInteractive.stderr || afterInteractive.stdout,
      ).toBe(CLI_EXIT_OK);
      expect(afterInteractive.stdout.trim()).toBe("plain-then-interactive:interactive-ok");
    },
    60_000,
  );
});
