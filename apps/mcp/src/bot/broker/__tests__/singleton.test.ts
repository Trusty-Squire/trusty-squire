import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveUnixSocket } from "../discovery.js";
import {
  compareBrokerVersions,
  decideBrokerElection,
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
const managedByService = process.env.TRUSTY_SQUIRE_BROKER_UNIT === "1";
const lease = await acquireBrokerSingleton({
  version,
  profileDir,
  socket: profileDir + "/broker.sock",
  mcpSocket: profileDir + "/mcp.sock",
  entry: "/test/" + version + "/dist/bin.js",
  managedByService,
});
const stop = () => {
  lease.release();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
process.stdout.write("READY:" + process.pid + ":" + version + "\\n");
setInterval(() => {}, 1000);
`;

describe("broker singleton version comparison and election", () => {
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
});

describe("broker singleton cross-process enforcement", () => {
  it("supersedes an older broker when a newer broker starts, even from another config dir", async () => {
    const root = await mkdtemp(join("/tmp", "ts-singleton-handover-"));
    roots.push(root);
    const singletonDir = join(root, "singleton");
    const pOld = join(root, "old-home", ".trusty-squire", "chrome-profile");
    const pNew = join(root, "new-home", ".trusty-squire", "chrome-profile");
    await mkdir(pOld, { recursive: true, mode: 0o700 });
    await mkdir(pNew, { recursive: true, mode: 0o700 });
    const script = join(root, "broker-stub.mjs");
    await writeFile(script, VERSIONED_BROKER_SCRIPT);

    const startStub = (version: string, profileDir: string) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, "broker"], {
        env: {
          ...process.env,
          TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: singletonDir,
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

    const oldBroker = startStub("1.2.8", pOld);
    await vi.waitFor(() => expect(oldBroker.stdout()).toContain("READY:"), { timeout: 10_000 });
    expect(readBrokerSingletonOwner(singletonDir)?.version).toBe("1.2.8");
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(oldBroker.child.pid);

    // Start a newer broker (1.4.1-rc.1) from a different config dir: it must supersede 1.2.8.
    const newBroker = startStub("1.4.1-rc.1", pNew);
    await vi.waitFor(() => expect(newBroker.stdout()).toContain("READY:"), { timeout: 10_000 });
    const oldExit = await oldBroker.exited;
    expect(oldExit.code).toBe(0);
    expect(readBrokerSingletonOwner(singletonDir)?.version).toBe("1.4.1-rc.1");
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    // Starting an older broker (1.2.8) while 1.4.1-rc.1 is running must be refused.
    const olderCompetitor = startStub("1.2.8", pOld);
    const olderExit = await olderCompetitor.exited;
    expect(olderExit.code).toBe(1);
    expect(olderCompetitor.stderr()).toMatch(/newer Trusty Squire broker.*1\.4\.1-rc\.1/i);
    expect(newBroker.child.exitCode).toBeNull();
    expect(readBrokerSingletonOwner(singletonDir)?.pid).toBe(newBroker.child.pid);

    newBroker.child.kill("SIGTERM");
    await newBroker.exited;
  }, 25_000);

  it("refuses a second real broker daemon even with a separate HOME and config dir", async () => {
    const root = await mkdtemp(join("/tmp", "ts-singleton-daemon-"));
    roots.push(root);
    const singletonDir = join(root, "singleton");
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
        TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: singletonDir,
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
        TRUSTY_SQUIRE_BROKER_SINGLETON_DIR: singletonDir,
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
