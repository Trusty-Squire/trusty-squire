import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../api-client.js";
import { CLI_EXIT_OK, runReplCli } from "../../../cli/repl-cli.js";
import { buildServer } from "../../../server.js";
import type { SessionGuard } from "../../../session-guard.js";
import { z, type Tool } from "../../../tools/index.js";
import { BrowserController } from "../../browser.js";
import { OperatorForwarder } from "../../broker/forwarder.js";
import { OperatorBroker } from "../../broker/operator.js";
import { listenBroker } from "../../broker/transport.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../../session/lifecycle.js";
import type { ReplVaultProvider } from "../index.js";

const SYNTHETIC_LOGIN_USER = "alex@m1.example";
const SYNTHETIC_LOGIN_PASS = "SuperSecretLogin!2026";
const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";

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

const guard: SessionGuard = {
  bind: async () => ({
    account_id: "acct_m1_real",
    agent_session_token: "tok_m1_real",
    api_base_url: "https://api.trustysquire.invalid",
    saved_at: new Date().toISOString(),
  }),
  inspect: async () => ({ problem: null }),
  boundAccountId: () => "acct_m1_real",
} as unknown as SessionGuard;

function makeMockApi(): ApiClient {
  return {
    setRequestingAgent: vi.fn(),
    listCredentials: vi.fn().mockResolvedValue({ credentials: [] }),
    listPaymentCards: vi.fn().mockResolvedValue([]),
  } as unknown as ApiClient;
}

function createRealBrowserVault(merchantOrigin: string): {
  vault: ReplVaultProvider;
  capturedEntries: Array<{ name: string; origin: string; kind: string }>;
} {
  const capturedEntries: Array<{ name: string; origin: string; kind: string }> = [];
  const vault: ReplVaultProvider = {
    list: async () => [
      {
        id: "cred_m1_login",
        service: "M1 Shop",
        kind: "login",
        usernameHint: SYNTHETIC_LOGIN_USER,
        origins: [merchantOrigin],
      },
    ],
    cards: async () => [
      {
        cardId: "card_m1_visa",
        brand: "visa",
        last4: "4242",
        expMonth: "12",
        expYear: "2029",
        label: "M1 Test Visa",
      },
    ],
    resolveLoginSecret: async (credentialId, topOrigin) =>
      credentialId === "cred_m1_login" && topOrigin === merchantOrigin
        ? { username: SYNTHETIC_LOGIN_USER, password: SYNTHETIC_LOGIN_PASS }
        : null,
    resolveOtpSecret: async () => null,
    resolveCardSecret: async (cardId) =>
      cardId === "card_m1_visa"
        ? {
            pan: SYNTHETIC_PAN,
            cvv: SYNTHETIC_CVV,
            expMonth: "12",
            expYear: "2029",
            holder: "Alex Buyer",
          }
        : null,
    requestApproval: async () => ({ approved: true }),
    capture: async (params) => {
      capturedEntries.push({ name: params.name, origin: params.origin, kind: params.kind });
      return { entryId: `cap_${capturedEntries.length}`, stored: true };
    },
  };
  return { vault, capturedEntries };
}

