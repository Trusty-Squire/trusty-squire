// Native manager acceptance. No browser or enrollment is needed for MCP initialize/tools/list.
// Exercises real legacy migration (published pre-singleton @trusty-squire/mcp@1.4.0
// with a running per-config-dir unit -> patched build), patched upgrades, second-broker
// refusal across overridden env vars, downgrade protection, and stopped-service refusal.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

assert.ok(
  ["linux", "darwin"].includes(process.platform),
  "Native acceptance requires systemd or launchd",
);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Linux CI creates a dedicated user with this isolated home so its manager reads
// the same XDG unit directory as the installer. macOS bootstraps an explicit plist.
const home =
  process.platform === "linux"
    ? process.env.TS_NATIVE_ACCEPTANCE_HOME
    : await mkdtemp(join("/tmp", "ts-native-"));
assert.ok(home && home.startsWith("/tmp/ts-native-"), "An isolated acceptance home is required");
const profile = join(home, ".trusty-squire", "chrome-profile");
const env = {
  ...process.env,
  HOME: home,
  XDG_CONFIG_HOME: join(home, ".config"),
  TRUSTY_SQUIRE_PROFILE_DIR: profile,
};
delete env.TRUSTY_SQUIRE_BROKER_SOCKET;
delete env.TRUSTY_SQUIRE_BROKER_UNIT;
delete env.INVOCATION_ID;
await mkdir(profile, { recursive: true, mode: 0o700 });
const run = (command, args, customEnv = env, timeout = 30_000) =>
  execFileSync(command, args, {
    env: customEnv,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });
if (process.platform === "linux") run("systemctl", ["--user", "show-environment"]);
else run("launchctl", ["print", `gui/${process.getuid()}`]);

