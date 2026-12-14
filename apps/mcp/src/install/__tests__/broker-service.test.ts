import type * as ChildProcess from "node:child_process";
import type * as Discovery from "../../bot/broker/discovery.js";
import type * as Singleton from "../../bot/broker/singleton.js";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir, userInfo } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  DEFAULT_MANAGER_TIMEOUT_MS,
  SERVICE_LIFECYCLE_TIMEOUT_MS,
  brokerServiceName,
  durableBrokerEntry,
  installBrokerService,
  patchExternalLaunchdPlist,
  patchExternalSystemdUnit,
  renderLaunchdBroker,
  renderSystemdBroker,
  type BrokerServiceConfig,
} from "../broker-service.js";
import { VERSION } from "../../version.js";
import { COOKIE_FLUSH_HOLD_MS } from "../../bot/cookie-journal.js";
import { shutdownDeadlineMs } from "../../server.js";
import { defaultBrokerSocket, liveUnixSocket, probeBrokerServingVersion } from "../../bot/broker/discovery.js";
import { ensureOnDemandBroker, userServiceManagerAvailable } from "../../bot/broker/on-demand.js";
import {
  readBrokerUnitMarkerSync,
  writeBrokerUnitMarker,
} from "../../bot/broker/managed-marker.js";
import { profileDeviceAnchor } from "../../bot/profile-path.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  execFileSync: vi.fn(),
}));
vi.mock("../../bot/broker/discovery.js", async (original) => ({
  ...(await original<typeof Discovery>()),
  liveUnixSocket: vi.fn(async () => true),
  probeBrokerServingVersion: vi.fn(async () => VERSION),
}));
vi.mock("../../bot/broker/singleton.js", async (original) => ({
  ...(await original<typeof Singleton>()),
  acquireBrokerInstallLock: vi.fn(async () => ({ release: () => undefined })),
}));
vi.mock("../../bot/broker/on-demand.js", () => ({
  userServiceManagerAvailable: vi.fn(() => true),
  ensureOnDemandBroker: vi.fn(async () => undefined),
}));
const platform = process.platform;
const roots: string[] = [];
let profile: string;
beforeEach(async () => {
  profile = await mkdtemp(join(homedir(), "profile-"));
  roots.push(profile);
  vi.mocked(execFileSync).mockReset().mockReturnValue("");
  vi.mocked(liveUnixSocket).mockReset().mockResolvedValue(true);
  vi.mocked(probeBrokerServingVersion).mockReset().mockResolvedValue(VERSION);
  vi.mocked(userServiceManagerAvailable).mockReset().mockReturnValue(true);
  vi.mocked(ensureOnDemandBroker).mockReset().mockResolvedValue(undefined);
  Object.defineProperty(process, "platform", { value: "linux" });
});
afterEach(async () => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await rm(join(process.env.XDG_CONFIG_HOME!, "systemd", "user"), {
    recursive: true,
    force: true,
  });
  await rm(join(homedir(), "Library", "LaunchAgents"), { recursive: true, force: true });
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function fixture(): BrokerServiceConfig {
  return {
    name: "trusty-squire-broker-test",
    node: "/opt/Node space/node",
    entry: '/opt/MCP "package"/%$entry/bin.js',
    environment: {
      HOME: "/home/user & space",
      TRUSTY_SQUIRE_PROFILE_DIR: '/home/profile "a"',
      TRUSTY_SQUIRE_BROKER_UNIT: "1",
      DISPLAY: ":0",
    },
  };
}
it("renders literal paths and environment with restart and graceful shutdown", () => {
  const unit = renderSystemdBroker(fixture());
  expect(unit).toContain(
    'ExecStart="/opt/Node space/node" "/opt/MCP \\"package\\"/%%$$entry/bin.js" broker',
  );
  expect(unit).toContain('Environment="TRUSTY_SQUIRE_PROFILE_DIR=/home/profile \\"a\\""');
  expect(unit).toContain("StartLimitIntervalSec=60\nStartLimitBurst=6");
  expect(unit).toContain("Restart=on-failure\nRestartSec=5\nKillSignal=SIGINT\nKillMode=mixed");
  const plist = renderLaunchdBroker(fixture());
  expect(plist).toContain("<string>/opt/MCP &quot;package&quot;/%$entry/bin.js</string>");
  expect(plist).toContain("<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>");
  expect(plist).toContain("<key>ThrottleInterval</key><integer>5</integer>");
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(plist).toContain("/home/user &amp; space");
});
it("registers Linux once, starts through systemctl, and probes both sockets", async () => {
  await installBrokerService(profile);
  const name = brokerServiceName(profile);
  const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd", "user", `${name}.service`);
  const unit = await readFile(unitPath, "utf8");
  expect(unit).toContain(" broker\n");
  expect(unit).not.toContain("_npx");
  expect(unit).toContain(`TRUSTY_SQUIRE_PROFILE_DIR=${profile}`);
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "enable", "--now", `${name}.service`],
    expect.anything(),
  );
  expect(liveUnixSocket).toHaveBeenCalledTimes(2);
  const marker = readBrokerUnitMarkerSync(profile);
  expect(marker.kind).toBe("valid");
  vi.mocked(execFileSync).mockReturnValue(
    `Id=${name}.service\nActiveState=inactive\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile}\n`,
  );
  await installBrokerService(profile);
  expect(
    vi.mocked(execFileSync).mock.calls.filter((call) => call[1]?.includes("daemon-reload")),
  ).toHaveLength(1);
  expect(vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("restart"))).toBe(
    false,
  );
});
it("removes durable broker copies no unit or running process uses", async () => {
  const brokerRoot = join(homedir(), ".trusty-squire", "broker");
  const stale = join(brokerRoot, "0.0.1-stale");
  await mkdir(join(stale, "node_modules"), { recursive: true });
  roots.push(stale);
  await installBrokerService(profile);
  await expect(stat(stale)).rejects.toThrow();
});
it("leaves an unchanged active Linux unit alone", async () => {
  await installBrokerService(profile);
  const name = brokerServiceName(profile);
  vi.mocked(execFileSync)
    .mockClear()
    .mockReturnValue(
      `Id=${name}.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile}\n`,
    );
  await installBrokerService(profile);
  expect(vi.mocked(execFileSync).mock.calls.map((call) => call[1])).not.toContainEqual(
    expect.arrayContaining(["daemon-reload"]),
  );
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some((call) => call[1]?.includes("restart") || call[1]?.includes("--now")),
  ).toBe(false);
});
it("Reproduction BBC-CI3: accepts systemctl's empty fresh-install unit inventory", async () => {
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("list-unit-files"))
      throw Object.assign(new Error("Command failed: systemctl list-unit-files"), {
        status: 1,
        signal: null,
        stdout: "",
        stderr: "",
      });
    return "";
  });
  await installBrokerService(profile);
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "enable", "--now", `${brokerServiceName(profile)}.service`],
    expect.anything(),
  );
});
it("refuses an empty-looking unit inventory when the manager reports an error", async () => {
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("list-unit-files"))
      throw Object.assign(new Error("user bus unavailable"), {
        status: 1,
        signal: null,
        stdout: "",
        stderr: "Failed to connect to bus",
      });
    return "";
  });
  await expect(installBrokerService(profile)).rejects.toThrow(/working systemctl user manager/);
  expect(liveUnixSocket).not.toHaveBeenCalled();
});
it("reuses an up-to-date externally maintained unit and its custom socket without overwriting it", async () => {
  const socket = join(profile, "custom.sock");
  const unitPath = join(
    process.env.XDG_CONFIG_HOME!,
    "systemd",
    "user",
    "trusty-squire-broker.service",
  );
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, "# maintained by Beeline\n");
  vi.mocked(execFileSync).mockReturnValue(
    `Id=trusty-squire-broker.service\nActiveState=failed\nEnvironment="TRUSTY_SQUIRE_PROFILE_DIR=${profile}" "TRUSTY_SQUIRE_BROKER_SOCKET=${socket}" "TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}"\n`,
  );
  await installBrokerService(profile);
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "enable", "--now", "trusty-squire-broker.service"],
    expect.anything(),
  );
  expect(
    vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("daemon-reload")),
  ).toBe(false);
  expect(vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("restart"))).toBe(
    false,
  );
  expect(liveUnixSocket).toHaveBeenCalledWith(socket);
  expect(await readFile(unitPath, "utf8")).toBe("# maintained by Beeline\n");
});
it.each(["%h/.trusty-squire/broker.sock", "%h/100%%dir/broker.sock", "%t/%u/%U/broker.sock"])(
  "Reproduction systemd-socket-percent-doubling: repeated upgrades of %s",
  async (raw) => {
    const home = homedir();
    vi.stubEnv("XDG_RUNTIME_DIR", join(home, "cli"));
    vi.mocked(execFileSync).mockImplementation((command, args) => {
      if (command === "loginctl" && args?.includes("RuntimePath")) return join(home, "run");
      if (args?.includes("show-environment")) return `XDG_RUNTIME_DIR=${home}/exported\n`;
      return "";
    });
    const socket = raw.startsWith("%t")
      ? join(home, "run", userInfo().username, String(process.getuid!()), "broker.sock")
      : raw.replace("%h", home).replace("%%", "%");
    const unitPath = join(
      process.env.XDG_CONFIG_HOME!,
      "systemd/user/trusty-squire-broker.service",
    );
    await mkdir(dirname(unitPath), { recursive: true });
    const custom = "CUSTOM=100%% XDG_CONFIG_HOME=%h/.config UNKNOWN=%x";
    let unit = [
      "[Service]",
      `Environment=TRUSTY_SQUIRE_PROFILE_DIR=${profile.replace(home, "%h")}`,
      `Environment=TRUSTY_SQUIRE_BROKER_SOCKET=${raw} ${custom}`,
      "",
    ].join("\n");
    for (let pass = 0; pass < 3; pass++) {
      // Simulate an older registration while retaining the previous Environment lines.
      await writeFile(
        unitPath,
        unit
          .replace(/^ExecStart=.*$/m, "")
          .replace(/^Environment="TRUSTY_SQUIRE_BROKER_VERSION=.*$/m, ""),
      );
      await installBrokerService(profile);
      unit = await readFile(unitPath, "utf8");
      expect(unit).toContain(
        `Environment="TRUSTY_SQUIRE_BROKER_SOCKET=${socket.replaceAll("%", "%%")}"`,
      );
      expect(unit).toContain(`Environment="TRUSTY_SQUIRE_PROFILE_DIR=${profile}"`);
      expect(unit).toContain(`Environment=${custom}`);
      expect(readBrokerUnitMarkerSync(profile)).toMatchObject({ marker: { socket } });
      expect(liveUnixSocket).toHaveBeenCalledWith(socket);
    }
  },
);

it("keeps the loaded %t socket despite conflicting CLI and exported runtime directories", async () => {
  const id = "trusty-squire-broker.service";
  const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd/user", id);
  const runtime = join(homedir(), "manager");
  const socket = join(runtime, "broker.sock");
  vi.stubEnv("XDG_RUNTIME_DIR", join(homedir(), "cli"));
  const unit = [
    "[Service]",
    `Environment=TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}`,
    "Environment=TRUSTY_SQUIRE_BROKER_SOCKET=%t/broker.sock",
    "",
  ].join("\n");
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, unit);
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("show-environment")) return `XDG_RUNTIME_DIR=${homedir()}/exported\n`;
    if (args?.includes("show"))
      return `Id=${id}\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_SOCKET=${socket} TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}\n`;
    return "";
  });
  await installBrokerService(profile);
  expect(readBrokerUnitMarkerSync(profile)).toMatchObject({ marker: { socket } });
  expect(await readFile(unitPath, "utf8")).toBe(unit);
  expect(liveUnixSocket).toHaveBeenCalledWith(socket);
  expect(vi.mocked(execFileSync).mock.calls.some(([, args]) => args?.includes("restart"))).toBe(false);
});

