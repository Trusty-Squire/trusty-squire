// Internal Xvfb display lifecycle + shared tunnel/port helpers.
//
// Stock Chrome stays headed on headless Linux inside a private Xvfb display
// with zero network exposure (never exported over VNC/x11vnc/websockify).
// Remote human viewing runs exclusively over raw-CDP WebSocket live-share
// (`ShareGateway` / `live-share.ts`).

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { basename, delimiter, join, resolve } from "node:path";
import boxen from "boxen";
import chalk from "chalk";
import {
  ownerTrackedHelperState,
  releaseOwnerTrackedHelper,
  signalOwnerTrackedHelper,
  spawnOwnerTrackedHelper,
  waitForOwnerTrackedHelperExit,
} from "./owner-process-reaper.js";

const DEFAULT_XVFB_WIDTH = 1280;
const DEFAULT_XVFB_HEIGHT = 1024;

export interface XvfbDisplayRig {
  display?: string;
  width: number;
  height: number;
  procs: ChildProcess[];
  xvfbBinary: string;
  privateDir?: string;
  authFile?: string;
}

export interface NamedLoginTunnel {
  hostname: string;
  port: number;
}

function encodeXauthorityField(value: Buffer): Buffer {
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(value.length);
  return Buffer.concat([length, value]);
}

function createXvfbXauthority(privateDir: string): string {
  const familyWild = Buffer.allocUnsafe(2);
  familyWild.writeUInt16BE(0xffff);
  const authFile = join(privateDir, "xauthority");
  const contents = Buffer.concat([
    familyWild,
    encodeXauthorityField(Buffer.alloc(0)),
    encodeXauthorityField(Buffer.alloc(0)),
    encodeXauthorityField(Buffer.from("MIT-MAGIC-COOKIE-1", "ascii")),
    encodeXauthorityField(randomBytes(16)),
  ]);
  writeFileSync(authFile, contents, { flag: "wx", mode: 0o600 });
  chmodSync(authFile, 0o600);
  return authFile;
}

function createXvfbDisplayAuth(rig: XvfbDisplayRig, profileDir: string): void {
  // Keep Xauthority inside the profile directory because a resident broker can
  // outlive OS /tmp cleanup windows.
  const privateDir = mkdtempSync(join(profileDir, "tsq-xvfb-"));
  chmodSync(privateDir, 0o700);
  rig.privateDir = privateDir;
  try {
    rig.authFile = createXvfbXauthority(privateDir);
  } catch (error) {
    rmSync(privateDir, { recursive: true, force: true });
    delete rig.privateDir;
    delete rig.authFile;
    throw error;
  }
}

export function xvfbDisplayEnvironment(
  rig: XvfbDisplayRig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (rig.display === undefined) {
    throw new Error("Xvfb display is not ready");
  }
  if (rig.authFile === undefined) {
    const { XAUTHORITY: _unused, ...rest } = baseEnv;
    void _unused;
    return { ...rest, DISPLAY: rig.display };
  }
  return { ...baseEnv, DISPLAY: rig.display, XAUTHORITY: rig.authFile };
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("could not resolve a free port"));
        return;
      }
      server.close(() => resolvePort(address.port));
    });
  });
}

export function loopbackPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.once("error", () => resolveAvailable(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolveAvailable(true));
    });
  });
}

export function describeLoopbackPortHolder(
  port: number,
  runCommand: (command: string, args: string[]) => string | null = runListeningSocketQuery,
): string | null {
  const output = runCommand("ss", ["-ltnp"]);
  if (output === null) return null;
  const localAddress = new RegExp(`(?:^|\\s)\\S*:${port}(?=\\s|$)`);
  for (const line of output.split("\n")) {
    if (!localAddress.test(line)) continue;
    const users = line.match(/users:\(\((.*)\)\)\s*$/);
    return users?.[1] ?? line.trim();
  }
  return null;
}

