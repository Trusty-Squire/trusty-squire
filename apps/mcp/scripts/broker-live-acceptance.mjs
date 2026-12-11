// The release acceptance arm uses three independent MCP stdio servers and
// an enrolled, isolated real profile. It never seeds cookies or bypasses the
// Google admission gate. Invoke the exported entrypoint directly in Node;
// configured native-host evidence is collected separately via actual MCP tools.
import assert from "node:assert/strict";
import { getDomain } from "tldts";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, readFile, writeFile, mkdir, mkdtemp, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { processInventory } from "./broker-process-inventory.mjs";
import {
  createFreshCredentialRun,
  FORCE_FRESH_CREDENTIAL_POLICY,
  probeThenCleanupFreshCredential,
  qualifyFreshCredentialEvidence,
  qualifyOldCredentialControl,
  reviewedCredentialProbe,
  validateReviewedCredentialProbeResponse,
} from "./fresh-credential-policy.mjs";
import { runNativeLaunchDiagnostic } from "./native-launch-diagnostics.mjs";
const script = fileURLToPath(import.meta.url);
const bin = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Create a short, user-owned `0700` directory for broker/MCP Unix sockets and
 * short TMPDIR on deep checkout paths that would exceed Linux's 108-byte
 * `sun_path` limit (never putting sockets directly inside world-writable `/tmp`).
 */
async function createShortPrivateSocketDir(root, prefix) {
  const worktreeDir = join(root, ".t");
  // Leave room for "/native-mcp-<pid>.sock" (<= 24 chars) inside Linux's 108-byte sun_path limit.
  if (worktreeDir.length <= 68) {
    await mkdir(worktreeDir, { recursive: true, mode: 0o700 });
    await chmod(worktreeDir, 0o700);
    return { dir: worktreeDir, cleanup: async () => undefined };
  }
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

// One small record, written beside the profile, that proves a real-auth
// acceptance run reached the point of recording evidence and names the three
// services it exercised.
const BROKER_QUALIFICATION_FILE = "trusty-squire-broker-qualification.json";

async function brokerQualificationFile(profileDir) {
  const { profilePathIdentity } = await import("../dist/bot/profile.js");
  return join(profilePathIdentity(profileDir), BROKER_QUALIFICATION_FILE);
}

export async function beginBrokerQualification(profileDir, accountId) {
  const runId = randomUUID();
  await writeFile(
    await brokerQualificationFile(profileDir),
    JSON.stringify({ version: 1, accountId, state: "qualifying", runId }),
    { encoding: "utf8", mode: 0o600, flag: "wx" },
  );
  return runId;
}

export async function recordBrokerQualificationEvidence(
  profileDir,
  accountId,
  runId,
  evidencePath,
  serviceHosts,
) {
  await readFile(evidencePath);
  const file = await brokerQualificationFile(profileDir);
  let record = null;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    record = null;
  }
  if (
    record?.state !== "qualifying" ||
    record.accountId !== accountId ||
    record.runId !== runId ||
    serviceHosts.length !== 3 ||
    new Set(serviceHosts).size < 2
  )
    throw new Error("Real-auth qualification record is not owned by this harness run");
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      accountId,
      state: "evidence_recorded",
      completedAt: new Date().toISOString(),
      evidencePath,
      serviceHosts: [...serviceHosts],
    }),
    { encoding: "utf8", mode: 0o600 },
  );
}

export async function abandonBrokerQualification(profileDir, accountId, runId) {
  const file = await brokerQualificationFile(profileDir);
  let record = null;
  try {
    record = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return;
  }
  if (record?.state === "qualifying" && record.accountId === accountId && record.runId === runId)
    await unlink(file);
}

export function validateClosureReceipt(receipt, sessionId) {
  assert.ok(receipt && typeof receipt === "object", "Finish closure receipt missing");
  assert.equal(receipt.sessionId, sessionId, "Finish receipt session identity mismatch");
  assert.equal(typeof receipt.closed, "boolean", "Finish receipt closed flag missing");
  assert.equal(receipt.closed, true, "Finish receipt did not confirm session closure");
  assert.equal(receipt.closeError, undefined, "Finish receipt reported a close error");
  assert.ok(Array.isArray(receipt.receipts), "Finish receipt broker receipts missing");
  return receipt;
}

