// Whether this process already has a user-visible screen. Xvfb and remote
// live-share exposure exist when this is false.

import { connect } from "node:net";

// macOS (Aqua) and Windows (Win32) draw windows themselves: there is no X
// display to name and no Xvfb to stand in for one.
export function drawsWindowsNatively(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

// Remote SSH sessions never own the target box's physical monitor — even on
// macOS or Windows where a local desktop may belong to another user or be
// logged out / in Session 0.
export function isRemoteSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    (typeof env.SSH_CONNECTION === "string" && env.SSH_CONNECTION.trim().length > 0) ||
    (typeof env.SSH_TTY === "string" && env.SSH_TTY.trim().length > 0) ||
    (typeof env.SSH_CLIENT === "string" && env.SSH_CLIENT.trim().length > 0)
  );
}

// Windows services and non-interactive OpenSSH sessions run in Session 0
// (`SESSIONNAME=Services`), where headed Chrome has no interactive desktop.
export function isWindowsNonInteractiveSession(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform !== "win32") return false;
  return (
    typeof env.SESSIONNAME === "string" &&
    env.SESSIONNAME.trim().toLowerCase() === "services"
  );
}

export type HostDisplayMode =
  | "native"
  | "x11"
  | "ssh_remote"
  | "windows_session0"
  | "headless_linux";

export function classifyHostDisplayMode(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): HostDisplayMode {
  if (isRemoteSshSession(env)) return "ssh_remote";
  if (isWindowsNonInteractiveSession(platform, env)) return "windows_session0";
  if (drawsWindowsNatively(platform)) return "native";
  if (
    typeof env.DISPLAY === "string" &&
    env.DISPLAY.trim().length > 0 &&
    env.XDG_SESSION_TYPE?.trim().toLowerCase() !== "tty"
  ) {
    return "x11";
  }
  return "headless_linux";
}

export function hasDisplay(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // Check SSH / remote indicators BEFORE native windowing so SSH sessions to
  // macOS or Windows boxes never pop a login window onto someone else's screen.
  if (isRemoteSshSession(env)) return false;
  if (drawsWindowsNatively(platform)) {
    return !isWindowsNonInteractiveSession(platform, env);
  }
  if (typeof env.DISPLAY !== "string" || env.DISPLAY.trim().length === 0) return false;
  if (env.XDG_SESSION_TYPE?.trim().toLowerCase() === "tty") {
    return false;
  }
  return true;
}

// The local socket an X display number is served on. A remote or TCP spelling
// (`host:0`) names no local socket and yields null — there is nothing cheap to
// probe there, and a launch decision must not read that as "no screen".
export function displayProbeSocket(
  display: string | undefined,
  socketDir: string = X11_SOCKET_DIR,
): string | null {
  const local = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(display?.trim() ?? "");
  return local === null ? null : `${socketDir}/X${local[1]}`;
}

export const X11_SOCKET_DIR = "/tmp/.X11-unix";

const DISPLAY_PROBE_TIMEOUT_MS = 250;

// The env shape says a screen was there when this process started; a
// long-lived daemon outlives the X session that gave it that DISPLAY (logout,
// Xorg restart), and a headed launch against a dead display dies with
// "Missing X server or $DISPLAY". Ask the display itself whether it still
// answers, so the caller can fall back to a rig instead.
export async function hostDisplayAcceptsConnections(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  socketDir: string = X11_SOCKET_DIR,
): Promise<boolean> {
  if (!hasDisplay(platform, env)) return false;
  if (drawsWindowsNatively(platform)) return true;
  const socket = displayProbeSocket(env.DISPLAY, socketDir);
  if (socket === null) return true;
  return await new Promise<boolean>((resolve) => {
    const probe = connect({ path: socket });
    const settle = (live: boolean): void => {
      probe.destroy();
      resolve(live);
    };
    probe.setTimeout(DISPLAY_PROBE_TIMEOUT_MS, () => settle(false));
    probe.once("connect", () => settle(true));
    probe.once("error", () => settle(false));
  });
}
