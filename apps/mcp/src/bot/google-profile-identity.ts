// google-profile-identity.ts — Broker-only reader for the signed-in Google
// account's own profile (legal or display name, birthday, home-address
// country). The REPL `page.fillIdentity()` call types these values into signup
// forms inside the broker; callers only learn which field was filled or which
// field is still missing, never the values themselves.

import { extractGoogleAccountEmail } from "./google-login.js";
import type {
  DiscoveredGoogleAccount,
  ProviderIdentityFetcher,
  ProviderIdentityFetchResponse,
} from "./provider-identity.js";

export const GOOGLE_IDENTITY_FIELDS = [
  "first_name",
  "last_name",
  "full_name",
  "birthday",
  "country",
] as const;
export type GoogleIdentityField = (typeof GOOGLE_IDENTITY_FIELDS)[number];

export interface GoogleProfileIdentity {
  readonly email: string;
  /** Legal name from `/profile/name`, or null when Google shows none. */
  readonly legalName: string | null;
  /** Display name from the account chip or the Name row. */
  readonly displayName: string | null;
  /** Birthday exactly as Google shows it. */
  readonly birthday: string | null;
  /** Country named explicitly in the home address; never inferred. */
  readonly country: string | null;
}

export type GoogleProfileUnavailableReason =
  | "ephemeral_context"
  | "not_signed_in"
  | "account_not_signed_in"
  | "ambiguous_account"
  | "account_mismatch"
  | "profile_unreadable";

export type GoogleProfileLookup =
  | {
      readonly status: "ok";
      readonly profile: GoogleProfileIdentity;
      /** True when both profile pages were read; partial reads are not cached. */
      readonly complete: boolean;
    }
  | { readonly status: "unavailable"; readonly reason: GoogleProfileUnavailableReason };

export type GoogleIdentityFillOutcome =
  | { readonly kind: "value"; readonly value: string }
  | {
      readonly kind: "needs_value";
      readonly reason: GoogleProfileUnavailableReason | "not_in_profile";
    };

const DEFAULT_MY_ACCOUNT_ORIGIN = "https://myaccount.google.com";

const PAGE_PATHS = {
  profile_name: /^(?:\/u\/(\d+))?\/profile\/name\/?$/,
  personal_info: /^(?:\/u\/(\d+))?\/personal-info\/?$/,
} as const;
type GoogleProfilePageKind = keyof typeof PAGE_PATHS;

// Row labels on the two My Account pages. A row's values end at the next label.
const ROW_LABELS = new Set([
  "profile picture",
  "name",
  "nickname",
  "legal name",
  "gender",
  "email",
  "phone",
  "birthday",
  "language",
  "home address",
  "work address",
  "other addresses",
]);

const UNSET_VALUE_RE = /^(?:not set|none|no nickname|add\b.*)$/i;

function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    if (lower.startsWith("#")) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    switch (lower) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default:
        return whole;
    }
  });
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A visible text run and the row (`<a>`, `<button>`, `<li>` or link/button
 * role) that encloses it, or null for text outside any row. */
export interface HtmlTextSegment {
  readonly text: string;
  readonly row: number | null;
}

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const ROW_TAGS = new Set(["a", "button", "li"]);
const ROW_ROLES = new Set(["link", "button", "listitem"]);

