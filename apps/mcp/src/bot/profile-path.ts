import { lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { BrokerRefusal } from "./broker/refusal.js";

export const CHROME_PROFILE_DIR = resolveDefaultProfileDir(process.env.TRUSTY_SQUIRE_PROFILE_DIR);

/** Allowed slug grammar for named durable profiles under `~/.trusty-squire/profiles/<slug>`. */
export const NAMED_PROFILE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** Root directory holding named durable browser profiles (`~/.trusty-squire/profiles`). */
export function namedProfilesRootDir(explicitRoot?: string): string {
  if (explicitRoot !== undefined && explicitRoot.trim().length > 0) {
    return resolve(explicitRoot.trim());
  }
  const configured = (process.env.TRUSTY_SQUIRE_PROFILES_DIR ?? "").trim();
  if (configured.length > 0) return resolve(configured);
  return join(homedir(), ".trusty-squire", "profiles");
}

function normalizePosixPath(value: string): string {
  return resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Detect system Chrome / Chromium / Edge / Brave default user-data directories
 * across macOS, Linux, and Windows so Squire never touches the user's primary
 * desktop browser profile.
 */
export function isSystemChromeDefaultProfileDir(candidateDir: string): boolean {
  const normalized = normalizePosixPath(candidateDir);
  const home = normalizePosixPath(homedir());
  const localAppData =
    (process.env.LOCALAPPDATA ?? "").trim().length > 0
      ? normalizePosixPath(process.env.LOCALAPPDATA!)
      : `${home}/appdata/local`;
  const forbiddenRoots = [
    // macOS
    `${home}/library/application support/google/chrome`,
    `${home}/library/application support/google/chrome beta`,
    `${home}/library/application support/google/chrome canary`,
    `${home}/library/application support/chromium`,
    `${home}/library/application support/microsoft edge`,
    `${home}/library/application support/bravesoftware/brave-browser`,
    // Linux
    `${home}/.config/google-chrome`,
    `${home}/.config/google-chrome-beta`,
    `${home}/.config/google-chrome-unstable`,
    `${home}/.config/chromium`,
    `${home}/.config/microsoft-edge`,
    `${home}/.config/bravesoftware/brave-browser`,
    // Windows
    `${localAppData}/google/chrome/user data`,
    `${localAppData}/google/chrome beta/user data`,
    `${localAppData}/google/chrome sxs/user data`,
    `${localAppData}/chromium/user data`,
    `${localAppData}/microsoft/edge/user data`,
    `${localAppData}/bravesoftware/brave-browser/user data`,
  ];
  return forbiddenRoots.some(
    (root) => normalized === root || normalized.startsWith(`${root}/`),
  );
}

/**
 * Validate a named durable profile slug strictly before touching disk.
 * Rejects path traversal, absolute paths, separators, uppercase, and any
 * slug outside `[a-z0-9][a-z0-9_-]{0,47}` with a typed `invalid_profile` refusal.
 */
export function validateNamedProfileSlug(profile: unknown): string {
  if (profile === "default") {
    throw new BrokerRefusal("invalid_profile", 'The name "default" is reserved for the main profile.');
  }
  if (typeof profile !== "string" || profile.length === 0) {
    throw new BrokerRefusal(
      "invalid_profile",
      "Profile name must be a non-empty slug matching [a-z0-9][a-z0-9_-]{0,47}",
    );
  }
  if (
    profile.includes("/") ||
    profile.includes("\\") ||
    profile.includes("..") ||
    profile.includes("\0") ||
    isAbsolute(profile) ||
    !NAMED_PROFILE_SLUG_PATTERN.test(profile)
  ) {
    throw new BrokerRefusal(
      "invalid_profile",
      `Invalid profile name "${profile}": expected slug matching [a-z0-9][a-z0-9_-]{0,47}`,
    );
  }
  return profile;
}

/**
 * Resolve a validated named durable profile directory under `~/.trusty-squire/profiles/<slug>`.
 * Validates before touching disk, refuses traversal/symlink escapes, and refuses
 * system Chrome's default user-data directory.
 */
export function resolveNamedProfileDir(
  profile: unknown,
  opts?: { profilesRootDir?: string },
): string {
  const slug = validateNamedProfileSlug(profile);
  const root = namedProfilesRootDir(opts?.profilesRootDir);
  if (isSystemChromeDefaultProfileDir(root)) {
    throw new BrokerRefusal(
      "invalid_profile",
      "Profiles root must not point inside system Chrome's default user-data directory",
    );
  }
  const candidate = resolve(root, slug);
  const rel = relative(resolve(root), candidate);
  if (rel !== slug || rel.startsWith("..") || isAbsolute(rel)) {
    throw new BrokerRefusal(
      "invalid_profile",
      `Profile "${slug}" resolves outside the managed profiles root`,
    );
  }
  try {
    if (lstatSync(candidate).isSymbolicLink()) {
      throw new BrokerRefusal(
        "invalid_profile",
        `Profile "${slug}" must not be a symbolic link or alias to another profile`,
      );
    }
  } catch (error) {
    if (error instanceof BrokerRefusal) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const canonicalRoot = profilePathIdentity(root);
  const canonicalCandidate = profilePathIdentity(candidate);
  const canonicalRel = relative(canonicalRoot, canonicalCandidate);
  if (
    canonicalRel !== slug ||
    canonicalRel.startsWith("..") ||
    canonicalRel.includes("/") ||
    canonicalRel.includes("\\") ||
    isAbsolute(canonicalRel)
  ) {
    throw new BrokerRefusal(
      "invalid_profile",
      `Profile "${slug}" resolves to an aliased or out-of-root directory`,
    );
  }
  if (isSystemChromeDefaultProfileDir(canonicalCandidate)) {
    throw new BrokerRefusal(
      "invalid_profile",
      `Profile "${slug}" must not target system Chrome's default user-data directory`,
    );
  }
  return candidate;
}

/**
 * The profile in force for this call. CHROME_PROFILE_DIR freezes the launch
 * environment, but connect can point TRUSTY_SQUIRE_PROFILE_DIR at the target
 * agent's profile before broker discovery. Read that override at call time so
 * discovery and custody address the same profile.
 */
export function currentProfileDir(): string {
  return resolveDefaultProfileDir(process.env.TRUSTY_SQUIRE_PROFILE_DIR, CHROME_PROFILE_DIR);
}

export function resolveDefaultProfileDir(
  configured?: string,
  fallback = join(homedir(), ".trusty-squire", "chrome-profile"),
  profilesRootDir?: string,
): string {
  const dir = configured?.trim();
  return !dir || isLegacyDefaultProfileDir(dir, profilesRootDir) ? fallback : dir;
}

export function isLegacyDefaultProfileDir(dir: string, profilesRootDir?: string): boolean {
  const legacy = join(namedProfilesRootDir(profilesRootDir), "default");
  return profilePathIdentity(dir) === profilePathIdentity(legacy);
}

/** Normalize a browser selection while retaining an explicit choice of the main profile. */
export function normalizeProfileSelection(profile?: string): string | undefined {
  const trimmed = profile?.trim();
  return trimmed === "" || trimmed === "default" ? "default" : profile;
}

/** Resolve symlinked ancestors even when the profile directory does not exist yet. */
export function profilePathIdentity(profileDir: string): string {
  const absolute = resolve(profileDir);
  const suffix: string[] = [];
  let candidate = absolute;
  for (;;) {
    try {
      return join(realpathSync.native(candidate), ...suffix.reverse());
    } catch {
      const parent = dirname(candidate);
      if (parent === candidate) return absolute;
      suffix.push(basename(candidate));
      candidate = parent;
    }
  }
}

/** The dev/ino + name of the profile's membership anchor for locking and
 * socket derivation. The anchor is the canonical parent directory plus the
 * profile directory's own name, so a profile directory that is REPLACED on
 * --force-relogin keeps one identity (its parent inode is untouched) and two
 * paths to one physical profile (bind mount, symlink, HOME override) resolve
 * to one anchor. The parent is created when missing, because the nearest
 * existing ancestor MOVES once an intermediate directory is created and the
 * identity must not drift between a first reader and a later one. Returns null
 * when no ancestor can be stat'd at all. */
export interface ProfileDeviceAnchor {
  dev: number;
  ino: number;
  name: string;
}

export function profileDeviceAnchor(profileDir: string): ProfileDeviceAnchor | null {
  const absolute = resolve(profileDir);
  // Make the canonical parent exist before reading its dev/ino. The nearest
  // existing ancestor MOVES once an intermediate directory is created, so a
  // caller that derives the identity before the profile's parent exists and a
  // caller that derives it after would disagree — two endpoints for one
  // profile. Best effort: a parent this process cannot create falls back to
  // the nearest existing ancestor below.
  try {
    mkdirSync(dirname(profilePathIdentity(absolute)), { recursive: true, mode: 0o700 });
  } catch {
    /* read-only or inaccessible parent: fall through to the nearest ancestor */
  }
  try {
    // The anchor is the canonical PARENT's dev/ino plus the profile
    // directory's own resolved name: symlinked aliases and bind-mounted paths
    // collapse to one anchor, and a --force-relogin REPLACEMENT of the profile
    // directory (a new inode at the same path) keeps this identity because the
    // parent is untouched.
    const resolvedProfile = realpathSync.native(absolute);
    const parent = dirname(resolvedProfile);
    const st = statSync(parent);
    return { dev: st.dev, ino: st.ino, name: basename(resolvedProfile) };
  } catch {
    // Neither the profile directory nor its newly canonical parent exists.
    // Anchor on the nearest existing ancestor, keeping the missing suffix so a
    // name still reads anchor → profile.
    const suffix: string[] = [basename(absolute)];
    let candidate = dirname(absolute);
    for (;;) {
      try {
        const canonical = realpathSync.native(candidate);
        const st = statSync(canonical);
        return { dev: st.dev, ino: st.ino, name: suffix.reverse().join("/") };
      } catch {
        const up = dirname(candidate);
        if (up === candidate) return null;
        suffix.push(basename(candidate));
        candidate = up;
      }
    }
  }
}

/** Create the parent of the canonical profile path if missing, so the device
 * anchor (parent dev/ino + name) is stable from the very first call. */
export function ensureProfileDeviceAnchor(profileDir: string): void {
  const parent = dirname(profilePathIdentity(profileDir));
  mkdirSync(parent, { recursive: true, mode: 0o700 });
}

/** One stable identity per physical profile: parent dev/ino plus the profile
 * directory's name. After --force-relogin replaces the profile directory this
 * still matches the old identity; two aliases of one directory render the
 * same identity. Falls back to the realpath string when no anchor exists. */
export function profileDeviceIdentity(profileDir: string): string {
  const anchor = profileDeviceAnchor(profileDir);
  return anchor === null
    ? `path:${profilePathIdentity(profileDir)}`
    : `${anchor.dev}:${anchor.ino}:${anchor.name}`;
}
