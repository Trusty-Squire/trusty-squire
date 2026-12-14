// Smoke tests that exercise the package the way it is actually launched
// — spawned as a process through a bin symlink — not the way the other
// unit tests import it.
//
// This is the layer every shipping bug in 0.1.0–0.1.3 slipped through:
//   - npx couldn't resolve a bin (multiple bins, none matching the name)
//   - cli.ts's entrypoint guard skipped main() under a bin shim
//   - server.ts had the identical guard bug
// Each was invisible to in-process tests, which import functions
// directly and never spawn the artifact. These tests spawn it.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OperatorBroker } from "../bot/broker/operator.js";
import { listenSharedMcp } from "../bot/broker/mcp-socket.js";
import { sharedMcpSocketPath } from "../bot/broker/mcp-socket-path.js";
import { createSessionGuard } from "../session-guard.js";
import { SessionStore } from "../session.js";
import { VERSION } from "../version.js";
import { writeBrokerUnitMarker } from "../bot/broker/managed-marker.js";
import { profileDeviceAnchor, profilePathIdentity } from "../bot/profile-path.js";

const pkgRoot = fileURLToPath(new URL("../../", import.meta.url));
const repoRoot = path.resolve(pkgRoot, "../..");
const distBin = path.join(pkgRoot, "dist", "bin.js");
const canonicalReadme = path.join(repoRoot, "README.md");
const packageReadme = path.join(pkgRoot, "README.md");
// package.json / root package.json carry the long tagline; server.json
// carries the registry listing description, shortened by #791 to fit the
// MCP registry's 100-character limit.
const packageDescription =
  "Trusty Squire gives coding agents the ability to provision, ship, and pay — without your keys or card ever leaving the vault.";
const registryDescription =
  "Provision, ship, and pay from your coding agent — keys and cards never leave the vault.";
const readmeTagline = "The zero-touch browser runtime for agents.";

let tmpDir: string;

beforeAll(async () => {
  // Build so the suite is self-contained — it spawns the compiled
  // dist/bin.js, and must reflect current source (the release flow
  // builds first too, so this is just belt-and-suspenders).
  execFileSync("pnpm", ["build"], { cwd: pkgRoot, stdio: "inherit" });
  if (!existsSync(distBin)) throw new Error("build did not produce dist/bin.js");
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ts-mcp-smoke-"));
}, 120_000);

