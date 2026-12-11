#!/usr/bin/env node
/**
 * Reproducible local stock-Chrome fixture-level comparison of capture strategies
 * backing the landing page benchmark table.
 *
 * Compares two capture strategies directly over raw CDP on a local 797-node
 * checkout fixture (standalone prototype benchmark, not shipped page.observe()):
 *   1. Full DOM + snapshot capture (4 CDP commands per capture):
 *      DOM.getDocument(depth=-1, pierce=true) +
 *      DOMSnapshot.captureSnapshot(STYLES, includeDOMRects, includePaintOrder) +
 *      Accessibility.getFullAXTree + Page.getFrameTree
 *      (mirrors the CDP commands in apps/mcp/src/bot/browser-use-capture.ts).
 *   2. AX-first raw-CDP capture (1 CDP command per capture):
 *      Accessibility.getFullAXTree pruned to interactive/labeled nodes.
 *   3. Local 2-field form batch: DOM.focus + Input.insertText across 2 fields
 *      addressed directly by backendNodeId in one local turn.
 *
 * Also counts every outbound CDP method sent during the benchmark to confirm
 * zero Runtime.enable calls are required by either raw-CDP flow.
 *
 * Usage:
 *   node apps/web/scripts/bench-stock-chrome.mjs
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const CHROME_PATH = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const RUNS = 20;
const WARMUP = 3;

// Mirrors STYLES in apps/mcp/src/bot/browser-use-capture.ts
const LEGACY_STYLES = [
  "display",
  "visibility",
  "opacity",
  "overflow",
  "overflow-x",
  "overflow-y",
  "cursor",
  "pointer-events",
  "position",
  "transform",
  "translate",
  "rotate",
  "scale",
  "perspective",
  "filter",
  "backdrop-filter",
  "contain",
  "will-change",
  "content-visibility",
  "background-color",
];

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "tab",
  "option",
  "listbox",
  "heading",
]);

/** Build a deterministic checkout page with ~610 DOM elements. */
function buildCheckoutFixtureHtml() {
  const catalogItems = Array.from({ length: 48 }, (_, i) => {
    const idx = i + 1;
    return `
      <article class="item" data-sku="sku-${idx}">
        <div class="item-head">
          <span class="badge">Fresh</span>
          <h3>Seasonal Bouquet #${idx}</h3>
        </div>
        <p class="desc">Hand-tied neighborhood arrangement with delivery note and vase care card.</p>
        <div class="meta">
          <span class="price">$${(28 + (idx % 12) * 4).toFixed(2)}</span>
          <span class="eta">Same-day</span>
          <button type="button" class="add-btn" data-add="${idx}">Add item ${idx}</button>
        </div>
      </article>`;
  }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Neighborhood Flowers — Checkout</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 960px; margin: 0 auto; padding: 24px; color: #141518; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 24px; }
  .item { border: 1px solid #e4e4de; border-radius: 8px; padding: 12px; }
  .checkout { border-top: 2px solid #141518; padding-top: 20px; display: grid; gap: 12px; max-width: 480px; }
  label { display: flex; flex-direction: column; gap: 4px; font-size: 14px; }
  input, select { padding: 8px 10px; border: 1px solid #ccc; border-radius: 6px; font-size: 14px; }
  button.primary { background: #141518; color: #fff; border: none; padding: 10px 16px; border-radius: 8px; }
</style>
</head>
<body>
  <header>
    <nav aria-label="Store navigation">
      <a href="#catalog">Catalog</a>
      <a href="#checkout">Checkout</a>
      <a href="#delivery">Delivery</a>
      <a href="#support">Support</a>
    </nav>
    <h1>Neighborhood Flowers Checkout</h1>
  </header>
  <main>
    <section id="catalog" class="grid">
      ${catalogItems}
    </section>
    <section id="checkout" class="checkout">
      <h2>Customer &amp; Delivery Details</h2>
      <form id="checkout-form">
        <label for="customer-email">Email address
          <input id="customer-email" name="email" type="email" autocomplete="email" placeholder="buyer@example.com">
        </label>
        <label for="recipient-name">Recipient name
          <input id="recipient-name" name="recipient" type="text" autocomplete="name" placeholder="Full name">
        </label>
        <label for="delivery-address">Street address
          <input id="delivery-address" name="address" type="text" placeholder="123 Main St">
        </label>
        <label for="delivery-window">Delivery window
          <select id="delivery-window" name="window">
            <option value="am">Morning (9am - 12pm)</option>
            <option value="pm">Afternoon (1pm - 5pm)</option>
          </select>
        </label>
        <label>
          <input type="checkbox" name="gift" checked> Include handwritten card
        </label>
        <button type="submit" class="primary">Continue to payment</button>
      </form>
    </section>
  </main>
</body>
</html>`;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

async function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let nextId = 1;
  const methodCounts = new Map();
  const pending = new Map();
  const listeners = new Map();

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message));
      else res(msg.result);
    } else if (msg.method && listeners.has(msg.method)) {
      for (const fn of listeners.get(msg.method)) fn(msg.params);
    }
  };

  return {
    send(method, params = {}) {
      methodCounts.set(method, (methodCounts.get(method) || 0) + 1);
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => pending.set(id, { res, rej }));
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    getRuntimeEnableCallsSent() {
      return methodCounts.get("Runtime.enable") || 0;
    },
    close() {
      ws.close();
    },
  };
}

function pruneAxTree(axResult) {
  const out = [];
  for (const node of axResult.nodes || []) {
    if (node.ignored) continue;
    const role = node.role?.value;
    if (!role || !INTERACTIVE_ROLES.has(role)) continue;
    const name = node.name?.value ?? "";
    const value = node.value?.value;
    const entry = {
      id: node.backendDOMNodeId,
      role,
      name,
    };
    if (value !== undefined && value !== "") entry.value = value;
    out.push(entry);
  }
  return out;
}

function countDomNodes(node) {
  let count = 1;
  for (const child of node.children || []) count += countDomNodes(child);
  for (const sr of node.shadowRoots || []) count += countDomNodes(sr);
  if (node.contentDocument) count += countDomNodes(node.contentDocument);
  return count;
}

async function main() {
  const html = buildCheckoutFixtureHtml();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise((res) => server.listen(0, "127.0.0.1", res));
  const { port: httpPort } = server.address();
  const fixtureUrl = `http://127.0.0.1:${httpPort}/checkout`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "squire-bench-"));
  const debugPort = 9340 + Math.floor(Math.random() * 400);
  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  try {
    let version = null;
    for (let i = 0; i < 60; i++) {
      try {
        const resp = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        if (resp.ok) {
          version = await resp.json();
          break;
        }
      } catch {
        // waiting for Chrome
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!version) throw new Error("Chrome failed to start");

    const target = await (
      await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" })
    ).json();

    const cdp = await createCdpClient(target.webSocketDebuggerUrl);

    await cdp.send("Page.enable");
    const loaded = new Promise((res) => cdp.on("Page.loadEventFired", res));
    await cdp.send("Page.navigate", { url: fixtureUrl });
    await loaded;

    // Count exact DOM nodes in fixture
    const docCheck = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const domNodes = countDomNodes(docCheck.root);

    // 1. Legacy full capture (20 runs after warmup)
    const legacyMs = [];
    let legacyBytes = 0;
    for (let i = 0; i < WARMUP + RUNS; i++) {
      const t0 = performance.now();
      const [dom, snapshot, ax, frames] = await Promise.all([
        cdp.send("DOM.getDocument", { depth: -1, pierce: true }),
        cdp.send("DOMSnapshot.captureSnapshot", {
          computedStyles: LEGACY_STYLES,
          includeDOMRects: true,
          includePaintOrder: true,
        }),
        cdp.send("Accessibility.getFullAXTree"),
        cdp.send("Page.getFrameTree"),
      ]);
      const elapsed = performance.now() - t0;
      if (i >= WARMUP) {
        legacyMs.push(elapsed);
        legacyBytes = Buffer.byteLength(JSON.stringify({ dom, snapshot, ax, frames }), "utf8");
      }
    }

    // 2. Squire AX-first raw-CDP pruned observe (20 runs after warmup)
    const squireMs = [];
    let squireBytes = 0;
    let prunedNodes = [];
    for (let i = 0; i < WARMUP + RUNS; i++) {
      const t0 = performance.now();
      const ax = await cdp.send("Accessibility.getFullAXTree");
      prunedNodes = pruneAxTree(ax);
      const payload = JSON.stringify(prunedNodes);
      const elapsed = performance.now() - t0;
      if (i >= WARMUP) {
        squireMs.push(elapsed);
        squireBytes = Buffer.byteLength(payload, "utf8");
      }
    }

    // 3. 2-field form batch via direct backendNodeId targeting (no Runtime.enable)
    const textboxes = prunedNodes.filter((n) => n.role === "textbox" && n.id);
    if (textboxes.length < 2) throw new Error("Expected at least 2 textbox nodes in fixture");
    const [emailField, nameField] = textboxes;
    const batchMs = [];
    for (let i = 0; i < WARMUP + RUNS; i++) {
      const t0 = performance.now();
      await cdp.send("DOM.focus", { backendNodeId: emailField.id });
      await cdp.send("Input.insertText", { text: "buyer@example.com" });
      await cdp.send("DOM.focus", { backendNodeId: nameField.id });
      await cdp.send("Input.insertText", { text: "Alex Rivera" });
      const elapsed = performance.now() - t0;
      if (i >= WARMUP) batchMs.push(elapsed);
    }

    const result = {
      chrome: version.Browser,
      platform: `${os.platform()} ${os.arch()}`,
      runs: RUNS,
      domNodes,
      prunedControlCount: prunedNodes.length,
      fullCaptureCommands: 4,
      axFirstCaptureCommands: 1,
      fullCaptureMedianMs: Number(median(legacyMs).toFixed(1)),
      axFirstMedianMs: Number(median(squireMs).toFixed(1)),
      captureSpeedup: Number((median(legacyMs) / median(squireMs)).toFixed(1)),
      fullCapturePayloadKB: Number((legacyBytes / 1024).toFixed(1)),
      axFirstPayloadKB: Number((squireBytes / 1024).toFixed(1)),
      payloadReductionPct: Math.round((1 - squireBytes / legacyBytes) * 100),
      twoFieldBatchMedianMs: Number(median(batchMs).toFixed(1)),
      runtimeEnableCallsSent: cdp.getRuntimeEnableCallsSent(),
    };

    console.log(JSON.stringify(result, null, 2));
    cdp.close();
  } finally {
    chrome.kill("SIGKILL");
    server.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
