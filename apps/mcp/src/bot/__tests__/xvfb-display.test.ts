import { EventEmitter } from "node:events";
import { createConnection, createServer } from "node:net";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertXvfbDisplayLive,
  cloudflaredInstallHint,
  createXvfbDisplayRig,
  describeLoopbackPortHolder,
  fallbackCloudflaredArgs,
  findFreeLoopbackPort,
  loopbackPortAvailable,
  namedTunnelConfig,
  printRemoteSignInBanner,
  resolveHostBinary,
  startXvfbDisplay,
  teardownXvfbDisplay,
  xvfbDisplayEnvironment,
  xvfbInstallHint,
  type XvfbDisplayRig,
} from "../xvfb-display.js";

function fakeProcess(name: string, ignoreSigterm = false): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: { destroy: vi.fn() },
    stderr: { destroy: vi.fn() },
    unref: vi.fn(),
    spawnfile: name,
    spawnargs: [name],
    kill: vi.fn(),
  });
  child.kill.mockImplementation((signal: NodeJS.Signals = "SIGTERM") => {
    if (ignoreSigterm && signal === "SIGTERM") return true;
    child.exitCode = 0;
    child.signalCode = signal;
    queueMicrotask(() => child.emit("exit", null, signal));
    return true;
  });
  return child as unknown as ChildProcess;
}

