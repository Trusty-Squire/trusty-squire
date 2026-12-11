#!/usr/bin/env node
/**
 * Repeatable packed-consumer verification fixture for `@trusty-squire/mcp/client`.
 *
 * Packs `@trusty-squire/mcp` (plus any `workspace:` dependencies) into an isolated
 * temporary directory, installs the packed tarball into a clean consumer package,
 * runs strict TypeScript typechecking against the published `@trusty-squire/mcp/client`
 * export, and executes the full adversarial signup cutover fixture over a real
 * Unix broker socket + headless Chrome (Squirewright default driver).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(mcpDir, "..", "..");

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    stdio: "inherit",
    ...opts,
  });
}

function packWorkspaceDir(dir, destDir) {
  execFileSync("pnpm", ["--dir", dir, "pack", "--pack-destination", destDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function findPackedTarball(destDir, pkgName) {
  const slug = pkgName.replace(/^@/, "").replace(/\//g, "-");
  const files = fs.readdirSync(destDir).filter((f) => f.startsWith(`${slug}-`) && f.endsWith(".tgz"));
  if (files.length === 0) {
    throw new Error(`Expected packed tarball for ${pkgName} in ${destDir}`);
  }
  return path.join(destDir, files[0]);
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "squire-packed-client-"));

try {
  // Ensure dist/ is built before packing.
  run("npm", ["run", "build"], { cwd: mcpDir });

  // Discover all local `packages/*` that may satisfy `workspace:` dependencies.
  const packagesDir = path.join(repoRoot, "packages");
  const overrides = {};
  if (fs.existsSync(packagesDir)) {
    for (const entry of fs.readdirSync(packagesDir)) {
      const pkgDir = path.join(packagesDir, entry);
      const pkgJsonPath = path.join(pkgDir, "package.json");
      if (!fs.existsSync(pkgJsonPath)) continue;
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      if (typeof pkgJson.name !== "string" || !pkgJson.name.startsWith("@trusty-squire/")) continue;
      if (pkgJson.scripts?.build && !fs.existsSync(path.join(pkgDir, "dist"))) {
        run("pnpm", ["--dir", pkgDir, "build"]);
      }
      packWorkspaceDir(pkgDir, workDir);
      overrides[pkgJson.name] = `file:${findPackedTarball(workDir, pkgJson.name)}`;
    }
  }

  packWorkspaceDir(mcpDir, workDir);
  const mcpTarball = findPackedTarball(workDir, "@trusty-squire/mcp");

  const consumerDir = path.join(workDir, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "squire-packed-client-consumer",
        version: "0.0.0",
        private: true,
        type: "module",
        overrides,
      },
      null,
      2,
    ),
  );

  execFileSync("npm", ["install", "--no-audit", "--no-fund", mcpTarball], {
    cwd: consumerDir,
    stdio: ["ignore", "pipe", "pipe"],
  });

  // 1. Strict TypeScript consumer typecheck strictly importing `@trusty-squire/mcp/client`.
  const tsCheckPath = path.join(consumerDir, "check-client-types.ts");
  fs.writeFileSync(
    tsCheckPath,
    `import {
  CLIENT_SDK_VERSION,
  openSession,
  type OpenClientSessionOptions,
  type SquireClientSession,
  type CaptureFromPageParams,
  type VaultOtpParams,
} from "@trusty-squire/mcp/client";

const v: number = CLIENT_SDK_VERSION;
type CheckOpen = (opts: OpenClientSessionOptions) => Promise<SquireClientSession>;
const _fn: CheckOpen = openSession;
const _otp: VaultOtpParams = {
  contextId: "ctx_1",
  pageId: "page_1",
  docGen: 1,
  topOrigin: "https://example.test",
  targets: [
    { kind: "ref", ref: "r1" },
    { kind: "ref", ref: "r2" },
  ],
};
const _cap: CaptureFromPageParams = {
  contextId: "ctx_1",
  pageId: "page_1",
  docGen: 1,
  expectedOrigin: "https://example.test",
  elementRef: "r1",
  name: "k",
  operationId: "op_1",
};
void v; void _fn; void _otp; void _cap;
`,
  );

  const tscBin = path.join(mcpDir, "node_modules", ".bin", "tsc");
  run(
    fs.existsSync(tscBin) ? tscBin : "npx",
    [
      ...(fs.existsSync(tscBin) ? [] : ["--prefix", mcpDir, "tsc"]),
      "--noEmit",
      "--skipLibCheck",
      "--target",
      "es2022",
      "--module",
      "nodenext",
      "--moduleResolution",
      "nodenext",
      "--strict",
      tsCheckPath,
    ],
    { cwd: consumerDir },
  );
  console.log("PACKED_TS_CHECK=PASS");

  // 2. Real-Chrome adversarial signup cutover fixture strictly importing `@trusty-squire/mcp/client`.
  const e2eScriptPath = path.join(consumerDir, "cutover-e2e.mjs");
  fs.writeFileSync(
    e2eScriptPath,
    `import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openSession, CLIENT_SDK_VERSION } from "@trusty-squire/mcp/client";

assert.equal(CLIENT_SDK_VERSION, 1);

const SYNTH_KEY = "sk_packed_cutover_99112233445566778899";
const UNKNOWN_FMT_SECRET = "OPAQUE-KEY-WITHOUT-PREFIX-424242";
const AMBIENT_CLIP = "AMBIENT_CLIP_SENTINEL_DO_NOT_LEAK";
const OTP_CODE = "482913";

let mintedCount = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/mint-key") {
    mintedCount += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ apiKey: SYNTH_KEY, headingLeak: UNKNOWN_FMT_SECRET }));
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (url.pathname === "/signup") {
    res.end(\`<!doctype html><html><body>
      <h1 id="page-title">Packed Adversarial Signup</h1>
      <button id="oauth" type="button">Continue with OAuth</button>
      <div id="spa-slot"><button id="spa-action" type="button">Old SPA Action</button></div>
      <div id="otp-wrap">
        <input id="o0" maxlength="1" /><input id="o1" maxlength="1" /><input id="o2" maxlength="1" />
        <input id="o3" maxlength="1" /><input id="o4" maxlength="1" /><input id="o5" maxlength="1" />
      </div>
      <button id="reveal" type="button">Reveal Key</button>
      <code id="key-box">pending</code>
      <button id="copy-async" type="button">Copy Async</button>
      <script>
        let minted = "";
        document.getElementById("oauth").addEventListener("click", () => {
          window.open("/oauth-callback?code=SECRET_OAUTH_TOKEN#access_token=FRAG_SECRET", "oauth_win");
        });
        window.__spawnBgAd = () => setTimeout(() => window.open("/bg-ad", "bg_ad_win"), 0);
        window.__replaceSpa = () => {
          const slot = document.getElementById("spa-slot");
          slot.innerHTML = '<button id="spa-action" type="button">New SPA Action</button>';
        };
        document.getElementById("reveal").addEventListener("click", async () => {
          const r = await fetch("/api/mint-key");
          const j = await r.json();
          minted = j.apiKey;
          document.getElementById("page-title").textContent = "Key: " + j.headingLeak;
          document.getElementById("key-box").textContent = minted;
        });
        document.getElementById("copy-async").addEventListener("click", () => {
          navigator.clipboard?.writeText?.(minted).catch(() => {});
        });
      </script>
    </body></html>\`);
    return;
  }
  if (url.pathname === "/oauth-callback") {
    res.end("<!doctype html><html><body>OAuth Done<script>setTimeout(() => window.close(), 120);</script></body></html>");
    return;
  }
  res.end("<!doctype html><html><body>Other</body></html>");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = \`http://127.0.0.1:\${server.address().port}\`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-e2e-broker-"));

const repoRoot = process.env.REPO_ROOT;
const { OperatorBroker } = await import(path.resolve(repoRoot, "apps/mcp/dist/bot/broker/operator.js"));
const { listenBroker } = await import(path.resolve(repoRoot, "apps/mcp/dist/bot/broker/transport.js"));

const socketPath = path.join(tmpDir, "broker.sock");
const broker = new OperatorBroker({
  registryBaseUrl: "https://registry.trustysquire.test",
  squirewrightHeadless: true,
  replVaultProviderFactory: () => ({
    list: async () => [],
    cards: async () => [],
    resolveLoginSecret: async () => null,
    resolveOtpSecret: async () => ({ status: "available", code: OTP_CODE }),
    resolveCardSecret: async () => null,
    requestApproval: async () => {
      throw new Error("Vouchflow must not be called for vault.otp or vault.captureFromPage");
    },
  }),
});
const listener = await listenBroker(socketPath, broker);

let storeCount = 0;
let dropAckOnce = true;
const storedEntries = [];
const transcripts = [];

try {
  const sess = await openSession({
    url: \`\${origin}/signup\`,
    socketPath,
    ephemeral: true,
    captureDestination: {
      kind: "caller_sink",
      sinkId: "packed-sink",
      sink: {
        store: async (input) => {
          storeCount += 1;
          storedEntries.push(input);
          if (dropAckOnce) {
            dropAckOnce = false;
            throw new Error("simulated_dropped_ack_after_commit");
          }
          return { entryId: "packed_entry_1", stored: true, created: true };
        },
        reconcile: async (opId) =>
          storedEntries.some((e) => e.operationId === opId)
            ? { entryId: "packed_entry_1", stored: true }
            : null,
      },
    },
  });

  const obs1 = await sess.observe({ mode: "ax" });
  assert.equal(obs1.ok, true, JSON.stringify(obs1));
  transcripts.push(obs1);
  const scope = {
    contextId: obs1.receipt.contextId,
    pageId: obs1.receipt.pageId,
    docGen: obs1.receipt.docGen,
  };
  const refById = (obs, id) => {
    const el = obs.result.elements.find((e) => e.id === id);
    assert.ok(el, \`missing ref for #\${id}\`);
    return { kind: "ref", ref: el.ref };
  };

  // 1. OAuth popup lineage + same-opener background popup isolation + delayed close + callback token scrubbing
  await sess.rpc("page.evaluate", { ...scope, expression: "window.__spawnBgAd()" });
  const clickOauth = await sess.click(refById(obs1, "oauth"), scope);
  assert.equal(clickOauth.ok, true, JSON.stringify(clickOauth));
  transcripts.push(clickOauth);
  assert.equal((clickOauth.receipt.openedPages ?? []).some((p) => p.url.includes("/bg-ad")), false);
  await new Promise((r) => setTimeout(r, 220));
  const pagesRes = await sess.pages();
  transcripts.push(pagesRes);
  assert.equal((pagesRes.receipt.closedPages ?? []).length >= 1, true);
  assert.equal(JSON.stringify(pagesRes).includes("SECRET_OAUTH_TOKEN"), false);
  assert.equal(JSON.stringify(pagesRes).includes("FRAG_SECRET"), false);

  // 2. Same-document SPA replacement rejects stale ref
  const oldSpaRef = refById(obs1, "spa-action");
  await sess.rpc("page.evaluate", { ...scope, expression: "window.__replaceSpa()" });
  const staleClick = await sess.click(oldSpaRef, scope);
  assert.equal(staleClick.ok, false);
  assert.equal(staleClick.error?.code, "target_stale");

  // 3. 6-box split OTP atomically (verified document-bound group fill)
  const otpRes = await sess.vaultOtp({
    ...scope,
    topOrigin: origin,
    targets: [0, 1, 2, 3, 4, 5].map((i) => refById(obs1, \`o\${i}\`)),
  });
  assert.equal(otpRes.ok, true, JSON.stringify(otpRes));
  transcripts.push(otpRes);

  // 4. Restricted observe + preRevealFence -> reveal key -> blocks evaluate/screenshot/full & strips unknown-format headings/labels!
  const revealClick = await sess.click(refById(obs1, "reveal"), { ...scope, preRevealFence: true });
  assert.equal(revealClick.ok, true, JSON.stringify(revealClick));
  await new Promise((r) => setTimeout(r, 120));
  const blockedEval = await sess.rpc("page.evaluate", { ...scope, expression: "document.body.innerText" });
  assert.equal(blockedEval.ok, false);
  assert.equal(blockedEval.error?.code, "restricted_mode_active");
  const obsAfter = await sess.observe({ ...scope, mode: "ax", restricted: true });
  assert.equal(obsAfter.ok, true, JSON.stringify(obsAfter));
  transcripts.push(obsAfter);
  assert.deepEqual(obsAfter.result.headings, []);
  assert.equal(JSON.stringify(obsAfter).includes(SYNTH_KEY), false);
  assert.equal(JSON.stringify(obsAfter).includes(UNKNOWN_FMT_SECRET), false);

  // 5. Destination override & raw selector targets rejected
  const keyRef = obsAfter.result.elements.find((e) => e.id === "key-box")?.ref;
  assert.ok(keyRef, "missing key-box ref");
  const overrideRes = await sess.rpc("vault.captureFromPage", {
    ...scope,
    expectedOrigin: origin,
    elementRef: keyRef,
    name: "bad",
    operationId: "op_override",
    destination: { kind: "vault", provider: "squire" },
  });
  assert.equal(overrideRes.ok, false);
  assert.equal(overrideRes.error?.code, "destination_override_rejected");

  const selectorRes = await sess.rpc("vault.captureFromPage", {
    ...scope,
    expectedOrigin: origin,
    target: { kind: "selector", selector: "#key-box" },
    name: "bad-sel",
    operationId: "op_sel",
  });
  assert.equal(selectorRes.ok, false);
  assert.equal(selectorRes.error?.code, "invalid_arguments");

  // 6. Async writeText copy-capture returns capture_unavailable
  const asyncCopyRes = await sess.vaultCaptureFromPage({
    ...scope,
    expectedOrigin: origin,
    strategy: "copy_click",
    target: refById(obs1, "copy-async"),
    name: "async-copy",
    operationId: "op_async_copy",
  });
  assert.equal(asyncCopyRes.ok, false, JSON.stringify(asyncCopyRes));
  assert.equal(asyncCopyRes.error?.code, "capture_unavailable", JSON.stringify(asyncCopyRes));

  // 7. Element-backed capture with dropped ack -> outcome_unknown -> reconcile -> stored=true, exactly 1 write
  const cap1 = await sess.vaultCaptureFromPage({
    ...scope,
    expectedOrigin: origin,
    elementRef: keyRef,
    name: "packed-api-key",
    operationId: "op_packed_1",
  });
  assert.equal(cap1.ok, false, JSON.stringify(cap1));
  assert.equal(cap1.error?.code, "outcome_unknown", JSON.stringify(cap1));
  transcripts.push(cap1);

  const cap2 = await sess.vaultCaptureFromPage({
    ...scope,
    expectedOrigin: origin,
    elementRef: keyRef,
    name: "packed-api-key",
    operationId: "op_packed_1",
  });
  assert.equal(cap2.ok, true, JSON.stringify(cap2));
  assert.equal(cap2.result?.stored, true);
  assert.equal(cap2.result?.reconciled, true);
  transcripts.push(cap2);

  assert.equal(mintedCount, 1);
  assert.equal(storeCount, 1);
  assert.equal(storedEntries.length, 1);
  assert.equal(storedEntries[0].fields.api_key, SYNTH_KEY);
  const allTranscriptJson = JSON.stringify(transcripts);
  assert.equal(allTranscriptJson.includes(SYNTH_KEY), false);
  assert.equal(allTranscriptJson.includes(UNKNOWN_FMT_SECRET), false);
  assert.equal(allTranscriptJson.includes(AMBIENT_CLIP), false);
  assert.equal(allTranscriptJson.includes(OTP_CODE), false);

  await sess.close();
  console.log("PACKED_CUTOVER_E2E=PASS");
} finally {
  await listener.close().catch(() => undefined);
  await broker.shutdown().catch(() => undefined);
  server.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
`,
  );

  run("node", [e2eScriptPath], {
    cwd: consumerDir,
    env: { ...process.env, REPO_ROOT: repoRoot },
  });
} finally {
  fs.rmSync(workDir, { recursive: true, force: true });
}