function runListeningSocketQuery(command: string, args: string[]): string | null {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

// Drain helper stderr into a bounded tail so a helper death reports WHY
// instead of a bare exit code — and never wedges on a full pipe buffer.
const HELPER_STDERR_TAIL_BYTES = 2_000;
const helperStderrTails = new WeakMap<ChildProcess, { text: string }>();

function captureHelperStderr(child: ChildProcess): ChildProcess {
  const stderr = child.stderr;
  if (stderr === null || stderr === undefined) return child;
  const tail = { text: "" };
  helperStderrTails.set(child, tail);
  stderr.on("data", (chunk: Buffer) => {
    tail.text = (tail.text + chunk.toString()).slice(-HELPER_STDERR_TAIL_BYTES);
  });
  return child;
}

export function helperStderrTail(child: ChildProcess): string {
  return helperStderrTails.get(child)?.text.trim() ?? "";
}

function withHelperStderr(message: string, child: ChildProcess): string {
  const tail = helperStderrTail(child);
  return tail === "" ? message : `${message}\n${tail}`;
}

function helperExitError(child: ChildProcess, message: string): Promise<Error> {
  const stderr = child.stderr;
  if (stderr === null || stderr === undefined || stderr.readableEnded || stderr.destroyed) {
    return Promise.resolve(new Error(withHelperStderr(message, child)));
  }
  return new Promise((settle) => {
    const done = (): void => {
      clearTimeout(timer);
      stderr.removeListener("end", done);
      stderr.removeListener("close", done);
      settle(new Error(withHelperStderr(message, child)));
    };
    const timer = setTimeout(done, 250);
    stderr.once("end", done);
    stderr.once("close", done);
  });
}

const STANDARD_BIN_DIRS = [
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/local/sbin",
  "/usr/sbin",
  "/sbin",
] as const;

export function resolveHostBinary(
  binary: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dirs = [...(env.PATH ?? "").split(delimiter), ...STANDARD_BIN_DIRS];
  for (const dir of dirs) {
    if (dir.length === 0) continue;
    const candidate = resolve(dir, binary);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

function cloudflaredDebArch(): string {
  switch (process.arch) {
    case "arm64":
      return "arm64";
    case "arm":
      return "arm";
    case "ia32":
      return "386";
    default:
      return "amd64";
  }
}

export function xvfbInstallHint(): string {
  return "On Debian/Ubuntu: sudo apt-get install -y xvfb";
}

export function cloudflaredInstallHint(): string {
  return (
    "cloudflared is not in Debian/Ubuntu repos — install its package: " +
    `curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${cloudflaredDebArch()}.deb ` +
    "-o /tmp/cloudflared.deb && sudo dpkg -i /tmp/cloudflared.deb"
  );
}

// The person's own tunnel, named in the environment of the connect they ran.
// The share gateway runs in the broker daemon, so connect reads this and sends it along.
export function namedTunnelConfig(env: NodeJS.ProcessEnv = process.env): NamedLoginTunnel | null {
  const hostname = env.TS_LOGIN_PUBLIC_HOSTNAME?.trim();
  const rawPort = env.TS_LOGIN_LOCAL_PORT?.trim();
  if (hostname === undefined || hostname === "" || rawPort === undefined || rawPort === "") {
    return null;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`TS_LOGIN_LOCAL_PORT=${JSON.stringify(rawPort)} is not a valid port number`);
  }
  return { hostname, port };
}

function childExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function spawnBackground(command: string, args: string[], env?: NodeJS.ProcessEnv): ChildProcess {
  return captureHelperStderr(
    spawnOwnerTrackedHelper(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: env ?? process.env,
    }),
  );
}

function waitForTunnelUrl(cloudflared: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolveUrl, reject) => {
    let settled = false;
    let output = "";
    const finish = (error: Error | Promise<Error> | null, url?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cloudflared.removeListener("error", onError);
      cloudflared.removeListener("exit", onExit);
      cloudflared.stdout?.removeListener("data", scan);
      cloudflared.stderr?.removeListener("data", scan);
      if (error !== null) void Promise.resolve(error).then(reject);
      else resolveUrl(url!);
    };
    const onError = (error: Error): void =>
      finish(new Error(`cloudflared failed to spawn: ${error.message}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(
        helperExitError(
          cloudflared,
          `cloudflared exited before producing a URL (${code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`})`,
        ),
      );
    const scan = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match !== null) {
        finish(null, match[0]);
      }
      if (output.length > 65_536) output = output.slice(-4_096);
    };
    const timer = setTimeout(
      () => finish(new Error("cloudflared did not produce a URL in time")),
      timeoutMs,
    );
    cloudflared.once("error", onError);
    cloudflared.once("exit", onExit);
    if (childExited(cloudflared)) {
      onExit(cloudflared.exitCode, cloudflared.signalCode);
      return;
    }
    cloudflared.stdout?.on("data", scan);
    cloudflared.stderr?.on("data", scan);
  });
}

