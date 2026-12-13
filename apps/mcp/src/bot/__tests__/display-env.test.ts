// `hasDisplay` reads the host's shape; `hostDisplayAcceptsConnections` asks
// the named X display whether it is still there. A long-lived daemon outlives
// the X session that handed it a DISPLAY, and a headed launch against a dead
// one dies with "Missing X server or $DISPLAY" — so the launch decision has to
// be the live answer, while a screen that IS live must never be mistaken for a
// headless host and pushed onto an Xvfb.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyHostDisplayMode,
  displayProbeSocket,
  hasDisplay,
  hostDisplayAcceptsConnections,
  isRemoteSshSession,
  isWindowsNonInteractiveSession,
  X11_SOCKET_DIR,
} from "../display-env.js";
import { resolveSquirewrightDisplayLaunch } from "../driver/squirewright/launcher.js";

// The fixture serves its displays out of its own directory: /tmp/.X11-unix is
// shared system state every X server on the box uses, and a crashed run must
// not leave sockets — or a directory it created with the wrong ownership —
// behind there.
let socketDir: string;
const listening: Server[] = [];

beforeEach(() => {
  socketDir = mkdtempSync(join(tmpdir(), "ts-display-probe-"));
});

afterEach(async () => {
  for (const server of listening.splice(0))
    await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(socketDir, { recursive: true, force: true });
});

async function serveDisplay(display: number): Promise<void> {
  const server = createServer((socket) => socket.end());
  listening.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(`${socketDir}/X${display}`, resolve);
  });
}

describe("display probe socket", () => {
  it("maps local display spellings to their X socket", () => {
    expect(displayProbeSocket(":0")).toBe(`${X11_SOCKET_DIR}/X0`);
    expect(displayProbeSocket(":12.0")).toBe(`${X11_SOCKET_DIR}/X12`);
    expect(displayProbeSocket("unix:3")).toBe(`${X11_SOCKET_DIR}/X3`);
  });

  it("names no socket for a remote or absent display", () => {
    expect(displayProbeSocket("somehost:0")).toBeNull();
    expect(displayProbeSocket(undefined)).toBeNull();
  });
});