export function validateConfiguredNativeConnectionEvidence(evidence, releaseVersion) {
  assert.equal(
    evidence?.kind,
    "configured-native-host-mcp-connection",
    "Configured native-host MCP evidence missing",
  );
  assert.equal(evidence.release_version, releaseVersion, "Configured host version mismatch");
  assert.equal(typeof evidence.host_name, "string", "Configured host name missing");
  assert.equal(typeof evidence.connection_id, "string", "Configured host connection id missing");
  assert.equal(typeof evidence.observed_at, "string", "Configured host observation time missing");
  assert.equal(
    evidence.initialize?.server_version,
    releaseVersion,
    "Configured host did not initialize the release",
  );
  assert.ok(
    Array.isArray(evidence.tools_list?.names) && evidence.tools_list.names.includes("repl"),
    "Configured host tools/list evidence missing repl",
  );
  assert.equal(
    evidence.read_only_probe?.name,
    "list_credentials",
    "Configured host evidence must include the bounded read-only list_credentials call",
  );
  assert.equal(
    evidence.read_only_probe?.outcome,
    "completed",
    "Configured host read-only probe failed",
  );
  return evidence;
}

async function runClient(configPath, index) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const configuredService = config.services[index];
  const service = configuredService.driverEvidenceFile
    ? {
        ...configuredService,
        driverEvidence: JSON.parse(
          await readFile(
            resolve(dirname(configPath), configuredService.driverEvidenceFile),
            "utf8",
          ),
        ),
      }
    : configuredService;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, "server"],
    env: process.env,
    stderr: "pipe",
  });
  const client = new Client({ name: `broker-acceptance-${index}`, version: "1" });
  let sessionId;
  let call;
  const calls = [];
  try {
    await client.connect(transport);
    call = async (name, args, timeout = 20_000) => {
      const started_at = Date.now();
      try {
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout });
        const text = result.content.find((item) => item.type === "text")?.text;
        assert.equal(typeof text, "string");
        const value = JSON.parse(text);
        if (result.isError) {
          const error = new Error(JSON.stringify(result.content));
          error.toolResult = value;
          throw error;
        }
        calls.push({ name, started_at, completed_at: Date.now(), outcome: "completed" });
        return value;
      } catch (error) {
        calls.push({ name, started_at, completed_at: Date.now(), outcome: "failed" });
        throw error;
      }
    };
    const observePage = async () => {
      const reply = await call(
        "repl",
        {
          sessionId,
          code: [
            "const info = await page.handle();",
            "const capture = await page.observe({ mode: 'full' });",
            'const text = await page.evaluate("document.body?.innerText ?? \\"\\"");',
            "return { url: info.url, origin: info.origin, contextId: info.contextId, pageId: info.pageId, docGen: info.docGen, capture, text };",
          ].join("\n"),
        },
        20_000,
      );
      assert.equal(reply.ok, true, `Observe repl turn failed: ${JSON.stringify(reply)}`);
      return reply.value ?? {};
    };
    process.send({ event: "starting", at: Date.now() });
    const initialReply = await call(
      "repl",
      {
        url: service.url,
        code: "return await page.handle();",
      },
      35_000,
    );
    assert.equal(
      initialReply.ok,
      true,
      `Initial repl session open failed: ${JSON.stringify(initialReply)}`,
    );
    assert.equal(
      initialReply.needsOwnerAction,
      undefined,
      "Enrolled test Google identity is required; no admission bypass is permitted",
    );
    sessionId = initialReply.sessionId;
    assert.equal(typeof sessionId, "string");
    const initialHandle = initialReply.value ?? null;
    assert.equal(
      typeof initialHandle?.pageId,
      "string",
      `Initial page.handle() did not return pageId: ${JSON.stringify(initialHandle)}`,
    );
    const initial = {
      sessionId,
      url: initialHandle.url ?? service.url,
      contextId: initialHandle.contextId ?? null,
      pageId: initialHandle.pageId,
      docGen: initialHandle.docGen ?? null,
      origin: initialHandle.origin ?? null,
    };
    process.send({
      event: "ready",
      at: Date.now(),
      pid: process.pid,
      mcpPid: transport.pid,
      sessionId,
      broker: { targetId: initial.pageId },
    });
    await new Promise((r) => process.once("message", r));
    const start = Date.now();
    const run = createFreshCredentialRun(
      process.env.TRUSTY_SQUIRE_BROKER_QUALIFICATION_RUN_ID,
      index,
      config.credential_cleanup_policy,
      service.provider,
      service.providerAccountId,
      start,
    );
    const vaultBefore = await call("list_credentials", {});
    const driver = await import(pathToFileURL(resolve(dirname(configPath), service.driver)).href);
    assert.equal(
      typeof driver.captureCredentialBaseline,
      "function",
      "Driver baseline hook missing",
    );
    const providerBaseline = await driver.captureCredentialBaseline({
      call,
      sessionId,
      initial,
      run,
      service,
    });
    assert.equal(
      providerBaseline.account_id,
      run.provider_account_id,
      "Provider baseline belongs to the wrong account",
    );
    assert.ok(
      ["authenticated", "unauthenticated", "unknown"].includes(providerBaseline.initial_auth_state),
      "Provider baseline must record the initial authentication state",
    );
    const baseline = {
      provider_credential_ids: providerBaseline.provider_credential_ids,
      vault_references: (vaultBefore.credentials ?? []).map((credential) => credential.reference),
    };
    const oldControl = qualifyOldCredentialControl({
      run,
      baseline,
      control: service.oldCredentialControl,
      vaultCredentials: vaultBefore.credentials ?? [],
    });
    const oldProbeResult = await call("use_credential", {
      reference: oldControl.vault_reference,
      http: oldControl.probe.http,
    });
    validateReviewedCredentialProbeResponse(run.provider, oldProbeResult.response);
    const oldProbeCompletedAt = Date.now();
    const evidence = await driver.provision({ call, sessionId, initial, run, service });
    const vaultAfter = await call("list_credentials", {});
    const qualified = qualifyFreshCredentialEvidence({
      run,
      baseline,
      evidence,
      vaultCredentials: vaultAfter.credentials ?? [],
    });
    const observed = await observePage();
    assert.equal(
      typeof observed.contextId,
      "string",
      `Observed page missing contextId: ${JSON.stringify(observed)}`,
    );
    assert.ok(observed.contextId.length > 0, "Observed page contextId must be non-empty");
    assert.equal(
      typeof observed.pageId,
      "string",
      `Observed page missing pageId: ${JSON.stringify(observed)}`,
    );
    assert.ok(observed.pageId.length > 0, "Observed page pageId must be non-empty");
    const rendered =
      typeof observed.text === "string" && observed.text.length > 0
        ? observed.text
        : JSON.stringify(observed.capture ?? "");
    assert.match(
      rendered,
      new RegExp(service.authPattern),
      "Real-service account evidence missing",
    );
    assert.match(
      rendered,
      new RegExp(service.provisionPattern),
      "Provisioning postcondition missing",
    );
    const probeAndCleanup = await probeThenCleanupFreshCredential({
      run,
      qualified,
      callUseCredential: async ({ reference, http }) =>
        await call("use_credential", { reference, http }),
      revokeCredential:
        typeof driver.revokeCredential === "function"
          ? async (providerCredential) =>
              await driver.revokeCredential({
                call,
                sessionId,
                initial,
                run,
                service,
                providerCredential,
              })
          : undefined,
    });
    const end = Date.now();
    process.send({
      event: "evidence",
      pid: process.pid,
      mcpPid: transport.pid,
      sessionId,
      start,
      end,
      url: observed.url,
      authenticated: true,
      provisioned: true,
      driver: service.driver,
      initial_auth_state: providerBaseline.initial_auth_state,
      document_lineage: {
        initial: {
          target_id: initial.pageId,
          url: initial.url ?? null,
        },
        provisioned: {
          document_id: observed.docGen ?? null,
          target_id: observed.pageId ?? initial.pageId,
          url: observed.url,
        },
      },
      calls,
      old_credential_control: {
        provider_id: oldControl.provider_credential_id,
        vault_reference: oldControl.vault_reference,
        probe_id: oldControl.probe.id,
        probed_at: oldProbeCompletedAt,
        qualified_as_fresh: false,
      },
      fresh_credential: {
        mutation_identity: {
          run_id: run.run_id,
          provider_credential_id: qualified.provider.id,
        },
        provider_id: qualified.provider.id,
        vault_reference: qualified.vault.reference,
        label: run.run_label,
        created_at: qualified.provider.created_at,
        provider: run.provider,
        provider_account_id: qualified.provider.account_id,
        probe_id: probeAndCleanup.probe_id,
        probed_at: probeAndCleanup.probe_completed_at,
        cleanup: probeAndCleanup.cleanup,
      },
    });
    await new Promise((r) => process.once("message", r));
    const after = await observePage();
    assert.equal(
      after.contextId,
      observed.contextId,
      `Survivor contextId changed after sibling teardown: before=${observed.contextId} after=${after.contextId}`,
    );
    assert.equal(
      after.pageId,
      observed.pageId,
      `Survivor pageId changed after sibling teardown: before=${observed.pageId} after=${after.pageId}`,
    );
    assert.equal(
      after.pageId,
      initial.pageId,
      `Survivor pageId drifted from initial tab: initial=${initial.pageId} after=${after.pageId}`,
    );
    if (typeof initial.contextId === "string" && initial.contextId.length > 0) {
      assert.equal(
        after.contextId,
        initial.contextId,
        `Survivor contextId drifted from initial tab: initial=${initial.contextId} after=${after.contextId}`,
      );
    }
    assert.equal(
      new URL(after.url).hostname,
      new URL(observed.url).hostname,
      "Cross-tab adoption after sibling teardown",
    );
    const afterRendered =
      typeof after.text === "string" && after.text.length > 0
        ? after.text
        : JSON.stringify(after.capture ?? "");
    assert.match(afterRendered, new RegExp(service.authPattern));
    const finish = await call(
      "repl",
      {
        sessionId,
        code: "return await page.handle();",
        close: true,
      },
      10_000,
    );
    validateClosureReceipt(finish, sessionId);
    process.send({
      event: "closed",
      pid: process.pid,
      sessionId,
      tabIdentity: {
        before: { contextId: observed.contextId, pageId: observed.pageId },
        after: { contextId: after.contextId, pageId: after.pageId },
      },
      receipt: finish,
      calls,
    });
    sessionId = undefined;
  } finally {
    if (sessionId !== undefined && call !== undefined) {
      try {
        await call("repl", { sessionId, code: "return true;", close: true }, 10_000);
      } catch (error) {
        process.stderr.write(
          `[broker-live-acceptance] bounded cleanup failed for session ${sessionId}: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      }
    }
    await client.close();
    process.disconnect();
  }
}

async function ownedProcesses(profile) {
  return (await processInventory(profile)).owned;
}

export async function runLiveAcceptance(configPath) {
  return await runNativeAndConcurrencyAcceptance(configPath);
}

export function validateAcceptanceManifest(config) {
  assert.equal(config.schema_version, 1, "Live qualification requires schema_version: 1");
  assert.equal(typeof config.release?.artifact, "string", "Release artifact identity missing");
  assert.equal(typeof config.release?.version, "string", "Release version missing");
  assert.equal(typeof config.nativeLaunch?.command, "string", "Native launch command missing");
  assert.ok(Array.isArray(config.nativeLaunch?.args), "Native launch args missing");
  assert.equal(
    config.nativeLaunch?.expectedVersion,
    config.release.version,
    "Native expected version must equal the release under qualification",
  );
  assert.equal(
    config.credential_policy,
    FORCE_FRESH_CREDENTIAL_POLICY,
    "Live qualification requires credential_policy: force_fresh",
  );
  assert.ok(
    config.credential_cleanup_policy === "retain" || config.credential_cleanup_policy === "revoke",
    "Live qualification requires an explicit credential_cleanup_policy",
  );
  assert.equal(config.services?.length, 3, "Exactly three client sessions are required");
  assert.deepEqual(
    new Set(config.services.map((service) => service.provider)),
    new Set(["resend", "neon"]),
    "The three sessions must cover Resend and Neon without requiring another provider",
  );
  assert.equal(
    typeof config.configuredNativeEvidence,
    "string",
    "Configured native-host evidence path missing",
  );
  for (const service of config.services) {
    assert.equal(typeof service.provider, "string", "Each service requires a reviewed provider");
    reviewedCredentialProbe(service.provider);
    assert.equal(
      typeof service.providerAccountId,
      "string",
      "Each service requires its expected provider account identity",
    );
    assert.ok(
      service.oldCredentialControl && typeof service.oldCredentialControl === "object",
      "Each service requires an old valid credential negative control",
    );
    assert.equal(typeof service.driver, "string", "Each session requires a bounded driver module");
    assert.ok(
      (service.driverEvidence && typeof service.driverEvidence === "object") ||
        typeof service.driverEvidenceFile === "string",
      "Each session requires driverEvidence or driverEvidenceFile; see docs/browser-broker.md",
    );
  }
  acceptanceSessionOrder(config);
  return config;
}

export function acceptanceSessionOrder(config) {
  assert.ok(
    config.services.every((service) => service.profileDir === undefined),
    "Use the single enrolled profileDir",
  );
  const sites = config.services.map(
    (service) =>
      new Set(
        [service.url, ...(service.allowedHosts ?? [])].map((host) => {
          const hostname = new URL(host.includes("://") ? host : `https://${host}`).hostname;
          return getDomain(hostname, { allowPrivateDomains: true }) ?? hostname;
        }),
      ),
  );
  const second = config.services.findIndex(
    (service) => service.provider !== config.services[0].provider,
  );
  const third = [1, 2].find((index) => index !== second);
  assert.ok(
    [...sites[0]].every((site) => !sites[second].has(site)),
    "Resend and Neon require disjoint site scopes",
  );
  const release = [0, second].filter((index) =>
    [...sites[index]].some((site) => sites[third].has(site)),
  );
  assert.equal(
    release.length,
    1,
    "The duplicate provider must queue behind exactly one active session",
  );
  return { active: [0, second], queued: third, release: release[0] };
}

