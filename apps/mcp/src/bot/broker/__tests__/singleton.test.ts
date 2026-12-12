import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveUnixSocket } from "../discovery.js";
import {
  acquireBrokerInstallLock,
  acquireBrokerSingleton,
  brokerSingletonDir,
  compareBrokerVersions,
  decideBrokerElection,
  findLegacyBrokerProcesses,
  isSquireBrokerProcess,
  parseSquireBrokerArgv,
  readBrokerSingletonOwner,
  versionFromBrokerCommand,
  versionFromBrokerEntry,
} from "../singleton.js";

const roots: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const SINGLETON_URL = new URL("../singleton.ts", import.meta.url).href;
const BIN_PATH = fileURLToPath(new URL("../../../bin.ts", import.meta.url));
const PW_HOME = userInfo().homedir;

function bwrapAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const probe = spawnSync(
    "bwrap",
    ["--die-with-parent", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "/bin/true"],
    {
      stdio: "ignore",
      timeout: 5_000,
    },
  );
  return probe.status === 0;
}

function defaultSingletonWritable(): boolean {
  try {
    const dir = brokerSingletonDir();
    accessSync(dirname(dir), constants.W_OK | constants.X_OK);
    return true;
  } catch {
    try {
      accessSync(PW_HOME, constants.W_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
}

const VERSIONED_BROKER_SCRIPT = `
import { acquireBrokerSingleton } from ${JSON.stringify(SINGLETON_URL)};
const version = process.env.TEST_BROKER_VERSION;
const profileDir = process.env.TRUSTY_SQUIRE_PROFILE_DIR;
const singletonDir = process.env.TEST_SINGLETON_DIR;
const managedByService = process.env.TRUSTY_SQUIRE_BROKER_UNIT === "1";
const lease = await acquireBrokerSingleton(
  {
    version,
    profileDir,
    socket: profileDir + "/broker.sock",
    mcpSocket: profileDir + "/mcp.sock",
    entry: process.argv[1] ?? "",
    managedByService,
  },
  { singletonDir, checkLegacyBrokers: false },
);
const stop = () => {
  lease.release();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.stdout.write("READY:" + process.pid + ":" + version + "\\n");
setInterval(() => {}, 1000);
`;

describe("broker singleton version comparison, identification, and election", () => {
  it("compares semver versions including prereleases and unknown incumbents", () => {
    expect(compareBrokerVersions("1.4.1-rc.1", "1.2.8")).toBe(1);
    expect(compareBrokerVersions("1.2.8", "1.4.1-rc.1")).toBe(-1);
    expect(compareBrokerVersions("1.4.1", "1.4.1-rc.1")).toBe(1);
    expect(compareBrokerVersions("1.4.1-rc.2", "1.4.1-rc.1")).toBe(1);
    expect(compareBrokerVersions("1.4.1-rc.1", "1.4.1-rc.1")).toBe(0);
    expect(compareBrokerVersions("1.4.1-rc.1", null)).toBe(1);
    expect(compareBrokerVersions("1.4.1-rc.1", "unknown")).toBe(1);
    expect(compareBrokerVersions("dev", "1.4.1-rc.1")).toBe(-1);
  });

  it("positively verifies executable, entrypoint, and subcommand and rejects unrelated processes", async () => {
    const root = await mkdtemp(join("/tmp", "ts-ident-"));
    roots.push(root);
    const squireEntry = join(root, "squire", "dist", "bin.js");
    const otherEntry = join(root, "other", "dist", "bin.js");
    const dataConsumer = join(root, "consumer.js");
    await mkdir(join(root, "squire", "dist"), { recursive: true });
    await mkdir(join(root, "other", "dist"), { recursive: true });
    await writeFile(
      join(root, "squire", "package.json"),
      JSON.stringify({ name: "@trusty-squire/mcp", version: "1.4.1-rc.1" }),
    );
    await writeFile(
      join(root, "other", "package.json"),
      JSON.stringify({ name: "unrelated-mqtt-broker", version: "1.0.0" }),
    );
    await writeFile(squireEntry, "");
    await writeFile(otherEntry, "");
    await writeFile(dataConsumer, "");

    // Positive Squire broker identifications
    expect(isSquireBrokerProcess(["node", squireEntry, "broker"])).toBe(true);
    expect(isSquireBrokerProcess(["/usr/bin/node", "--import", "tsx", BIN_PATH, "broker"])).toBe(
      true,
    );
    expect(
      isSquireBrokerProcess(
        "node /home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js broker",
      ),
    ).toBe(true);
    expect(isSquireBrokerProcess(["/usr/bin/beeline", "--squire-broker"])).toBe(true);
    expect(parseSquireBrokerArgv(["/usr/bin/beeline", "--squire-broker"])?.kind).toBe("beeline");

    // Negative counterexamples: MUST NEVER match
    // 1. Python carrying --squire-broker
    expect(isSquireBrokerProcess(["python3", "/tmp/foo.py", "--squire-broker"])).toBe(false);
    expect(isSquireBrokerProcess("python3 -m http.server --squire-broker")).toBe(false);
    // 2. Unrelated Node entry given a Squire broker path as a data argument
    expect(
      isSquireBrokerProcess([
        "node",
        dataConsumer,
        "/home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js",
        "broker",
      ]),
    ).toBe(false);
    // 3. Unrelated Node entry with `broker` subcommand
    expect(isSquireBrokerProcess(["node", otherEntry, "broker"])).toBe(false);
    // 4. Squire entry running a different subcommand (not `broker`)
    expect(isSquireBrokerProcess(["node", squireEntry, "server"])).toBe(false);
    expect(isSquireBrokerProcess(["node", squireEntry, "connect", "broker"])).toBe(false);
    // 5. Inline Node eval / print / check (split, =, and combined short forms) / shell / Python carrying `broker`
    expect(isSquireBrokerProcess(["node", "-e", "setInterval(()=>{},1000)", "broker"])).toBe(false);
    expect(
      isSquireBrokerProcess(["node", "--eval=setInterval(()=>{},1000)", squireEntry, "broker"]),
    ).toBe(false);
    expect(
      isSquireBrokerProcess(["node", "--print=1", squireEntry, "broker"]),
    ).toBe(false);
    expect(
      isSquireBrokerProcess(["node", "-e=setInterval(()=>{},1000)", squireEntry, "broker"]),
    ).toBe(false);
    expect(
      isSquireBrokerProcess(["node", "-pe", "1", squireEntry, "broker"]),
    ).toBe(false);
    expect(
      isSquireBrokerProcess(["node", "--check=true", squireEntry, "broker"]),
    ).toBe(false);
    expect(isSquireBrokerProcess("python3 /opt/mqtt/server.py broker")).toBe(false);
    expect(isSquireBrokerProcess("/bin/sh -c 'sleep 60' _ broker")).toBe(false);
  });

  it("extracts version from durable broker paths and package.json", async () => {
    const root = await mkdtemp(join("/tmp", "ts-ver-entry-"));
    roots.push(root);
    const entry = join(root, "dist", "bin.js");
    await mkdir(join(root, "dist"), { recursive: true });
    await writeFile(join(root, "package.json"), JSON.stringify({ version: "1.4.1-rc.2" }));
    await writeFile(entry, "");
    expect(versionFromBrokerEntry(entry)).toBe("1.4.1-rc.2");
    expect(versionFromBrokerCommand(`node ${entry} broker`)).toBe("1.4.1-rc.2");
    expect(
      versionFromBrokerEntry(
        "/home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js",
      ),
    ).toBe("1.2.8");
  });

  it("decides supersede for newer, refuse for older or duplicate, and service promotion on same profile", async () => {
    const root = await mkdtemp(join("/tmp", "ts-election-"));
    roots.push(root);
    const p1 = join(root, "p1");
    const p2 = join(root, "p2");
    await mkdir(p1, { recursive: true });
    await mkdir(p2, { recursive: true });

    expect(
      decideBrokerElection(
        { version: "1.4.1-rc.1", profileDir: p2, managedByService: false },
        { version: "1.2.8", pid: 100, profileDir: p1, managedByService: true },
      ).action,
    ).toBe("supersede");

    expect(
      decideBrokerElection(
        { version: "1.2.8", profileDir: p1, managedByService: true },
        { version: "1.4.1-rc.1", pid: 100, profileDir: p1, managedByService: true },
      ).action,
    ).toBe("refuse");

    expect(
      decideBrokerElection(
        { version: "1.4.1-rc.1", profileDir: p2, managedByService: true },
        { version: "1.4.1-rc.1", pid: 100, profileDir: p1, managedByService: true },
      ).action,
    ).toBe("refuse");

    expect(
      decideBrokerElection(
        { version: "1.4.1-rc.1", profileDir: p1, managedByService: true },
        { version: "1.4.1-rc.1", pid: 100, profileDir: p1, managedByService: false },
      ).action,
    ).toBe("supersede");
  });

  it("serializes concurrent installer locks without interleaving", async () => {
    const root = await mkdtemp(join("/tmp", "ts-install-lock-"));
    roots.push(root);
    const events: string[] = [];
    const first = await acquireBrokerInstallLock({ singletonDir: root });
    events.push("first-acquired");
    const secondPromise = acquireBrokerInstallLock({ singletonDir: root }).then((lock) => {
      events.push("second-acquired");
      return lock;
    });
    await new Promise((r) => setTimeout(r, 120));
    expect(events).toEqual(["first-acquired"]);
    events.push("first-releasing");
    first.release();
    const second = await secondPromise;
    expect(events).toEqual(["first-acquired", "first-releasing", "second-acquired"]);
    second.release();
  });
});

describe("broker singleton cross-process enforcement", () => {
  it("never signals unrelated processes with inherited Squire env, Squire data args, or --squire-broker", async () => {
    const root = await mkdtemp(join("/tmp", "ts-unrelated-broker-"));
    roots.push(root);
    const unrelatedDir = join(root, "unrelated-app");
    const unrelatedScript = join(unrelatedDir, "dist", "bin.js");
    const consumerScript = join(root, "consumer.js");
    await mkdir(join(unrelatedDir, "dist"), { recursive: true });
    await writeFile(
      join(unrelatedDir, "package.json"),
      JSON.stringify({ name: "unrelated-queue-app", version: "0.1.0" }),
    );
    const keepAlive = 'process.stdout.write("ALIVE\\n"); setInterval(() => {}, 1000);\n';
    await writeFile(unrelatedScript, keepAlive);
    await writeFile(consumerScript, keepAlive);

    // 1. Unrelated Node entry with inherited TRUSTY_SQUIRE_BROKER_SOCKET + TRUSTY_SQUIRE_BROKER_UNIT=1
    const withInheritedEnv = spawn(process.execPath, [unrelatedScript, "broker"], {
      env: {
        ...process.env,
        TRUSTY_SQUIRE_BROKER_SOCKET: join(root, "inherited.sock"),
        TRUSTY_SQUIRE_BROKER_UNIT: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // 2. Unrelated Node entry given a Squire broker path as a data argument
    const withDataArg = spawn(
      process.execPath,
      [
        consumerScript,
        "/home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js",
        "broker",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    // 3. Unrelated script process carrying `--squire-broker`
    const withFlag = spawn(process.execPath, [consumerScript, "--squire-broker"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    // 4. Real Node process using `--eval=...` with the Squire entry path + `broker` as data args
    const withInlineEval = spawn(
      process.execPath,
      [`--eval=${keepAlive.trim()}`, BIN_PATH, "broker"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(withInheritedEnv, withDataArg, withFlag, withInlineEval);
    const outs = ["", "", "", ""];
    [withInheritedEnv, withDataArg, withFlag, withInlineEval].forEach((proc, idx) => {
      proc.stdout.on("data", (d: Buffer) => {
        outs[idx] += d.toString("utf8");
      });
    });
    await vi.waitFor(() => {
      expect(outs[0]).toContain("ALIVE");
      expect(outs[1]).toContain("ALIVE");
      expect(outs[2]).toContain("ALIVE");
      expect(outs[3]).toContain("ALIVE");
    });

    const detected = findLegacyBrokerProcesses().map((p) => p.pid);
    expect(detected).not.toContain(withInheritedEnv.pid);
    expect(detected).not.toContain(withDataArg.pid);
    expect(detected).not.toContain(withFlag.pid);
    expect(detected).not.toContain(withInlineEval.pid);

    const singletonDir = join(root, "singleton");
    const profileDir = join(root, "profile");
    await mkdir(profileDir, { recursive: true });
    const lease = await acquireBrokerSingleton(
      {
        version: "1.4.1-rc.1",
        profileDir,
        socket: join(root, "broker.sock"),
        mcpSocket: join(root, "mcp.sock"),
        entry: BIN_PATH,
        managedByService: false,
      },
      { singletonDir, checkLegacyBrokers: true },
    );
    try {
      expect(lease.supersededPids).not.toContain(withInheritedEnv.pid);
      expect(lease.supersededPids).not.toContain(withDataArg.pid);
      expect(lease.supersededPids).not.toContain(withFlag.pid);
      expect(lease.supersededPids).not.toContain(withInlineEval.pid);
      expect(withInheritedEnv.exitCode).toBeNull();
      expect(withDataArg.exitCode).toBeNull();
      expect(withFlag.exitCode).toBeNull();
      expect(withInlineEval.exitCode).toBeNull();
    } finally {
      lease.release();
    }
  }, 15_000);

  it("supersedes an older broker when a newer broker starts, even from another config dir", async () => {
    const root = await mkdtemp(join("/tmp", "ts-singleton-handover-"));
    roots.push(root);
    const singletonDir = join(root, "singleton");
    const pOld = join(root, "old-home", ".trusty-squire", "chrome-profile");
    const pNew = join(root, "new-home", ".trusty-squire", "chrome-profile");
    await mkdir(pOld, { recursive: true, mode: 0o700 });
    await mkdir(pNew, { recursive: true, mode: 0o700 });

    const stageStub = async (version: string) => {
      const pkgDir = join(root, `pkg-${version}`);
      const script = join(pkgDir, "dist", "bin.js");
      await mkdir(join(pkgDir, "dist"), { recursive: true });
      await writeFile(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: "@trusty-squire/mcp", version, type: "module" }),
      );
      await writeFile(script, VERSIONED_BROKER_SCRIPT);
      return script;
    };

    const oldScript = await stageStub("1.2.8");
    const newScript = await stageStub("1.4.1-rc.1");

    const startStub = (script: string, version: string, profileDir: string) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, "broker"], {
        env: {
          ...process.env,
          TEST_SINGLETON_DIR: singletonDir,
          TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
          TEST_BROKER_VERSION: version,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
      );
      return { child, stdout: () => stdout, stderr: () => stderr, exited };
    };

    const oldBroker = startStub(oldScript, "1.2.8", pOld);
    await vi.waitFor(() => expect(oldBroker.stdout()).toContain("READY:"), { timeout: 10_000 });
    expect(readBrokerSingletonOwner(singletonDir)?.version).toBe("1.2.8");
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(oldBroker.child.pid);

    const newBroker = startStub(newScript, "1.4.1-rc.1", pNew);
    await vi.waitFor(() => expect(newBroker.stdout()).toContain("READY:"), { timeout: 10_000 });
    const oldExit = await oldBroker.exited;
    expect(oldExit.code).toBe(0);
    expect(readBrokerSingletonOwner(singletonDir)?.version).toBe("1.4.1-rc.1");
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    const olderCompetitor = startStub(oldScript, "1.2.8", pOld);
    const olderExit = await olderCompetitor.exited;
    expect(olderExit.code).toBe(1);
    expect(olderCompetitor.stderr()).toMatch(/newer Trusty Squire broker.*1\.4\.1-rc\.1/i);
    expect(newBroker.child.exitCode).toBeNull();
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    newBroker.child.kill("SIGTERM");
    await newBroker.exited;
  }, 25_000);

  it.skipIf(!bwrapAvailable())(
    "cross-namespace bwrap: refuses startup when shared lock is inaccessible and enforces one broker across private /tmp sandboxes",
    async () => {
      const root = await mkdtemp(join("/tmp", "ts-bwrap-singleton-"));
      roots.push(root);
      const sharedSquire = join(root, "shared-squire");
      const h1 = join(root, "h1");
      const h2 = join(root, "h2");
      const p1 = join(h1, ".trusty-squire", "chrome-profile");
      const p2 = join(h2, ".trusty-squire", "chrome-profile");
      await mkdir(sharedSquire, { recursive: true, mode: 0o700 });
      await mkdir(p1, { recursive: true, mode: 0o700 });
      await mkdir(p2, { recursive: true, mode: 0o700 });
      const sock1 = join(h1, ".trusty-squire", "broker.sock");
      const sock2 = join(h2, ".trusty-squire", "broker.sock");

      // Part A: Private /tmp + hidden /run/user + read-only passwd home -> MUST fail closed.
      const roSquire = join(root, "ro-squire");
      await mkdir(roSquire, { recursive: true, mode: 0o700 });
      const failClosed = spawn(
        "bwrap",
        [
          "--die-with-parent",
          "--ro-bind",
          "/",
          "/",
          "--dev",
          "/dev",
          "--proc",
          "/proc",
          "--tmpfs",
          "/tmp",
          "--tmpfs",
          "/run/user",
          "--bind",
          h1,
          h1,
          "--ro-bind",
          roSquire,
          join(PW_HOME, ".trusty-squire"),
          process.execPath,
          "--import",
          "tsx",
          BIN_PATH,
          "broker",
        ],
        {
          env: {
            ...process.env,
            HOME: h1,
            XDG_CONFIG_HOME: join(h1, ".config"),
            TRUSTY_SQUIRE_PROFILE_DIR: p1,
            TRUSTY_SQUIRE_BROKER_SOCKET: sock1,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(failClosed);
      let failClosedStderr = "";
      failClosed.stderr.on("data", (d: Buffer) => {
        failClosedStderr += d.toString("utf8");
      });
      const failClosedCode = await new Promise<number | null>((resolve) =>
        failClosed.once("exit", resolve),
      );
      expect(failClosedCode).toBe(1);
      expect(failClosedStderr).toMatch(/Cannot access the shared per-user broker singleton/i);
      expect(await liveUnixSocket(sock1)).toBe(false);

      // Part B: Two bwrap sandboxes with separate private /tmp mounts and hidden /run/user
      // sharing the per-user lock dir -> only the first broker starts; the second refuses.
      const spawnInSandbox = (homeDir: string, profileDir: string, socketPath: string) => {
        const proc = spawn(
          "bwrap",
          [
            "--die-with-parent",
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            "--tmpfs",
            "/tmp",
            "--tmpfs",
            "/run/user",
            "--bind",
            homeDir,
            homeDir,
            "--bind",
            sharedSquire,
            join(PW_HOME, ".trusty-squire"),
            process.execPath,
            "--import",
            "tsx",
            BIN_PATH,
            "broker",
          ],
          {
            env: {
              ...process.env,
              HOME: homeDir,
              XDG_CONFIG_HOME: join(homeDir, ".config"),
              TRUSTY_SQUIRE_PROFILE_DIR: profileDir,
              TRUSTY_SQUIRE_BROKER_SOCKET: socketPath,
              TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: join(homeDir, "ignored-override"),
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        children.push(proc);
        return proc;
      };

      const sb1 = spawnInSandbox(h1, p1, sock1);
      await vi.waitFor(async () => expect(await liveUnixSocket(sock1)).toBe(true), {
        timeout: 15_000,
      });

      const sb2 = spawnInSandbox(h2, p2, sock2);
      let sb2Stderr = "";
      sb2.stderr.on("data", (d: Buffer) => {
        sb2Stderr += d.toString("utf8");
      });
      const sb2Code = await new Promise<number | null>((resolve) => sb2.once("exit", resolve));
      expect(sb2Code).toBe(1);
      expect(sb2Stderr).toMatch(/already running; refusing to start a second broker/i);
      expect(sb1.exitCode).toBeNull();
      expect(await liveUnixSocket(sock1)).toBe(true);
      expect(await liveUnixSocket(sock2)).toBe(false);

      const sb1Owner = readBrokerSingletonOwner(join(sharedSquire, "broker-singleton"));
      expect(sb1Owner).not.toBeNull();
      const sb1Exited = new Promise<number | null>((resolve) => sb1.once("exit", resolve));
      if (sb1Owner) {
        try {
          process.kill(sb1Owner.pid, "SIGTERM");
        } catch {
          sb1.kill("SIGTERM");
        }
      } else {
        sb1.kill("SIGTERM");
      }
      await sb1Exited;
      await vi.waitFor(async () => expect(await liveUnixSocket(sock1)).toBe(false), {
        timeout: 5_000,
      });
      if (sb1Owner) {
        await vi.waitFor(
          () => {
            let alive = true;
            try {
              process.kill(sb1Owner.pid, 0);
            } catch {
              alive = false;
            }
            expect(alive).toBe(false);
          },
          { timeout: 5_000 },
        );
      }
    },
    35_000,
  );

  it.skipIf(!defaultSingletonWritable())(
    "refuses a second real broker daemon even with different HOME, config dir, and singleton env vars",
    async () => {
      const root = await mkdtemp(join("/tmp", "ts-singleton-daemon-"));
      roots.push(root);
      const home1 = join(root, "h1");
      const home2 = join(root, "h2");
      const p1 = join(home1, ".trusty-squire", "chrome-profile");
      const p2 = join(home2, ".trusty-squire", "chrome-profile");
      await mkdir(p1, { recursive: true, mode: 0o700 });
      await mkdir(p2, { recursive: true, mode: 0o700 });
      const sock1 = join(home1, ".trusty-squire", "broker.sock");
      const sock2 = join(home2, ".trusty-squire", "broker.sock");

      const b1 = spawn(process.execPath, ["--import", "tsx", BIN_PATH, "broker"], {
        env: {
          ...process.env,
          HOME: home1,
          XDG_CONFIG_HOME: join(home1, ".config"),
          TRUSTY_SQUIRE_PROFILE_DIR: p1,
          TRUSTY_SQUIRE_BROKER_SOCKET: sock1,
          TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: join(root, "ignored-1"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(b1);
      await vi.waitFor(async () => expect(await liveUnixSocket(sock1)).toBe(true), {
        timeout: 15_000,
      });

      const b2 = spawn(process.execPath, ["--import", "tsx", BIN_PATH, "broker"], {
        env: {
          ...process.env,
          HOME: home2,
          XDG_CONFIG_HOME: join(home2, ".config"),
          TRUSTY_SQUIRE_PROFILE_DIR: p2,
          TRUSTY_SQUIRE_BROKER_SOCKET: sock2,
          TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: join(root, "ignored-2"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      children.push(b2);
      let b2Stderr = "";
      b2.stderr.on("data", (chunk: Buffer) => {
        b2Stderr += chunk.toString("utf8");
      });
      const b2Code = await new Promise<number | null>((resolve) => b2.once("exit", resolve));
      expect(b2Code).toBe(1);
      expect(b2Stderr).toMatch(/already running; refusing to start a second broker/i);
      expect(b1.exitCode).toBeNull();
      expect(await liveUnixSocket(sock1)).toBe(true);
      expect(await liveUnixSocket(sock2)).toBe(false);

      const b1Exited = new Promise<number | null>((resolve) => b1.once("exit", resolve));
      b1.kill("SIGTERM");
      expect(await b1Exited).toBe(0);
    },
    30_000,
  );
});
