// provider-identity.ts — Broker-owned discovery of signed-in provider
// identities (Google multi-login slots, GitHub multi-account switcher + active
// account) and per-profile / per-identity sign-in recency so agents and SDK
// callers get a deterministic default when multiple accounts or profiles exist.
//
// Default rule when ambiguous: the latest signed-in profile/account wins unless
// explicitly overridden by the user or caller. Secret cookies, tokens, and
// inbox contents never leave the broker.

import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readBrokerAccountBinding } from "./broker/account-binding.js";
import { gmailFeedAccountEmail, googleAccountFromAccountPage } from "./google-login.js";
import {
  NAMED_PROFILE_SLUG_PATTERN,
  namedProfilesRootDir,
  resolveNamedProfileDir,
} from "./profile-path.js";

export interface GoogleAccountIdentity {
  readonly email: string;
  /** Zero-based Google multi-login slot index (`/u/<authUserIndex>/`). */
  readonly authUserIndex: number;
  /** True for the default Google account when ambiguous (explicit pin, latest sign-in, or highest slot fallback). */
  readonly isDefault: boolean;
}

export interface GitHubAccountIdentity {
  readonly username: string;
  /** True for the default GitHub account when ambiguous (explicit pin, latest sign-in, or active account fallback). */
  readonly isDefault: boolean;
}

export interface ProfileSummary {
  /** Managed named profile slug, or `null` for the default profile. */
  readonly name: string | null;
  /** ISO-8601 timestamp of the most recent completed sign-in on this profile, if recorded. */
  readonly signedInAt: string | null;
  /** True for the profile selected by default when the caller omits `profile`. */
  readonly isDefault: boolean;
  readonly defaultGoogleEmail?: string;
  readonly defaultGitHubUsername?: string;
}

export interface ProfileProviderIdentities {
  /** Active named profile slug, or `null` for the default profile or an ephemeral session. */
  readonly profile: string | null;
  /** True when the active session runs in an isolated ephemeral BrowserContext. */
  readonly ephemeral: boolean;
  /** Signed-in Google accounts discovered in this browser profile, ordered by `/u/<n>/` slot. */
  readonly google: readonly GoogleAccountIdentity[];
  /** Default Google account email to select when ambiguous, or `null` if none signed in. */
  readonly defaultGoogleEmail: string | null;
  /** Signed-in GitHub account(s) discovered in this browser profile. */
  readonly github: readonly GitHubAccountIdentity[];
  /** Default GitHub username to select when ambiguous, or `null` if none signed in. */
  readonly defaultGitHubUsername: string | null;
  /** Known managed profiles compatible with the caller's account (never present on ephemeral sessions; filesystem paths are never exposed). */
  readonly profiles?: readonly ProfileSummary[];
}

export interface ProfileSignInRecord {
  readonly version: 1;
  readonly signedInAt: string;
  readonly accountId?: string;
  readonly defaultGoogleEmail?: string;
  readonly defaultGitHubUsername?: string;
  /** Most recent recorded sign-in ISO-8601 timestamp per lowercased Google account email. */
  readonly googleSignIns?: Readonly<Record<string, string>>;
  /** Most recent recorded sign-in ISO-8601 timestamp per lowercased GitHub username. */
  readonly githubSignIns?: Readonly<Record<string, string>>;
}

export interface DiscoveredGoogleAccount {
  readonly email: string;
  readonly authUserIndex: number;
}

export interface DiscoveredGitHubAccounts {
  readonly usernames: readonly string[];
  readonly activeUsername: string | null;
}

export interface ProviderIdentityFetchResponse {
  readonly status: number;
  readonly finalUrl: string;
  readonly bodyText: string;
}

export type ProviderIdentityFetcher = (
  url: string,
) => Promise<ProviderIdentityFetchResponse | null>;

export interface ProviderIdentityCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  /** Cookie expiry in Unix seconds (0 or negative for session cookies). */
  readonly expires?: number;
}

export const PROFILE_SIGNIN_RECORD_FILENAME = "trusty-squire-profile-signin.json";
export const MAX_GOOGLE_ACCOUNT_SLOTS = 10;
export const DEFAULT_MAX_CONSECUTIVE_INCONCLUSIVE_GOOGLE_SLOTS = 2;