async function runConcurrencyAcceptance(configPath, config, nativeEvidence = null) {
  const root = process.cwd();
  const order = acceptanceSessionOrder(config);
  const profile = resolve(config.profileDir);
  const configHome = resolve(config.configHome);
  assert.ok(
    profile.startsWith(root + "/"),
    "This task may use only an explicitly enrolled profile inside its worktree",
  );
  assert.ok(
    configHome.startsWith(root + "/"),
    "This task may use only an isolated config home inside its worktree",
  );
  await readFile(join(profile, "Local State"));
  assert.ok(
    config.accountId && config.configHome,
    "Pinned account and isolated session-store path are required",
  );
  const runId = await beginBrokerQualification(profile, config.accountId);
  let evidenceRecorded = false;
  const inventory = () => ownedProcesses(profile);
  const baseline = await inventory();
  assert.deepEqual(baseline, [], "Test identity is already in use");
  const lab = resolve(root, ".broker-acceptance", `live-${Date.now()}`);
  await mkdir(lab, { recursive: true, mode: 0o700 });
  const socketDir = await createShortPrivateSocketDir(root, "tsq-live-");
  const socket = join(socketDir.dir, `live-${process.pid}.sock`);
  const mcpSocket = join(socketDir.dir, `mcp-${process.pid}.sock`);
  const shortTmp = socketDir.dir;
  const env = {
    ...process.env,
    HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    TRUSTY_SQUIRE_ACCOUNT_ID: config.accountId,
    TRUSTY_SQUIRE_PROFILE_DIR: profile,
    TRUSTY_SQUIRE_BROKER_SOCKET: socket,
    TRUSTY_SQUIRE_MCP_SOCKET: mcpSocket,
    TRUSTY_SQUIRE_BROKER_QUALIFICATION_RUN_ID: runId,
    TRUSTY_SQUIRE_REAPER_DIR: join(lab, "reapers"),
    TMPDIR: shortTmp,
    BOT_CDP_ENDPOINT: "",
  };
  const children = [];
  const spawnChild = (args, ipc = true, extraEnv = {}) => {
    const child = spawn(process.execPath, args, {
      env: { ...env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
    });
    children.push(child);
    child.stderr.on("data", (chunk) => process.stderr.write(chunk));
    child.done = new Promise((r, reject) => {
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? r() : reject(new Error(`Child ${child.pid} exited ${code}`)),
      );
    });
    child.done.catch(() => {});
    return child;
  };
  const receive = (child, event) =>
    new Promise((r, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out: ${event}`)), 600000);
      const callback = (message) => {
        if (message.event === event) {
          clearTimeout(timer);
          child.off("message", callback);
          r(message);
        }
      };
      child.on("message", callback);
      child.done.catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  const broker = spawnChild([bin, "broker"], false);
  try {
    for (let n = 0; n < 100; n++) {
      if ((await readdir(dirname(socket))).includes(socket.split("/").at(-1))) break;
      if (broker.exitCode !== null) await broker.done;
      await delay(100);
    }
    const clients = [];
    const startClient = (index) =>
      (clients[index] = spawnChild([script, "client", resolve(configPath), String(index)], true, {
        TRUSTY_SQUIRE_FORWARDER_CREDENTIAL: randomBytes(32).toString("base64url"),
      }));
    const allIndices = [0, 1, 2];
    const ready = [];
    await Promise.all(
      allIndices.map(async (index) => {
        ready[index] = await receive(startClient(index), "ready");
      }),
    );
    const chromeRoots = (await processInventory(profile)).chromeRoots;
    assert.equal(chromeRoots.length, 1);
    assert.equal(new Set(ready.map((row) => row.mcpPid)).size, 3);
    assert.equal(new Set(ready.map((row) => row.sessionId)).size, 3);
    assert.ok(
      ready.every((row) => typeof row.broker?.targetId === "string" && row.broker.targetId.length > 0),
      `Every concurrent session requires a non-null targetId: ${JSON.stringify(ready)}`,
    );
    assert.equal(new Set(ready.map((row) => row.broker.targetId)).size, 3);
    const rows = [];
    await Promise.all(
      allIndices.map(async (index) => {
        const pending = receive(clients[index], "evidence");
        clients[index].send("go");
        rows[index] = await pending;
      }),
    );
    assert.ok(
      Math.max(...rows.map((r) => r.start)) < Math.min(...rows.map((r) => r.end)),
      "Concurrent sessions did not overlap in time",
    );
    // Session-isolation check: close one of the two same-provider sessions first and
    // verify the remaining two sessions (including its same-provider sibling) keep their
    // own tabs intact and observe cleanly after sibling teardown.
    const releaseAt = Date.now();
    const closed = [];
    const released = receive(clients[order.release], "closed");
    clients[order.release].send("finish");
    closed[order.release] = await released;
    const survivingIndices = allIndices.filter((index) => index !== order.release);
    await Promise.all(
      survivingIndices.map(async (index) => {
        const pending = receive(clients[index], "closed");
        clients[index].send("finish");
        closed[index] = await pending;
      }),
    );
    for (const index of survivingIndices) {
      const id = closed[index]?.tabIdentity;
      assert.ok(
        id?.before?.pageId && id?.after?.pageId && id?.before?.contextId && id?.after?.contextId,
        `Missing survivor tabIdentity on session ${index}: ${JSON.stringify(closed[index])}`,
      );
      assert.equal(id.after.pageId, id.before.pageId);
      assert.equal(id.after.contextId, id.before.contextId);
      assert.equal(id.after.pageId, ready[index].broker.targetId);
    }
    assert.equal(new Set(closed.map((row) => row.tabIdentity?.after?.pageId)).size, 3);
    await Promise.all(clients.map((child) => child.done));
    broker.kill("SIGINT");
    await broker.done;
    for (let n = 0; n < 200 && (await inventory()).length !== 0; n++) await delay(100);
    const after = await inventory();
    assert.deepEqual(after, baseline);
    const evidence = {
      kind: "configured-native-and-real-service-three-session-acceptance",
      release: config.release,
      native: nativeEvidence,
      isolation: {
        releasedIndex: order.release,
        releasedAt: releaseAt,
        survivingIndices,
      },
      chromeRoots,
      ready,
      rows,
      closed,
      baseline,
      after,
    };
    const evidencePath = join(lab, "evidence.json");
    await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
    await recordBrokerQualificationEvidence(
      profile,
      config.accountId,
      runId,
      evidencePath,
      config.services.map((service) => new URL(service.url).hostname),
    );
    evidenceRecorded = true;
    return { evidencePath, ...evidence };
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
    await Promise.allSettled(children.map((child) => child.done));
    await socketDir.cleanup();
    if (!evidenceRecorded)
      await abandonBrokerQualification(profile, config.accountId, runId);
  }
}

export async function runNativeAndConcurrencyAcceptance(configPath) {
  const config = validateAcceptanceManifest(JSON.parse(await readFile(configPath, "utf8")));
  const root = process.cwd();
  const profile = resolve(config.profileDir);
  const configHome = resolve(config.configHome);
  assert.ok(profile.startsWith(root + "/"), "Native diagnostic profile must be worktree-local");
  assert.ok(configHome.startsWith(root + "/"), "Native diagnostic config must be worktree-local");
  const nativeSocketDir = await createShortPrivateSocketDir(root, "tsq-nat-");
  const nativeSocket = join(nativeSocketDir.dir, `native-${process.pid}.sock`);
  const nativeMcpSocket = join(nativeSocketDir.dir, `native-mcp-${process.pid}.sock`);
  const nativeEnv = {
    ...process.env,
    HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    TRUSTY_SQUIRE_ACCOUNT_ID: config.accountId,
    TRUSTY_SQUIRE_PROFILE_DIR: profile,
    TRUSTY_SQUIRE_BROKER_SOCKET: nativeSocket,
    TRUSTY_SQUIRE_MCP_SOCKET: nativeMcpSocket,
    BOT_CDP_ENDPOINT: "",
    TMPDIR: nativeSocketDir.dir,
  };
  const nativeBroker = spawn(process.execPath, [bin, "broker"], {
    env: nativeEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const nativeBrokerDone = new Promise((r, reject) => {
    nativeBroker.once("error", reject);
    nativeBroker.once("exit", () => r());
  });
  let installedCommandResult;
  try {
    for (let n = 0; n < 100; n++) {
      const files = await readdir(dirname(nativeMcpSocket)).catch(() => []);
      if (files.includes(nativeMcpSocket.split("/").at(-1))) break;
      if (nativeBroker.exitCode !== null) break;
      await delay(100);
    }
    installedCommandResult = await runNativeLaunchDiagnostic({
      command: config.nativeLaunch.command,
      args: config.nativeLaunch.args,
      expectedVersion: config.nativeLaunch.expectedVersion,
      timeoutMs: config.nativeLaunch.timeoutMs ?? 35_000,
      env: nativeEnv,
    });
  } finally {
    if (nativeBroker.exitCode === null) nativeBroker.kill("SIGINT");
    await Promise.race([nativeBrokerDone, delay(5_000)]);
    if (nativeBroker.exitCode === null) nativeBroker.kill("SIGKILL");
    await nativeBrokerDone.catch(() => undefined);
    for (let n = 0; n < 50 && (await ownedProcesses(profile)).length !== 0; n++) await delay(100);
    await nativeSocketDir.cleanup();
  }
  const nativeLab = resolve(root, ".broker-acceptance", `native-${Date.now()}`);
  await mkdir(nativeLab, { recursive: true, mode: 0o700 });
  const nativeEvidencePath = join(nativeLab, "evidence.json");
  await writeFile(nativeEvidencePath, JSON.stringify(installedCommandResult, null, 2));
  const installedCommand = { ...installedCommandResult, evidence_path: nativeEvidencePath };
  assert.equal(
    installedCommand.outcome,
    "ready",
    `Installed-command MCP initialization failed; evidence=${nativeEvidencePath}: ${JSON.stringify(installedCommand)}`,
  );
  const configuredNativePath = resolve(dirname(configPath), config.configuredNativeEvidence);
  const configuredNative = validateConfiguredNativeConnectionEvidence(
    JSON.parse(await readFile(configuredNativePath, "utf8")),
    config.release.version,
  );
  return await runConcurrencyAcceptance(configPath, config, {
    installed_command: installedCommand,
    configured_host_connection: { ...configuredNative, evidence_path: configuredNativePath },
  });
}
if (process.argv[2] === "client") await runClient(process.argv[3], Number(process.argv[4]));