function waitForXvfbDisplay(xvfb: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((resolveDisplay, reject) => {
    const displayOutput = xvfb.stdio[3];
    if (
      displayOutput === undefined ||
      displayOutput === null ||
      typeof displayOutput.on !== "function"
    ) {
      reject(new Error("Xvfb display allocation pipe is unavailable"));
      return;
    }
    let settled = false;
    let output = "";
    const finish = (error: Error | Promise<Error> | null, display?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      xvfb.removeListener("error", onError);
      xvfb.removeListener("exit", onExit);
      displayOutput.removeListener("data", onData);
      if (error !== null) void Promise.resolve(error).then(reject);
      else resolveDisplay(display!);
    };
    const onError = (error: Error): void =>
      finish(new Error(`Xvfb failed to spawn: ${error.message}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void =>
      finish(
        helperExitError(
          xvfb,
          `Xvfb exited before becoming ready (${code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`})`,
        ),
      );
    const onData = (chunk: Buffer): void => {
      output += chunk.toString();
      const match = output.match(/^(\d+)\s/);
      if (match === null) return;
      const displayNumber = Number(match[1]);
      if (!Number.isInteger(displayNumber) || displayNumber < 0) {
        finish(new Error(`Xvfb returned an invalid display number: ${JSON.stringify(match[1])}`));
        return;
      }
      if (childExited(xvfb)) {
        onExit(xvfb.exitCode, xvfb.signalCode);
        return;
      }
      finish(null, `:${displayNumber}`);
    };
    const timer = setTimeout(
      () => finish(new Error("Xvfb did not allocate a display in time")),
      timeoutMs,
    );
    xvfb.once("error", onError);
    xvfb.once("exit", onExit);
    if (childExited(xvfb)) {
      onExit(xvfb.exitCode, xvfb.signalCode);
      return;
    }
    displayOutput.on("data", onData);
  });
}

export function fallbackCloudflaredArgs(localPort: number): string[] {
  return ["tunnel", "--protocol", "http2", "--url", `http://127.0.0.1:${localPort}`];
}

/** Start an on-demand Cloudflare quick tunnel in front of the loopback ShareGateway. */
export async function startQuickViewTunnel(
  localPort: number,
): Promise<{ url: string; close: () => Promise<void>; alive: () => boolean }> {
  const binary = resolveHostBinary("cloudflared");
  if (binary === null) {
    throw new Error(`live view needs cloudflared installed.\n${cloudflaredInstallHint()}`);
  }
  const child = spawnBackground(binary, fallbackCloudflaredArgs(localPort));
  try {
    const url = await waitForTunnelUrl(child, 30_000);
    return {
      url,
      close: async () => await terminateHelperProcesses([child], 1_000),
      alive: () => !childExited(child),
    };
  } catch (error) {
    await terminateHelperProcesses([child], 1_000);
    throw error;
  }
}

export function createXvfbDisplayRig({
  width = DEFAULT_XVFB_WIDTH,
  height = DEFAULT_XVFB_HEIGHT,
}: { width?: number; height?: number } = {}): XvfbDisplayRig {
  const xvfbBinary = resolveHostBinary("Xvfb");
  if (xvfbBinary === null) {
    throw new Error(`headed Chrome needs Xvfb installed.\n${xvfbInstallHint()}`);
  }
  return {
    width,
    height,
    procs: [],
    xvfbBinary,
  };
}

export async function startXvfbDisplay(rig: XvfbDisplayRig, profileDir: string): Promise<string> {
  try {
    createXvfbDisplayAuth(rig, profileDir);
    const authFile = rig.authFile!;
    const xvfb = captureHelperStderr(
      spawnOwnerTrackedHelper(
        rig.xvfbBinary,
        [
          "-nolisten",
          "tcp",
          "-screen",
          "0",
          `${rig.width}x${rig.height}x24`,
          "-auth",
          authFile,
          "-displayfd",
          "3",
        ],
        {
          stdio: ["ignore", "pipe", "pipe", "pipe"],
          env: process.env,
        },
      ),
    );
    rig.procs.push(xvfb);
    rig.display = await waitForXvfbDisplay(xvfb, 5_000);
    return rig.display;
  } catch (error) {
    await teardownXvfbDisplay(rig);
    throw error;
  }
}

export function assertXvfbDisplayLive(rig: XvfbDisplayRig): void {
  for (const child of rig.procs) {
    if (!childExited(child)) continue;
    const command = child.spawnfile || child.spawnargs[0] || "Xvfb";
    const status =
      child.exitCode === null
        ? `signal ${child.signalCode ?? "unknown"}`
        : `code ${child.exitCode}`;
    throw new Error(
      withHelperStderr(`display helper ${basename(command)} exited (${status})`, child),
    );
  }
}

export function printRemoteSignInBanner(publicUrl: string): void {
  const columns = process.stdout.columns ?? 80;
  const width = Math.max(40, Math.min(columns - 2, 78));
  const styledUrl = process.stderr.isTTY
    ? `\x1b]8;;${publicUrl}\x1b\\${chalk.hex("#cf3a52").underline(publicUrl)}\x1b]8;;\x1b\\`
    : publicUrl;
  const prompt = "Open this single-use link on any device, any network:";
  // boxen throws RangeError ("Invalid count value") when an unbroken line
  // exceeds its fixed width, and hard-wrapping a URL across right borders
  // breaks copy-paste. Keep long ShareGateway URLs unbroken on one line.
  if (publicUrl.length + 6 > width) {
    console.error(`\n┌  Sign in to Trusty Squire\n│  ${prompt}\n│\n│    ${styledUrl}\n└\n`);
    return;
  }
  const body = `${prompt}\n\n  ${styledUrl}`;
  console.error(
    "\n" +
      boxen(body, {
        title: "Sign in to Trusty Squire",
        titleAlignment: "left",
        padding: { top: 0, bottom: 0, left: 1, right: 1 },
        borderStyle: "single",
        borderColor: "#cf3a52",
        width,
      }) +
      "\n",
  );
}

const rigTeardowns = new WeakMap<XvfbDisplayRig, Promise<void>>();

function removeRigFiles(rig: XvfbDisplayRig): void {
  if (rig.privateDir !== undefined) rmSync(rig.privateDir, { recursive: true, force: true });
  delete rig.privateDir;
  delete rig.authFile;
}

function releaseChildHandles(child: ChildProcess): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}

async function terminateHelperProcesses(
  procs: readonly ChildProcess[],
  graceMs: number,
): Promise<void> {
  for (const child of procs) {
    try {
      signalOwnerTrackedHelper(child, "SIGTERM");
    } catch {
      // best-effort
    }
  }
  await Promise.all(procs.map((child) => waitForOwnerTrackedHelperExit(child, graceMs)));
  const resistant = procs.filter((child) => ownerTrackedHelperState(child) !== "stale");
  for (const child of resistant) {
    try {
      signalOwnerTrackedHelper(child, "SIGKILL");
    } catch {
      // best-effort
    }
  }
  await Promise.all(resistant.map((child) => waitForOwnerTrackedHelperExit(child, graceMs)));
  for (const child of procs) {
    releaseOwnerTrackedHelper(child);
    releaseChildHandles(child);
  }
}

export function teardownXvfbDisplay(rig: XvfbDisplayRig, graceMs = 1_000): Promise<void> {
  const existing = rigTeardowns.get(rig);
  if (existing !== undefined) return existing;
  const teardown = (async (): Promise<void> => {
    await terminateHelperProcesses(rig.procs, graceMs);
    removeRigFiles(rig);
  })();
  rigTeardowns.set(rig, teardown);
  return teardown;
}