describe("Milestone 1 real-Chromium MCP repl tool & CLI end-to-end proof", () => {
  let sharedBrowser: Browser | undefined;
  const cleanups: Array<() => Promise<void>> = [];
  const tempDirs: string[] = [];

  beforeAll(async () => {
    if (CHROMIUM_EXECUTABLE !== undefined) {
      sharedBrowser = await chromium.launch({
        headless: true,
        executablePath: CHROMIUM_EXECUTABLE,
        args: ["--no-sandbox"],
      });
    }
  });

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
    "drives real-browser login, same-origin page.evaluate, cross-origin frame.evaluate refusal, PCI checkout via MCP repl tool, and CLI mcp exec",
    async () => {
      expect(sharedBrowser).toBeDefined();

      // 1. Start cross-origin PCI fixture server + merchant fixture server (login + checkout + same-origin iframe).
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
          res.end(`<!doctype html><html><body><div id="total">$19.99</div></body></html>`);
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

      // 2. Real Chromium contexts + helper to open fresh BrowserController per session.
      let latestRealPage!: Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["newPage"]>>;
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

      const dir = mkdtempSync(join(tmpdir(), "ts-m1-real-browser-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const walPath = join(dir, "m1.wal.sqlite");
      const { vault, capturedEntries } = createRealBrowserVault(merchant.origin);
      const createdInternalIds: string[] = [];

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        ceremonyJournalPath: walPath,
        replVaultProviderFactory: () => vault,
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
        inputSchema: z.object({ session_id: z.string().optional(), outcome: z.string().optional() }).passthrough(),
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

      const server = await buildServer(makeMockApi(), undefined, undefined, guard, forwarder);
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "m1-real-browser", version: "1.0.0" });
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

      // 3. Turn 1 via MCP `repl`: open login page, verify same-origin page.evaluate, vault.login + vault.capture.
      const turn1Raw = await mcpClient.callTool({
        name: "repl",
        arguments: {
          url: `${merchant.origin}/login`,
          code: `
            const p = await browser.currentPage();
            const title = await page.evaluate("document.title");
            const creds = await vault.list();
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
            const captured = await vault.capture({
              name: "m1-session-note",
              origin: p.origin,
              kind: "note",
            });
            return { title, loginRes, captured };
          `,
        },
      });
      const turn1 = parseRepl(turn1Raw);
      expect(turn1.ok, JSON.stringify(turn1.error)).toBe(true);
      expect(turn1.sessionId).toBeTruthy();
      expect(turn1.closed).toBe(false);
      expect(turn1.value).toMatchObject({
        title: "M1 Login",
        loginRes: { authenticated: true, fieldsFilled: 2, submitted: true },
        captured: { stored: true },
      });
      expect(turn1.receipts.map((r) => r.method)).toEqual(
        expect.arrayContaining(["browser.currentPage", "page.evaluate", "vault.list", "vault.login", "vault.capture"]),
      );
      expect(JSON.stringify(turn1)).not.toContain(SYNTHETIC_LOGIN_PASS);
      expect(capturedEntries).toHaveLength(1);

      await latestRealPage.waitForFunction(() => document.body.dataset.signedIn === "1", null, {
        timeout: 5_000,
      });
      expect(loginSubmissions).toEqual([
        { email: SYNTHETIC_LOGIN_USER, password: SYNTHETIC_LOGIN_PASS },
      ]);

      // 4. Turn 2 via MCP `repl` on SAME sessionId: navigate to /checkout, prove:
      //    - same-origin page.evaluate() is allowed (no taintedByEval!)
      //    - same-origin frame.evaluate() is allowed
      //    - cross-origin PCI frame.evaluate() is hard-refused
      //    - vault.grant + vault.pay succeeds in real cross-origin PCI iframe AFTER page.evaluate()!
      //    - masked PNG screenshot masks #pan and #cvv while keeping page background intact
      const turn2Raw = await mcpClient.callTool({
        name: "repl",
        arguments: {
          sessionId: turn1.sessionId!,
          url: `${merchant.origin}/checkout`,
          code: `
            const p = await browser.currentPage();
            const heading = await page.evaluate('document.getElementById("heading").textContent');
            let frames = await page.frames();
            const summary = frames.find((f) => f.framePath.includes("order-summary") || f.frameUrl.includes("/summary"));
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

            await vault.grant({
              approvalId: "appr_m1_real_checkout",
              kind: "payment",
              contextId: p.contextId,
              pageId: p.pageId,
              docGen: p.docGen,
              topOrigin: ${JSON.stringify(merchant.origin)},
              recipientFrameOrigin: pci.frameOrigin,
              frameId: pci.frameId,
              frameDocGen: pci.frameDocGen,
            });
            const paid = await vault.pay({
              approvalId: "appr_m1_real_checkout",
              cardId: "card_m1_visa",
              submitIntentId: "intent_m1_real_checkout",
              contextId: p.contextId,
              pageId: p.pageId,
              docGen: p.docGen,
              topOrigin: ${JSON.stringify(merchant.origin)},
              recipientFrameOrigin: pci.frameOrigin,
              frameId: pci.frameId,
              framePath: pci.framePath,
              frameDocGen: pci.frameDocGen,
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
            const shot = await page.screenshot();
            return { heading, summaryTotal, xoErrCode, paid, shotBase64: shot.image };
          `,
        },
      });
      const turn2 = parseRepl(turn2Raw);
      expect(turn2.ok, JSON.stringify(turn2.error)).toBe(true);
      expect(turn2.closed).toBe(false);
      expect(JSON.stringify(turn2)).not.toContain(SYNTHETIC_PAN);
      expect(JSON.stringify(turn2)).not.toContain(SYNTHETIC_CVV);

      const val = turn2.value as {
        heading: string;
        summaryTotal: string;
        xoErrCode: string;
        paid: { submitted: boolean; approvalId: string; dispatchCount: number };
        shotBase64: string;
      };
      expect(val.heading).toBe("Checkout Ready");
      expect(val.summaryTotal).toBe("$19.99");
      expect(val.xoErrCode).toBe("cross_origin_frame_evaluate_blocked");
      expect(val.paid).toMatchObject({
        submitted: true,
        approvalId: "appr_m1_real_checkout",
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

      // 5. Turn 3: close session with `close: true`, then verify closed session cannot be reused.
      const turn3 = parseRepl(
        await mcpClient.callTool({
          name: "repl",
          arguments: {
            sessionId: turn1.sessionId!,
            code: "return 'closing';",
            close: true,
          },
        }),
      );
      expect(turn3.ok).toBe(true);
      expect(turn3.closed).toBe(true);
      expect(turn3.value).toBe("closing");

      const afterClose = await mcpClient.callTool({
        name: "repl",
        arguments: { sessionId: turn1.sessionId!, code: "return 1" },
      });
      expect(afterClose.isError).toBe(true);
      expect(
        JSON.parse(((afterClose.content as Array<{ text: string }>)[0]?.text ?? "{}")).error.code,
      ).toBe("stale_lease");

      // 6. Verify CLI `mcp exec --url` against the same live broker + real Chromium!
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let cliOut = "";
      stdout.on("data", (c: Buffer) => {
        cliOut += c.toString("utf8");
      });
      const cliCode = await runReplCli(
        [
          "exec",
          "--url",
          `${merchant.origin}/checkout`,
          "-e",
          `
            const heading = await page.evaluate('document.getElementById("heading").textContent');
            return { heading };
          `,
          "--json",
          "--socket",
          sockPath,
        ],
        {
          stdin: new PassThrough().end(),
          stdout,
          stderr,
          isTTY: false,
          env: {},
          guard,
        },
      );
      expect(cliCode, `cliOut=${cliOut}`).toBe(CLI_EXIT_OK);
      expect(JSON.parse(cliOut)).toMatchObject({
        ok: true,
        value: { heading: "Checkout Ready" },
      });
    },
    45_000,
  );
});
