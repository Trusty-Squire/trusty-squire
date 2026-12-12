import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveUnixSocket } from "../discovery.js";
import {
  acquireBrokerInstallLock,
  acquireBrokerSingleton,
  compareBrokerVersions,
  decideBrokerElection,
  findLegacyBrokerProcesses,
  isSquireBrokerProcess,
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

  it("positively identifies Squire brokers and rejects unrelated commands with a broker argument", async () => {
    const root = await mkdtemp(join("/tmp", "ts-ident-"));
    roots.push(root);
    const squireEntry = join(root, "squire", "dist", "bin.js");
    const otherEntry = join(root, "other", "dist", "bin.js");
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

    expect(isSquireBrokerProcess(`node ${squireEntry} broker`)).toBe(true);
    expect(
      isSquireBrokerProcess(
        "node /home/u/.trusty-squire/broker/1.2.8/node_modules/@trusty-squire/mcp/dist/bin.js broker",
      ),
    ).toBe(true);
    expect(isSquireBrokerProcess("/usr/bin/beeline --squire-broker")).toBe(true);

    // Unrelated processes carrying `broker` MUST NOT match.
    expect(isSquireBrokerProcess(`node ${otherEntry} broker`)).toBe(false);
    expect(isSquireBrokerProcess("python3 /opt/mqtt/server.py broker")).toBe(false);
    expect(isSquireBrokerProcess("node -e 'setInterval(()=>{},1000)' broker")).toBe(false);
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
  it("never signals an unrelated process whose arguments include broker during legacy handover", async () => {
    const root = await mkdtemp(join("/tmp", "ts-unrelated-broker-"));
    roots.push(root);
    const unrelatedDir = join(root, "unrelated-app");
    const unrelatedScript = join(unrelatedDir, "dist", "bin.js");
    await mkdir(join(unrelatedDir, "dist"), { recursive: true });
    await writeFile(
      join(unrelatedDir, "package.json"),
      JSON.stringify({ name: "unrelated-queue-app", version: "0.1.0" }),
    );
    await writeFile(
      unrelatedScript,
      'process.stdout.write("ALIVE\\n"); setInterval(() => {}, 1000);\n',
    );
    const unrelated1 = spawn(process.execPath, [unrelatedScript, "broker"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const unrelated2 = spawn(
      process.execPath,
      ["-e", 'process.stdout.write("ALIVE\\n"); setInterval(() => {}, 1000);', "broker"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    children.push(unrelated1, unrelated2);
    let out1 = "";
    let out2 = "";
    unrelated1.stdout.on("data", (d: Buffer) => {
      out1 += d.toString("utf8");
    });
    unrelated2.stdout.on("data", (d: Buffer) => {
      out2 += d.toString("utf8");
    });
    await vi.waitFor(() => {
      expect(out1).toContain("ALIVE");
      expect(out2).toContain("ALIVE");
    });

    const detected = findLegacyBrokerProcesses().map((p) => p.pid);
    expect(detected).not.toContain(unrelated1.pid);
    expect(detected).not.toContain(unrelated2.pid);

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
      expect(lease.supersededPids).not.toContain(unrelated1.pid);
      expect(lease.supersededPids).not.toContain(unrelated2.pid);
      expect(unrelated1.exitCode).toBeNull();
      expect(unrelated2.exitCode).toBeNull();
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

    // Start a newer broker (1.4.1-rc.1) from a different config dir: it must supersede 1.2.8.
    const newBroker = startStub(newScript, "1.4.1-rc.1", pNew);
    await vi.waitFor(() => expect(newBroker.stdout()).toContain("READY:"), { timeout: 10_000 });
    const oldExit = await oldBroker.exited;
    expect(oldExit.code).toBe(0);
    expect(readBrokerSingletonOwner(singletonDir)?.version).toBe("1.4.1-rc.1");
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    // Starting an older broker (1.2.8) while 1.4.1-rc.1 is running must be refused.
    const olderCompetitor = startStub(oldScript, "1.2.8", pOld);
    const olderExit = await olderCompetitor.exited;
    expect(olderExit.code).toBe(1);
    expect(olderCompetitor.stderr()).toMatch(/newer Trusty Squire broker.*1\.4\.1-rc\.1/i);
    expect(newBroker.child.exitCode).toBeNull();
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    newBroker.child.kill("SIGTERM");
    await newBroker.exited;
  }, 25_000);

  it("refuses a second real broker daemon even with different HOME, config dir, and singleton env vars", async () => {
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
        // Production entry point MUST ignore this env var completely.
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
  }, 30_000);
});