it("waits for an activating broker whose socket becomes ready on the next probe", async () => {
  const id = "trusty-squire-broker.service";
  const socket = join(profile, "starting.sock");
  vi.mocked(execFileSync).mockReturnValue(
    `Id=${id}\nActiveState=activating\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_SOCKET=${socket} TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}\n`,
  );
  vi.mocked(liveUnixSocket).mockResolvedValueOnce(false);
  await installBrokerService(profile);
  expect(vi.mocked(liveUnixSocket).mock.calls.slice(0, 2)).toEqual([[socket], [socket]]);
  expect(vi.mocked(execFileSync).mock.calls.some(([, args]) => args?.includes("restart"))).toBe(false);
});

it.each([
  ["%%%%h/.trusty-squire/broker.sock", "%%h/.trusty-squire/broker.sock"],
  ["%%h/.trusty-squire/broker.sock", "%h/.trusty-squire/broker.sock"],
  ["relative.sock", "relative.sock"],
])(
  "Reproduction systemd-socket-percent-doubling: repairs current unit with %s",
  async (disk, loaded) => {
    const id = "trusty-squire-broker.service";
    const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd/user", id);
    const socket = disk.startsWith("%")
      ? join(homedir(), ".trusty-squire/broker.sock")
      : defaultBrokerSocket(profile);
    await mkdir(dirname(unitPath), { recursive: true });
    await writeFile(
      unitPath,
      [
        "[Service]",
        `Environment=TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}`,
        `Environment=TRUSTY_SQUIRE_BROKER_SOCKET=${disk}`,
        "",
      ].join("\n"),
    );
    // Retry after file repair, after reload without restart, then with a healthy listener.
    for (const [current, listening] of [
      [loaded, false],
      [loaded, false],
      [socket, false],
      [socket, true],
    ] as const) {
      if (current === socket) vi.mocked(liveUnixSocket).mockResolvedValueOnce(listening);
      vi.mocked(execFileSync)
        .mockClear()
        .mockReturnValue(
          `Id=${id}\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_SOCKET=${current} TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}\n`,
        );
      await installBrokerService(profile);
      expect(readBrokerUnitMarkerSync(profile)).toMatchObject({ marker: { socket } });
      expect(await readFile(unitPath, "utf8")).toContain(`TRUSTY_SQUIRE_BROKER_SOCKET=${socket}"`);
      expect(liveUnixSocket).toHaveBeenCalledWith(socket);
      const actions = vi.mocked(execFileSync).mock.calls.map(([, args]) => args?.[1]);
      expect(actions.includes("daemon-reload")).toBe(current !== socket);
      expect(actions.includes("restart")).toBe(!listening);
    }
  },
);

it("migrates a disk-only legacy socket and profile using the systemd home specifier", async () => {
  const dir = join(process.env.XDG_CONFIG_HOME!, "systemd/user");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "trusty-squire-broker-1.2.8.service"),
    [
      "[Service]",
      `Environment=TRUSTY_SQUIRE_PROFILE_DIR=${profile.replace(homedir(), "%h")}`,
      "Environment=TRUSTY_SQUIRE_BROKER_SOCKET=%h/legacy.sock",
    ].join("\n"),
  );
  await installBrokerService(profile);
  const socket = join(homedir(), "legacy.sock");
  expect(readBrokerUnitMarkerSync(profile)).toMatchObject({ marker: { socket } });
  expect(await readFile(join(dir, "trusty-squire-broker.service"), "utf8")).toContain(socket);
});