const GITHUB_USERNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function profileSignInRecordPath(profileDir: string): string {
  return join(profileDir, PROFILE_SIGNIN_RECORD_FILENAME);
}

function sanitizeOptionalEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return EMAIL_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeOptionalGitHubUsername(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return GITHUB_USERNAME_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeRecencyMap(
  raw: unknown,
  sanitizeKey: (value: unknown) => string | undefined,
): Record<string, string> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = sanitizeKey(key);
    if (cleanKey === undefined || typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      continue;
    }
    out[cleanKey.toLowerCase()] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function readProfileSignInRecord(
  profileDir: string,
): Promise<ProfileSignInRecord | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(profileSignInRecordPath(profileDir), "utf8"));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1 || typeof record.signedInAt !== "string") return null;
  if (Number.isNaN(Date.parse(record.signedInAt))) return null;
  const accountId =
    typeof record.accountId === "string" && record.accountId.trim().length > 0
      ? record.accountId.trim()
      : undefined;
  const defaultGoogleEmail = sanitizeOptionalEmail(record.defaultGoogleEmail);
  const defaultGitHubUsername = sanitizeOptionalGitHubUsername(record.defaultGitHubUsername);
  const googleSignIns = sanitizeRecencyMap(record.googleSignIns, sanitizeOptionalEmail);
  const githubSignIns = sanitizeRecencyMap(record.githubSignIns, sanitizeOptionalGitHubUsername);
  return {
    version: 1,
    signedInAt: record.signedInAt,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(defaultGoogleEmail !== undefined ? { defaultGoogleEmail } : {}),
    ...(defaultGitHubUsername !== undefined ? { defaultGitHubUsername } : {}),
    ...(googleSignIns !== undefined ? { googleSignIns } : {}),
    ...(githubSignIns !== undefined ? { githubSignIns } : {}),
  };
}

/**
 * Atomically persist a profile's most recent sign-in metadata (`0o600`),
 * including optional per-identity sign-in timestamps for Google and GitHub.
 * Preserves previously recorded timestamps and pinned defaults unless replaced
 * or explicitly cleared with `null`.
 */
