import { exercisePlaybook } from "../../../tools/__tests__/playbook-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import { resolveSquirewrightChromeBinary } from "../../driver/index.js";
import { createWireReplWorkerHost, type ReplVaultProvider, type ReplWorkerHost } from "../index.js";

const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";
const CHROMIUM_EXECUTABLE = resolveSquirewrightChromeBinary();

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

describe("Milestone 0 real-Chromium composed broker proof (Squirewright)", () => {
  const openCleanups: Array<() => Promise<void>> = [];
  const openHosts: ReplWorkerHost[] = [];
  const tempDirs: string[] = [];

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

  it.runIf(CHROMIUM_EXECUTABLE !== null)(
    "runs a fetched playbook in the confined worker before reporting success",
    async () => {
      const site = await listenHttpServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end(req.url === "/joined" ? "<title>Joined</title>" : "<title>Start</title>");
      });
      openCleanups.push(async () => {
        site.server.close();
      });
      const dir = mkdtempSync(join(tmpdir(), "playbook-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const operator = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        ceremonyJournalPath: join(dir, "journal.sqlite"),
        defaultProfileDir: join(dir, "profile"),
        squirewrightHeadless: true,
        replVaultProviderFactory: () => createRealBrowserVault(),
      });
      const listener = await listenBroker(sockPath, operator);
      openCleanups.push(async () => {
        await listener.close();
        await operator.shutdown();
      });
      const client = await BrokerClient.connect(sockPath);
      openCleanups.push(async () => {
        await client.close();
      });
      const opened = (await client.call("open", {
        serviceUrl: site.origin,
        repl: true,
        background: true,
        ephemeral: true,
      })) as { sessionId: string };
      const host = createWireReplWorkerHost(client, opened.sessionId);
      openHosts.push(host);
      await exercisePlaybook(async (code) => {
        expect(await host.eval(code)).toMatchObject({ ok: true, value: "Joined" });
      });
    },
    30000,
  );

  it.runIf(CHROMIUM_EXECUTABLE !== null)(
    "executes real Chromium cross-origin PCI payment, masked PNG screenshot compositing, and real iframe replacement rejection through normal OperatorBroker open",
    async () => {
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
      window.addEventListener("load", () => {
        const pan = document.getElementById("pan").getBoundingClientRect();
        const cvv = document.getElementById("cvv").getBoundingClientRect();
        window.parent.postMessage({
          type: "pci-boxes",
          pan: { x: pan.x, y: pan.y, width: pan.width, height: pan.height },
          cvv: { x: cvv.x, y: cvv.y, width: cvv.width, height: cvv.height },
        }, "*");
      });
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
    <script>
      window.__pciBoxes = null;
      window.addEventListener("message", (ev) => {
        if (ev.data && ev.data.type === "pci-boxes") {
          const rect = document.getElementById("pci-frame").getBoundingClientRect();
          window.__pciBoxes = {
            pan: { x: rect.x + ev.data.pan.x, y: rect.y + ev.data.pan.y, width: ev.data.pan.width, height: ev.data.pan.height },
            cvv: { x: rect.x + ev.data.cvv.x, y: rect.y + ev.data.cvv.y, width: ev.data.cvv.width, height: ev.data.cvv.height },
          };
        }
      });
    </script>
  </body>
</html>`);
      });
      openCleanups.push(
        () =>
          new Promise<void>((resolve) => {
            merchant.server.close(() => resolve());
          }),
      );

      // 2. Start real OperatorBroker (Squirewright) with durable SQLite WAL over a real Unix socket.
      const dir = mkdtempSync(join(tmpdir(), "ts-m0-real-chromium-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const walPath = join(dir, "real-chromium.wal.sqlite");

      const operator = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        ceremonyJournalPath: walPath,
        defaultProfileDir: join(dir, "profile"),
        squirewrightHeadless: true,
        replVaultProviderFactory: () => createRealBrowserVault(),
      });

      const listener = await listenBroker(sockPath, operator);
      openCleanups.push(async () => {
        await listener.close();
        await operator.shutdown();
      });

      const client = await BrokerClient.connect(sockPath);
      openCleanups.push(async () => {
        await client.close();
      });

      // Normal broker `open` launches real Squirewright Chrome on `--remote-debugging-pipe`.
      const opened = (await client.call("open", {
        serviceUrl: `${merchant.origin}/checkout`,
        repl: true,
        background: true,
        ephemeral: true,
      })) as { sessionId: string };
      expect(opened.sessionId).toBeTruthy();

      const host = createWireReplWorkerHost(client, opened.sessionId);
      openHosts.push(host);

      // 3. Inside the OS-confined REPL worker over the Unix socket:
      //    - wait for the real cross-origin PCI iframe to finish loading
      //    - verify cross-origin frame.evaluate is blocked
      //    - grant + execute vault.pay into the REAL cross-origin PCI iframe
      //    - capture a REAL masked PNG screenshot via SquirewrightDriver!
      const payAndCapture = await host.eval(`
        const p = await browser.currentPage();
        let pci = null;
        let boxes = null;
        for (let i = 0; i < 60; i++) {
          const frames = await page.frames();
          pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(pci.origin)}) ?? null;
          boxes = await page.evaluate("window.__pciBoxes");
          if (pci && boxes) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        if (!pci || !boxes) throw new Error("pci_frame_not_ready");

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
        return { pci, boxes, xoErr, paid, shotBase64: shot.image };
      `);

      expect(payAndCapture.error).toBeUndefined();
      expect(payAndCapture.ok).toBe(true);
      const res = payAndCapture.value as {
        pci: { frameId: string; framePath: string; frameOrigin: string; frameDocGen: number };
        boxes: {
          pan: { x: number; y: number; width: number; height: number };
          cvv: { x: number; y: number; width: number; height: number };
        };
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

      const subDeadline = Date.now() + 5_000;
      while (pciSubmissions.length === 0 && Date.now() < subDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pciSubmissions).toEqual([{ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV }]);

      // Verify durable WAL persisted the real Chromium frameId!
      const walRec = operator.authority.ceremonyJournal?.getApproval("appr_real_chromium_1");
      expect(walRec?.status).toBe("succeeded");
      expect(walRec?.dispatchCount).toBe(1);
      expect(walRec?.frameId).toBe(res.pci.frameId);

      // 4. Decode the REAL Chromium masked PNG screenshot and verify actual pixels!
      const pngBuf = Buffer.from(res.shotBase64, "base64");
      expect(pngBuf.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const { data, info } = await sharp(pngBuf).raw().toBuffer({ resolveWithObject: true });

      const sampleRgb = (x: number, y: number): [number, number, number] => {
        const px = Math.round(x);
        const py = Math.round(y);
        const idx = (py * info.width + px) * info.channels;
        return [data[idx]!, data[idx + 1]!, data[idx + 2]!];
      };

      // Pixels inside BOTH the real #pan and #cvv inputs are masked to neutral #e8e8e8 (232, 232, 232)!
      expect(
        sampleRgb(
          res.boxes.pan.x + res.boxes.pan.width / 2,
          res.boxes.pan.y + res.boxes.pan.height / 2,
        ),
      ).toEqual([232, 232, 232]);
      expect(
        sampleRgb(
          res.boxes.cvv.x + res.boxes.cvv.width / 2,
          res.boxes.cvv.y + res.boxes.cvv.height / 2,
        ),
      ).toEqual([232, 232, 232]);
      // Pixel on the real merchant page background outside the iframe retains rgb(24, 48, 96)!
      expect(sampleRgb(10, 10)).toEqual([24, 48, 96]);

      // 5. Real Chromium same-origin/same-path/same-docGen iframe replacement MUST be rejected!
      const grantAndSwap = await host.eval(`
        const p = await browser.currentPage();
        await vault.grant({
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

        await page.evaluate(\`(() => {
          window.__pciBoxes = null;
          const oldFrame = document.getElementById("pci-frame");
          if (oldFrame) oldFrame.remove();
          const nextFrame = document.createElement("iframe");
          nextFrame.id = "pci-frame";
          nextFrame.name = "pci-card";
          nextFrame.src = ${JSON.stringify(`${pci.origin}/card-form`)};
          document.body.appendChild(nextFrame);
        })()\`);

        let swapped = null;
        for (let i = 0; i < 60; i++) {
          const frames = await page.frames();
          const candidate = frames.find(
            (f) => f.frameOrigin === ${JSON.stringify(pci.origin)} && f.frameId !== ${JSON.stringify(res.pci.frameId)}
          );
          const ready = await page.evaluate("window.__pciBoxes");
          if (candidate && ready) {
            swapped = candidate;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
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
      expect(grantAndSwap.ok, JSON.stringify(grantAndSwap.error)).toBe(true);
      const swapRes = grantAndSwap.value as { code: string; swappedFrameId: string };
      expect(swapRes.swappedFrameId).not.toBe(res.pci.frameId);
      expect(swapRes.code).toBe("binding_mismatch");
      expect(pciSubmissions).toHaveLength(1);
    },
    45_000,
  );

  it.runIf(CHROMIUM_EXECUTABLE !== null)(
    "executes real Chromium split-iframe PCI payment (4 sibling iframes + combined MM/YY expiry + main-frame submit, R1)",
    async () => {
      const capturedFields: Record<string, string> = {};
      let submittedPayload: Record<string, string> | null = null;

      const pci = await listenHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/field") {
          let body = "";
          req.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
          });
          req.on("end", () => {
            try {
              const parsed = JSON.parse(body) as { field: string; value: string };
              capturedFields[parsed.field] = parsed.value;
            } catch {
              // Ignore malformed body.
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        const field = (req.url ?? "/").replace(/^\//, "");
        const inputConfigs: Record<string, { id: string; placeholder: string; autocomplete: string }> = {
          number: { id: "number", placeholder: "Card number", autocomplete: "cc-number" },
          expiry: { id: "expiry", placeholder: "Expiration date (MM / YY)", autocomplete: "cc-exp" },
          verification_value: {
            id: "verification_value",
            placeholder: "Security code",
            autocomplete: "cc-csc",
          },
          name: { id: "name", placeholder: "Name on card", autocomplete: "cc-name" },
        };
        const cfg = inputConfigs[field] ?? inputConfigs.number!;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head>
    <style>
      html, body { margin: 0; padding: 4px; background: #fff; }
      input { width: 260px; height: 34px; font-size: 16px; }
    </style>
  </head>
  <body>
    <input id="${cfg.id}" name="${cfg.id}" placeholder="${cfg.placeholder}" autocomplete="${cfg.autocomplete}" />
    <script>
      const el = document.getElementById(${JSON.stringify(cfg.id)});
      const report = () => {
        fetch("/field", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ field: ${JSON.stringify(cfg.id)}, value: el.value }),
        });
      };
      el.addEventListener("input", report);
      el.addEventListener("change", report);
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

      const merchant = await listenHttpServer((req, res) => {
        if (req.method === "POST" && req.url === "/place-order") {
          submittedPayload = { ...capturedFields };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
  <head>
    <style>
      body { font-family: sans-serif; padding: 16px; }
      iframe { display: block; width: 300px; height: 48px; border: 1px solid #ccc; margin-bottom: 8px; }
      button { width: 180px; height: 40px; font-size: 16px; }
    </style>
  </head>
  <body>
    <h1>Split-Iframe Checkout</h1>
    <iframe name="card-fields-number" src="${pci.origin}/number"></iframe>
    <iframe name="card-fields-expiry" src="${pci.origin}/expiry"></iframe>
    <iframe name="card-fields-cvv" src="${pci.origin}/verification_value"></iframe>
    <iframe name="card-fields-name" src="${pci.origin}/name"></iframe>
    <button id="checkout-pay-button" type="button">Pay now</button>
    <script>
      document.getElementById("checkout-pay-button").addEventListener("click", async () => {
        await fetch("/place-order", { method: "POST" });
        document.body.dataset.orderSubmitted = "1";
      });
    </script>
  </body>
</html>`);
      });
      openCleanups.push(
        () =>
          new Promise<void>((resolve) => {
            merchant.server.close(() => resolve());
          }),
      );

      const dir = mkdtempSync(join(tmpdir(), "ts-m0-split-pci-"));
      tempDirs.push(dir);
      const sockPath = join(dir, "broker.sock");
      const operator = new OperatorBroker({
        registryBaseUrl: "https://registry.invalid",
        ceremonyJournalPath: join(dir, "ceremony-journal.sqlite"),
        defaultProfileDir: join(dir, "profile"),
        squirewrightHeadless: true,
        replVaultProviderFactory: () => createRealBrowserVault(),
      });
      const listener = await listenBroker(sockPath, operator);
      openCleanups.push(async () => {
        await listener.close();
        await operator.shutdown();
      });

      const client = await BrokerClient.connect(sockPath);
      openCleanups.push(async () => {
        await client.close();
      });

      const opened = (await client.call("open", {
        serviceUrl: merchant.origin,
        repl: true,
        background: true,
        ephemeral: true,
      })) as { sessionId: string };
      const host = createWireReplWorkerHost(client, opened.sessionId);
      openHosts.push(host);

      const turn = await host.eval(`
        let obs = await page.observe({ mode: "full" });
        const deadline = Date.now() + 8000;
        const findField = (elements, id) =>
          elements.find((e) => e.id === id || e.name === id);
        while (Date.now() < deadline) {
          const els = obs.elements ?? [];
          if (
            findField(els, "number") &&
            findField(els, "expiry") &&
            findField(els, "verification_value") &&
            findField(els, "name") &&
            findField(els, "checkout-pay-button")
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
          obs = await page.observe({ mode: "full" });
        }
        const els = obs.elements ?? [];
        const panEl = findField(els, "number");
        const expEl = findField(els, "expiry");
        const cvvEl = findField(els, "verification_value");
        const nameEl = findField(els, "name");
        const payEl = findField(els, "checkout-pay-button");
        if (!panEl || !expEl || !cvvEl || !nameEl || !payEl) {
          throw new Error("missing_split_elements:" + JSON.stringify(els.map((e) => e.id)));
        }

        const frames = await page.frames();
        const panFrame = frames.find((f) => f.framePath === panEl.framePath);

        const grant = await vault.grant({
          approvalId: "appr_real_split_1",
          kind: "payment",
          contextId: obs.contextId,
          pageId: obs.pageId,
          docGen: obs.docGen,
          topOrigin: ${JSON.stringify(merchant.origin)},
          recipientFrameOrigin: ${JSON.stringify(pci.origin)},
        });

        const pay = await vault.pay({
          approvalId: grant.approvalId,
          cardId: "card_visa_4242",
          submitIntentId: "intent_real_split_1",
          contextId: obs.contextId,
          pageId: obs.pageId,
          docGen: obs.docGen,
          topOrigin: ${JSON.stringify(merchant.origin)},
          recipientFrameOrigin: ${JSON.stringify(pci.origin)},
          framePath: panFrame.framePath,
          frameDocGen: panFrame.frameDocGen,
          fields: {
            panTarget: { kind: "ref", ref: panEl.ref },
            expiryTarget: { kind: "ref", ref: expEl.ref },
            cvvTarget: { kind: "ref", ref: cvvEl.ref },
            holderTarget: { kind: "ref", ref: nameEl.ref },
            submitTarget: { kind: "ref", ref: payEl.ref },
          },
        });
        return { pay, framePaths: [panEl.framePath, expEl.framePath, cvvEl.framePath, nameEl.framePath] };
      `, { wallTimeoutMs: 25_000 });

      expect(turn.ok, JSON.stringify(turn.error)).toBe(true);
      const val = turn.value as { pay: { submitted: boolean }; framePaths: string[] };
      expect(val.pay.submitted).toBe(true);
      // All 4 card inputs lived in 4 distinct sibling iframes.
      expect(new Set(val.framePaths).size).toBe(4);

      const waitUntil = Date.now() + 5_000;
      while (submittedPayload === null && Date.now() < waitUntil) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(submittedPayload).toEqual({
        number: SYNTHETIC_PAN,
        expiry: "12/29",
        verification_value: SYNTHETIC_CVV,
        name: "Alex Buyer",
      });
    },
    45_000,
  );
});