it("replaces an outdated externally maintained Linux unit in place while preserving directives, profile, socket, and settings", async () => {
  const socket = join(profile, "custom.sock");
  const unitPath = join(
    process.env.XDG_CONFIG_HOME!,
    "systemd",
    "user",
    "trusty-squire-broker.service",
  );
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(
    unitPath,
    [
      "# maintained by Beeline",
      "[Unit]",
      "Description=Custom Beeline Broker",
      "After=network-online.target",
      "",
      "[Service]",
      "WorkingDirectory=/srv/beeline",
      "LimitNOFILE=65536",
      "ExecStart=/usr/bin/node /home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js broker",
      `Environment="TRUSTY_SQUIRE_PROFILE_DIR=${profile}" HOME_SPEC=%h PCT=100%% "SPACE=a\\x20b" "SHARED_CUSTOM=keep me"`,
      `Environment=TRUSTY_SQUIRE_BROKER_SOCKET=${socket} ANOTHER_CUSTOM=still-here`,
      'Environment="DRIVE_TRACE_PATH=/tmp/custom-trace.jsonl"',
      "",
      "[Install]",
      "WantedBy=default.target",
      "",
    ].join("\n"),
  );
  vi.mocked(execFileSync).mockReturnValue(
    `Id=trusty-squire-broker.service\nActiveState=active\nEnvironment="TRUSTY_SQUIRE_PROFILE_DIR=${profile}" "SHARED_CUSTOM=keep me" "TRUSTY_SQUIRE_BROKER_SOCKET=${socket}" "ANOTHER_CUSTOM=still-here" "DRIVE_TRACE_PATH=/tmp/custom-trace.jsonl"\n`,
  );
  vi.mocked(probeBrokerServingVersion)
    .mockResolvedValueOnce("1.2.8")
    .mockResolvedValueOnce(VERSION);
  await installBrokerService(profile);
  const updated = await readFile(unitPath, "utf8");
  expect(updated).toContain("# maintained by Beeline");
  expect(updated).toContain("Description=Custom Beeline Broker");
  expect(updated).toContain("After=network-online.target");
  expect(updated).toContain("WorkingDirectory=/srv/beeline");
  expect(updated).toContain("LimitNOFILE=65536");
  expect(updated).toContain(`TRUSTY_SQUIRE_PROFILE_DIR=${profile}`);
  expect(updated).toContain(`TRUSTY_SQUIRE_BROKER_SOCKET=${socket}`);
  // Unmanaged tokens sharing an Environment= line must survive verbatim (no specifier/escape mangling).
  expect(updated).toContain(
    'Environment=HOME_SPEC=%h PCT=100%% "SPACE=a\\x20b" "SHARED_CUSTOM=keep me"',
  );
  expect(updated).not.toContain("%%h");
  expect(updated).not.toContain("100%%%%");
  expect(updated).not.toContain("ax20b");
  expect(updated).toContain("Environment=ANOTHER_CUSTOM=still-here");
  expect(updated).toContain("DRIVE_TRACE_PATH=/tmp/custom-trace.jsonl");
  expect(updated).toContain(`TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}`);
  expect(updated).not.toContain("/1.2.8/");
  expect(execFileSync).toHaveBeenCalledWith("systemctl", ["--user", "daemon-reload"], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "restart", "trusty-squire-broker.service"],
    expect.anything(),
  );
});
it("restarts an external or newer canonical registration when the live process is still serving an older version", async () => {
  const name = brokerServiceName(profile);
  const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd", "user", `${name}.service`);
  const newerUnit = renderSystemdBroker({
    name,
    node: process.execPath,
    entry: "/newer/99.0.0/dist/bin.js",
    environment: {
      HOME: homedir(),
      TRUSTY_SQUIRE_PROFILE_DIR: profile,
      TRUSTY_SQUIRE_BROKER_VERSION: "99.0.0",
    },
  });
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, newerUnit);
  vi.mocked(execFileSync).mockReturnValue(
    `Id=${name}.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=99.0.0\n`,
  );
  // Live broker is still 1.2.8 even though unit on disk is already 99.0.0!
  vi.mocked(probeBrokerServingVersion)
    .mockResolvedValueOnce("1.2.8")
    .mockResolvedValueOnce("99.0.0");
  await installBrokerService(profile);
  // Must NOT downgrade the unit file, MUST restart to complete the upgrade to 99.0.0.
  expect(await readFile(unitPath, "utf8")).toBe(newerUnit);
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "restart", `${name}.service`],
    expect.anything(),
  );
});
it("patches external macOS plist in place with spaced self-closing elements, updating Program and ProgramArguments while preserving custom keys", () => {
  const prior = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!-- custom host agent -->",
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    "<key>Label</key><string>ai.trustysquire.trusty-squire-broker</string>",
    "<key>WorkingDirectory</key><string>/srv/custom-workdir</string>",
    "<key>RunAtLoad</key><true />",
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false /></dict>",
    "<key>Nice</key><integer>-5</integer>",
    "<key>Program</key><string>/old/bin/node</string>",
    "<key>ProgramArguments</key><array><string>/old/bin/node</string><string>/old/1.2.8/dist/bin.js</string><string>broker</string></array>",
    "<key>EnvironmentVariables</key><dict><key>TRUSTY_SQUIRE_PROFILE_DIR</key><string>/home/u/.trusty-squire/chrome-profile</string><key>CUSTOM_FLAG</key><string>keepme</string></dict>",
    "</dict></plist>",
  ].join("\n");
  const patched = patchExternalLaunchdPlist(prior, {
    name: "trusty-squire-broker",
    node: "/usr/local/bin/node",
    entry: "/new/1.4.2/dist/bin.js",
    environment: {
      HOME: "/home/u",
      TRUSTY_SQUIRE_PROFILE_DIR: "/home/u/.trusty-squire/chrome-profile",
      TRUSTY_SQUIRE_BROKER_SOCKET: "/home/u/.trusty-squire/broker.sock",
      TRUSTY_SQUIRE_BROKER_UNIT: "1",
      TRUSTY_SQUIRE_BROKER_VERSION: "1.4.2",
    },
  });
  expect(patched).toContain("<!-- custom host agent -->");
  expect(patched).toContain("<key>WorkingDirectory</key><string>/srv/custom-workdir</string>");
  expect(patched).toContain("<key>RunAtLoad</key><true />");
  expect(patched).toContain("<key>SuccessfulExit</key><false />");
  expect(patched).toContain("<key>Nice</key><integer>-5</integer>");
  expect(patched).toContain("<key>Program</key><string>/usr/local/bin/node</string>");
  expect(patched).toContain(
    "<key>ProgramArguments</key><array><string>/usr/local/bin/node</string><string>/new/1.4.2/dist/bin.js</string><string>broker</string></array>",
  );
  expect(patched).toContain(
    "<key>TRUSTY_SQUIRE_PROFILE_DIR</key><string>/home/u/.trusty-squire/chrome-profile</string>",
  );
  expect(patched).toContain("<key>CUSTOM_FLAG</key><string>keepme</string>");
  expect(patched).toContain("<key>TRUSTY_SQUIRE_BROKER_VERSION</key><string>1.4.2</string>");
  expect(patched).not.toContain("/old/bin/node");
  expect(patched).not.toContain("/old/1.2.8/dist/bin.js");
  expect(() => patchExternalSystemdUnit("# no service section", fixture())).toThrow(
    /Cannot safely update externally maintained systemd unit/,
  );
  expect(() => patchExternalLaunchdPlist("bplist00\x00unparseable", fixture())).toThrow(
    /Cannot safely update externally maintained launchd plist/,
  );
});
it("upgrades an external macOS plist with explicit Program key and spaced self-closing tags through installBrokerService", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const socket = join(profile, "custom-mac.sock");
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  await mkdir(dirname(plistPath), { recursive: true });
  await writeFile(
    plistPath,
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<!-- externally maintained launchd plist -->",
      '<plist version="1.0"><dict>',
      `<key>Label</key><string>ai.trustysquire.${name}</string>`,
      "<key>WorkingDirectory</key><string>/srv/custom-mac-workdir</string>",
      "<key>RunAtLoad</key><true />",
      "<key>Nice</key><integer>-3</integer>",
      "<key>Program</key><string>/opt/old-node/bin/node</string>",
      "<key>ProgramArguments</key><array><string>/opt/old-node/bin/node</string><string>/opt/old/1.2.8/dist/bin.js</string><string>broker</string></array>",
      `<key>EnvironmentVariables</key><dict><key>TRUSTY_SQUIRE_PROFILE_DIR</key><string>${profile}</string><key>TRUSTY_SQUIRE_BROKER_SOCKET</key><string>${socket}</string><key>CUSTOM_MAC_SETTING</key><string>preserved</string><key>TRUSTY_SQUIRE_BROKER_VERSION</key><string>1.2.8</string></dict>`,
      "</dict></plist>\n",
    ].join("\n"),
  );
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/ai.trustysquire.${name}`;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.[0] === "list") return `200\t0\tai.trustysquire.${name}\n`;
    if (args?.[0] === "print") return `state = running\nprogram = /opt/old-node/bin/node\n`;
    return "";
  });
  vi.mocked(probeBrokerServingVersion).mockResolvedValueOnce("1.2.8").mockResolvedValue(VERSION);
  await installBrokerService(profile);
  const updated = await readFile(plistPath, "utf8");
  expect(updated).toContain("<!-- externally maintained launchd plist -->");
  expect(updated).toContain("<key>WorkingDirectory</key><string>/srv/custom-mac-workdir</string>");
  expect(updated).toContain("<key>RunAtLoad</key><true />");
  expect(updated).toContain("<key>Nice</key><integer>-3</integer>");
  expect(updated).toContain(`<key>TRUSTY_SQUIRE_PROFILE_DIR</key><string>${profile}</string>`);
  expect(updated).toContain(`<key>TRUSTY_SQUIRE_BROKER_SOCKET</key><string>${socket}</string>`);
  expect(updated).toContain("<key>CUSTOM_MAC_SETTING</key><string>preserved</string>");
  expect(updated).not.toContain("/opt/old-node/bin/node");
  expect(updated).not.toContain("/opt/old/1.2.8/dist/bin.js");
  expect(updated).toMatch(/<key>Program<\/key><string>[^<]+<\/string>/);
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["bootout", target], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "launchctl",
    ["bootstrap", domain, plistPath],
    expect.anything(),
  );
});
it("aborts without overwriting or stopping running stale services when an externally maintained launchd plist cannot be parsed", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const launchAgentsDir = join(homedir(), "Library", "LaunchAgents");
  const plistPath = join(launchAgentsDir, `ai.trustysquire.${name}.plist`);
  const staleLabel = "ai.trustysquire.trusty-squire-broker-55dc78778076a2d0";
  const stalePlistPath = join(launchAgentsDir, `${staleLabel}.plist`);
  await mkdir(launchAgentsDir, { recursive: true });
  const unparseable =
    '<!-- custom binary or malformed plist -->\n<plist version="1.0"><dict><key>WorkingDirectory</key><string>/srv/keep</string><unclosed></dict></plist>\n';
  const stalePlistBody = "<plist version=\"1.0\"><dict><key>Label</key><string>ai.trustysquire.trusty-squire-broker-55dc78778076a2d0</string></dict></plist>\n";
  await writeFile(plistPath, unparseable);
  await writeFile(stalePlistPath, stalePlistBody);
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.[0] === "list") return `200\t0\tai.trustysquire.${name}\n201\t0\t${staleLabel}\n`;
    if (args?.[0] === "print") return `state = running\npid = 201\n`;
    return "";
  });
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("1.2.8");
  await expect(installBrokerService(profile)).rejects.toThrow(
    /Cannot safely update externally maintained launchd plist/,
  );
  // Both canonical and running stale service must remain untouched, running, and registered.
  expect(await readFile(plistPath, "utf8")).toBe(unparseable);
  expect(await readFile(stalePlistPath, "utf8")).toBe(stalePlistBody);
  expect(readBrokerUnitMarkerSync(profile).kind).toBe("absent");
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some(
        (call) =>
          call[1]?.includes("bootout") ||
          call[1]?.includes("bootstrap") ||
          call[1]?.includes("kickstart"),
      ),
  ).toBe(false);
});
it("aborts without overwriting or stopping running stale services when an externally maintained Linux unit cannot be parsed", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const canonicalPath = join(systemdDir, "trusty-squire-broker.service");
  const staleUnitId = "trusty-squire-broker-55dc78778076a2d0.service";
  const stalePath = join(systemdDir, staleUnitId);
  await mkdir(systemdDir, { recursive: true });
  const unparseable = "# custom external systemd stub missing Service section\n[Unit]\nDescription=Custom\n";
  const staleBody = "[Unit]\nDescription=Stale running broker\n[Service]\nExecStart=/usr/bin/node /old/bin.js broker\n";
  await writeFile(canonicalPath, unparseable);
  await writeFile(stalePath, staleBody);
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("list-unit-files")) {
      return `trusty-squire-broker.service enabled enabled\n${staleUnitId} enabled enabled\n`;
    }
    if (args?.includes("show")) {
      return [
        "Id=trusty-squire-broker.service",
        "ActiveState=active",
        `Environment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.2.8`,
        "",
        `Id=${staleUnitId}`,
        "ActiveState=active",
        "MainPID=5555",
        `Environment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.2.8`,
        "",
      ].join("\n");
    }
    return "";
  });
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("1.2.8");
  await expect(installBrokerService(profile)).rejects.toThrow(
    /Cannot safely update externally maintained systemd unit/,
  );
  // Running stale service and canonical file must remain untouched, running, and registered.
  expect(await readFile(canonicalPath, "utf8")).toBe(unparseable);
  expect(await readFile(stalePath, "utf8")).toBe(staleBody);
  expect(readBrokerUnitMarkerSync(profile).kind).toBe("absent");
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some(
        (call) =>
          call[1]?.includes("disable") ||
          call[1]?.includes("stop") ||
          call[1]?.includes("restart") ||
          call[1]?.includes("daemon-reload"),
      ),
  ).toBe(false);
});
it("restarts an active Linux broker when a newer entry is installed", async () => {
  const name = brokerServiceName(profile);
  const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd", "user", `${name}.service`);
  const oldEntry = join(
    homedir(),
    ".trusty-squire",
    "broker",
    "1.0.0",
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(
    unitPath,
    renderSystemdBroker({
      name,
      node: process.execPath,
      entry: oldEntry,
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "1.0.0",
      },
    }),
  );
  vi.mocked(execFileSync).mockReturnValue(
    `Id=${name}.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.0.0\n`,
  );
  await installBrokerService(profile);
  expect(await readFile(unitPath, "utf8")).not.toContain(oldEntry);
  expect(execFileSync).toHaveBeenCalledWith("systemctl", ["--user", "daemon-reload"], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "restart", `${name}.service`],
    expect.anything(),
  );
  expect(liveUnixSocket).toHaveBeenCalledTimes(2);
});
it("restarts an active Linux broker when the unit file was already rewritten but the running unit is stale", async () => {
  await installBrokerService(profile);
  const name = brokerServiceName(profile);
  const oldEntry = join(
    homedir(),
    ".trusty-squire",
    "broker",
    "1.2.8",
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  vi.mocked(execFileSync)
    .mockClear()
    .mockReturnValue(
      `Id=${name}.service\nActiveState=active\nNeedDaemonReload=yes\nExecStart={ path=${process.execPath} ; argv[]=${process.execPath} ${oldEntry} broker ; ignore_errors=no }\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile}\n`,
    );
  await installBrokerService(profile);
  expect(execFileSync).toHaveBeenCalledWith("systemctl", ["--user", "daemon-reload"], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "restart", `${name}.service`],
    expect.anything(),
  );
});
it("does not downgrade an already-installed newer Linux broker", async () => {
  const name = brokerServiceName(profile);
  const unitPath = join(process.env.XDG_CONFIG_HOME!, "systemd", "user", `${name}.service`);
  const newerEntry = join(
    homedir(),
    ".trusty-squire",
    "broker",
    "99.0.0",
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  const newerUnit = renderSystemdBroker({
    name,
    node: process.execPath,
    entry: newerEntry,
    environment: {
      HOME: homedir(),
      TRUSTY_SQUIRE_PROFILE_DIR: profile,
      TRUSTY_SQUIRE_BROKER_VERSION: "99.0.0",
    },
  });
  await mkdir(dirname(unitPath), { recursive: true });
  await writeFile(unitPath, newerUnit);
  vi.mocked(execFileSync).mockReturnValue(
    `Id=${name}.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=99.0.0\n`,
  );
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("99.0.0");
  await installBrokerService(profile);
  expect(await readFile(unitPath, "utf8")).toBe(newerUnit);
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some((call) => call[1]?.includes("restart") || call[1]?.includes("daemon-reload")),
  ).toBe(false);
});
it("promotes a newer broker from a stale-named Linux unit instead of discarding it", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const newerBin = join(profile, "newer-broker", "dist", "bin.js");
  await mkdir(dirname(newerBin), { recursive: true });
  await writeFile(newerBin, "");
  const stalePath = join(systemdDir, "trusty-squire-broker-55dc78778076a2d0.service");
  await mkdir(systemdDir, { recursive: true });
  await writeFile(
    stalePath,
    renderSystemdBroker({
      name: "trusty-squire-broker-55dc78778076a2d0",
      node: process.execPath,
      entry: newerBin,
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "99.0.0",
      },
    }),
  );
  let staleDisabled = false;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("disable") && args.includes("trusty-squire-broker-55dc78778076a2d0.service")) {
      staleDisabled = true;
      return "";
    }
    if (args?.includes("list-unit-files")) {
      return staleDisabled ? "" : "trusty-squire-broker-55dc78778076a2d0.service enabled enabled\n";
    }
    if (args?.includes("show") && args.includes("--all")) {
      return `Id=trusty-squire-broker-55dc78778076a2d0.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=99.0.0\n`;
    }
    return "";
  });
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("99.0.0");
  await installBrokerService(profile);
  await expect(stat(stalePath)).rejects.toThrow();
  const canonical = await readFile(join(systemdDir, "trusty-squire-broker.service"), "utf8");
  expect(canonical).toContain(newerBin);
  expect(canonical).toContain("TRUSTY_SQUIRE_BROKER_VERSION=99.0.0");
});
it("keeps loaded and on-disk unit records independent when a stale unit file was rewritten before daemon-reload", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const npxModules = join(profile, "_npx", "stale99", "node_modules");
  const newerBin = join(npxModules, "@trusty-squire", "mcp", "dist", "bin.js");
  await mkdir(dirname(newerBin), { recursive: true });
  await writeFile(newerBin, "// 99.1.0 entry\n");
  await writeFile(
    join(dirname(dirname(newerBin)), "package.json"),
    JSON.stringify({ name: "@trusty-squire/mcp", version: "99.1.0" }),
  );
  const stalePath = join(systemdDir, "trusty-squire-broker-55dc78778076a2d0.service");
  await mkdir(systemdDir, { recursive: true });
  // On disk, the stale unit points to 99.1.0 (even with a stale 1.2.8 env marker),
  // AND systemd's loaded state still reports the old 1.2.8 environment before daemon-reload.
  await writeFile(
    stalePath,
    renderSystemdBroker({
      name: "trusty-squire-broker-55dc78778076a2d0",
      node: process.execPath,
      entry: newerBin,
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "1.2.8",
      },
    }),
  );
  let staleDisabled = false;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("disable") && args.includes("trusty-squire-broker-55dc78778076a2d0.service")) {
      staleDisabled = true;
      return "";
    }
    if (args?.includes("list-unit-files")) {
      return staleDisabled ? "" : "trusty-squire-broker-55dc78778076a2d0.service enabled enabled\n";
    }
    if (args?.includes("show") && args.includes("--all")) {
      return [
        "Id=trusty-squire-broker-55dc78778076a2d0.service",
        "ActiveState=active",
        "NeedDaemonReload=yes",
        `ExecStart={ path=${process.execPath} ; argv[]=${process.execPath} /old/1.2.8/dist/bin.js broker ; ignore_errors=no }`,
        `Environment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.2.8`,
        "",
      ].join("\n");
    }
    return "";
  });
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("99.1.0");
  await installBrokerService(profile);
  await expect(stat(stalePath)).rejects.toThrow();
  const durableExpected = join(
    homedir(),
    ".trusty-squire",
    "broker",
    "99.1.0",
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  expect(await readFile(durableExpected, "utf8")).toContain("99.1.0 entry");
  const canonical = await readFile(join(systemdDir, "trusty-squire-broker.service"), "utf8");
  expect(canonical).toContain(durableExpected);
  expect(canonical).not.toContain("/_npx/");
  expect(canonical).toContain("TRUSTY_SQUIRE_BROKER_VERSION=99.1.0");
});
it("updates the canonical registration when staging moves a newer winning entry to a durable path", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const npxModules = join(profile, "_npx", "canon99", "node_modules");
  const newerBin = join(npxModules, "@trusty-squire", "mcp", "dist", "bin.js");
  await mkdir(dirname(newerBin), { recursive: true });
  await writeFile(newerBin, "// canonical 99.2.0 entry\n");
  await writeFile(
    join(dirname(dirname(newerBin)), "package.json"),
    JSON.stringify({ name: "@trusty-squire/mcp", version: "99.2.0" }),
  );
  const unitPath = join(systemdDir, "trusty-squire-broker.service");
  await mkdir(systemdDir, { recursive: true });
  await writeFile(
    unitPath,
    renderSystemdBroker({
      name: "trusty-squire-broker",
      node: process.execPath,
      entry: newerBin,
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "99.2.0",
      },
    }),
  );
  vi.mocked(execFileSync).mockReturnValue(
    `Id=trusty-squire-broker.service\nActiveState=active\nNeedDaemonReload=yes\nExecStart={ path=${process.execPath} ; argv[]=${process.execPath} /old/1.2.8/dist/bin.js broker ; ignore_errors=no }\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.2.8\n`,
  );
  vi.mocked(probeBrokerServingVersion).mockResolvedValueOnce("1.2.8").mockResolvedValue("99.2.0");
  await installBrokerService(profile);
  const durableExpected = join(
    homedir(),
    ".trusty-squire",
    "broker",
    "99.2.0",
    "node_modules",
    "@trusty-squire",
    "mcp",
    "dist",
    "bin.js",
  );
  const updated = await readFile(unitPath, "utf8");
  expect(updated).toContain(durableExpected);
  expect(updated).not.toContain("/_npx/");
  expect(updated).toContain("TRUSTY_SQUIRE_BROKER_VERSION=99.2.0");
  expect(execFileSync).toHaveBeenCalledWith("systemctl", ["--user", "daemon-reload"], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "restart", "trusty-squire-broker.service"],
    expect.anything(),
  );
});
it("fails clearly when an inactive stale Linux unit remains in registered manager inventory after cleanup", async () => {
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("list-unit-files")) {
      // Simulates a stale unit file living outside XDG_CONFIG_HOME that stayed registered.
      return "trusty-squire-broker-stray.service static -\n";
    }
    if (args?.includes("show") && args.includes("trusty-squire-broker-stray.service")) {
      return "Id=trusty-squire-broker-stray.service\nActiveState=inactive\nFragmentPath=/etc/systemd/user/trusty-squire-broker-stray.service\n";
    }
    return "";
  });
  await expect(installBrokerService(profile)).rejects.toThrow(
    /Stale broker unit registration\(s\) still present in systemd/,
  );
});
it("fails clearly when stopping a stale Linux unit fails", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const stalePath = join(systemdDir, "trusty-squire-broker-55dc78778076a2d0.service");
  await mkdir(systemdDir, { recursive: true });
  await writeFile(stalePath, "# stale\n");
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("disable") && args.includes("trusty-squire-broker-55dc78778076a2d0.service")) {
      throw new Error("Access denied");
    }
    return "";
  });
  await expect(installBrokerService(profile)).rejects.toThrow(/Failed to stop\/disable stale broker unit/);
});
it("fails clearly when the broker still serves an older version after restart", async () => {
  vi.useFakeTimers();
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("1.2.8");
  const result = expect(installBrokerService(profile)).rejects.toThrow(/serving v1\.2\.8 instead of expected/);
  await vi.waitFor(() => expect(probeBrokerServingVersion).toHaveBeenCalled());
  await vi.runAllTimersAsync();
  await result;
});
it("removes stale per-config-dir and per-version Linux broker units without touching unrelated units", async () => {
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const staleHash = join(systemdDir, "trusty-squire-broker-55dc78778076a2d0.service");
  const staleVer = join(systemdDir, "trusty-squire-broker-1.2.8.service");
  const unrelated = join(systemdDir, "trusty-squire-heal.service");
  await mkdir(systemdDir, { recursive: true });
  await writeFile(staleHash, "# stale\n");
  await writeFile(staleVer, "# stale\n");
  await writeFile(unrelated, "# keep\n");
  let staleRemoved = false;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("disable") && args.includes("trusty-squire-broker-55dc78778076a2d0.service")) {
      staleRemoved = true;
      return "";
    }
    if (args?.includes("list-unit-files")) {
      return staleRemoved ? "" : "trusty-squire-broker-55dc78778076a2d0.service enabled enabled\n";
    }
    if (args?.includes("show") && args.includes("--all")) {
      return [
        "Id=trusty-squire-broker-55dc78778076a2d0.service",
        "ActiveState=active",
        "Environment=TRUSTY_SQUIRE_PROFILE_DIR=/tmp/worker-profile",
        "",
      ].join("\n");
    }
    return "";
  });
  await installBrokerService(profile);
  await expect(stat(staleHash)).rejects.toThrow();
  await expect(stat(staleVer)).rejects.toThrow();
  expect(await readFile(unrelated, "utf8")).toBe("# keep\n");
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "disable", "--now", "trusty-squire-broker-55dc78778076a2d0.service"],
    expect.anything(),
  );
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "enable", "--now", "trusty-squire-broker.service"],
    expect.anything(),
  );
});
it("replaces a loaded macOS broker via bootout and bootstrap when a newer entry is installed", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  const stalePlist = join(
    homedir(),
    "Library",
    "LaunchAgents",
    "ai.trustysquire.trusty-squire-broker-55dc78778076a2d0.plist",
  );
  await mkdir(dirname(plistPath), { recursive: true });
  await writeFile(
    plistPath,
    renderLaunchdBroker({
      name,
      node: process.execPath,
      entry: "/old-version/dist/bin.js",
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "1.0.0",
      },
    }),
  );
  await writeFile(stalePlist, "<plist/>\n");
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/ai.trustysquire.${name}`;
  const staleTarget = `${domain}/ai.trustysquire.trusty-squire-broker-55dc78778076a2d0`;
  const ghostTarget = `${domain}/ai.trustysquire.trusty-squire-broker-ghost`;
  const bootedOut = new Set<string>();
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.[0] === "list") {
      const rows = [`100\t0\tai.trustysquire.${name}`];
      if (!bootedOut.has(ghostTarget)) {
        rows.push("101\t0\tai.trustysquire.trusty-squire-broker-ghost");
      }
      return `${rows.join("\n")}\n`;
    }
    if (args?.[0] === "bootout" && args[1]) {
      bootedOut.add(args[1]);
      return "";
    }
    if (args?.[0] === "print" && args[1]) {
      if (bootedOut.has(args[1])) throw new Error("Could not find service");
      return `state = running\n`;
    }
    return "";
  });
  await installBrokerService(profile);
  expect(await readFile(plistPath, "utf8")).not.toContain("/old-version/dist/bin.js");
  await expect(stat(stalePlist)).rejects.toThrow();
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["print", target], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["bootout", staleTarget], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["bootout", ghostTarget], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["bootout", target], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "launchctl",
    ["bootstrap", domain, plistPath],
    expect.anything(),
  );
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["enable", target], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["kickstart", target], expect.anything());
});
it("replaces a loaded pre-singleton macOS broker even when the plist already matches the desired version", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/ai.trustysquire.${name}`;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.[0] === "print") throw new Error("not loaded");
    return "";
  });
  await installBrokerService(profile);
  // Now simulate launchd still serving pre-singleton 1.2.8 even though the plist on disk is unchanged.
  vi.mocked(execFileSync)
    .mockReset()
    .mockImplementation((_command, args) => {
      if (args?.[0] === "list") return `-\t0\tai.trustysquire.${name}\n`;
      if (args?.[0] === "print") return "state = running\n";
      return "";
    });
  vi.mocked(probeBrokerServingVersion)
    .mockReset()
    .mockResolvedValueOnce("1.2.8")
    .mockResolvedValue(VERSION);
  await installBrokerService(profile);
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["bootout", target], expect.anything());
  expect(execFileSync).toHaveBeenCalledWith(
    "launchctl",
    ["bootstrap", domain, join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`)],
    expect.anything(),
  );
  expect(execFileSync).toHaveBeenCalledWith("launchctl", ["kickstart", target], expect.anything());
});
it("does not downgrade an already-installed newer macOS broker", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  const newerPlist = renderLaunchdBroker({
    name,
    node: process.execPath,
    entry: "/newer/dist/bin.js",
    environment: {
      HOME: homedir(),
      TRUSTY_SQUIRE_PROFILE_DIR: profile,
      TRUSTY_SQUIRE_BROKER_VERSION: "99.0.0",
    },
  });
  await mkdir(dirname(plistPath), { recursive: true });
  await writeFile(plistPath, newerPlist);
  vi.mocked(probeBrokerServingVersion).mockResolvedValue("99.0.0");
  await installBrokerService(profile);
  expect(await readFile(plistPath, "utf8")).toBe(newerPlist);
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some(
        (call) =>
          call[1]?.includes("bootout") ||
          call[1]?.includes("bootstrap") ||
          call[1]?.includes("kickstart"),
      ),
  ).toBe(false);
});
it("reuses an installed up-to-date unloaded service instead of overwriting its entry", async () => {
  const socket = join(profile, "unloaded.sock");
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("list-unit-files")) return "trusty-squire-broker.service disabled enabled\n";
    if (args?.includes("trusty-squire-broker.service") && args.includes("show"))
      return `Id=trusty-squire-broker.service\nActiveState=inactive\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_SOCKET=${socket} TRUSTY_SQUIRE_BROKER_VERSION=${VERSION}\n`;
    return "";
  });
  await installBrokerService(profile);
  expect(liveUnixSocket).toHaveBeenCalledWith(socket);
  expect(
    vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("daemon-reload")),
  ).toBe(false);
});
it("bounds macOS bootstrap retries and reports a persistent failure", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const plist = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  await mkdir(dirname(plist), { recursive: true });
  await writeFile(
    plist,
    renderLaunchdBroker({
      name,
      node: process.execPath,
      entry: "/old-version/dist/bin.js",
      environment: { HOME: homedir(), TRUSTY_SQUIRE_PROFILE_DIR: profile },
    }),
  );
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("print")) throw new Error("not loaded");
    if (args?.includes("bootstrap")) throw new Error("Bootstrap failed: 5: Input/output error");
    return "";
  });
  vi.useFakeTimers();
  const result = expect(installBrokerService(profile)).rejects.toThrow(/Bootstrap failed: 5:/);
  await vi.waitFor(() =>
    expect(vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("bootstrap"))).toBe(
      true,
    ),
  );
  await vi.runAllTimersAsync();
  await result;
  expect(liveUnixSocket).not.toHaveBeenCalled();
  expect(vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("kickstart"))).toBe(
    false,
  );
});
it("recognizes a default-profile unit through its declared HOME", async () => {
  const home = join(profile, "unit-home");
  const target = join(home, ".trusty-squire", "chrome-profile");
  await mkdir(target, { recursive: true });
  const socket = join(profile, "home.sock");
  vi.mocked(execFileSync).mockReturnValue(
    `Id=trusty-squire-broker.service\nActiveState=inactive\nEnvironment="HOME=${home}" "TRUSTY_SQUIRE_BROKER_SOCKET=${socket}"\n`,
  );
  await installBrokerService(target);
  expect(execFileSync).toHaveBeenCalledWith(
    "systemctl",
    ["--user", "enable", "--now", "trusty-squire-broker.service"],
    expect.anything(),
  );
  expect(liveUnixSocket).toHaveBeenCalledWith(socket);
});
it("fails clearly on an unavailable manager without proceeding to startup", async () => {
  vi.mocked(execFileSync).mockImplementation(() => {
    throw new Error("user bus unavailable");
  });
  await expect(installBrokerService(profile)).rejects.toThrow(/working systemctl user manager/);
  expect(execFileSync).toHaveBeenCalledTimes(1);
  expect(liveUnixSocket).not.toHaveBeenCalled();
});
it("starts an on-demand broker when no user manager exists and does not register a unit", async () => {
  vi.mocked(userServiceManagerAvailable).mockReturnValueOnce(false);
  await installBrokerService(profile);
  expect(ensureOnDemandBroker).toHaveBeenCalledWith(
    profile,
    expect.objectContaining({ wire: expect.any(String), mcp: expect.any(String) }),
  );
  expect(readBrokerUnitMarkerSync(profile).kind).toBe("absent");
  expect(
    vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("enable")),
  ).toBe(false);
  expect(
    vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("daemon-reload")),
  ).toBe(false);
});
it("joins a valid marker without on-demand start when no user manager exists", async () => {
  vi.mocked(userServiceManagerAvailable).mockReturnValue(false);
  const anchor = profileDeviceAnchor(profile);
  if (anchor === null) throw new Error("missing profile anchor");
  await writeBrokerUnitMarker(profile, {
    version: 1,
    socket: join(profile, "broker.sock"),
    profile: anchor,
    accountBinding: null,
  });
  await installBrokerService(profile);
  expect(ensureOnDemandBroker).not.toHaveBeenCalled();
  expect(liveUnixSocket).toHaveBeenCalled();
  expect(
    vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("enable")),
  ).toBe(false);
});
it("does not accept manager stdout as readiness proof", async () => {
  vi.useFakeTimers();
  vi.mocked(liveUnixSocket).mockResolvedValue(false);
  const result = expect(installBrokerService(profile)).rejects.toThrow(
    /Broker not running after user service startup/,
  );
  // File IO settles before fake timers can advance the readiness loop.
  await vi.waitFor(() => expect(liveUnixSocket).toHaveBeenCalled());
  await vi.runAllTimersAsync();
  await result;
});
it("registers and starts a macOS user agent, and avoids a duplicate bootstrap", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("print")) throw new Error("not loaded");
    return "";
  });
  await installBrokerService(profile);
  const name = brokerServiceName(profile);
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  expect(await readFile(plistPath, "utf8")).toContain("<key>SuccessfulExit</key><false/>");
  expect(execFileSync).toHaveBeenCalledWith(
    "launchctl",
    ["bootstrap", `gui/${process.getuid?.()}`, plistPath],
    expect.anything(),
  );
  expect(execFileSync).toHaveBeenCalledWith(
    "launchctl",
    ["kickstart", `gui/${process.getuid?.()}/ai.trustysquire.${name}`],
    expect.anything(),
  );
  vi.mocked(execFileSync).mockReturnValue("");
  await installBrokerService(profile);
  expect(
    vi.mocked(execFileSync).mock.calls.filter((call) => call[1]?.includes("bootstrap")),
  ).toHaveLength(1);
  expect(vi.mocked(execFileSync).mock.calls.some((call) => call[1]?.includes("bootout"))).toBe(
    false,
  );
});
it("preserves an up-to-date externally maintained macOS agent", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  await mkdir(dirname(plistPath), { recursive: true });
  const externalPlist = `<!-- maintained by the host owner -->\n<plist version="1.0"><dict><key>EnvironmentVariables</key><dict><key>TRUSTY_SQUIRE_BROKER_VERSION</key><string>${VERSION}</string></dict></dict></plist>\n`;
  await writeFile(plistPath, externalPlist);
  await installBrokerService(profile);
  expect(await readFile(plistPath, "utf8")).toBe(externalPlist);
  expect(
    vi
      .mocked(execFileSync)
      .mock.calls.some((call) => call[1]?.includes("bootout") || call[1]?.includes("-k")),
  ).toBe(false);
});
it("fails a macOS bootstrap without claiming readiness or directly starting a broker", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.mocked(execFileSync).mockImplementation(() => {
    throw new Error("launchd unavailable");
  });
  await expect(installBrokerService(profile)).rejects.toThrow(/working launchctl user manager/);
  expect(liveUnixSocket).not.toHaveBeenCalled();
});
it("uses one canonical service name and refuses to hijack an active broker's profile location", async () => {
  const a = join(profile, "a"),
    b = join(profile, "b"),
    alias = join(profile, "alias");
  await mkdir(a);
  await mkdir(b);
  await symlink(a, alias);
  expect(brokerServiceName(alias)).toBe("trusty-squire-broker");
  expect(brokerServiceName(a)).toBe("trusty-squire-broker");
  expect(brokerServiceName(b)).toBe("trusty-squire-broker");
  await installBrokerService(a);
  expect(readBrokerUnitMarkerSync(a).kind).toBe("valid");
  vi.mocked(execFileSync).mockReturnValue(
    `Id=trusty-squire-broker.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${a}\n`,
  );
  // Alias of the same profile succeeds without changing the profile location.
  await installBrokerService(alias);
  // A different profile cannot overwrite the user's active broker or mint a second unit.
  await expect(installBrokerService(b)).rejects.toThrow(/only one broker may run for this user/);
  expect(readBrokerUnitMarkerSync(b).kind).toBe("absent");
});
it("refuses a foreign marker before invoking a manager", async () => {
  const anchor = profileDeviceAnchor(profile)!;
  await writeBrokerUnitMarker(profile, {
    version: 1,
    socket: join(profile, "b.sock"),
    profile: { ...anchor, name: "foreign" },
    accountBinding: null,
  });
  await expect(installBrokerService(profile)).rejects.toThrow(/another profile/);
  expect(execFileSync).not.toHaveBeenCalled();
});
it("preserves npx dependencies outside the cache and works after cache removal", async () => {
  const root = await mkdtemp(join(homedir(), "cache-test-"));
  roots.push(root);
  const modules = join(root, "_npx", "abc", "node_modules");
  const bin = join(modules, "@trusty-squire", "mcp", "dist", "bin.js");
  await mkdir(dirname(bin), { recursive: true });
  await writeFile(bin, 'import "test-dependency";\n');
  await writeFile(join(dirname(dirname(bin)), "package.json"), '{"type":"module"}\n');
  await mkdir(join(modules, "test-dependency"));
  await writeFile(
    join(modules, "test-dependency", "index.js"),
    'console.log("durable dependency loaded"); module.exports = {};\n',
  );
  await mkdir(join(modules, ".bin"));
  await symlink("../missing", join(modules, ".bin", "dangling"));
  const stable = durableBrokerEntry(bin);
  expect(stable).not.toContain("_npx");
  expect((await stat(stable)).ino).toBe((await stat(bin)).ino);
  expect(durableBrokerEntry(bin)).toBe(stable);
  await rm(join(root, "_npx"), { recursive: true });
  const result = spawnSync(process.execPath, [stable], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("durable dependency loaded");
  expect(await readFile(stable, "utf8")).toContain('import "test-dependency"');
  expect(
    await readFile(
      join(dirname(dirname(dirname(dirname(stable)))), "test-dependency", "index.js"),
      "utf8",
    ),
  ).toContain("module.exports");
});

it("Reproduction broker-restart-timeout: gives Linux lifecycle commands a 60s timeout above the 30s shutdown budget while keeping 15s for queries and reloads", async () => {
  const renderedUnit = renderSystemdBroker(fixture());
  const stopSecMatch = /^TimeoutStopSec=(\d+)$/m.exec(renderedUnit);
  expect(stopSecMatch).not.toBeNull();
  const timeoutStopMs = Number(stopSecMatch![1]) * 1000;
  const maxShutdownBudgetMs = Math.max(timeoutStopMs, COOKIE_FLUSH_HOLD_MS, shutdownDeadlineMs());

  // 1. Fresh install with a stale Linux unit: exercises disable --now, stop, reset-failed, daemon-reload, show, list-unit-files, enable --now.
  const systemdDir = join(process.env.XDG_CONFIG_HOME!, "systemd", "user");
  const staleUnit = "trusty-squire-broker-55dc78778076a2d0.service";
  await mkdir(systemdDir, { recursive: true });
  await writeFile(join(systemdDir, staleUnit), "# stale\n");
  let staleDisabled = false;
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.includes("disable") && args.includes(staleUnit)) {
      staleDisabled = true;
      return "";
    }
    if (args?.includes("list-unit-files")) {
      return staleDisabled ? "" : `${staleUnit} enabled enabled\n`;
    }
    if (args?.includes("show") && args.includes("--all")) {
      return `Id=${staleUnit}\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile}\n`;
    }
    return "";
  });
  await installBrokerService(profile);

  const expectTimeout = (
    command: string,
    matcher: (args: readonly string[]) => boolean,
    expectedTimeout: number,
  ) => {
    const matched = vi
      .mocked(execFileSync)
      .mock.calls.filter(
        ([cmd, args]) => cmd === command && Array.isArray(args) && matcher(args),
      );
    expect(matched.length).toBeGreaterThan(0);
    for (const [, , opts] of matched) {
      expect(opts).toEqual(expect.objectContaining({ timeout: expectedTimeout }));
    }
  };

  expect(DEFAULT_MANAGER_TIMEOUT_MS).toBe(15_000);
  expect(SERVICE_LIFECYCLE_TIMEOUT_MS).toBe(60_000);
  expect(SERVICE_LIFECYCLE_TIMEOUT_MS).toBeGreaterThan(maxShutdownBudgetMs);
  expectTimeout(
    "systemctl",
    (args) => args[1] === "disable" && args[2] === "--now" && args[3] === staleUnit,
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout(
    "systemctl",
    (args) => args[1] === "stop" && args[2] === staleUnit,
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout(
    "systemctl",
    (args) => args[1] === "enable" && args[2] === "--now" && args[3] === "trusty-squire-broker.service",
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout(
    "systemctl",
    (args) => args[1] === "reset-failed" && args[2] === staleUnit,
    DEFAULT_MANAGER_TIMEOUT_MS,
  );
  expectTimeout("systemctl", (args) => args[1] === "daemon-reload", DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout("systemctl", (args) => args[1] === "show", DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout("systemctl", (args) => args[1] === "list-unit-files", DEFAULT_MANAGER_TIMEOUT_MS);

  // 2. Active broker upgrade: exercises systemctl --user restart and daemon-reload/show/list-unit-files.
  const unitPath = join(systemdDir, "trusty-squire-broker.service");
  await writeFile(
    unitPath,
    renderSystemdBroker({
      name: "trusty-squire-broker",
      node: process.execPath,
      entry: "/old/1.0.0/dist/bin.js",
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "1.0.0",
      },
    }),
  );
  vi.mocked(execFileSync)
    .mockReset()
    .mockReturnValue(
      `Id=trusty-squire-broker.service\nActiveState=active\nEnvironment=TRUSTY_SQUIRE_PROFILE_DIR=${profile} TRUSTY_SQUIRE_BROKER_VERSION=1.0.0\n`,
    );
  await installBrokerService(profile);

  expectTimeout(
    "systemctl",
    (args) => args[1] === "restart" && args[2] === "trusty-squire-broker.service",
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout("systemctl", (args) => args[1] === "daemon-reload", DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout("systemctl", (args) => args[1] === "show", DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout("systemctl", (args) => args[1] === "list-unit-files", DEFAULT_MANAGER_TIMEOUT_MS);
});

it("Reproduction broker-restart-timeout: gives macOS launchctl bootout and kickstart a 60s timeout while keeping 15s for list/bootstrap/enable", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const name = brokerServiceName(profile);
  const plistPath = join(homedir(), "Library", "LaunchAgents", `ai.trustysquire.${name}.plist`);
  const stalePlist = join(
    homedir(),
    "Library",
    "LaunchAgents",
    "ai.trustysquire.trusty-squire-broker-55dc78778076a2d0.plist",
  );
  await mkdir(dirname(plistPath), { recursive: true });
  await writeFile(
    plistPath,
    renderLaunchdBroker({
      name,
      node: process.execPath,
      entry: "/old-version/dist/bin.js",
      environment: {
        HOME: homedir(),
        TRUSTY_SQUIRE_PROFILE_DIR: profile,
        TRUSTY_SQUIRE_BROKER_VERSION: "1.0.0",
      },
    }),
  );
  await writeFile(stalePlist, "<plist/>\n");
  const domain = `gui/${process.getuid?.()}`;
  const target = `${domain}/ai.trustysquire.${name}`;
  const staleTarget = `${domain}/ai.trustysquire.trusty-squire-broker-55dc78778076a2d0`;
  const bootedOut = new Set<string>();
  vi.mocked(execFileSync).mockImplementation((_command, args) => {
    if (args?.[0] === "list") return `100\t0\tai.trustysquire.${name}\n`;
    if (args?.[0] === "bootout" && args[1]) {
      bootedOut.add(args[1]);
      return "";
    }
    if (args?.[0] === "print" && args[1]) {
      if (bootedOut.has(args[1])) throw new Error("Could not find service");
      return "state = running\n";
    }
    return "";
  });
  await installBrokerService(profile);

  const expectTimeout = (
    matcher: (args: readonly string[]) => boolean,
    expectedTimeout: number,
  ) => {
    const matched = vi
      .mocked(execFileSync)
      .mock.calls.filter(
        ([cmd, args]) => cmd === "launchctl" && Array.isArray(args) && matcher(args),
      );
    expect(matched.length).toBeGreaterThan(0);
    for (const [, , opts] of matched) {
      expect(opts).toEqual(expect.objectContaining({ timeout: expectedTimeout }));
    }
  };

  expectTimeout(
    (args) => args[0] === "bootout" && args[1] === staleTarget,
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout(
    (args) => args[0] === "bootout" && args[1] === target,
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout(
    (args) => args[0] === "kickstart" && args[1] === target,
    SERVICE_LIFECYCLE_TIMEOUT_MS,
  );
  expectTimeout((args) => args[0] === "list", DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout((args) => args[0] === "bootstrap" && args[1] === domain, DEFAULT_MANAGER_TIMEOUT_MS);
  expectTimeout((args) => args[0] === "enable" && args[1] === target, DEFAULT_MANAGER_TIMEOUT_MS);
});