async function waitFor(observe, description, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  let error;
  do {
    try {
      return await observe();
    } catch (next) {
      error = next;
    }
    await new Promise((done) => setTimeout(done, 200));
  } while (Date.now() < deadline);
  throw new Error(`${description}: ${error?.message}`);
}
async function stage(version) {
  const cache = join(home, "_npx", version);
  const pkg = join(cache, "node_modules", "@trusty-squire", "mcp");
  await mkdir(pkg, { recursive: true });
  await cp(join(packageRoot, "dist"), join(pkg, "dist"), { recursive: true });
  await cp(join(packageRoot, "assets"), join(pkg, "assets"), { recursive: true });
  const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
  await writeFile(join(pkg, "package.json"), JSON.stringify({ ...metadata, version }));
  await symlink(join(packageRoot, "node_modules"), join(pkg, "node_modules"));
  return { cache, pkg };
}
async function stagePublishedLegacy(version) {
  const cache = join(home, "_npx", `legacy-${version}`);
  await mkdir(cache, { recursive: true });
  run(
    "npm",
    ["install", "--no-audit", "--no-fund", "--prefix", cache, `@trusty-squire/mcp@${version}`],
    env,
    120_000,
  );
  const pkg = join(cache, "node_modules", "@trusty-squire", "mcp");
  return { cache, pkg };
}
function install(pkg, targetProfile = profile) {
  const url = pathToFileURL(join(pkg, "dist", "install", "broker-service.js")).href;
  run(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { installBrokerService } = await import(${JSON.stringify(url)}); await installBrokerService(${JSON.stringify(targetProfile)});`,
    ],
    { ...env, TRUSTY_SQUIRE_PROFILE_DIR: targetProfile },
    60_000,
  );
}
const name = "trusty-squire-broker";
const unit = `${name}.service`;
const domain = `gui/${process.getuid()}`;
const canonicalLabel = `ai.trustysquire.${name}`;
const target = `${domain}/${canonicalLabel}`;
const registration =
  process.platform === "linux"
    ? join(env.XDG_CONFIG_HOME, "systemd", "user", unit)
    : join(home, "Library", "LaunchAgents", `${canonicalLabel}.plist`);
let wireSocket = "";
function managerPid() {
  const output =
    process.platform === "linux"
      ? run("systemctl", ["--user", "show", unit, "-p", "MainPID", "--value"])
      : run("launchctl", ["print", target]).match(/\bpid = (\d+)/)?.[1];
  const pid = Number(output);
  assert.ok(pid > 0, "Manager must report a running broker PID");
  return pid;
}
function brokers() {
  return run("ps", ["-axo", "pid=,command="])
    .split("\n")
    .filter(
      (line) => line.includes(join(home, ".trusty-squire", "broker")) && /\bbroker\s*$/.test(line),
    )
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}
function listSystemdBrokerUnits() {
  const raw = run("systemctl", [
    "--user",
    "list-units",
    "--all",
    "trusty-squire-broker*.service",
    "--no-legend",
    "--no-pager",
  ]);
  const units = raw
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0])
    .filter(Boolean);
  return { raw: raw.trim(), units };
}
function listLaunchdBrokerLabels() {
  return run("launchctl", ["list"])
    .split("\n")
    .map((line) => line.trim().split(/\s+/).at(-1) ?? "")
    .filter((label) => label === canonicalLabel || /^ai\.trustysquire\.trusty-squire-broker.+/.test(label));
}
function listeners() {
  const output =
    process.platform === "linux"
      ? run("ss", ["-xlp"])
      : execFileSync("lsof", ["-U", "-n", "-P"], { encoding: "utf8" });
  return output
    .split("\n")
    .filter((line) => line.includes(home) || (wireSocket && line.includes(wireSocket)));
}
const clients = [];
function client(bin) {
  const child = spawn(process.execPath, [bin, "server"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buffer = "",
    stderr = "",
    nextId = 0;
  const replies = new Map();
  const exited = new Promise((done) => child.once("exit", done));
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const frame = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (frame.id !== undefined) replies.set(frame.id, frame);
    }
  });
  const send = (method, params) => {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return id;
  };
  const result = async (id) =>
    waitFor(() => {
      const reply = replies.get(id);
      assert.ok(reply, `MCP reply ${id} missing; ${stderr}`);
      return reply;
    }, "MCP response");
  const api = { child, exited, send, result, stderr: () => stderr };
  clients.push(api);
  return api;
}
async function initialize(peer) {
  const reply = await peer.result(
    peer.send("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "native-service-acceptance", version: "1" },
    }),
  );
  assert.ok(reply.result, JSON.stringify(reply));
  peer.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  return reply.result.serverInfo.version;
}
async function tools(peer) {
  await waitFor(async () => {
    const reply = await peer.result(peer.send("tools/list", {}));
    assert.ok(reply.result?.tools?.length, JSON.stringify(reply));
    assert.equal(peer.child.exitCode, null);
  }, "Clients reconnect and list tools");
}
async function noBroker() {
  await waitFor(() => assert.deepEqual(brokers(), []), "Broker stopped");
  assert.deepEqual(listeners(), []);
}
let registered = false;
try {
  // 1. Reproduce the exact pre-singleton failure mode from chad using the real
  //    published @trusty-squire/mcp@1.4.0 release: canonical broker + running
  //    legacy per-config-dir broker coexisting simultaneously.
  const legacyVersion = "1.4.0";
  const legacy = await stagePublishedLegacy(legacyVersion);
  registered = true;
  install(legacy.pkg, profile);
  const legacyTempProfile = join(home, "tmp-worker", ".trusty-squire", "chrome-profile");
  await mkdir(legacyTempProfile, { recursive: true, mode: 0o700 });
  install(legacy.pkg, legacyTempProfile);
  await rm(legacy.cache, { recursive: true });
  wireSocket = JSON.parse(
    await readFile(join(home, ".trusty-squire", ".trusty-squire-broker-unit.json"), "utf8"),
  ).socket;
  const legacyEntry = join(
    home,
    ".trusty-squire",
    "broker",
    legacyVersion,
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  const legacyPid = managerPid();
  assert.equal(
    brokers().length,
    2,
    `Pre-singleton ${legacyVersion} expected 2 coexisting brokers (canonical + per-config-dir), got ${JSON.stringify(brokers())}`,
  );
  if (process.platform === "linux") {
    const before = listSystemdBrokerUnits();
    assert.equal(before.units.length, 2, `Expected 2 systemd units before migration:\n${before.raw}`);
    console.log(`legacy ${legacyVersion} before migration:\n${before.raw}`);
  } else {
    const beforeLabels = listLaunchdBrokerLabels();
    assert.equal(
      beforeLabels.length,
      2,
      `Expected 2 launchd broker jobs before migration: ${JSON.stringify(beforeLabels)}`,
    );
  }
  const peers = [client(legacyEntry), client(legacyEntry)];
  assert.deepEqual(await Promise.all(peers.map(initialize)), [legacyVersion, legacyVersion]);
  await Promise.all(peers.map(tools));
  console.log(
    `native ${process.platform} legacy baseline: 2 coexisting ${legacyVersion} brokers running (canonical PID=${legacyPid}); two MCP clients connected`,
  );

  // 2. Migrate from pre-singleton 1.4.0 (+ running legacy per-config-dir unit)
  //    to the patched build (9.9.9-acceptance.1).
  const firstPatched = await stage("9.9.9-acceptance.1");
  install(firstPatched.pkg, profile);
  await rm(firstPatched.cache, { recursive: true });
  const firstPatchedEntry = legacyEntry.replace(legacyVersion, "9.9.9-acceptance.1");
  assert.ok((await readFile(registration, "utf8")).includes(firstPatchedEntry));
  const migratedPid = await waitFor(() => {
    const pid = managerPid();
    assert.notEqual(pid, legacyPid, "Migration must replace the running pre-singleton broker PID");
    return pid;
  }, "Legacy migration replaced running broker PID");
  await Promise.all(peers.map(tools));
  assert.deepEqual(brokers(), [migratedPid]);
  if (process.platform === "linux") {
    assert.equal(run("systemctl", ["--user", "is-enabled", unit]).trim(), "enabled");
    const afterMigration = listSystemdBrokerUnits();
    assert.deepEqual(
      afterMigration.units,
      [unit],
      `Expected exactly one systemd broker unit after migration:\n${afterMigration.raw}`,
    );
    console.log(`systemctl --user list-units (after legacy migration):\n${afterMigration.raw}`);
  } else {
    const plist = await readFile(registration, "utf8");
    assert.ok(plist.includes("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>"));
    assert.ok(plist.includes("<key>ThrottleInterval</key><integer>5</integer>"));
    assert.deepEqual(listLaunchdBrokerLabels(), [canonicalLabel]);
  }
  const migratedClient = client(firstPatchedEntry);
  assert.equal(await initialize(migratedClient), "9.9.9-acceptance.1");
  await tools(migratedClient);
  migratedClient.child.stdin.end();
  await migratedClient.exited;
  console.log(
    `BBC-1 native ${process.platform} legacy migration: PID=${migratedPid} (from ${legacyPid}) on 9.9.9-acceptance.1; running legacy per-config-dir unit stopped & removed; two clients reconnected`,
  );

  // 3. Upgrade patched 9.9.9-acceptance.1 -> 9.9.9-acceptance.2.
  const secondPatched = await stage("9.9.9-acceptance.2");
  install(secondPatched.pkg, profile);
  await rm(secondPatched.cache, { recursive: true });
  const secondPatchedEntry = firstPatchedEntry.replace("acceptance.1", "acceptance.2");
  assert.ok((await readFile(registration, "utf8")).includes(secondPatchedEntry));
  const upgradedPid = await waitFor(() => {
    const pid = managerPid();
    assert.notEqual(pid, migratedPid, "Upgrade must restart/replace the running broker PID");
    return pid;
  }, "Upgrade replaced running broker PID");
  await Promise.all(peers.map(tools));
  assert.deepEqual(brokers(), [upgradedPid]);
  if (process.platform === "linux") {
    const afterUpgrade = listSystemdBrokerUnits();
    assert.deepEqual(afterUpgrade.units, [unit], "Exactly one systemd broker unit must be listed");
    console.log(`systemctl --user list-units (after upgrade):\n${afterUpgrade.raw}`);
  } else {
    assert.deepEqual(listLaunchdBrokerLabels(), [canonicalLabel]);
  }
  const upgraded = client(secondPatchedEntry);
  assert.equal(await initialize(upgraded), "9.9.9-acceptance.2");
  await tools(upgraded);
  upgraded.child.stdin.end();
  await upgraded.exited;
  console.log(
    `BBC-1 native ${process.platform} upgrade: restarted PID=${upgradedPid} (from ${migratedPid}) on 9.9.9-acceptance.2; two clients reconnected`,
  );

  // 4. Starting a second broker with separate HOME, XDG, TMPDIR, profile, AND
  //    an ignored TRUSTY_SQUIRE_BROKER_SINGLETON_DIR must be refused.
  const secondHome = join(home, "competitor-home");
  const secondProfile = join(secondHome, ".trusty-squire", "chrome-profile");
  await mkdir(secondProfile, { recursive: true, mode: 0o700 });
  const competitor = spawn(process.execPath, [secondPatchedEntry, "broker"], {
    env: {
      ...env,
      HOME: secondHome,
      XDG_CONFIG_HOME: join(secondHome, ".config"),
      TMPDIR: join(secondHome, "tmp"),
      TRUSTY_SQUIRE_PROFILE_DIR: secondProfile,
      TRUSTY_SQUIRE_BROKER_SOCKET: join(secondHome, ".trusty-squire", "broker.sock"),
      TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: join(secondHome, "ignored-singleton"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let competitorStderr = "";
  competitor.stderr.on("data", (chunk) => {
    competitorStderr += chunk.toString("utf8");
  });
  const competitorCode = await new Promise((resolve) => competitor.once("exit", resolve));
  assert.equal(competitorCode, 1, `Second broker must be refused; stderr=${competitorStderr}`);
  assert.match(competitorStderr, /already running; refusing to start a second broker/i);
  assert.deepEqual(brokers(), [upgradedPid]);

  // 5. Installing an older version must not downgrade the running newer broker.
  const olderAgain = await stage("9.9.9-acceptance.1");
  install(olderAgain.pkg, profile);
  await rm(olderAgain.cache, { recursive: true });
  assert.ok((await readFile(registration, "utf8")).includes(secondPatchedEntry));
  assert.equal(managerPid(), upgradedPid);
  assert.deepEqual(brokers(), [upgradedPid]);
  console.log(
    `BBC-1 native ${process.platform} singleton: second broker refused; downgrade blocked; exactly one broker PID=${upgradedPid}`,
  );

  for (const peer of peers) {
    peer.child.stdin.end();
    await peer.exited;
  }
  if (process.platform === "linux") run("systemctl", ["--user", "stop", unit]);
  else run("launchctl", ["bootout", target]);
  await noBroker();
  const stopped = client(secondPatchedEntry);
  stopped.send("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "stopped", version: "1" },
  });
  const observed = [];
  const samples = setInterval(() => observed.push(...brokers()), 100);
  try {
    assert.equal(await stopped.exited, 1);
    assert.match(stopped.stderr(), /broker not running/);
    assert.deepEqual(observed, []);
    await noBroker();
  } finally {
    clearInterval(samples);
  }
  console.log(
    `BBC-1 native ${process.platform} stopped: exit=1; broker not running; broker PIDs=[]; listeners=[]`,
  );

  // 6. Prove native manager parsing of patched external registrations:
  //    - Linux: systemd delivers exact values for %h, 100%%, and a\x20b after mixed Environment= rewrite.
  //    - macOS: plutil validates the patched plist with spaced self-closing tags (<true />) & Program key.
  const brokerServiceMod = await import(
    pathToFileURL(join(packageRoot, "dist", "install", "broker-service.js")).href
  );
  if (process.platform === "linux") {
    const envCheckUnit = "trusty-squire-env-check.service";
    const envCheckPath = join(env.XDG_CONFIG_HOME, "systemd", "user", envCheckUnit);
    const envCheckOut = join(home, "systemd-env-check.json");
    const patched = brokerServiceMod.patchExternalSystemdUnit(
      [
        "# external mixed Environment= test",
        "[Unit]",
        "Description=Mixed Environment verification",
        "[Service]",
        "Type=oneshot",
        `ExecStart=/old/node /old/1.2.8/dist/bin.js broker`,
        `Environment="TRUSTY_SQUIRE_PROFILE_DIR=${profile}" HOME_SPEC=%h PCT=100%% "SPACE=a\\x20b"`,
        "",
      ].join("\n"),
      {
        name: "trusty-squire-env-check",
        node: process.execPath,
        entry: secondPatchedEntry,
        environment: {
          HOME: home,
          TRUSTY_SQUIRE_PROFILE_DIR: profile,
          TRUSTY_SQUIRE_BROKER_SOCKET: wireSocket,
          TRUSTY_SQUIRE_BROKER_UNIT: "1",
          TRUSTY_SQUIRE_BROKER_VERSION: "9.9.9-acceptance.2",
        },
      },
    );
    const envCheckScript = join(home, "systemd-env-check.mjs");
    await writeFile(
      envCheckScript,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(envCheckOut)}, JSON.stringify({ HOME_SPEC: process.env.HOME_SPEC, PCT: process.env.PCT, SPACE: process.env.SPACE, PROFILE: process.env.TRUSTY_SQUIRE_PROFILE_DIR }));\n`,
      { mode: 0o600 },
    );
    const runnableCheck = patched.replace(
      /^ExecStart=.*$/m,
      `ExecStart=${process.execPath} ${envCheckScript}`,
    );
    await writeFile(envCheckPath, runnableCheck, { mode: 0o600 });
    try {
      run("systemctl", ["--user", "daemon-reload"]);
      run("systemctl", ["--user", "start", envCheckUnit]);
      const received = JSON.parse(await readFile(envCheckOut, "utf8"));
      assert.equal(received.HOME_SPEC, home, `systemd HOME_SPEC=%h must expand to ${home}`);
      assert.equal(received.PCT, "100%", "systemd PCT=100%% must evaluate to 100%");
      assert.equal(received.SPACE, "a b", 'systemd "SPACE=a\\x20b" must evaluate to "a b"');
      assert.equal(received.PROFILE, profile);
      console.log(`BBC-1 native linux mixed-env verified: ${JSON.stringify(received)}`);
    } finally {
      await rm(envCheckPath, { force: true });
      await rm(envCheckScript, { force: true });
      await rm(envCheckOut, { force: true });
      run("systemctl", ["--user", "daemon-reload"]);
    }
  } else {
    const plistCheckPath = join(home, "external-check.plist");
    const patchedPlist = brokerServiceMod.patchExternalLaunchdPlist(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0"><dict>',
        `<key>Label</key><string>${canonicalLabel}</string>`,
        `<key>WorkingDirectory</key><string>${home}</string>`,
        "<key>RunAtLoad</key><true />",
        "<key>Program</key><string>/old/node</string>",
        "<key>ProgramArguments</key><array><string>/old/node</string><string>/old/1.2.8/dist/bin.js</string><string>broker</string></array>",
        `<key>EnvironmentVariables</key><dict><key>TRUSTY_SQUIRE_PROFILE_DIR</key><string>${profile}</string><key>CUSTOM_KEEP</key><string>yes</string></dict>`,
        "</dict></plist>\n",
      ].join("\n"),
      {
        name,
        node: process.execPath,
        entry: secondPatchedEntry,
        environment: {
          HOME: home,
          TRUSTY_SQUIRE_PROFILE_DIR: profile,
          TRUSTY_SQUIRE_BROKER_SOCKET: wireSocket,
          TRUSTY_SQUIRE_BROKER_UNIT: "1",
          TRUSTY_SQUIRE_BROKER_VERSION: "9.9.9-acceptance.2",
        },
      },
    );
    await writeFile(plistCheckPath, patchedPlist, { mode: 0o600 });
    run("plutil", ["-lint", plistCheckPath]);
    const parsedJson = JSON.parse(run("plutil", ["-convert", "json", "-o", "-", plistCheckPath]));
    assert.equal(parsedJson.Program, process.execPath);
    assert.deepEqual(parsedJson.ProgramArguments, [process.execPath, secondPatchedEntry, "broker"]);
    assert.equal(parsedJson.WorkingDirectory, home);
    assert.equal(parsedJson.RunAtLoad, true);
    assert.equal(parsedJson.EnvironmentVariables.CUSTOM_KEEP, "yes");
    assert.equal(parsedJson.EnvironmentVariables.TRUSTY_SQUIRE_PROFILE_DIR, profile);
    await rm(plistCheckPath, { force: true });
    console.log("BBC-1 native darwin external plist verified via plutil");
  }
} catch (error) {
  // Preserve this isolated broker's startup evidence before cleanup removes it.
  console.error(error);
  const log = await readFile(join(home, ".trusty-squire", `${name}.log`), "utf8").catch(
    () => "Broker log unavailable",
  );
  console.error(log);
  throw error;
} finally {
  for (const peer of clients) {
    if (peer.child.exitCode === null && peer.child.signalCode === null) {
      peer.child.kill("SIGTERM");
      await peer.exited;
    }
  }
  if (registered) {
    if (process.platform === "linux") {
      for (const stale of listSystemdBrokerUnits().units) {
        try {
          run("systemctl", ["--user", "disable", "--now", stale]);
        } catch {
          /* best effort */
        }
        await rm(join(env.XDG_CONFIG_HOME, "systemd", "user", stale), { force: true });
      }
      run("systemctl", ["--user", "daemon-reload"]);
    } else {
      for (const label of listLaunchdBrokerLabels()) {
        try {
          run("launchctl", ["bootout", `${domain}/${label}`]);
        } catch {
          /* already unloaded */
        }
        await rm(join(home, "Library", "LaunchAgents", `${label}.plist`), { force: true });
      }
    }
    await noBroker();
  }
  if (process.platform === "darwin") await rm(home, { recursive: true });
}