function fakeExecutable(body: string): { path: string; remove(): void } {
  const dir = mkdtempSync(join(tmpdir(), "ts-xvfb-display-test-"));
  const path = join(dir, "fake-binary");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return { path, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

function emptyRig(xvfbBinary: string): XvfbDisplayRig {
  return {
    width: 1280,
    height: 1024,
    procs: [],
    xvfbBinary,
  };
}

function decodeXauthority(path: string): {
  family: number;
  address: Buffer;
  display: Buffer;
  protocol: Buffer;
  credential: Buffer;
} {
  const contents = readFileSync(path);
  let offset = 0;
  const family = contents.readUInt16BE(offset);
  offset += 2;
  const field = (): Buffer => {
    const length = contents.readUInt16BE(offset);
    offset += 2;
    const value = contents.subarray(offset, offset + length);
    offset += length;
    return value;
  };
  return {
    family,
    address: field(),
    display: field(),
    protocol: field(),
    credential: field(),
  };
}

describe("internal Xvfb display lifecycle (zero noVNC/x11vnc/websockify)", () => {
  it("tears down every Xvfb helper process exactly once", async () => {
    const xvfb = fakeProcess("Xvfb");
    const rig: XvfbDisplayRig = {
      display: ":99",
      width: 1280,
      height: 1024,
      procs: [xvfb],
      xvfbBinary: "/usr/bin/Xvfb",
    };

    await teardownXvfbDisplay(rig, 1);
    await teardownXvfbDisplay(rig, 1);

    expect(xvfb.kill).toHaveBeenCalledOnce();
    expect(xvfb.kill).toHaveBeenCalledWith("SIGTERM");
    expect(xvfb.stdout?.destroy).toHaveBeenCalledOnce();
    expect(xvfb.stderr?.destroy).toHaveBeenCalledOnce();
    expect(xvfb.unref).toHaveBeenCalledOnce();
  });

  it("escalates to SIGKILL when Xvfb ignores SIGTERM", async () => {
    const xvfb = fakeProcess("Xvfb", true);
    const rig: XvfbDisplayRig = {
      display: ":99",
      width: 1280,
      height: 1024,
      procs: [xvfb],
      xvfbBinary: "/usr/bin/Xvfb",
    };

    await teardownXvfbDisplay(rig, 1);

    expect(xvfb.kill).toHaveBeenNthCalledWith(1, "SIGTERM");
    expect(xvfb.kill).toHaveBeenNthCalledWith(2, "SIGKILL");
  });

  it("allocates a private Xauthority inside the profile directory with -nolisten tcp and zero VNC files or ports", async () => {
    const executable = fakeExecutable(`
const fs = require("node:fs");
if (process.argv.includes("-ac")) process.exit(20);
const nlFlag = process.argv.indexOf("-nolisten");
if (nlFlag < 0 || process.argv[nlFlag + 1] !== "tcp") process.exit(24);
const authFlag = process.argv.indexOf("-auth");
if (authFlag < 0 || !fs.existsSync(process.argv[authFlag + 1])) process.exit(22);
const flag = process.argv.indexOf("-displayfd");
if (flag < 0) process.exit(21);
fs.writeSync(Number(process.argv[flag + 1]), "117\\n");
setInterval(() => undefined, 1000);
`);
    const rig = emptyRig(executable.path);
    const profileDir = dirname(executable.path);
    try {
      await expect(startXvfbDisplay(rig, profileDir)).resolves.toBe(":117");
      expect(rig.display).toBe(":117");
      expect(rig.procs).toHaveLength(1);
      expect(rig.privateDir).toBeDefined();
      expect(rig.authFile).toBeDefined();
      expect(dirname(dirname(rig.authFile!))).toBe(profileDir);
      expect(statSync(rig.privateDir!).mode & 0o777).toBe(0o700);
      expect(statSync(rig.authFile!).mode & 0o777).toBe(0o600);
      expect("passFile" in rig).toBe(false);
      expect("vncPassword" in rig).toBe(false);
      expect("webDir" in rig).toBe(false);

      const parentEnv: NodeJS.ProcessEnv = { PATH: "/bin" };
      expect(parentEnv.DISPLAY).toBeUndefined();
      expect(xvfbDisplayEnvironment(rig, parentEnv)).toMatchObject({
        DISPLAY: ":117",
        XAUTHORITY: rig.authFile,
      });

      const authority = decodeXauthority(rig.authFile!);
      expect(authority.family).toBe(0xffff);
      expect(authority.address).toHaveLength(0);
      expect(authority.display).toHaveLength(0);
      expect(authority.protocol.toString("ascii")).toBe("MIT-MAGIC-COOKIE-1");
      expect(authority.credential).toHaveLength(16);

      const privateDir = rig.privateDir!;
      const authFile = rig.authFile!;
      await teardownXvfbDisplay(rig, 10);
      expect(existsSync(privateDir)).toBe(false);
      expect(existsSync(authFile)).toBe(false);
    } finally {
      await teardownXvfbDisplay(rig, 10);
      executable.remove();
    }
  });

  it("rejects with captured stderr and cleans up auth files when Xvfb exits early", async () => {
    const executable = fakeExecutable(`
process.stderr.write("Fatal server error: cannot establish any listening sockets\\n");
process.exit(23);
`);
    const rig = emptyRig(executable.path);
    try {
      await expect(startXvfbDisplay(rig, dirname(executable.path))).rejects.toThrow(
        /Xvfb exited before becoming ready \(code 23\)[\s\S]*Fatal server error/,
      );
      expect(rig.privateDir).toBeUndefined();
      expect(rig.authFile).toBeUndefined();
    } finally {
      executable.remove();
    }
  });

  it("reports helper failure after initial readiness", () => {
    const xvfb = fakeProcess("Xvfb");
    Object.assign(xvfb, { exitCode: 17 });
    const rig: XvfbDisplayRig = {
      display: ":99",
      width: 1280,
      height: 1024,
      procs: [xvfb],
      xvfbBinary: "/usr/bin/Xvfb",
    };
    expect(() => assertXvfbDisplayLive(rig)).toThrow("display helper Xvfb exited (code 17)");
  });

  it("creates an XvfbDisplayRig with only the Xvfb binary when available and starts real Xvfb with no TCP listener", async () => {
    const bin = resolveHostBinary("Xvfb");
    if (bin === null) return;
    const rig = createXvfbDisplayRig({ width: 1024, height: 768 });
    expect(rig).toEqual({
      width: 1024,
      height: 768,
      procs: [],
      xvfbBinary: bin,
    });

    const profileDir = mkdtempSync(join(tmpdir(), "ts-xvfb-nolisten-"));
    try {
      const display = await startXvfbDisplay(rig, profileDir);
      const displayNum = Number(display.replace(/^:/, ""));
      expect(Number.isInteger(displayNum)).toBe(true);
      expect(rig.procs[0]?.spawnargs).toContain("-nolisten");
      const nlIdx = rig.procs[0]?.spawnargs.indexOf("-nolisten") ?? -1;
      expect(rig.procs[0]?.spawnargs[nlIdx + 1]).toBe("tcp");

      // X11 TCP port for :N would be 6000 + N; verify TCP connection is refused.
      const tcpPort = 6000 + displayNum;
      const tcpError = await new Promise<string | null>((resolve) => {
        const sock = createConnection({ host: "127.0.0.1", port: tcpPort });
        sock.once("connect", () => {
          sock.destroy();
          resolve(null);
        });
        sock.once("error", (err: NodeJS.ErrnoException) => {
          resolve(err.code ?? err.message);
        });
      });
      expect(tcpError).toBe("ECONNREFUSED");
    } finally {
      await teardownXvfbDisplay(rig, 1_000);
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("provides Xvfb-only and cloudflared install hints without x11vnc/websockify/novnc", () => {
    const xvfbHint = xvfbInstallHint();
    expect(xvfbHint).toContain("sudo apt-get install -y xvfb");
    expect(xvfbHint).not.toMatch(/x11vnc|websockify|novnc/i);
    expect(cloudflaredInstallHint()).toContain(
      "github.com/cloudflare/cloudflared/releases/latest/download",
    );
  });

  it("uses HTTP/2 for the ephemeral Cloudflare tunnel", () => {
    expect(fallbackCloudflaredArgs(4567)).toEqual([
      "tunnel",
      "--protocol",
      "http2",
      "--url",
      "http://127.0.0.1:4567",
    ]);
  });

  it("parses and validates named tunnel configuration", () => {
    expect(namedTunnelConfig({})).toBeNull();
    expect(
      namedTunnelConfig({
        TS_LOGIN_PUBLIC_HOSTNAME: "share.example.test",
        TS_LOGIN_LOCAL_PORT: "47823",
      }),
    ).toEqual({ hostname: "share.example.test", port: 47823 });
    expect(() =>
      namedTunnelConfig({
        TS_LOGIN_PUBLIC_HOSTNAME: "share.example.test",
        TS_LOGIN_LOCAL_PORT: "not-a-port",
      }),
    ).toThrow(/TS_LOGIN_LOCAL_PORT/);
  });

  it("detects free vs busy loopback ports and names the port holder", async () => {
    const free = await findFreeLoopbackPort();
    expect(await loopbackPortAvailable(free)).toBe(true);
    const squatter = createServer();
    await new Promise<void>((resolve) => squatter.listen(free, "127.0.0.1", resolve));
    try {
      expect(await loopbackPortAvailable(free)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }

    const ss = [
      "State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process",
      'LISTEN 0      4096       127.0.0.1:47823        0.0.0.0:*     users:(("docker-proxy",pid=1234,fd=4))',
    ].join("\n");
    expect(describeLoopbackPortHolder(47823, () => ss)).toBe('"docker-proxy",pid=1234,fd=4');
    expect(describeLoopbackPortHolder(47000, () => ss)).toBeNull();
  });

  it("prints a flush-left unboxed blank-line-padded URL with zero borders, leading spaces, or OSC-8 escapes", () => {
    const origCols = process.stdout.columns;
    const origIsTTY = process.stderr.isTTY;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });
      for (const cols of [48, 80]) {
        spy.mockClear();
        Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true });
        const shortUrl = "https://trustysquire.ai/c/aB3dE5fG7h";
        printRemoteSignInBanner(shortUrl);
        const rendered = spy.mock.calls.flat().join("\n");
        expect(rendered).toBe(`Open to sign in (single-use):\n\n${shortUrl}\n`);
        expect(rendered.startsWith("\n")).toBe(false);
        expect(rendered).not.toMatch(/[┌┐└┘│─]/);
        expect(rendered).not.toContain("\x1b]8;;");
        expect(rendered.split("\n")).toContain(shortUrl);
        expect(rendered).not.toMatch(/VNC/i);
      }

      spy.mockClear();
      const longUrl =
        "https://bundle-utah-libraries-porcelain.trycloudflare.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/";
      printRemoteSignInBanner(longUrl);
      const longRendered = spy.mock.calls.flat().join("\n");
      expect(longRendered.split("\n")).toContain(longUrl);
      expect(longRendered).not.toMatch(/[┌┐└┘│─]/);
    } finally {
      Object.defineProperty(process.stdout, "columns", { value: origCols, configurable: true });
      Object.defineProperty(process.stderr, "isTTY", { value: origIsTTY, configurable: true });
      spy.mockRestore();
    }
  });
});
