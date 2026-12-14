import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSquirewrightChromeBinary } from "../src/bot/driver/squirewright/launcher.ts";

const mcpDir = fileURLToPath(new URL("..", import.meta.url));

function ensureMcpDistBuilt() {
  const requiredOutputs = [
    join(mcpDir, "dist", "bin.js"),
    join(mcpDir, "dist", "bot", "profile.js"),
    join(mcpDir, "dist", "version.js"),
  ];
  if (requiredOutputs.every((p) => existsSync(p))) return;
  execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.build.json"], {
    cwd: mcpDir,
    stdio: "inherit",
  });
}

function hasStockChrome() {
  try {
    return Boolean(resolveSquirewrightChromeBinary());
  } catch {
    return false;
  }
}

const describeRealChrome =
  process.platform === "linux" && hasStockChrome() ? describe : describe.skip;

describeRealChrome("broker-live-acceptance local browser fixture (v2 repl / rpcV1)", () => {
  const cleanups = [];

  afterEach(async () => {
    for (const fn of cleanups.reverse()) {
      await fn().catch(() => undefined);
    }
    cleanups.length = 0;
  });

  it("runs the full 3-session qualification harness end-to-end against real broker + Chrome", async () => {
    ensureMcpDistBuilt();
    const pkg = JSON.parse(await readFile(join(mcpDir, "package.json"), "utf8"));
    const VERSION = pkg.version;
    const { runNativeAndConcurrencyAcceptance } = await import("./broker-live-acceptance.mjs");
    // 1. Local HTTP fixture serving Resend and Neon pages on disjoint *.localhost hosts.
    let keyCounter = 0;
    const fixtureServer = createServer((req, res) => {
      const host = (req.headers.host ?? "").split(":")[0];
      const isNeon = host.startsWith("neon.");
      const accountId = isNeon ? "neon-acct-1" : "resend-acct-1";
      const oldId = isNeon ? "neon-old-key-1" : "resend-old-key-1";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
<html>
  <head><title>${isNeon ? "Neon" : "Resend"} API Keys</title></head>
  <body>
    <main>
      <h1>${isNeon ? "Neon" : "Resend"} Keys</h1>
      <p>account ${accountId} existing=${oldId}</p>
      <button id="open-create" type="button">Create API Key</button>
      <div id="modal" style="display:none">
        <label for="key-name">Key Name</label>
        <input id="key-name" name="keyName" aria-label="Key Name" type="text" />
        <button id="submit-create" type="button">Generate Key</button>
      </div>
      <div id="created-box" style="display:none">
        <label for="generated-key">Generated API Key</label>
        <input id="generated-key" aria-label="Generated API Key" type="text" readonly />
        <p id="created-row"></p>
      </div>
    </main>
    <script>
      const openBtn = document.getElementById("open-create");
      const modal = document.getElementById("modal");
      const nameInput = document.getElementById("key-name");
      const submitBtn = document.getElementById("submit-create");
      const box = document.getElementById("created-box");
      const keyOut = document.getElementById("generated-key");
      const row = document.getElementById("created-row");
      openBtn.addEventListener("click", () => {
        modal.style.display = "block";
      });
      submitBtn.addEventListener("click", () => {
        const label = nameInput.value.trim();
        const id = "${isNeon ? "neon" : "resend"}-fresh-" + Math.random().toString(36).slice(2, 10);
        keyOut.value = "sk_live_fixture_" + id + "_secret_value";
        const createdIso = new Date().toISOString();
        row.textContent = label + " provider_id=" + id + " created=" + createdIso;
        box.style.display = "block";
      });
    </script>
  </body>
</html>`);
    });
    await new Promise((r) => fixtureServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => fixtureServer.close(r)));
    const fixturePort = fixtureServer.address().port;

    // 2. Local mock Trusty Squire API handling list_credentials, storeCredential (from vault.captureFromPage), and use_credential.
    const storedCredentials = [
      {
        reference: "vault://resend/old-control",
        service: "resend",
        label: "resend-old",
        created_at: "2026-01-01T00:00:00.000Z",
        allowed_hosts: ["api.resend.com"],
      },
      {
        reference: "vault://neon/old-control",
        service: "neon",
        label: "neon-old",
        created_at: "2026-01-01T00:00:00.000Z",
        allowed_hosts: ["console.neon.tech"],
      },
    ];
    const apiServer = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody.length > 0 ? JSON.parse(rawBody) : {};

      if (req.method === "GET" && req.url?.startsWith("/v1/vault/credentials")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ credentials: storedCredentials }));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/vault/credentials")) {
        keyCounter += 1;
        const observedHosts = Array.isArray(body.observed_hosts) ? body.observed_hosts : [];
        const isNeon = observedHosts.some((h) => String(h).includes("neon"));
        const reference = `vault://fixture/${body.service ?? "key"}-${keyCounter}`;
        const record = {
          reference,
          service: body.service ?? "fixture",
          label: body.label ?? body.service ?? `key-${keyCounter}`,
          created_at: new Date().toISOString(),
          allowed_hosts: [isNeon ? "console.neon.tech" : "api.resend.com", ...observedHosts],
        };
        storedCredentials.push(record);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(record));
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/vault/use")) {
        const url = String(body?.http?.url ?? "");
        const isNeon = url.includes("neon.tech");
        const payload = isNeon ? { projects: [{ id: "proj-1" }] } : { object: "list", data: [] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            response: {
              status: 200,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(payload),
              truncated: false,
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found", method: req.method, url: req.url }));
    });
    await new Promise((r) => apiServer.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => apiServer.close(r)));
    const apiOrigin = `http://127.0.0.1:${apiServer.address().port}`;

    // 3. Worktree-local isolated fixture directories (required by broker-live-acceptance.mjs).
    const root = process.cwd();
    const fixtureRoot = await mkdtemp(join(root, ".broker-fixture-"));
    cleanups.push(() => rm(fixtureRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
    const profileDir = join(fixtureRoot, "profile");
    const configHome = join(fixtureRoot, "config");
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    await mkdir(join(configHome, "trusty-squire", "sessions"), { recursive: true, mode: 0o700 });
    await writeFile(join(profileDir, "Local State"), "{}", "utf8");
    await writeFile(
      join(profileDir, "trusty-squire-broker-account.json"),
      JSON.stringify({ version: 1, accountId: "acct-fixture-1" }),
      { encoding: "utf8", mode: 0o600 },
    );
    await writeFile(
      join(configHome, "trusty-squire", "sessions", "acct-fixture-1.json"),
      JSON.stringify({
        account_id: "acct-fixture-1",
        agent_session_token: "tok-fixture-1",
        api_base_url: apiOrigin,
        saved_at: new Date().toISOString(),
      }),
      { encoding: "utf8", mode: 0o600 },
    );

    const configuredNativePath = join(fixtureRoot, "configured-native-evidence.json");
    await writeFile(
      configuredNativePath,
      JSON.stringify({
        kind: "configured-native-host-mcp-connection",
        release_version: VERSION,
        host_name: "fixture-host",
        connection_id: "conn-fixture-1",
        observed_at: new Date().toISOString(),
        initialize: { server_version: VERSION },
        tools_list: { names: ["repl", "list_credentials"] },
        read_only_probe: { name: "list_credentials", outcome: "completed" },
      }),
      "utf8",
    );

    const makeDriverEvidence = (accountId, oldKeyId) => ({
      baseline: {
        steps: [
          {
            id: "baseline-page",
            tool: "repl",
            arguments: {
              code: 'const text = await page.evaluate("document.body?.innerText ?? \\"\\""); return { text };',
            },
            require_pattern: accountId,
          },
        ],
        evidence: {
          account_id: { literal: accountId },
          provider_credential_ids: [{ literal: oldKeyId }],
          initial_auth_state: { literal: "authenticated" },
        },
      },
      provision: {
        steps: [
          {
            id: "open-create",
            tool: "repl",
            arguments: {
              code: 'await page.click({ kind: "selector", selector: "#open-create" }); return true;',
            },
          },
          {
            id: "name-key",
            tool: "repl",
            timeout_ms: 25_000,
            arguments: {
              timeoutMs: 20_000,
              code: 'await page.type({ kind: "selector", selector: "#key-name" }, "$RUN_LABEL"); return true;',
            },
          },
          {
            id: "create-and-capture",
            tool: "repl",
            timeout_ms: 35_000,
            arguments: {
              timeoutMs: 30_000,
              code: [
                'await page.click({ kind: "selector", selector: "#submit-create" });',
                "const info = await page.handle();",
                'const obs = await page.observe({ mode: "ax" });',
                'const keyEl = obs.elements.find((e) => e.role === "textbox" && /Generated API Key/i.test(e.labelText ?? e.ariaLabel ?? e.name ?? ""));',
                'if (!keyEl?.ref) throw new Error("missing observed opaque key ref: " + JSON.stringify(obs.elements));',
                'return await vault.captureFromPage({ contextId: info.contextId, pageId: info.pageId, docGen: info.docGen, expectedOrigin: info.origin, target: { kind: "ref", ref: keyEl.ref }, name: "$RUN_LABEL", kind: "api_key", operationId: "$RUN_LABEL" });',
              ].join(" "),
            },
            on_fence_resume: {
              timeout_ms: 35_000,
              arguments: {
                timeoutMs: 30_000,
                code: [
                  "const info = await page.handle();",
                  'const obs = await page.observe({ mode: "ax" });',
                  'const keyEl = obs.elements.find((e) => e.role === "textbox" && /Generated API Key/i.test(e.labelText ?? e.ariaLabel ?? e.name ?? ""));',
                  'if (!keyEl?.ref) throw new Error("missing observed opaque key ref: " + JSON.stringify(obs.elements));',
                  'return await vault.captureFromPage({ contextId: info.contextId, pageId: info.pageId, docGen: info.docGen, expectedOrigin: info.origin, target: { kind: "ref", ref: keyEl.ref }, name: "$RUN_LABEL", kind: "api_key", operationId: "$RUN_LABEL" });',
                ].join(" "),
              },
            },
          },
          {
            id: "created-row",
            tool: "repl",
            arguments: {
              code: 'const text = await page.evaluate("document.body?.innerText ?? \\"\\""); return { text };',
            },
            require_pattern: "$RUN_LABEL",
          },
        ],
        evidence: {
          provider_id: { step: "created-row", path: "value.text", pattern: "provider_id=(?<value>[^\\s]+)" },
          label: { literal: "$RUN_LABEL" },
          account_id: { literal: accountId },
          created_at: {
            step: "created-row",
            path: "value.text",
            pattern: "created=(?<value>[^\\s]+)",
            as: "timestamp",
          },
          vault_reference: { step: "create-and-capture", path: "value.entryId" },
        },
      },
    });

    const driverPath = resolve(new URL("./bounded-credential-driver.mjs", import.meta.url).pathname);
    const binPath = resolve(new URL("../dist/bin.js", import.meta.url).pathname);
    const manifestPath = join(fixtureRoot, "manifest.json");
    await writeFile(
      manifestPath,
      JSON.stringify({
        schema_version: 1,
        release: { artifact: "local-fixture", version: VERSION },
        nativeLaunch: {
          command: process.execPath,
          args: [binPath, "server"],
          expectedVersion: VERSION,
          timeoutMs: 35_000,
        },
        credential_policy: "force_fresh",
        credential_cleanup_policy: "retain",
        profileDir,
        configHome,
        accountId: "acct-fixture-1",
        configuredNativeEvidence: "configured-native-evidence.json",
        services: [
          {
            provider: "resend",
            providerAccountId: "resend-acct-1",
            url: `http://resend.localhost:${fixturePort}/keys`,
            driver: driverPath,
            authPattern: "resend-acct-1",
            provisionPattern: "provider_id=resend-fresh-",
            oldCredentialControl: {
              provider_credential_id: "resend-old-key-1",
              vault_reference: "vault://resend/old-control",
            },
            driverEvidence: makeDriverEvidence("resend-acct-1", "resend-old-key-1"),
          },
          {
            provider: "neon",
            providerAccountId: "neon-acct-1",
            url: `http://neon.localhost:${fixturePort}/keys`,
            driver: driverPath,
            authPattern: "neon-acct-1",
            provisionPattern: "provider_id=neon-fresh-",
            oldCredentialControl: {
              provider_credential_id: "neon-old-key-1",
              vault_reference: "vault://neon/old-control",
            },
            driverEvidence: makeDriverEvidence("neon-acct-1", "neon-old-key-1"),
          },
          {
            provider: "resend",
            providerAccountId: "resend-acct-1",
            url: `http://resend.localhost:${fixturePort}/keys`,
            driver: driverPath,
            authPattern: "resend-acct-1",
            provisionPattern: "provider_id=resend-fresh-",
            oldCredentialControl: {
              provider_credential_id: "resend-old-key-1",
              vault_reference: "vault://resend/old-control",
            },
            driverEvidence: makeDriverEvidence("resend-acct-1", "resend-old-key-1"),
          },
        ],
      }),
      "utf8",
    );

    const result = await runNativeAndConcurrencyAcceptance(manifestPath);
    cleanups.push(() =>
      rm(resolve(root, ".broker-acceptance"), { recursive: true, force: true }).catch(() => undefined),
    );
    expect(result.chromeRoots).toHaveLength(1);
    expect(result.ready).toHaveLength(3);
    expect(new Set(result.ready.map((r) => r.broker.targetId)).size).toBe(3);
    expect(result.isolation.releasedIndex).toBe(0);
    expect(result.isolation.survivingIndices).toEqual([1, 2]);
    for (const idx of result.isolation.survivingIndices) {
      expect(result.closed[idx].tabIdentity.after.pageId).toBe(
        result.closed[idx].tabIdentity.before.pageId,
      );
      expect(result.closed[idx].tabIdentity.after.contextId).toBe(
        result.closed[idx].tabIdentity.before.contextId,
      );
      expect(result.closed[idx].tabIdentity.after.pageId).toBe(result.ready[idx].broker.targetId);
    }
    expect(new Set(result.closed.map((c) => c.tabIdentity.after.pageId)).size).toBe(3);
    expect(result.closed.every((c) => c.receipt.closed === true)).toBe(true);
    expect(result.after).toEqual([]);
  }, 120_000);
});