export async function recordProfileSignIn(
  profileDir: string,
  input: {
    readonly signedInAt?: string;
    readonly accountId?: string;
    readonly defaultGoogleEmail?: string | null;
    readonly defaultGitHubUsername?: string | null;
    readonly signedInGoogleEmail?: string;
    readonly signedInGoogleEmails?: readonly string[];
    readonly signedInGitHubUsername?: string;
    readonly signedInGitHubUsernames?: readonly string[];
  } = {},
): Promise<ProfileSignInRecord> {
  const existing = await readProfileSignInRecord(profileDir);
  const signedInAt =
    input.signedInAt !== undefined && !Number.isNaN(Date.parse(input.signedInAt))
      ? input.signedInAt
      : new Date().toISOString();
  const accountId =
    input.accountId !== undefined && input.accountId.trim().length > 0
      ? input.accountId.trim()
      : existing?.accountId;
  const defaultGoogleEmail =
    input.defaultGoogleEmail === null
      ? undefined
      : (sanitizeOptionalEmail(input.defaultGoogleEmail) ?? existing?.defaultGoogleEmail);
  const defaultGitHubUsername =
    input.defaultGitHubUsername === null
      ? undefined
      : (sanitizeOptionalGitHubUsername(input.defaultGitHubUsername) ??
        existing?.defaultGitHubUsername);

  const googleSignIns: Record<string, string> = { ...(existing?.googleSignIns ?? {}) };
  for (const rawEmail of [
    ...(input.signedInGoogleEmail !== undefined ? [input.signedInGoogleEmail] : []),
    ...(input.signedInGoogleEmails ?? []),
  ]) {
    const email = sanitizeOptionalEmail(rawEmail);
    if (email !== undefined) {
      googleSignIns[email.toLowerCase()] = signedInAt;
    }
  }

  const githubSignIns: Record<string, string> = { ...(existing?.githubSignIns ?? {}) };
  for (const rawUsername of [
    ...(input.signedInGitHubUsername !== undefined ? [input.signedInGitHubUsername] : []),
    ...(input.signedInGitHubUsernames ?? []),
  ]) {
    const username = sanitizeOptionalGitHubUsername(rawUsername);
    if (username !== undefined) {
      githubSignIns[username.toLowerCase()] = signedInAt;
    }
  }

  const next: ProfileSignInRecord = {
    version: 1,
    signedInAt,
    ...(accountId !== undefined ? { accountId } : {}),
    ...(defaultGoogleEmail !== undefined ? { defaultGoogleEmail } : {}),
    ...(defaultGitHubUsername !== undefined ? { defaultGitHubUsername } : {}),
    ...(Object.keys(googleSignIns).length > 0 ? { googleSignIns } : {}),
    ...(Object.keys(githubSignIns).length > 0 ? { githubSignIns } : {}),
  };

  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  const target = profileSignInRecordPath(profileDir);
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try {
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
  return next;
}

export interface ResolveDefaultDurableProfileOptions {
  readonly defaultProfileDir: string;
  readonly profilesRootDir?: string;
  readonly accountId?: string | null;
  /**
   * When true, the user explicitly pinned `defaultProfileDir` (distinct from
   * normal broker startup configuration), so do not redirect to a named profile.
   */
  readonly pinDefaultProfileDir?: boolean;
}

export interface ResolvedDefaultDurableProfile {
  readonly profileDir: string;
  readonly profile: string | null;
  readonly profiles: readonly ProfileSummary[];
}

interface CandidateProfile {
  readonly name: string | null;
  readonly dir: string;
  readonly record: ProfileSignInRecord | null;
  readonly signedInMs: number;
}

/**
 * Resolve which durable Chrome profile should be used when a session open omits
 * `profile`. Unless `pinDefaultProfileDir` is set, the compatible profile with
 * the most recent recorded sign-in wins (default profile breaks ties and serves
 * as the fallback when no sign-in timestamps exist).
 */
export async function resolveDefaultDurableProfile(
  options: ResolveDefaultDurableProfileOptions,
): Promise<ResolvedDefaultDurableProfile> {
  const candidates: CandidateProfile[] = [];
  const accountId =
    typeof options.accountId === "string" && options.accountId.trim().length > 0
      ? options.accountId.trim()
      : null;

  const isCompatible = async (dir: string): Promise<boolean> => {
    if (accountId === null) return true;
    const bound = await readBrokerAccountBinding(dir);
    return bound === null || bound === accountId;
  };

  const defaultRecord = await readProfileSignInRecord(options.defaultProfileDir);
  const defaultSignedInMs =
    defaultRecord !== null ? Date.parse(defaultRecord.signedInAt) : Number.NEGATIVE_INFINITY;
  const defaultCandidate: CandidateProfile = {
    name: null,
    dir: options.defaultProfileDir,
    record: defaultRecord,
    signedInMs: Number.isFinite(defaultSignedInMs) ? defaultSignedInMs : Number.NEGATIVE_INFINITY,
  };
  const defaultCompatible = await isCompatible(options.defaultProfileDir);
  if (defaultCompatible) {
    candidates.push(defaultCandidate);
  }

  const root = namedProfilesRootDir(options.profilesRootDir);
  let entries: Array<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }> = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    entries = [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!NAMED_PROFILE_SLUG_PATTERN.test(entry.name)) continue;
    let dir: string;
    try {
      dir = resolveNamedProfileDir(entry.name, { profilesRootDir: root });
    } catch {
      continue;
    }
    if (dir === options.defaultProfileDir) continue;
    if (!(await isCompatible(dir))) continue;
    const record = await readProfileSignInRecord(dir);
    const signedInMs = record !== null ? Date.parse(record.signedInAt) : Number.NEGATIVE_INFINITY;
    candidates.push({
      name: entry.name,
      dir,
      record,
      signedInMs: Number.isFinite(signedInMs) ? signedInMs : Number.NEGATIVE_INFINITY,
    });
  }

  let selected: CandidateProfile = defaultCandidate;
  if (options.pinDefaultProfileDir !== true) {
    let best: CandidateProfile | null = null;
    for (const candidate of candidates) {
      if (!Number.isFinite(candidate.signedInMs)) continue;
      if (
        best === null ||
        candidate.signedInMs > best.signedInMs ||
        (candidate.signedInMs === best.signedInMs && candidate.name === null)
      ) {
        best = candidate;
      }
    }
    if (best !== null) {
      selected = best;
    } else if (!defaultCompatible && candidates.length > 0) {
      selected = candidates[0]!;
    }
  }

  const ordered = [...candidates].sort((a, b) => {
    const aHas = Number.isFinite(a.signedInMs);
    const bHas = Number.isFinite(b.signedInMs);
    if (aHas && bHas && a.signedInMs !== b.signedInMs) return b.signedInMs - a.signedInMs;
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (a.name === null && b.name !== null) return -1;
    if (a.name !== null && b.name === null) return 1;
    return (a.name ?? "").localeCompare(b.name ?? "");
  });

  const profiles: ProfileSummary[] = ordered.map((candidate) => ({
    name: candidate.name,
    signedInAt: candidate.record?.signedInAt ?? null,
    isDefault: candidate.dir === selected.dir,
    ...(candidate.record?.defaultGoogleEmail !== undefined
      ? { defaultGoogleEmail: candidate.record.defaultGoogleEmail }
      : {}),
    ...(candidate.record?.defaultGitHubUsername !== undefined
      ? { defaultGitHubUsername: candidate.record.defaultGitHubUsername }
      : {}),
  }));

  return {
    profileDir: selected.dir,
    profile: selected.name,
    profiles,
  };
}

