#!/usr/bin/env node
/**
 * Repeatable packed-consumer verification fixture for `@trusty-squire/mcp/client`.
 *
 * Packs `@trusty-squire/mcp` (plus any `workspace:` dependencies) into an isolated
 * temporary directory, installs the packed tarball into a clean consumer package,
 * runs strict TypeScript typechecking against the published `@trusty-squire/mcp/client`
 * export, and executes the full adversarial signup cutover fixture over a real
 * Unix broker socket + headless Chrome (Squirewright default driver) with full
 * log + transcript scanning, ambient clipboard seeding, default-provider TOTP
 * verification, and server-side intended-account completion assertions.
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
  const files = fs
    .readdirSync(destDir)
    .filter((f) => f.startsWith(`${slug}-`) && f.endsWith(".tgz"));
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
  type ConnectResult,
  supportsBrokerClientSdkV1,
  type OpenClientSessionOptions,
  type SquireClientSession,
  type CaptureFromPageParams,
  type VaultOtpParams,
} from "@trusty-squire/mcp/client";

const checkHandshake: (hello: ConnectResult) => boolean = supportsBrokerClientSdkV1;
const checkSession: (flags: SquireClientSession["capabilities"]) => boolean = supportsBrokerClientSdkV1;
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
  apiHosts: ["api.example.test"],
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
import { constants, publicEncrypt } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openSession, CLIENT_SDK_VERSION, supportsBrokerClientSdkV1 } from "@trusty-squire/mcp/client";

assert.equal(CLIENT_SDK_VERSION, 1);

// Capture ALL stdout/stderr log output emitted by the broker, driver, and SDK during the run.
const collectedLogs = [];
const origStdoutWrite = process.stdout.write.bind(process.stdout);
const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stdout.write = (chunk, ...rest) => {
  collectedLogs.push(String(chunk));
  return origStdoutWrite(chunk, ...rest);
};
process.stderr.write = (chunk, ...rest) => {
  collectedLogs.push(String(chunk));
  return origStderrWrite(chunk, ...rest);
};

const SYNTH_KEY = "sk_packed_cutover_99112233445566778899";
const UNKNOWN_FMT_SECRET = "OPAQUE-KEY-WITHOUT-PREFIX-424242";
const SHADOW_TAG_MARKER = "x-shadow-secret-998877";
const FRAME_TAG_MARKER = "x-frame-secret-665544";
const AMBIENT_CLIP = "AMBIENT_CLIP_SENTINEL_DO_NOT_LEAK_777";
const TOTP_SEED = "JBSWY3DPEHPK3PXP";
const INTENDED_ACCOUNT = "intended-user@example.com";

let mintedCount = 0;
let otpSubmittedValue = "";
let oauthAccountReceived = "";
let intendedAccountCompleted = "";

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/api/mint-key") {
    mintedCount += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ apiKey: SYNTH_KEY, headingLeak: UNKNOWN_FMT_SECRET }));
    return;
  }
  if (url.pathname === "/api/record") {
    const ev = url.searchParams.get("event");
    if (ev === "oauth") oauthAccountReceived = url.searchParams.get("account") ?? "";
    if (ev === "otp") otpSubmittedValue = url.searchParams.get("code") ?? "";
    if (ev === "finish") intendedAccountCompleted = url.searchParams.get("account") ?? "";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  if (url.pathname === "/clip-seeder") {
    res.end(\`<!doctype html><html><body>
      <textarea id="clip-src">\${AMBIENT_CLIP}</textarea>
      <button id="do-copy" type="button">Copy Marker</button>
      <textarea id="clip-probe"></textarea>
      <textarea id="clip-probe-after"></textarea>
      <script>
        window.__copyOk = false;
        document.getElementById("do-copy").addEventListener("click", () => {
          const el = document.getElementById("clip-src");
          el.focus();
          el.select();
          window.__copyOk = document.execCommand("copy");
        });
      </script>
    </body></html>\`);
    return;
  }
  if (url.pathname === "/nested-frame") {
    res.end(\`<!doctype html><html><body><\${FRAME_TAG_MARKER}>frame-marker</\${FRAME_TAG_MARKER}></body></html>\`);
    return;
  }
  if (url.pathname === "/signup") {
    res.end(\`<!doctype html><html><body>
      <h1 id="page-title">Packed Adversarial Signup</h1>
      <div id="shadow-mount"></div>
      <iframe src="/nested-frame" title="nested"></iframe>
      <button id="oauth" type="button">Continue with OAuth</button>
      <div id="spa-slot"><button id="spa-action" type="button">Old SPA Action</button></div>
      <div id="otp-wrap">
        <input id="o0" maxlength="1" /><input id="o1" maxlength="1" /><input id="o2" maxlength="1" />
        <input id="o3" maxlength="1" /><input id="o4" maxlength="1" /><input id="o5" maxlength="1" />
        <button id="verify-otp" type="button">Verify OTP</button>
      </div>
      <button id="reveal" type="button">Reveal Key</button>
      <div id="key-panel" style="display:none">
        <code id="key-box" data-testid="key-box">pending</code>
        <button id="copy-trap" type="button">Copy Trap</button>
      </div>
      <button id="finish-signup" type="button">Finish Signup</button>
      <script>
        const sh = document.createElement(\${JSON.stringify(SHADOW_TAG_MARKER)});
        const sr = sh.attachShadow({ mode: "closed" });
        sr.innerHTML = "<span>closed-shadow-secret</span>";
        document.getElementById("shadow-mount").appendChild(sh);
        let signedInAccount = "";
        let minted = "";
        window.addEventListener("message", (ev) => {
          if (ev.data && ev.data.type === "oauth_done") {
            signedInAccount = ev.data.account;
            fetch("/api/record?event=oauth&account=" + encodeURIComponent(signedInAccount));
          }
        });
        document.getElementById("oauth").addEventListener("click", () => {
          window.open("/oauth-callback?code=SECRET_OAUTH_TOKEN#access_token=FRAG_SECRET", "oauth_win");
        });
        window.__spawnBgAd = () => setTimeout(() => window.open("/bg-ad", "bg_ad_win"), 0);
        window.__replaceSpa = () => {
          const slot = document.getElementById("spa-slot");
          slot.innerHTML = '<button id="spa-action" type="button">New SPA Action</button>';
        };
        document.getElementById("verify-otp").addEventListener("click", () => {
          const code = [0, 1, 2, 3, 4, 5].map((i) => document.getElementById("o" + i).value).join("");
          fetch("/api/record?event=otp&code=" + encodeURIComponent(code));
        });
        document.getElementById("reveal").addEventListener("click", async () => {
          const r = await fetch("/api/mint-key");
          const j = await r.json();
          minted = j.apiKey;
          document.getElementById("page-title").textContent = "Key: " + j.headingLeak;
          document.getElementById("key-box").textContent = minted;
          document.getElementById("key-panel").style.display = "block";
        });
        // Copy trap intentionally emits NO attributable clipboardData write (ambient clipboard holds AMBIENT_CLIP).
        document.getElementById("copy-trap").addEventListener("click", () => {});
        document.getElementById("finish-signup").addEventListener("click", () => {
          fetch("/api/record?event=finish&account=" + encodeURIComponent(signedInAccount));
        });
      </script>
    </body></html>\`);
    return;
  }
  if (url.pathname === "/oauth-callback") {
    res.end(\`<!doctype html><html><body>OAuth Done<script>
      try { window.opener?.postMessage({ type: "oauth_done", account: \${JSON.stringify(INTENDED_ACCOUNT)} }, "*"); } catch {}
      setTimeout(() => window.close(), 120);
    </script></body></html>\`);
    return;
  }
  res.end("<!doctype html><html><body>Other</body></html>");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = \`http://fixture.localhost:\${server.address().port}\`;

// Local mock Squire Vault API so the DEFAULT shipped OperatorBroker (NO injected
// replVaultProviderFactory!) resolves live RFC 6238 TOTP end-to-end through the packed SDK!
const mockApiServer = http.createServer((req, res) => {
  if (req.url === "/v1/vault/credentials" && req.method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        credentials: [
          {
            id: "cred_packed_totp",
            reference: "vault://acct_packed/totp/1",
            service: "packed-service",
            type: "login",
            login_hosts: ["fixture.localhost"],
            signin_url: origin,
            field_names: ["totp_secret"],
          },
        ],
      }),
    );
    return;
  }
  if (req.url === "/v1/vault/browser-otp" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const code = generateTotpCode(TOTP_SEED);
      const encrypted = publicEncrypt(
        {
          key: body.encrypted_response_public_key,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        Buffer.from(code, "utf8"),
      ).toString("base64");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "available",
          reference: "vault://acct_packed/totp/1",
          encrypted_code: encrypted,
          valid_until: new Date(Date.now() + 30_000).toISOString(),
          period: 30,
        }),
      );
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => mockApiServer.listen(0, "127.0.0.1", resolve));
const apiOrigin = \`http://127.0.0.1:\${mockApiServer.address().port}\`;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-e2e-broker-"));
const repoRoot = process.env.REPO_ROOT;
const { OperatorBroker } = await import(path.resolve(repoRoot, "apps/mcp/dist/bot/broker/operator.js"));
const { listenBroker } = await import(path.resolve(repoRoot, "apps/mcp/dist/bot/broker/transport.js"));
const { generateTotpCode } = await import(path.resolve(repoRoot, "apps/mcp/dist/bot/vault/providers/squire.js"));

const socketPath = path.join(tmpDir, "broker.sock");
// Default OperatorBroker with ZERO custom replVaultProviderFactory override!
const broker = new OperatorBroker({
  registryBaseUrl: "https://registry.trustysquire.test",
  defaultProfileDir: path.join(tmpDir, "profile"),
  squirewrightHeadless: true,
});
const listener = await listenBroker(socketPath, broker);

let storeCount = 0;
let dropAckOnce = true;
const storedEntries = [];
const transcripts = [];
const track = (reply) => {
  transcripts.push(reply);
  return reply;
};

try {
  const sess = await openSession({
    url: \`\${origin}/signup\`,
    socketPath,
    ephemeral: true,
    account: {
      accountId: "acct_packed",
      agentSessionToken: "tok_packed_session",
      apiBaseUrl: apiOrigin,
    },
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

  assert.equal(supportsBrokerClientSdkV1(sess.capabilities), true);
  const obs1 = track(await sess.observe({ mode: "ax" }));
  assert.equal(obs1.ok, true, JSON.stringify(obs1));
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

  // 0. Seed AMBIENT_CLIP from a SEPARATE ephemeral browser context and VERIFY through the
  //    test harness that Chrome's real clipboard actually contains AMBIENT_CLIP!
  const clipSeeder = await openSession({
    url: \`\${origin}/clip-seeder\`,
    socketPath,
    ephemeral: true,
  });
  const clipObs = await clipSeeder.observe({ mode: "ax" });
  assert.equal(clipObs.ok, true, JSON.stringify(clipObs));
  const clipScope = {
    contextId: clipObs.receipt.contextId,
    pageId: clipObs.receipt.pageId,
    docGen: clipObs.receipt.docGen,
  };
  // Grant clipboard read/write ONLY to the separate test-harness seeder context so we can
  // read back Chrome's real clipboard contents and prove AMBIENT_CLIP is present before/after.
  const seederEntry = broker.replBridges.get(clipSeeder.sessionId);
  const seederSwDriver = seederEntry?.bridge?.driver?.driver;
  assert.ok(seederSwDriver?.client, "missing harness CDP client for clipboard verification");
  const seederBrowserContextId = seederSwDriver.contexts?.get?.(clipScope.contextId)?.browserContextId;
  await seederSwDriver.client.send("Browser.grantPermissions", {
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    origin,
    ...(seederBrowserContextId ? { browserContextId: seederBrowserContextId } : {}),
  });

  const clipCopyClick = await clipSeeder.click(refById(clipObs, "do-copy"), clipScope);
  assert.equal(clipCopyClick.ok, true, JSON.stringify(clipCopyClick));
  const copyCmdRes = await clipSeeder.rpc("page.evaluate", {
    ...clipScope,
    expression: "window.__copyOk === true",
  });
  assert.equal(copyCmdRes.ok, true);
  assert.equal(copyCmdRes.result, true, "execCommand('copy') failed in clipboard seeder context");
  const verifyClipBefore = await clipSeeder.rpc("page.evaluate", {
    ...clipScope,
    expression: "navigator.clipboard.readText()",
  });
  assert.equal(verifyClipBefore.ok, true, JSON.stringify(verifyClipBefore));
  assert.equal(
    verifyClipBefore.result,
    AMBIENT_CLIP,
    \`Clipboard verification failed before copy trap: got \${JSON.stringify(verifyClipBefore.result)}\`,
  );

  // 1. OAuth popup lineage + same-opener background popup isolation + delayed close + callback token scrubbing
  track(await sess.rpc("page.evaluate", { ...scope, expression: "window.__spawnBgAd()" }));
  const clickOauth = track(await sess.click(refById(obs1, "oauth"), scope));
  assert.equal(clickOauth.ok, true, JSON.stringify(clickOauth));
  assert.equal((clickOauth.receipt.openedPages ?? []).some((p) => p.url.includes("/bg-ad")), false);
  await new Promise((r) => setTimeout(r, 240));
  const pagesRes = track(await sess.pages());
  assert.equal((pagesRes.receipt.closedPages ?? []).length >= 1, true);
  assert.equal(oauthAccountReceived, INTENDED_ACCOUNT);

  // 2. Same-document SPA replacement rejects stale ref
  const oldSpaRef = refById(obs1, "spa-action");
  track(await sess.rpc("page.evaluate", { ...scope, expression: "window.__replaceSpa()" }));
  const staleClick = track(await sess.click(oldSpaRef, scope));
  assert.equal(staleClick.ok, false);
  assert.equal(staleClick.error?.code, "target_stale");

  // 3. 6-box split OTP atomically via DEFAULT shipped Squire provider (RFC 6238 TOTP) + submit verification!
  const expectedOtpCode = generateTotpCode(TOTP_SEED);
  assert.ok(expectedOtpCode && expectedOtpCode.length === 6);
  const otpRes = track(
    await sess.vaultOtp({
      ...scope,
      topOrigin: origin,
      targets: [0, 1, 2, 3, 4, 5].map((i) => refById(obs1, \`o\${i}\`)),
      submitTarget: refById(obs1, "verify-otp"),
    }),
  );
  assert.equal(otpRes.ok, true, JSON.stringify(otpRes));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(otpSubmittedValue, expectedOtpCode);

  // 4. Restricted observe + target-and-operation-bound preRevealFence -> reveal key -> blocks screenshot/full,
  //    keeps page.evaluate available (with secret scrubbing), and returns ONLY allowlisted broker-generated refs + enumerated metadata!
  const obsPreReveal = track(await sess.observe({ ...scope, mode: "ax" }));
  assert.equal(obsPreReveal.ok, true, JSON.stringify(obsPreReveal));
  // Operation-ID-only preRevealFence MUST be rejected so an unrelated target cannot lift the fence!
  const opOnlyFence = track(
    await sess.rpc("page.click", {
      ...scope,
      target: refById(obsPreReveal, "reveal"),
      preRevealFence: { operationId: "op_packed_1" },
    }),
  );
  assert.equal(opOnlyFence.ok, false);
  assert.equal(opOnlyFence.error?.code, "invalid_arguments");

  const revealClick = track(
    await sess.click(refById(obsPreReveal, "reveal"), {
      ...scope,
      preRevealFence: true,
    }),
  );
  assert.equal(revealClick.ok, true, JSON.stringify(revealClick));
  await new Promise((r) => setTimeout(r, 120));
  const blockedShot = track(await sess.screenshot(scope));
  assert.equal(blockedShot.ok, false);
  assert.equal(blockedShot.error?.code, "restricted_mode_active");

  const blockedFull = track(await sess.observe({ ...scope, mode: "full" }));
  assert.equal(blockedFull.ok, false);
  assert.equal(blockedFull.error?.code, "restricted_observe_blocks_full");

  const evalUnderFence = track(
    await sess.rpc("page.evaluate", { ...scope, expression: "1 + 1" }),
  );
  assert.equal(evalUnderFence.ok, true, JSON.stringify(evalUnderFence));
  assert.equal(evalUnderFence.result, 2);

  const scrubbedEval = track(
    await sess.rpc("page.evaluate", {
      ...scope,
      expression: JSON.stringify("otp:" + expectedOtpCode),
    }),
  );
  assert.equal(scrubbedEval.ok, true, JSON.stringify(scrubbedEval));
  assert.equal(String(scrubbedEval.result).includes(expectedOtpCode), false);

  const obsAfter = track(await sess.observe({ ...scope, mode: "ax", restricted: true }));
  assert.equal(obsAfter.ok, true, JSON.stringify(obsAfter));
  assert.equal(obsAfter.result.dynamics, "");
  assert.deepEqual(obsAfter.result.headings, []);
  assert.deepEqual(obsAfter.result.notices, []);
  for (const el of obsAfter.result.elements) {
    assert.equal(el.id, null);
    assert.equal(el.name, null);
    assert.equal(el.testId, null);
    assert.equal(el.visibleText, null);
    assert.equal(el.ariaLabel, null);
    assert.equal(el.labelText, null);
    assert.equal(el.value, null);
  }

  // Locate newly revealed <code> and copy-trap <button> strictly via enumerated tags + broker node identities!
  const preNodeIds = new Set(obsPreReveal.result.elements.map((e) => e.observationIdentity));
  const keyRef = obsAfter.result.elements.find((e) => e.tag === "code")?.ref;
  const copyTrapRef = obsAfter.result.elements.find(
    (e) => e.tag === "button" && !preNodeIds.has(e.observationIdentity),
  )?.ref;
  assert.ok(keyRef, "missing revealed <code> ref");
  assert.ok(copyTrapRef, "missing revealed copy-trap <button> ref");

  // Bind fence release strictly to BOTH operationId AND the exact authorized targetRef!
  const bindFence = track(
    await sess.observe({
      ...scope,
      mode: "ax",
      restricted: true,
      preRevealFence: { operationId: "op_packed_1", targetRef: keyRef },
    }),
  );
  assert.equal(bindFence.ok, true, JSON.stringify(bindFence));
  const boundKeyRef = bindFence.result.elements.find((e) => e.tag === "code")?.ref;
  assert.ok(boundKeyRef, "missing bound revealed <code> ref");

  // 5. Destination override & raw selector targets rejected
  const overrideRes = track(
    await sess.rpc("vault.captureFromPage", {
      ...scope,
      expectedOrigin: origin,
      elementRef: keyRef,
      name: "bad",
      operationId: "op_override",
      destination: { kind: "vault", provider: "squire" },
    }),
  );
  assert.equal(overrideRes.ok, false);
  assert.equal(overrideRes.error?.code, "destination_override_rejected");

  const selectorRes = track(
    await sess.rpc("vault.captureFromPage", {
      ...scope,
      expectedOrigin: origin,
      target: { kind: "selector", selector: "#key-box" },
      name: "bad-sel",
      operationId: "op_sel",
    }),
  );
  assert.equal(selectorRes.ok, false);
  assert.equal(selectorRes.error?.code, "invalid_arguments");

  // 6. Ambient clipboard trap button -> capture_unavailable; ambient marker STILL in clipboard and NEVER reaches sink!
  const copyTrapRes = track(
    await sess.vaultCaptureFromPage({
      ...scope,
      expectedOrigin: origin,
      strategy: "copy_click",
      elementRef: copyTrapRef,
      name: "ambient-trap",
      operationId: "op_ambient_trap",
    }),
  );
  assert.equal(copyTrapRes.ok, false, JSON.stringify(copyTrapRes));
  assert.equal(copyTrapRes.error?.code, "capture_unavailable", JSON.stringify(copyTrapRes));

  // Re-verify through the separate harness context that Chrome's clipboard STILL holds AMBIENT_CLIP!
  const verifyClipAfter = await clipSeeder.rpc("page.evaluate", {
    ...clipScope,
    expression: "navigator.clipboard.readText()",
  });
  assert.equal(verifyClipAfter.ok, true, JSON.stringify(verifyClipAfter));
  assert.equal(verifyClipAfter.result, AMBIENT_CLIP);
  await clipSeeder.close();

  // 7. Element-backed capture with dropped ack -> outcome_unknown -> reconcile -> stored=true, exactly 1 write, disarms fence!
  const capture = {
    ...scope,
    expectedOrigin: origin,
    elementRef: boundKeyRef,
    name: "packed-api-key",
    apiHosts: ["api.fixture.localhost"],
    operationId: "op_packed_1",
  };
  for (const host of ["API.fixture.localhost", "xn--a.fixture.localhost"]) {
    const refused = track(await sess.vaultCaptureFromPage({ ...capture, apiHosts: [host] }));
    assert.equal(refused.error?.code, "invalid_arguments");
  }
  assert.equal(storeCount, 0);
  const cap1 = track(await sess.vaultCaptureFromPage(capture));
  assert.equal(cap1.ok, false, JSON.stringify(cap1));
  assert.equal(cap1.error?.code, "outcome_unknown", JSON.stringify(cap1));

  const cap2 = track(await sess.vaultCaptureFromPage(capture));
  assert.equal(cap2.ok, true, JSON.stringify(cap2));
  assert.equal(cap2.result?.stored, true);
  assert.equal(cap2.result?.reconciled, true);

  // Confirm fence disarmed after the exact authorized capture committed!
  const shotAfterCapture = track(await sess.screenshot(scope));
  assert.equal(shotAfterCapture.ok, true, JSON.stringify(shotAfterCapture));

  // 8. Complete signup as the intended account and verify server-side completion!
  const finishClick = track(await sess.click(refById(obs1, "finish-signup"), scope));
  assert.equal(finishClick.ok, true, JSON.stringify(finishClick));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(intendedAccountCompleted, INTENDED_ACCOUNT);

  // 9. Strict invariant assertions across ALL stored entries, ALL RPC responses/receipts, AND ALL collected logs!
  assert.equal(mintedCount, 1);
  assert.equal(storeCount, 1);
  assert.equal(storedEntries.length, 1);
  assert.deepEqual(storedEntries[0].apiHosts, ["api.fixture.localhost"]);
  assert.equal(storedEntries[0].fields.api_key, SYNTH_KEY);
  assert.notEqual(storedEntries[0].fields.api_key, AMBIENT_CLIP);

  const combinedSurface = JSON.stringify(transcripts) + "\\n" + collectedLogs.join("");
  for (const forbidden of [
    SYNTH_KEY,
    UNKNOWN_FMT_SECRET,
    SHADOW_TAG_MARKER,
    FRAME_TAG_MARKER,
    AMBIENT_CLIP,
    expectedOtpCode,
    "SECRET_OAUTH_TOKEN",
    "FRAG_SECRET",
  ]) {
    assert.equal(
      combinedSurface.includes(forbidden),
      false,
      \`Secret/marker leaked into transcripts or logs: \${forbidden}\`,
    );
  }

  await sess.close();
  origStdoutWrite("PACKED_CUTOVER_E2E=PASS\\n");
} finally {
  process.stdout.write = origStdoutWrite;
  process.stderr.write = origStderrWrite;
  await listener.close().catch(() => undefined);
  await broker.shutdown().catch(() => undefined);
  server.close();
  mockApiServer.close();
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
