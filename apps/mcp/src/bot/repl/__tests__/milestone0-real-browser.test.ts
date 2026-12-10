import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z, type Tool } from "../../../tools/index.js";
import { BrowserController } from "../../browser.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../../session/lifecycle.js";
import { createWireReplWorkerHost, type ReplVaultProvider, type ReplWorkerHost } from "../index.js";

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

function createRealBrowserVault(): ReplVaultProvider {
  return {
    list: async () => [],
    cards: async () => [
      {
        cardId: "card_visa_4242",
        brand: "visa",
        last4: "4242",
        expMonth: "12",
        expYear: "2029",
        label: "Real Browser Test Visa",
      },
    ],
    resolveLoginSecret: async () => null,
    resolveOtpSecret: async () => null,
    resolveCardSecret: async (cardId) =>
      cardId === "card_visa_4242"
        ? {
            pan: SYNTHETIC_PAN,
            cvv: SYNTHETIC_CVV,
            expMonth: "12",
            expYear: "2029",
            holder: "Alex Buyer",
          }
        : null,
    requestApproval: async () => ({ approved: true }),
  };
}

describe("Milestone 0 real-Chromium composed broker proof", () => {
  let sharedBrowser: Browser | undefined;
  const openCleanups: Array<() => Promise<void>> = [];
  const openHosts: ReplWorkerHost[] = [];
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
    while (openHosts.length > 0) {
      await openHosts.pop()!.close();
    }
    while (openCleanups.length > 0) {
      await openCleanups.pop()!();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await sharedBrowser?.close();
  });

  it.runIf(CHROMIUM_EXECUTABLE !== undefined)(
    "executes real Chromium cross-origin PCI payment, masked PNG screenshot compositing, and real iframe replacement rejection through normal OperatorBroker open",
    async () => {
      expect(sharedBrowser).toBeDefined();

      // 1. Start two distinct localhost origins (merchant top frame + cross-origin PCI iframe).
      const pciSubmissions: Array<{ pan: string; cvv: string }> = [];
      const pci = await listenHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/submit") {
          let body = "";
          req.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
          });
          req.on("end", () => {
            try {
              pciSubmissions.push(JSON.parse(body) as { pan: string; cvv: string });
            } catch {
              // Ignore malformed test body.
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head>
    <style>
      html, body { margin: 0; padding: 12px; background: #ffffff; font-family: sans-serif; }
      input { display: block; width: 260px; height: 40px; font-size: 20px; color: #000000; background: #ffffff; border: 1px solid #333; margin-bottom: 12px; }
      button { display: block; width: 140px; height: 38px; font-size: 16px; }
    </style>
  </head>
  <body>
    <input id="pan" name="cardnumber" autocomplete="cc-number" />
    <input id="cvv" name="cvc" autocomplete="cc-csc" />
    <button id="pay" type="button">Pay Now</button>
    <script>
      document.getElementById("pay").addEventListener("click", async () => {
        const pan = document.getElementById("pan").value;
        const cvv = document.getElementById("cvv").value;
        await fetch("/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pan, cvv }),
        });
        document.body.dataset.submitted = "1";
      });
    </script>
  </body>
</html>`);
      });
      openCleanups.push(
        () =>
          new Promise<void>((resolve) => {
            pci.server.close(() => resolve());
          }),
      );

      const merchant = await listenHttpServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head>
    <style>
      html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: rgb(24, 48, 96); }
      iframe { position: fixed; left: 40px; top: 40px; width: 340px; height: 220px; border: 0; }
    </style>
  </head>
  <body>
    <iframe id="pci-frame" name="pci-card" src="${pci.origin}/card-form"></iframe>
  </body>
</html>`);
      });
      openCleanups.push(
        () =>
          new Promise<void>((resolve) => {
            merchant.server.close(() => resolve());
          }),
      );

      // 2. Open a real Chromium context + page and attach to a real BrowserController.
      const context = await sharedBrowser!.newContext({ viewport: { width: 640, height: 480 } });
      const realPage = await context.newPage();
      openCleanups.push(async () => {
        await context.close();
      });

      const controller = new BrowserController({ humanize: false });
      (controller as unknown as { processOwner: { context: unknown } }).processOwner.context =
        context;
      controller.page = realPage;
      controller.primaryPage = realPage;

      // 3. Start real OperatorBroker with durable SQLite WAL over a real Unix socket.
      const dir = mkdtempSync(join(tmpdir(), "ts-m0-real-chromium-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const walPath = join(dir, "real-chromium.wal.sqlite");
      const createdInternalIds: string[] = [];

      const operator = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        ceremonyJournalPath: walPath,
        replVaultProviderFactory: () => createRealBrowserVault(),
      });
      const realStartTool: Tool = {
        name: "operate_start",
        description: "Real-Chromium operate_start for Milestone 0 composed broker proof",
        inputSchema: z.object({ service_url: z.string() }).passthrough(),
        handler: async (args: Record<string, unknown>) => {
          const serviceUrl = String(args.service_url);
          const started = await startHarnessProvisionSession(
            {
              browser: controller,
              serviceUrl,
              initialObservation: "drive",
            },
            {
              observeSession: async () => {
                throw new Error("observeSession unused in drive start");
              },
              compactV2StartMetadata: () => ({}),
            },
          );
          createdInternalIds.push(started.session_id);
          return started;
        },
      } as unknown as Tool;
      Object.defineProperty(operator, "tools", { value: [realStartTool] });

      const listener = await listenBroker(sockPath, operator);
      openCleanups.push(async () => {
        await listener.close();
        await operator.shutdown();
        for (const id of createdInternalIds) {
          await finishProvisionSession(id).catch(() => undefined);
        }
      });

      const client = await BrokerClient.connect(sockPath);
      openCleanups.push(async () => {
        await client.close();
      });

      // Normal broker `open` navigates real Chromium to the merchant checkout page,
      // binds CeremonyGate -> BrowserController, constructs OpaqueBrowserDriverAdapter, and attaches WAL!
      const opened = (await client.call("open", {
        serviceUrl: `${merchant.origin}/checkout`,
        initialObservation: "drive",
      })) as { sessionId: string };
      expect(opened.sessionId).toBeTruthy();

      // Wait until Chromium finishes loading the real cross-origin PCI iframe inputs.
      const realPciFrame = realPage.frames().find((f) => f.url().startsWith(pci.origin));
      expect(realPciFrame).toBeDefined();
      await realPciFrame!.waitForSelector("#pan", { state: "visible" });

      const host = createWireReplWorkerHost(client, opened.sessionId);
      openHosts.push(host);

      // 4. Inside the OS-confined REPL worker over the Unix socket:
      //    - verify cross-origin frame.evaluate is blocked
      //    - grant + execute vault.pay into the REAL cross-origin PCI iframe
      //    - capture a REAL masked PNG screenshot via OpaqueBrowserDriverAdapter!
      const payAndCapture = await host.eval(`
        const p = await browser.currentPage();
        const frames = await page.frames();
        const pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)});
        if (!pci) throw new Error("pci_frame_not_found");
        let xoErr = null;
        try {
          await page.frame({ frameId: pci.frameId, framePath: pci.framePath }).evaluate("document.cookie");
        } catch (e) {
          xoErr = e.code;
        }
        await vault.grant({
          approvalId: "appr_real_chromium_1",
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
          approvalId: "appr_real_chromium_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_real_chromium_1",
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
              frame: {
                frameId: pci.frameId,
                framePath: pci.framePath,
                frameOrigin: pci.frameOrigin,
                frameUrl: pci.frameUrl,
                frameDocGen: pci.frameDocGen,
              },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: {
                frameId: pci.frameId,
                framePath: pci.framePath,
                frameOrigin: pci.frameOrigin,
                frameUrl: pci.frameUrl,
                frameDocGen: pci.frameDocGen,
              },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: {
                frameId: pci.frameId,
                framePath: pci.framePath,
                frameOrigin: pci.frameOrigin,
                frameUrl: pci.frameUrl,
                frameDocGen: pci.frameDocGen,
              },
              selector: "#pay",
            },
          },
        });
        const shot = await page.screenshot();
        return { pci, xoErr, paid, shotBase64: shot.image };
      `);

      expect(payAndCapture.error).toBeUndefined();
      expect(payAndCapture.ok).toBe(true);
      const res = payAndCapture.value as {
        pci: { frameId: string; framePath: string; frameOrigin: string; frameDocGen: number };
        xoErr: string;
        paid: { submitted: boolean; approvalId: string; dispatchCount: number };
        shotBase64: string;
      };
      expect(res.xoErr).toBe("cross_origin_frame_evaluate_blocked");
      expect(res.paid).toMatchObject({
        submitted: true,
        approvalId: "appr_real_chromium_1",
        dispatchCount: 1,
      });

      // Wait briefly for the real browser's fetch("/submit") to complete on the PCI server.
      await realPciFrame!.waitForFunction(() => document.body.dataset.submitted === "1", null, {
        timeout: 5_000,
      });
      expect(pciSubmissions).toEqual([{ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV }]);

      // Verify durable WAL persisted the real Chromium frameId!
      const walRec = operator.authority.ceremonyJournal?.getApproval("appr_real_chromium_1");
      expect(walRec?.status).toBe("succeeded");
      expect(walRec?.dispatchCount).toBe(1);
      expect(walRec?.frameId).toBe(res.pci.frameId);

      // 5. Decode the REAL Chromium masked PNG screenshot and verify actual pixels!
      const pngBuf = Buffer.from(res.shotBase64, "base64");
      expect(pngBuf.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });
      expect(info.width).toBe(640);
      expect(info.height).toBe(480);

      const sampleRgb = (x: number, y: number): [number, number, number] => {
        const px = Math.round(x);
        const py = Math.round(y);
        const idx = (py * info.width + px) * info.channels;
        return [data[idx]!, data[idx + 1]!, data[idx + 2]!];
      };

      const panBox = await realPciFrame!.locator("#pan").boundingBox();
      const cvvBox = await realPciFrame!.locator("#cvv").boundingBox();
      expect(panBox).not.toBeNull();
      expect(cvvBox).not.toBeNull();

      // Pixels inside BOTH the real #pan and #cvv inputs are masked to neutral #e8e8e8 (232, 232, 232)!
      expect(sampleRgb(panBox!.x + panBox!.width / 2, panBox!.y + panBox!.height / 2)).toEqual([
        232, 232, 232,
      ]);
      expect(sampleRgb(cvvBox!.x + cvvBox!.width / 2, cvvBox!.y + cvvBox!.height / 2)).toEqual([
        232, 232, 232,
      ]);
      // Pixel on the real merchant page background outside the iframe retains rgb(24, 48, 96)!
      expect(sampleRgb(10, 10)).toEqual([24, 48, 96]);

      // 6. Real Chromium same-origin/same-path/same-docGen=1 iframe replacement MUST be rejected!
      //    Grant an approval bound to the current real PCI frameId, then replace the <iframe> DOM node
      //    with a brand-new <iframe> pointing to the exact same PCI URL -> new frameId, frameDocGen=1!
      const grantBeforeSwap = await host.eval(`
        const p = await browser.currentPage();
        return await vault.grant({
          approvalId: "appr_real_swap_1",
          kind: "payment",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(merchant.origin)},
          recipientFrameOrigin: ${JSON.stringify(pci.origin)},
          frameId: ${JSON.stringify(res.pci.frameId)},
          frameDocGen: ${res.pci.frameDocGen},
        });
      `);
      expect(grantBeforeSwap.ok).toBe(true);

      await realPage.evaluate((pciUrl: string) => {
        const oldFrame = document.getElementById("pci-frame");
        oldFrame?.remove();
        const nextFrame = document.createElement("iframe");
        nextFrame.id = "pci-frame";
        nextFrame.name = "pci-card";
        nextFrame.src = pciUrl;
        document.body.appendChild(nextFrame);
      }, `${pci.origin}/card-form`);

      await realPage.waitForFunction(
        () => document.querySelectorAll('iframe[name="pci-card"]').length === 1,
      );
      const replacedPciFrame = realPage
        .frames()
        .find((f) => f !== realPciFrame && !f.isDetached() && f.url().startsWith(pci.origin));
      expect(replacedPciFrame).toBeDefined();
      await replacedPciFrame!.waitForSelector("#pan", { state: "visible" });

      // Attempting vault.pay after real Chromium replaced the iframe — even when supplying
      // the replacement iframe's live `frameDocGen` and omitting `frameId` — MUST fail closed
      // with `binding_mismatch` because the WAL approval pinned the original Chromium `frameId`!
      const payAfterRealSwap = await host.eval(`
        const p = await browser.currentPage();
        const frames = await page.frames();
        const swapped = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)});
        if (!swapped) throw new Error("swapped_frame_missing");
        try {
          await vault.pay({
            approvalId: "appr_real_swap_1",
            cardId: "card_visa_4242",
            submitIntentId: "intent_real_swap_1",
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            topOrigin: ${JSON.stringify(merchant.origin)},
            recipientFrameOrigin: swapped.frameOrigin,
            framePath: swapped.framePath,
            frameDocGen: swapped.frameDocGen,
            fields: {
              panTarget: {
                kind: "frame",
                frame: {
                  framePath: swapped.framePath,
                  frameOrigin: swapped.frameOrigin,
                  frameUrl: swapped.frameUrl,
                  frameDocGen: swapped.frameDocGen,
                },
                selector: "#pan",
              },
              cvvTarget: {
                kind: "frame",
                frame: {
                  framePath: swapped.framePath,
                  frameOrigin: swapped.frameOrigin,
                  frameUrl: swapped.frameUrl,
                  frameDocGen: swapped.frameDocGen,
                },
                selector: "#cvv",
              },
              submitTarget: {
                kind: "frame",
                frame: {
                  framePath: swapped.framePath,
                  frameOrigin: swapped.frameOrigin,
                  frameUrl: swapped.frameUrl,
                  frameDocGen: swapped.frameDocGen,
                },
                selector: "#pay",
              },
            },
          });
          return { unexpected: true };
        } catch (e) {
          return { code: e.code, swappedFrameId: swapped.frameId };
        }
      `);
      expect(payAfterRealSwap.ok).toBe(true);
      const swapRes = payAfterRealSwap.value as { code: string; swappedFrameId: string };
      expect(swapRes.swappedFrameId).not.toBe(res.pci.frameId);
      expect(swapRes.code).toBe("binding_mismatch");
      expect(await replacedPciFrame!.locator("#pan").inputValue()).toBe("");
      expect(await replacedPciFrame!.locator("#cvv").inputValue()).toBe("");
      expect(pciSubmissions).toHaveLength(1);
    },
    30_000,
  );
});