function mailSlotIndexFromUrl(rawUrl: string): number | null {
  try {
    const pathname = new URL(rawUrl).pathname;
    const match = /^\/mail\/u\/(\d+)(?:\/|$)/.exec(pathname);
    return match?.[1] !== undefined ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Probe Google multi-login slots (`/u/0/`, `/u/1/`, ...) through a broker-only
 * fetcher bound to the browser profile's cookie jar.
 *
 * Early termination is reserved for confirmed end-of-list responses (signed-out
 * redirect/401/403 on MyAccount, out-of-range slot bounce, or duplicate email).
 * Inconclusive probes (network/5xx/unknown) continue bounded probing so a
 * transient failure in one slot never hides working accounts in later slots.
 */
export async function discoverGoogleAccounts(
  fetchText: ProviderIdentityFetcher,
  options: {
    readonly maxSlots?: number;
    readonly maxConsecutiveInconclusive?: number;
    readonly gmailOrigin?: string;
    readonly myAccountOrigin?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<DiscoveredGoogleAccount[]> {
  const maxSlots = Math.max(1, Math.min(options.maxSlots ?? MAX_GOOGLE_ACCOUNT_SLOTS, 20));
  const maxConsecutiveInconclusive = Math.max(
    1,
    Math.min(
      options.maxConsecutiveInconclusive ?? DEFAULT_MAX_CONSECUTIVE_INCONCLUSIVE_GOOGLE_SLOTS,
      maxSlots,
    ),
  );
  const gmailOrigin = (options.gmailOrigin ?? "https://mail.google.com").replace(/\/+$/, "");
  const myAccountOrigin = (options.myAccountOrigin ?? "https://myaccount.google.com").replace(
    /\/+$/,
    "",
  );
  const accounts: DiscoveredGoogleAccount[] = [];
  const seenEmails = new Set<string>();
  let consecutiveInconclusive = 0;

  for (let index = 0; index < maxSlots; index += 1) {
    if (options.signal?.aborted) break;

    let resolvedEmail: string | null = null;
    let slotBounced = false;

    const feed = await fetchText(`${gmailOrigin}/mail/u/${index}/feed/atom`).catch(() => null);
    if (options.signal?.aborted) break;
    if (feed !== null) {
      const landedSlot = mailSlotIndexFromUrl(feed.finalUrl);
      if (index > 0 && landedSlot !== null && landedSlot !== index) {
        slotBounced = true;
      } else {
        resolvedEmail = gmailFeedAccountEmail(feed.status, feed.bodyText);
      }
    }
    if (slotBounced) break;

    if (resolvedEmail === null) {
      const accountPage = await fetchText(
        `${myAccountOrigin}/u/${index}/personal-info?hl=en`,
      ).catch(() => null);
      if (options.signal?.aborted) break;
      if (accountPage === null) {
        consecutiveInconclusive += 1;
        if (consecutiveInconclusive >= maxConsecutiveInconclusive) break;
        continue;
      }
      const probed = googleAccountFromAccountPage(
        accountPage.status,
        accountPage.finalUrl,
        accountPage.bodyText,
        myAccountOrigin,
      );
      if (probed.state === "signed_out") break;
      if (probed.state === "unknown") {
        consecutiveInconclusive += 1;
        if (consecutiveInconclusive >= maxConsecutiveInconclusive) break;
        continue;
      }
      if (index > 0 && probed.authUserIndex !== index) break;
      resolvedEmail = probed.email;
    }

    consecutiveInconclusive = 0;
    const normalized = resolvedEmail.trim().toLowerCase();
    if (seenEmails.has(normalized)) break;
    seenEmails.add(normalized);
    accounts.push({ email: resolvedEmail.trim(), authUserIndex: index });
  }

  return accounts;
}

/**
 * Extract the active signed-in GitHub username from GitHub's non-secret
 * `dotcom_user` cookie (never inspects or returns `user_session` or tokens).
 */
export function extractGitHubUsernameFromCookies(
  cookies: readonly ProviderIdentityCookie[],
  nowSec = Date.now() / 1000,
): string | null {
  for (const cookie of cookies) {
    if (cookie.name !== "dotcom_user") continue;
    const host = cookie.domain.replace(/^\./, "").toLowerCase();
    if (host !== "github.com" && !host.endsWith(".github.com")) continue;
    if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires <= nowSec) {
      continue;
    }
    const username = sanitizeOptionalGitHubUsername(cookie.value);
    if (username !== undefined) return username;
  }
  return null;
}

function hasGitHubSessionCookie(
  cookies: readonly ProviderIdentityCookie[],
  nowSec = Date.now() / 1000,
): boolean {
  for (const cookie of cookies) {
    const host = cookie.domain.replace(/^\./, "").toLowerCase();
    if (host !== "github.com" && !host.endsWith(".github.com")) continue;
    if (typeof cookie.expires === "number" && cookie.expires > 0 && cookie.expires <= nowSec) {
      continue;
    }
    if (
      cookie.name === "dotcom_user" ||
      cookie.name === "saved_user_sessions" ||
      cookie.name === "user_session" ||
      (cookie.name === "logged_in" && cookie.value.toLowerCase() === "yes")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Extract signed-in GitHub usernames from a server-rendered GitHub account
 * switcher or device `select_account` HTML document. Never inspects tokens or
 * secrets; strictly validates every extracted handle against GitHub's username
 * grammar.
 */
export function extractGitHubAccountsFromSwitcherHtml(
  status: number,
  finalUrl: string,
  bodyText: string,
  expectedOrigin = "https://github.com",
): string[] {
  if (status !== 200) return [];
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(finalUrl);
  } catch {
    return [];
  }
  if (parsedUrl.origin !== expectedOrigin.replace(/\/+$/, "")) return [];
  const path = parsedUrl.pathname.toLowerCase();
  if (path === "/login" || path.startsWith("/session")) return [];

  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const clean = sanitizeOptionalGitHubUsername(raw);
    if (clean === undefined) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(clean);
  };

  // Match explicit login/account-switcher attributes and inputs in GitHub's
  // `/account_switcher` and `/login/device/select_account` markup, preserving
  // HTML document order.
  const patterns: RegExp[] = [
    /<(?:input|button)\b[^>]*\bname=["']login["'][^>]*\bvalue=["']([^"']+)["']/gi,
    /<(?:input|button)\b[^>]*\bvalue=["']([^"']+)["'][^>]*\bname=["']login["']/gi,
    /\bdata-(?:account-)?login=["']([^"']+)["']/gi,
    /\baria-label=["'](?:Switch to|Continue as)\s+@?([^"'\s]+)["']/gi,
    /<meta\b[^>]*\bname=["']user-login["'][^>]*\bcontent=["']([^"']+)["']/gi,
    /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["']user-login["']/gi,
  ];
  const matches: Array<{ index: number; value: string }> = [];
  for (const pattern of patterns) {
    for (const match of bodyText.matchAll(pattern)) {
      if (match[1] !== undefined) {
        matches.push({ index: match.index ?? 0, value: match[1] });
      }
    }
  }
  matches.sort((a, b) => a.index - b.index);
  for (const item of matches) add(item.value);
  return found;
}

/**
 * Discover all signed-in GitHub accounts in the browser profile by combining
 * the active `dotcom_user` cookie with GitHub's server-rendered account
 * switcher / `select_account` pages. Makes zero network calls when no GitHub
 * session cookie is present (unless a custom test `githubOrigin` is provided).
 */
export async function discoverGitHubAccounts(
  fetchText: ProviderIdentityFetcher,
  cookies: readonly ProviderIdentityCookie[],
  options: {
    readonly githubOrigin?: string;
    readonly signal?: AbortSignal;
    readonly nowSec?: number;
  } = {},
): Promise<DiscoveredGitHubAccounts> {
  const activeUsername = extractGitHubUsernameFromCookies(cookies, options.nowSec);
  const customOrigin = options.githubOrigin !== undefined;
  const githubOrigin = (options.githubOrigin ?? "https://github.com").replace(/\/+$/, "");

  const usernames: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    const clean = sanitizeOptionalGitHubUsername(raw);
    if (clean === undefined) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    usernames.push(clean);
  };

  if (customOrigin || hasGitHubSessionCookie(cookies, options.nowSec)) {
    for (const path of ["/account_switcher", "/login/device/select_account"]) {
      if (options.signal?.aborted) break;
      const res = await fetchText(`${githubOrigin}${path}`).catch(() => null);
      if (res === null) continue;
      const extracted = extractGitHubAccountsFromSwitcherHtml(
        res.status,
        res.finalUrl,
        res.bodyText,
        githubOrigin,
      );
      for (const name of extracted) add(name);
      if (extracted.length > 0) break;
    }
  }

  add(activeUsername);
  return { usernames, activeUsername };
}

function selectByRecency<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  recencyMap: Readonly<Record<string, string>> | undefined,
  tieBreaker: (a: T, b: T) => number,
): T | undefined {
  if (recencyMap === undefined) return undefined;
  let best: T | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const rawTs = recencyMap[keyOf(item).toLowerCase()];
    if (rawTs === undefined) continue;
    const ms = Date.parse(rawTs);
    if (!Number.isFinite(ms)) continue;
    if (best === undefined || ms > bestMs || (ms === bestMs && tieBreaker(item, best) > 0)) {
      best = item;
      bestMs = ms;
    }
  }
  return best;
}

/**
 * Build the caller-facing `ProfileProviderIdentities` response.
 *
 * Default selection priority when multiple accounts are signed in:
 * 1. Explicit user pin (`preferredGoogleEmail` / `preferredGitHubUsername`), if live.
 * 2. Latest per-identity recorded sign-in timestamp (`googleSignIns` / `githubSignIns`).
 * 3. Deterministic fallback for profiles predating recency metadata:
 *    - Google: highest live `/u/<n>/` slot index.
 *    - GitHub: active `dotcom_user` (`activeGitHubUsername`), else last discovered handle.
 *
 * Ephemeral sessions return a strictly isolated empty result with no durable
 * profile summaries attached.
 */
export function buildProfileProviderIdentities(input: {
  readonly profile: string | null;
  readonly ephemeral: boolean;
  readonly googleAccounts: readonly DiscoveredGoogleAccount[];
  readonly githubUsernames: readonly string[];
  readonly activeGitHubUsername?: string | null;
  readonly preferredGoogleEmail?: string | null;
  readonly preferredGitHubUsername?: string | null;
  readonly googleSignIns?: Readonly<Record<string, string>>;
  readonly githubSignIns?: Readonly<Record<string, string>>;
  readonly profiles?: readonly ProfileSummary[];
}): ProfileProviderIdentities {
  if (input.ephemeral) {
    return {
      profile: null,
      ephemeral: true,
      google: [],
      defaultGoogleEmail: null,
      github: [],
      defaultGitHubUsername: null,
    };
  }

  const dedupGoogle: DiscoveredGoogleAccount[] = [];
  const seenGoogle = new Set<string>();
  for (const account of [...input.googleAccounts].sort(
    (a, b) => a.authUserIndex - b.authUserIndex,
  )) {
    const email = sanitizeOptionalEmail(account.email);
    if (email === undefined) continue;
    const key = email.toLowerCase();
    if (seenGoogle.has(key)) continue;
    seenGoogle.add(key);
    dedupGoogle.push({ email, authUserIndex: account.authUserIndex });
  }

  const preferredGoogle = sanitizeOptionalEmail(input.preferredGoogleEmail)?.toLowerCase();
  const preferredGoogleMatch =
    preferredGoogle !== undefined
      ? dedupGoogle.find((a) => a.email.toLowerCase() === preferredGoogle)
      : undefined;
  const mostRecentGoogle = selectByRecency(
    dedupGoogle,
    (a) => a.email,
    input.googleSignIns,
    (a, b) => a.authUserIndex - b.authUserIndex,
  );
  // Deterministic fallback when no per-identity recency exists: highest `/u/<n>/` slot.
  const defaultGoogle =
    preferredGoogleMatch ??
    mostRecentGoogle ??
    (dedupGoogle.length > 0 ? dedupGoogle[dedupGoogle.length - 1] : undefined);

  const google: GoogleAccountIdentity[] = dedupGoogle.map((account) => ({
    email: account.email,
    authUserIndex: account.authUserIndex,
    isDefault: defaultGoogle !== undefined && account.authUserIndex === defaultGoogle.authUserIndex,
  }));

  const dedupGitHub: string[] = [];
  const seenGitHub = new Set<string>();
  for (const raw of input.githubUsernames) {
    const username = sanitizeOptionalGitHubUsername(raw);
    if (username === undefined) continue;
    const key = username.toLowerCase();
    if (seenGitHub.has(key)) continue;
    seenGitHub.add(key);
    dedupGitHub.push(username);
  }
  const activeGitHub = sanitizeOptionalGitHubUsername(input.activeGitHubUsername);
  if (activeGitHub !== undefined && !seenGitHub.has(activeGitHub.toLowerCase())) {
    seenGitHub.add(activeGitHub.toLowerCase());
    dedupGitHub.push(activeGitHub);
  }

  const preferredGitHub = sanitizeOptionalGitHubUsername(
    input.preferredGitHubUsername,
  )?.toLowerCase();
  const preferredGitHubMatch =
    preferredGitHub !== undefined
      ? dedupGitHub.find((u) => u.toLowerCase() === preferredGitHub)
      : undefined;
  const activeGitHubMatch =
    activeGitHub !== undefined
      ? dedupGitHub.find((u) => u.toLowerCase() === activeGitHub.toLowerCase())
      : undefined;
  const mostRecentGitHub = selectByRecency(
    dedupGitHub,
    (u) => u,
    input.githubSignIns,
    (a, b) => {
      const aActive = activeGitHub !== undefined && a.toLowerCase() === activeGitHub.toLowerCase();
      const bActive = activeGitHub !== undefined && b.toLowerCase() === activeGitHub.toLowerCase();
      if (aActive !== bActive) return aActive ? 1 : -1;
      return dedupGitHub.indexOf(a) - dedupGitHub.indexOf(b);
    },
  );
  const defaultGitHub =
    preferredGitHubMatch ??
    mostRecentGitHub ??
    activeGitHubMatch ??
    (dedupGitHub.length > 0 ? dedupGitHub[dedupGitHub.length - 1] : undefined);

  const github: GitHubAccountIdentity[] = dedupGitHub.map((username) => ({
    username,
    isDefault:
      defaultGitHub !== undefined && username.toLowerCase() === defaultGitHub.toLowerCase(),
  }));

  return {
    profile: input.profile,
    ephemeral: false,
    google,
    defaultGoogleEmail: defaultGoogle?.email ?? null,
    github,
    defaultGitHubUsername: defaultGitHub ?? null,
    ...(input.profiles !== undefined ? { profiles: input.profiles } : {}),
  };
}