/** Visible text segments of an HTML document, in document order. */
export function htmlTextSegments(html: string): HtmlTextSegment[] {
  const body = html.replace(
    /<!--[\s\S]*?-->|<(script|style|head|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
    " ",
  );
  const segments: HtmlTextSegment[] = [];
  // Open elements: tag name and the row id they start, if they are a row.
  const stack: Array<{ tag: string; row: number | null }> = [];
  let nextRow = 0;
  const currentRow = (): number | null => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      const row = stack[i]!.row;
      if (row !== null) return row;
    }
    return null;
  };
  const tagRe = /<(\/)?([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|<[^>]*>/g;
  let cursor = 0;
  const pushText = (raw: string) => {
    const text = collapse(decodeEntities(raw));
    if (text.length > 0) segments.push({ text, row: currentRow() });
  };
  for (const match of body.matchAll(tagRe)) {
    const index = match.index ?? 0;
    if (index > cursor) pushText(body.slice(cursor, index));
    cursor = index + match[0].length;
    const rawTag = match[2];
    if (rawTag === undefined) continue;
    const tag = rawTag.toLowerCase();
    if (match[1] === "/") {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (match[4] === "/" || VOID_TAGS.has(tag)) continue;
    const role = /\srole\s*=\s*["']?([a-z]+)/i.exec(match[3] ?? "")?.[1]?.toLowerCase();
    const isRow = ROW_TAGS.has(tag) || (role !== undefined && ROW_ROLES.has(role));
    stack.push({ tag, row: isRow ? nextRow++ : null });
  }
  if (cursor < body.length) pushText(body.slice(cursor));
  return segments;
}

/**
 * Values of the row labelled `label`, up to `max` segments. Only text inside
 * the same row element as the label counts, so headings and the help text
 * around an empty row are never read as its value.
 */
function rowValues(segments: readonly HtmlTextSegment[], label: string, max: number): string[] {
  const wanted = label.toLowerCase();
  for (let i = 0; i < segments.length; i += 1) {
    const labelSegment = segments[i]!;
    if (labelSegment.row === null || labelSegment.text.toLowerCase() !== wanted) continue;
    const values: string[] = [];
    for (let j = i + 1; j < segments.length && values.length < max; j += 1) {
      const segment = segments[j]!;
      if (segment.row !== labelSegment.row) break;
      if (ROW_LABELS.has(segment.text.toLowerCase())) break;
      values.push(segment.text);
    }
    if (values.length > 0) return values;
  }
  return [];
}

function setValue(value: string | undefined): string | null {
  if (value === undefined) return null;
  const clean = collapse(value);
  if (clean.length === 0 || UNSET_VALUE_RE.test(clean)) return null;
  return clean;
}

export type GoogleProfilePageParse =
  | { readonly state: "signed_out" }
  | { readonly state: "unknown" }
  | { readonly state: "account_mismatch" }
  | {
      readonly state: "ok";
      readonly segments: readonly HtmlTextSegment[];
      readonly chipName: string | null;
    };

/**
 * Check a fetched My Account page belongs to `expectedEmail` and split it into
 * text segments. A sign-in redirect is `signed_out`; a page whose account chip
 * names another account is `account_mismatch`.
 */
export function parseGoogleProfilePage(
  page: ProviderIdentityFetchResponse,
  kind: GoogleProfilePageKind,
  expectedEmail: string,
  myAccountOrigin = DEFAULT_MY_ACCOUNT_ORIGIN,
): GoogleProfilePageParse {
  let url: URL;
  try {
    url = new URL(page.finalUrl);
  } catch {
    return { state: "unknown" };
  }
  if (
    url.origin === "https://accounts.google.com" &&
    /^\/(?:v\d+\/)?(?:signin|servicelogin|accountchooser)(?:\/|$)/i.test(url.pathname)
  ) {
    return { state: "signed_out" };
  }
  if (url.origin !== myAccountOrigin.replace(/\/+$/, "") || !PAGE_PATHS[kind].test(url.pathname)) {
    return { state: "unknown" };
  }
  if (page.status === 401 || page.status === 403) return { state: "signed_out" };
  if (page.status !== 200) return { state: "unknown" };

  let chipEmail: string | null = null;
  let chipName: string | null = null;
  for (const [, dq, sq] of page.bodyText.matchAll(
    /<(?:a|button)\b[^>]*\saria-label=(?:"(Google Account:[^"]+)"|'(Google Account:[^']+)')/gi,
  )) {
    const label = decodeEntities(dq ?? sq ?? "");
    const email = extractGoogleAccountEmail(label);
    if (email === null) continue;
    chipEmail = email;
    const name = /Google Account:([^()]*)\(/i.exec(label)?.[1];
    chipName = setValue(name);
    break;
  }
  if (chipEmail === null) return { state: "unknown" };
  if (chipEmail.toLowerCase() !== expectedEmail.trim().toLowerCase()) {
    return { state: "account_mismatch" };
  }
  return { state: "ok", segments: htmlTextSegments(page.bodyText), chipName };
}

let countryNames: Map<string, string> | null = null;

function countryNameIndex(): Map<string, string> {
  if (countryNames !== null) return countryNames;
  const index = new Map<string, string>();
  const display = new Intl.DisplayNames(["en"], { type: "region" });
  const nonCountries = new Set(["EU", "EZ", "UN", "QO", "XA", "XB", "ZZ"]);
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const a of letters) {
    for (const b of letters) {
      const code = `${a}${b}`;
      if (nonCountries.has(code)) continue;
      let name: string | undefined;
      try {
        name = display.of(code);
      } catch {
        name = undefined;
      }
      if (name === undefined || name === code) continue;
      index.set(name.toLowerCase(), name);
    }
  }
  const unitedStates = display.of("US") ?? "United States";
  const unitedKingdom = display.of("GB") ?? "United Kingdom";
  // Also a US state; an address ending in it does not name a country.
  index.delete("georgia");
  for (const alias of ["us", "u.s.", "usa", "u.s.a.", "united states of america"]) {
    index.set(alias, unitedStates);
  }
  for (const alias of ["uk", "u.k.", "great britain"]) {
    index.set(alias, unitedKingdom);
  }
  countryNames = index;
  return index;
}

/** The country an address names explicitly as its own part, or null. */
export function countryFromAddress(lines: readonly string[]): string | null {
  const index = countryNameIndex();
  let found: string | null = null;
  for (const line of lines) {
    const whole = index.get(collapse(line).toLowerCase());
    if (whole !== undefined) {
      found = whole;
      continue;
    }
    const parts = line.split(/[,\n]/).map((part) => collapse(part).toLowerCase());
    const last = parts[parts.length - 1];
    const match = last !== undefined ? index.get(last) : undefined;
    if (match !== undefined) found = match;
  }
  return found;
}

/**
 * Read the account's profile through a broker-only fetcher bound to the
 * browser profile's cookie jar. `/profile/name` supplies the legal name;
 * `/personal-info` supplies birthday and the home address.
 */
export async function readGoogleProfileIdentity(
  fetchText: ProviderIdentityFetcher,
  account: DiscoveredGoogleAccount,
  options: { readonly myAccountOrigin?: string; readonly signal?: AbortSignal } = {},
): Promise<GoogleProfileLookup> {
  const origin = (options.myAccountOrigin ?? DEFAULT_MY_ACCOUNT_ORIGIN).replace(/\/+$/, "");
  const slot = `/u/${account.authUserIndex}`;
  const parsePage = async (kind: GoogleProfilePageKind, path: string) => {
    if (options.signal?.aborted) return { state: "unknown" } as const;
    const page = await fetchText(`${origin}${slot}${path}?hl=en`).catch(() => null);
    if (page === null) return { state: "unknown" } as const;
    return parseGoogleProfilePage(page, kind, account.email, origin);
  };
  const namePage = await parsePage("profile_name", "/profile/name");
  const infoPage = await parsePage("personal_info", "/personal-info");
  const pages = [namePage, infoPage];
  if (pages.some((p) => p.state === "signed_out")) {
    return { status: "unavailable", reason: "not_signed_in" };
  }
  if (pages.some((p) => p.state === "account_mismatch")) {
    return { status: "unavailable", reason: "account_mismatch" };
  }
  if (namePage.state !== "ok" && infoPage.state !== "ok") {
    return { status: "unavailable", reason: "profile_unreadable" };
  }

  const nameSegments = namePage.state === "ok" ? namePage.segments : [];
  const infoSegments = infoPage.state === "ok" ? infoPage.segments : [];
  const displayName =
    (namePage.state === "ok" ? namePage.chipName : null) ??
    (infoPage.state === "ok" ? infoPage.chipName : null) ??
    setValue(rowValues(nameSegments, "Name", 1)[0]) ??
    setValue(rowValues(infoSegments, "Name", 1)[0]);
  const homeAddress = rowValues(infoSegments, "Home address", 4)
    .map((line) => setValue(line))
    .filter((line): line is string => line !== null);

  return {
    status: "ok",
    complete: namePage.state === "ok" && infoPage.state === "ok",
    profile: {
      email: account.email,
      legalName: setValue(rowValues(nameSegments, "Legal name", 1)[0]),
      displayName,
      birthday: setValue(rowValues(infoSegments, "Birthday", 1)[0]),
      country: countryFromAddress(homeAddress),
    },
  };
}

/**
 * Pick the Google account a signup uses: the caller's `requested` email, the
 * only signed-in account, the pinned default, or the most recent recorded
 * sign-in. Several accounts with none of these is ambiguous.
 */
export function selectGoogleProfileAccount(input: {
  readonly accounts: readonly DiscoveredGoogleAccount[];
  readonly requested?: string;
  readonly preferredEmail?: string | null;
  readonly signIns?: Readonly<Record<string, string>>;
}):
  | { readonly ok: true; readonly account: DiscoveredGoogleAccount }
  | { readonly ok: false; readonly reason: GoogleProfileUnavailableReason } {
  const byEmail = (email: string | null | undefined) => {
    if (email === null || email === undefined) return undefined;
    const wanted = email.trim().toLowerCase();
    return input.accounts.find((account) => account.email.toLowerCase() === wanted);
  };
  if (input.accounts.length === 0) return { ok: false, reason: "not_signed_in" };
  if (input.requested !== undefined) {
    const match = byEmail(input.requested);
    return match !== undefined
      ? { ok: true, account: match }
      : { ok: false, reason: "account_not_signed_in" };
  }
  if (input.accounts.length === 1) return { ok: true, account: input.accounts[0]! };
  const preferred = byEmail(input.preferredEmail);
  if (preferred !== undefined) return { ok: true, account: preferred };
  // Connecting a multi-account profile records one timestamp for every account,
  // so a tie for the latest sign-in is ambiguous, not a choice.
  let latest: DiscoveredGoogleAccount[] = [];
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const account of input.accounts) {
    const raw = input.signIns?.[account.email.toLowerCase()];
    const ms = raw !== undefined ? Date.parse(raw) : Number.NaN;
    if (!Number.isFinite(ms)) continue;
    if (ms > latestMs) {
      latest = [account];
      latestMs = ms;
    } else if (ms === latestMs) {
      latest.push(account);
    }
  }
  return latest.length === 1
    ? { ok: true, account: latest[0]! }
    : { ok: false, reason: "ambiguous_account" };
}

function splitName(full: string): { first: string; last: string | null } {
  const parts = full.split(" ").filter((part) => part.length > 0);
  return {
    first: parts[0] ?? full,
    last: parts.length > 1 ? parts[parts.length - 1]! : null,
  };
}

/** The profile value for `field`, or null when the profile does not show it. */
export function googleIdentityFieldValue(
  profile: GoogleProfileIdentity,
  field: GoogleIdentityField,
): string | null {
  const name = profile.legalName ?? profile.displayName;
  switch (field) {
    case "full_name":
      return name;
    case "first_name":
      return name !== null ? splitName(name).first : null;
    case "last_name":
      return name !== null ? splitName(name).last : null;
    case "birthday":
      return profile.birthday;
    case "country":
      return profile.country;
  }
}

export function googleIdentityFillOutcome(
  lookup: GoogleProfileLookup,
  field: GoogleIdentityField,
): GoogleIdentityFillOutcome {
  if (lookup.status !== "ok") return { kind: "needs_value", reason: lookup.reason };
  const value = googleIdentityFieldValue(lookup.profile, field);
  return value !== null
    ? { kind: "value", value }
    : { kind: "needs_value", reason: "not_in_profile" };
}