afterAll(async () => {
  if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("package manifest", () => {
  it("declares the executable and plain-language discovery metadata", async () => {
    // npx auto-resolves `npx @trusty-squire/mcp <cmd>` only when the
    // package has a single bin (or one named for the unscoped package).
    // Multiple bins, none matching, was the original install bug.
    const pkg = JSON.parse(await fs.readFile(path.join(pkgRoot, "package.json"), "utf8")) as {
      bin: Record<string, string>;
      description: string;
      homepage: string;
      keywords: string[];
    };
    expect(pkg.bin).toEqual({ mcp: "./dist/bin.js" });
    expect(pkg.description).toBe(packageDescription);
    expect(pkg.homepage).toBe("https://trustysquire.ai");
    expect(pkg.keywords).toEqual(
      expect.arrayContaining([
        "mcp",
        "coding-agent",
        "browser-automation",
        "website-signup",
        "website-login",
      ]),
    );

    const rootPkg = JSON.parse(await fs.readFile(path.join(repoRoot, "package.json"), "utf8")) as {
      description: string;
    };
    const registry = JSON.parse(await fs.readFile(path.join(pkgRoot, "server.json"), "utf8")) as {
      description: string;
    };
    expect(rootPkg.description).toBe(packageDescription);
    expect(registry.description).toBe(registryDescription);
  });
});

describe("version flags", () => {
  const versionFlags = ["--version", "-v", "-V", "version"];

  versionFlags.forEach((flag) => {
    it(`\`mcp ${flag}\` prints version and exits 0`, () => {
      const result = execFileSync(process.execPath, [distBin, flag], {
        encoding: "utf8",
      });
      expect(result).toBe(`${VERSION}\n`);
    });
  });

  it("prints a semantic version", () => {
    const result = execFileSync(process.execPath, [distBin, "--version"], {
      encoding: "utf8",
    }).trim();
    expect(result).toMatch(/^\d+\.\d+\.\d+/);
  });
});

// `pnpm pack` in CI release runners has exhausted inodes (Issue: pnpm
// writes workspace .pnpm/lock.yaml during pack resolution, and the runner's
// inode limit is hit). The release workflow does its own ground-truth
// verification by downloading the published tarball and grepping inside.
// This in-process pack test stays on for local + ci.yml, where it catches
// real packaging regressions, but is opt-out for the release pipeline.
const skipPack = process.env.MCP_SKIP_PACK_SMOKE === "1";

describe.skipIf(skipPack)("packed tarball", () => {
  it("ships the executable and the canonical README", async () => {
    const packDir = path.join(tmpDir, "pack");
    await fs.mkdir(packDir, { recursive: true });
    execFileSync("pnpm", ["pack", "--pack-destination", packDir], { cwd: pkgRoot });
    expect(existsSync(packageReadme), "postpack removed the generated README").toBe(false);

    const tgz = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
    expect(tgz, "pnpm pack produced a .tgz").toBeDefined();
    const tgzPath = path.join(packDir, tgz!);

    const listing = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" });
    expect(listing).toContain("package/dist/bin.js");
    expect(listing).toContain("package/README.md");

    const binContent = execFileSync("tar", ["-xzOf", tgzPath, "package/dist/bin.js"], {
      encoding: "utf8",
    });
    expect(binContent.startsWith("#!/usr/bin/env node")).toBe(true);

    const packedReadme = execFileSync("tar", ["-xzOf", tgzPath, "package/README.md"]);
    const rootReadme = await fs.readFile(canonicalReadme);
    expect(
      packedReadme.equals(rootReadme),
      "packed README matches the root README byte-for-byte",
    ).toBe(true);
    expect(packedReadme.toString("utf8")).toContain(readmeTagline);
    expect(packedReadme.toString("utf8").trimEnd().split("\n").length).toBeLessThanOrEqual(40);
  }, 60_000);
});

describe("launched through a bin symlink", () => {
  // npm/npx install bins as symlinks in node_modules/.bin, so the
  // process sees argv[1] = the symlink path, not the real file. The
  // entrypoint-guard bugs failed exactly on that mismatch; this is the
  // condition that reproduces them.
  async function linkTo(name: string): Promise<string> {
    const link = path.join(tmpDir, name);
    await fs.symlink(distBin, link);
    return link;
  }

  it("`mcp server` completes the MCP initialize handshake", async () => {
    const link = await linkTo("mcp-server-link.js");
    const { response, stderr } = await mcpHandshake(link);
    expect(response.result?.serverInfo?.name).toBe("trusty-squire");
    // The startup breadcrumb (a silent no-op was the worst part of the
    // guard bug — this line makes "did it start?" answerable).
    expect(stderr).toMatch(/\[trusty-squire\] server v\d/);
    expect(stderr).not.toMatch(/starting\n/);
  }, 30_000);

  it("exits when the MCP client closes stdin", async () => {
    const link = await linkTo("mcp-server-eof-link.js");
    const child = await startMcpServer(link);
    const exited = waitForExit(child);

    child.stdin!.end();

    await expect(exited).resolves.toEqual({ code: 0, signal: null });
  }, 30_000);

  it("gracefully exits on SIGTERM", async () => {
    const link = await linkTo("mcp-server-sigterm-link.js");
    const child = await startMcpServer(link);
    const exited = waitForExit(child);

    child.kill("SIGTERM");

    // A null signal proves our handler performed cleanup and exited, rather
    // than Node terminating the process directly on SIGTERM.
    await expect(exited).resolves.toEqual({ code: 0, signal: null });
  }, 30_000);

  it("keeps a quiet stdio connection usable", async () => {
    const link = await linkTo("mcp-server-quiet-client-link.js");
    const mcp = await startSmokeMcp(tmpDir);
    const child = spawn(process.execPath, [link, "server"], {
      env: serverEnv(tmpDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    try {
      await mcpRequest(child, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "quiet-client-smoke", version: "1" },
        },
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(child.exitCode).toBeNull();
      await mcpRequest(child, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    } finally {
      const exited = waitForExit(child);
      child.stdin?.end();
      await exited;
      await mcp.close();
    }
  }, 30_000);

  it.skipIf(process.platform !== "linux")(
    "exits when its caller dies with every stdio pipe still open",
    async () => {
      // A short-lived probe can disappear before it closes the child streams.
      // The server is then reparented and its next stdout/stderr write gets
      // EPIPE. This used to recurse through the uncaughtException logger and
      // spin forever, preventing both EOF shutdown and the idle timer.
      const link = await linkTo("mcp-server-dead-caller-link.js");
      const mcp = await startSmokeMcp(tmpDir);
      const launcher = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, [${JSON.stringify(link)}, "server"], {
        env: {
          ...process.env,
          HOME: ${JSON.stringify(tmpDir)},
          XDG_CONFIG_HOME: ${JSON.stringify(path.join(tmpDir, "server-dead-caller-config"))},
          TRUSTY_SQUIRE_PROFILE_DIR: ${JSON.stringify(path.join(tmpDir, ".trusty-squire", "chrome-profile"))},
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      process.stdout.write(String(child.pid) + "\\n");
      child.stdin.write(${JSON.stringify(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "dead-probe", version: "1" },
          },
        })}\n`,
      )});
      process.exit(0);
    `;
      const launched = spawnSync(process.execPath, ["-e", launcher], {
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(launched.status).toBe(0);
      const serverPid = Number(launched.stdout.trim());
      expect(Number.isSafeInteger(serverPid)).toBe(true);

      try {
        await waitUntil(() => !processIsRunning(serverPid), 5_000);
        expect(processIsRunning(serverPid)).toBe(false);
      } finally {
        if (processIsRunning(serverPid)) process.kill(serverPid, "SIGKILL");
        await mcp.close();
      }
    },
    30_000,
  );

  it("stdio survives malformed flat-verb arguments and a deleted action union", async () => {
    const link = await linkTo("mcp-server-malformed-actions.js");
    const home = path.join(tmpDir, "malformed-actions-home");
    const store = new SessionStore(path.join(home, ".config", "trusty-squire", "session.json"));
    await store.write({
      account_id: "smoke-account",
      api_base_url: "http://127.0.0.1:1",
      agent_session_token: "test-session-token",
      saved_at: new Date().toISOString(),
    });
    const profile = path.join(home, ".trusty-squire", "chrome-profile");
    await fs.mkdir(profile, { recursive: true, mode: 0o700 });
    await fs.writeFile(
      path.join(profile, "trusty-squire-broker-account.json"),
      JSON.stringify({ version: 1, accountId: "smoke-account" }),
    );

    const replies = await mcpConversation(link, home, [
      // Malformed v2.0 tool arguments fail cleanly per-call without taking down stdio.
      {
        name: "repl",
        arguments: { code: "" },
      },
      {
        name: "use_credential",
        arguments: { credential_id: 123 },
      },
      {
        name: "fetch_credential",
        arguments: { action: "resume" },
      },
      {
        name: "edit_payment_card",
        arguments: { action: "start" },
      },
      // Removed legacy operate_* and inject_card tools stay unavailable.
      { name: "operate_start", arguments: { service_url: "https://example.test" } },
      { name: "inject_card", arguments: { session_id: "s1" } },
      { method: "tools/list", params: {} },
    ]);

    for (const reply of replies.slice(0, 4)) {
      expect(reply.result?.isError).toBe(true);
      const error = JSON.parse(reply.result?.content?.[0]?.text ?? "{}") as {
        error?: { code?: string };
      };
      expect(error.error?.code).toBe("invalid_arguments");
    }
    for (const reply of replies.slice(4, 6)) {
      const removed = JSON.parse(reply?.result?.content?.[0]?.text ?? "{}") as {
        error?: { code?: string };
      };
      expect(removed.error?.code).toBe("unknown_tool");
    }
    expect(
      (replies[6]?.result?.tools as Array<{ name?: string }> | undefined)?.some(
        (t) => t.name === "repl",
      ),
    ).toBe(true);
  }, 30_000);

  it("`mcp connect` reaches the setup flow and formats uncaught CLI failures with ui.fail", async () => {
    const link = await linkTo("mcp-connect-link.js");
    // Bogus API base + sandbox HOME: it fails at broker/API startup, but only
    // after the entrypoint fired and dispatched into connect.
    const out = runSubcommand(link, [
      "connect",
      "--target=claude-code",
    ]);
    expect(out).toContain("Trusty Squire");
    expect(out).not.toContain("Trusty Squire ·");
    expect(out).toContain("✗ ");
    expect(out).not.toContain("[trusty-squire] cli failed:");
  }, 30_000);

  it("`mcp install` is removed", async () => {
    const link = await linkTo("mcp-install-removed-link.js");
    const out = runSubcommand(link, [
      "install",
      "--target=claude-code",
    ]);
    expect(out).toMatch(/`install` has been removed/);
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "`mcp connect` clears the active startup spinner and exits on Ctrl-C during pending broker startup",
    async () => {
      const link = await linkTo("mcp-connect-sigint-link.js");
      const home = await fs.mkdtemp(path.join(tmpDir, "sigint-startup-"));
      const profileDir = path.join(home, ".trusty-squire", "chrome-profile");
      await fs.mkdir(profileDir, { recursive: true, mode: 0o700 });
      const canonicalProfile = profilePathIdentity(profileDir);
      const anchor = profileDeviceAnchor(canonicalProfile);
      if (anchor === null) throw new Error("failed to compute profile anchor");
      // A valid marker pointing at a not-yet-listening socket makes installBrokerService
      // wait on broker listeners while the transient startup spinner is actively spinning.
      await writeBrokerUnitMarker(canonicalProfile, {
        version: 1,
        socket: path.join(home, "pending-broker.sock"),
        profile: anchor,
        accountBinding: null,
      });
      // Restrict the child's PATH to stubbed service-manager binaries that always
      // report no user manager, preventing real systemd/launchd access on Linux and macOS.
      const stubBin = path.join(home, "stub-bin");
      await fs.mkdir(stubBin, { recursive: true, mode: 0o700 });
      for (const tool of ["systemctl", "launchctl"]) {
        const stubPath = path.join(stubBin, tool);
        await fs.writeFile(stubPath, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      }

      const pyDriver = `
import errno, fcntl, json, os, pty, select, struct, subprocess, sys, termios, time

node_bin, script, home, profile, stub_bin = sys.argv[1:6]
master_fd, slave_fd = pty.openpty()
fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 48, 0, 0))
env = os.environ.copy()
env.update({
    "HOME": home,
    "XDG_CONFIG_HOME": os.path.join(home, ".config"),
    "PATH": stub_bin,
    "TRUSTY_SQUIRE_PROFILE_DIR": profile,
    "TRUSTY_SQUIRE_API_BASE": "http://127.0.0.1:1",
    "TRUSTY_SQUIRE_SKIP_VERSION_CHECK": "1",
    "TERM": "xterm-256color",
    "DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent",
    "XDG_RUNTIME_DIR": os.path.join(home, "no-runtime"),
})
env.pop("CI", None)
env.pop("NO_COLOR", None)

def attach_ctty():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)

child = subprocess.Popen(
    [node_bin, script, "connect", "--target=claude-code"],
    stdin=slave_fd, stdout=slave_fd, stderr=slave_fd,
    env=env, close_fds=True, preexec_fn=attach_ctty,
)
os.close(slave_fd)

chunks = []
sent_ctrl_c = False
deadline = time.time() + 12.0
while time.time() < deadline:
    r, _, _ = select.select([master_fd], [], [], 0.05)
    if r:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            chunks.append(data)
            text = b"".join(chunks).decode("utf-8", errors="replace")
            if not sent_ctrl_c and "Starting sign-in" in text:
                os.write(master_fd, b"\\x03")
                sent_ctrl_c = True
        except OSError as e:
            if e.errno == errno.EIO:
                break
            raise
    elif child.poll() is not None:
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.05)
            if not r2:
                break
            try:
                data = os.read(master_fd, 4096)
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
        break
os.close(master_fd)
if child.poll() is None:
    child.kill()
rc = child.wait(timeout=5)
raw = b"".join(chunks).decode("utf-8", errors="replace")
print(json.dumps({"returncode": rc, "sent_ctrl_c": sent_ctrl_c, "raw": raw}))
`;
      const result = spawnSync(
        "python3",
        ["-c", pyDriver, process.execPath, link, home, canonicalProfile, stubBin],
        {
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const parsed = JSON.parse(result.stdout.trim()) as {
        returncode: number;
        sent_ctrl_c: boolean;
        raw: string;
      };
      expect(parsed.sent_ctrl_c).toBe(true);
      // Python subprocess wait() returns -SIGINT (-2) when terminated by SIGINT.
      expect(parsed.returncode).toBe(-2);
      // Verify the spinner rendered, then was erased (CR/cursorTo(0) + clearLine(1)) and cursor restored.
      const lastSpinnerIdx = parsed.raw.lastIndexOf("Starting sign-in");
      expect(lastSpinnerIdx).toBeGreaterThan(-1);
      const afterSpinner = parsed.raw.slice(lastSpinnerIdx);
      expect(afterSpinner).toContain("\x1b[1G");
      expect(afterSpinner).toMatch(/\x1b\[0?K/);
      expect(afterSpinner).toContain("\x1b[?25h");
      expect(parsed.raw).toContain("Trusty Squire");
    },
    30_000,
  );
});

interface InitResponse {
  result?: { serverInfo?: { name?: string } };
}

interface McpResponse {
  id?: number;
  result?: {
    isError?: boolean;
    content?: Array<{ text?: string }>;
    tools?: unknown[];
  };
}

function mcpConversation(
  scriptPath: string,
  home: string,
  requests: Array<
    | { name: string; arguments: Record<string, unknown> }
    | { method: string; params: Record<string, unknown> }
  >,
): Promise<McpResponse[]> {
  return new Promise((resolve, reject) => {
    void startSmokeMcp(home).then((mcp) => {
    const child = spawn(process.execPath, [scriptPath, "server"], {
      env: serverEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.once("exit", () => {
      void mcp.close();
    });
    const replies = new Map<number, McpResponse>();
    let buffer = "";
    const expected = requests.length + 1;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`stdio conversation timed out: ${buffer}`));
    }, 20_000);
    const finish = () => {
      if (replies.size !== expected) return;
      clearTimeout(timer);
      child.kill("SIGKILL");
      resolve(requests.map((_request, index) => replies.get(index + 2)!));
    };
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const reply = JSON.parse(line) as McpResponse;
        if (typeof reply.id === "number") replies.set(reply.id, reply);
        if (replies.has(1)) finish();
      }
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "stdio-resilience", version: "1" } } })}\n`,
    );
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );
    for (const [index, request] of requests.entries()) {
      const id = index + 2;
      const method = "name" in request ? "tools/call" : request.method;
      const params =
        "name" in request ? { name: request.name, arguments: request.arguments } : request.params;
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    }
    }).catch(reject);
  });
}

async function startSmokeMcp(home: string): Promise<{ close(): Promise<void> }> {
  const profile = path.join(home, ".trusty-squire", "chrome-profile");
  const socket = sharedMcpSocketPath(home, profile);
  await fs.mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  return await listenSharedMcp(
    new OperatorBroker({ registryBaseUrl: "http://unused.test", defaultProfileDir: profile }),
    socket,
    (options) =>
      createSessionGuard({
        ...options,
        openStorage: async () =>
          new SessionStore(path.join(home, ".config", "trusty-squire", "session.json")),
      }),
  );
}

function serverEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    TRUSTY_SQUIRE_PROFILE_DIR: path.join(home, ".trusty-squire", "chrome-profile"),
  };
}

async function startMcpServer(scriptPath: string): Promise<ChildProcess> {
  const home = await fs.mkdtemp(path.join(tmpDir, "server-"));
  const mcp = await startSmokeMcp(home);
  const child = spawn(process.execPath, [scriptPath, "server"], {
    env: serverEnv(home),
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.once("exit", () => {
    void mcp.close();
  });
  await mcpRequest(child, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "shutdown-smoke", version: "1" },
    },
  });
  return child;
}

function mcpRequest(child: ChildProcess, request: object): Promise<McpResponse> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`MCP request timed out: ${JSON.stringify(request)}`));
    }, 20_000);
    const onData = (data: Buffer) => {
      stdout += data.toString();
      const newline = stdout.indexOf("\n");
      if (newline === -1) return;
      cleanup();
      try {
        resolve(JSON.parse(stdout.slice(0, newline)) as McpResponse);
      } catch (err) {
        reject(err as Error);
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`MCP server exited before responding (code=${code} signal=${signal})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout!.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };

    child.stdout!.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.stdin!.write(`${JSON.stringify(request)}\n`);
  });
}

function waitForExit(
  child: ChildProcess,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server did not exit within 20 seconds"));
    }, 20_000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition did not become true before timeout");
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function processIsRunning(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const state = close < 0 ? "?" : stat.slice(close + 2).split(" ")[0];
    return state !== "Z";
  } catch {
    return false;
  }
}

// Spawn `node <scriptPath> server`, send an MCP initialize, resolve with
// the parsed first stdout line and the collected stderr.
function mcpHandshake(scriptPath: string): Promise<{ response: InitResponse; stderr: string }> {
  return new Promise((resolve, reject) => {
    void startSmokeMcp(tmpDir).then((mcp) => {
    const child = spawn(process.execPath, [scriptPath, "server"], {
      env: serverEnv(tmpDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.once("exit", () => {
      void mcp.close();
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`handshake timed out (stdout=${stdout} stderr=${stderr})`));
    }, 20_000);
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      const nl = stdout.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        child.kill("SIGKILL");
        try {
          resolve({ response: JSON.parse(stdout.slice(0, nl)) as InitResponse, stderr });
        } catch (e) {
          reject(e as Error);
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    const init = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "smoke", version: "1" },
      },
    });
    child.stdin.write(`${init}\n`);
    // Leave stdin open — closing it (EOF) shuts the stdio transport down
    // before it can reply.
    }).catch(reject);
  });
}

function runSubcommand(scriptPath: string, args: string[]): string {
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    env: { ...process.env, HOME: tmpDir, TRUSTY_SQUIRE_API_BASE: "http://127.0.0.1:1" },
    encoding: "utf8",
    timeout: 25_000,
  });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}