describe("live display detection", () => {
  it("accepts a display that is actually serving", async () => {
    await serveDisplay(7);
    const env = { DISPLAY: ":7", XDG_SESSION_TYPE: "x11" };
    expect(hasDisplay("linux", env)).toBe(true);
    await expect(hostDisplayAcceptsConnections("linux", env, socketDir)).resolves.toBe(true);
  });

  it("refuses a DISPLAY whose X session is gone", async () => {
    const env = { DISPLAY: ":7", XDG_SESSION_TYPE: "x11" };
    // The env still says "this host has a screen" — only asking the display
    // itself separates a live session from one that ended under a daemon.
    expect(hasDisplay("linux", env)).toBe(true);
    await expect(hostDisplayAcceptsConnections("linux", env, socketDir)).resolves.toBe(false);
  });

  it("keeps a remote display spelling usable rather than reading it as headless", async () => {
    const env = { DISPLAY: "somehost:0", XDG_SESSION_TYPE: "x11" };
    await expect(hostDisplayAcceptsConnections("linux", env, socketDir)).resolves.toBe(true);
  });

  it("answers for native windowing without probing, and for no DISPLAY at all", async () => {
    await expect(hostDisplayAcceptsConnections("darwin", {}, socketDir)).resolves.toBe(true);
    await expect(hostDisplayAcceptsConnections("win32", {}, socketDir)).resolves.toBe(true);
    await expect(hostDisplayAcceptsConnections("linux", {}, socketDir)).resolves.toBe(false);
  });

  it("checks SSH indicators BEFORE native windowing on macOS and Windows", async () => {
    const sshConn = { SSH_CONNECTION: "10.0.0.1 51234 10.0.0.2 22" };
    const sshTty = { SSH_TTY: "/dev/ttys001" };
    const sshClient = { SSH_CLIENT: "10.0.0.1 51234 22" };

    expect(isRemoteSshSession(sshConn)).toBe(true);
    expect(isRemoteSshSession(sshTty)).toBe(true);
    expect(isRemoteSshSession(sshClient)).toBe(true);
    expect(isRemoteSshSession({})).toBe(false);

    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(hasDisplay(platform, sshConn)).toBe(false);
      expect(hasDisplay(platform, sshTty)).toBe(false);
      expect(hasDisplay(platform, sshClient)).toBe(false);
      await expect(hostDisplayAcceptsConnections(platform, sshConn, socketDir)).resolves.toBe(
        false,
      );
      await expect(hostDisplayAcceptsConnections(platform, sshTty, socketDir)).resolves.toBe(false);
      expect(classifyHostDisplayMode(platform, sshConn)).toBe("ssh_remote");
    }
  });

  it("detects Windows Session 0 non-interactive sessions cleanly while allowing Console", async () => {
    expect(isWindowsNonInteractiveSession("win32", { SESSIONNAME: "Services" })).toBe(true);
    expect(isWindowsNonInteractiveSession("win32", { SESSIONNAME: "Console" })).toBe(false);
    expect(isWindowsNonInteractiveSession("darwin", { SESSIONNAME: "Services" })).toBe(false);

    expect(hasDisplay("win32", { SESSIONNAME: "Services" })).toBe(false);
    expect(hasDisplay("win32", { SESSIONNAME: "Console" })).toBe(true);
    expect(classifyHostDisplayMode("win32", { SESSIONNAME: "Services" })).toBe("windows_session0");
    expect(classifyHostDisplayMode("win32", { SESSIONNAME: "Console" })).toBe("native");
    await expect(
      hostDisplayAcceptsConnections("win32", { SESSIONNAME: "Services" }, socketDir),
    ).resolves.toBe(false);
  });

  it("classifies Linux X11, headless Linux, and native macOS/Windows accurately", () => {
    expect(classifyHostDisplayMode("darwin", {})).toBe("native");
    expect(classifyHostDisplayMode("win32", {})).toBe("native");
    expect(classifyHostDisplayMode("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toBe(
      "x11",
    );
    expect(classifyHostDisplayMode("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "tty" })).toBe(
      "headless_linux",
    );
    expect(classifyHostDisplayMode("linux", {})).toBe("headless_linux");
  });
});

describe("host-mode Chrome launch contracts (Linux Xvfb, macOS SSH, Windows OpenSSH)", () => {
  it("falls back cleanly to --headless=new on macOS over SSH instead of popping a local window or hanging", async () => {
    const diagnostics: string[] = [];
    const resolved = await resolveSquirewrightDisplayLaunch(
      {
        profileDir: "/tmp/test-profile",
        baseEnv: { SSH_CONNECTION: "10.0.0.1 54321 10.0.0.2 22" },
      },
      {
        platform: "darwin",
        onFallbackDiagnostic: (msg) => diagnostics.push(msg),
      },
    );
    expect(resolved.effectiveHeadless).toBe(true);
    expect(resolved.fellBackToHeadless).toBe(true);
    expect(resolved.ownedDisplayRig).toBeNull();
    expect(diagnostics.some((d) => d.includes("darwin") && d.includes("ssh_remote"))).toBe(true);
  });

  it("falls back cleanly to --headless=new on Windows OpenSSH and Session 0", async () => {
    for (const baseEnv of [
      { SSH_CONNECTION: "10.0.0.1 54321 10.0.0.2 22" },
      { SESSIONNAME: "Services" },
    ]) {
      const diagnostics: string[] = [];
      const resolved = await resolveSquirewrightDisplayLaunch(
        {
          profileDir: "/tmp/test-profile",
          baseEnv,
        },
        {
          platform: "win32",
          onFallbackDiagnostic: (msg) => diagnostics.push(msg),
        },
      );
      expect(resolved.effectiveHeadless).toBe(true);
      expect(resolved.fellBackToHeadless).toBe(true);
      expect(resolved.ownedDisplayRig).toBeNull();
      expect(diagnostics.some((d) => d.includes("win32"))).toBe(true);
    }
  });

  it("starts private Xvfb on headless Linux and keeps headed Chrome on local macOS/Windows", async () => {
    const fakeRig = {
      width: 1280,
      height: 1024,
      procs: [],
      display: ":91",
      authFile: "/tmp/tsq-login-test/xauthority",
      binaries: { xvfb: "/usr/bin/Xvfb", x11vnc: "", websockify: "" },
    };
    const linuxResolved = await resolveSquirewrightDisplayLaunch(
      {
        profileDir: "/tmp/test-profile",
        baseEnv: {},
      },
      {
        platform: "linux",
        hostDisplayAcceptsConnections: async () => false,
        createXvfbDisplayRig: () => fakeRig,
        startRemoteLoginDisplay: async () => ":91",
      },
    );
    expect(linuxResolved.effectiveHeadless).toBe(false);
    expect(linuxResolved.fellBackToHeadless).toBe(false);
    expect(linuxResolved.ownedDisplayRig).toBe(fakeRig);
    expect(linuxResolved.effectiveBaseEnv.DISPLAY).toBe(":91");

    const macLocal = await resolveSquirewrightDisplayLaunch(
      { profileDir: "/tmp/test-profile", baseEnv: {} },
      { platform: "darwin" },
    );
    expect(macLocal.effectiveHeadless).toBe(false);
    expect(macLocal.fellBackToHeadless).toBe(false);

    const winLocal = await resolveSquirewrightDisplayLaunch(
      { profileDir: "/tmp/test-profile", baseEnv: { SESSIONNAME: "Console" } },
      { platform: "win32" },
    );
    expect(winLocal.effectiveHeadless).toBe(false);
    expect(winLocal.fellBackToHeadless).toBe(false);
  });

  it("honors callerHasDisplay=false when an SSH caller talks to a broker running on a local desktop (including explicit headless=false)", async () => {
    // Broker on macOS desktop (no SSH env on the broker daemon itself), SSH caller sends callerHasDisplay=false.
    for (const headless of [undefined, false] as const) {
      const macRemoteCaller = await resolveSquirewrightDisplayLaunch(
        {
          profileDir: "/tmp/test-profile",
          baseEnv: {},
          callerHasDisplay: false,
          ...(headless !== undefined ? { headless } : {}),
        },
        { platform: "darwin" },
      );
      expect(macRemoteCaller.effectiveHeadless).toBe(true);
      expect(macRemoteCaller.fellBackToHeadless).toBe(true);

      // Broker on Windows Console desktop, SSH caller sends callerHasDisplay=false.
      const winRemoteCaller = await resolveSquirewrightDisplayLaunch(
        {
          profileDir: "/tmp/test-profile",
          baseEnv: { SESSIONNAME: "Console" },
          callerHasDisplay: false,
          ...(headless !== undefined ? { headless } : {}),
        },
        { platform: "win32" },
      );
      expect(winRemoteCaller.effectiveHeadless).toBe(true);
      expect(winRemoteCaller.fellBackToHeadless).toBe(true);
    }

    // Broker on Linux X11 desktop (live display socket), SSH caller sends callerHasDisplay=false -> uses private Xvfb.
    await serveDisplay(7);
    const fakeRig = {
      width: 1280,
      height: 1024,
      procs: [],
      display: ":92",
      authFile: "/tmp/tsq-login-ssh/xauthority",
      binaries: { xvfb: "/usr/bin/Xvfb", x11vnc: "", websockify: "" },
    };
    const linuxRemoteCaller = await resolveSquirewrightDisplayLaunch(
      {
        profileDir: "/tmp/test-profile",
        baseEnv: { DISPLAY: ":7", XDG_SESSION_TYPE: "x11" },
        callerHasDisplay: false,
      },
      {
        platform: "linux",
        hostDisplayAcceptsConnections: (p, e) => hostDisplayAcceptsConnections(p, e, socketDir),
        createXvfbDisplayRig: () => fakeRig,
        startRemoteLoginDisplay: async () => ":92",
      },
    );
    expect(linuxRemoteCaller.effectiveHeadless).toBe(false);
    expect(linuxRemoteCaller.ownedDisplayRig).toBe(fakeRig);
    expect(linuxRemoteCaller.effectiveBaseEnv.DISPLAY).toBe(":92");
  });
});
