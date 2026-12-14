import { setTimeout as delay } from "node:timers/promises";
import { getDomain } from "tldts";
import type { GoogleAccountIdentity } from "./provider-identity.js";

export interface GmailVerificationOptions {
  /** When the provider was asked to send the message, in Unix milliseconds. */
  readonly since?: number | undefined;
  readonly recipient?: string | undefined;
  /** Optional signed-in Google accounts discovered in this browser profile. */
  readonly accounts?: readonly GoogleAccountIdentity[] | undefined;
}

export type GmailVerificationResult =
  | { readonly status: "available"; readonly value: string }
  | { readonly status: "unavailable" | "ambiguous" | "signed_out" | "disabled" };

export type GmailVerificationReader = (
  kind: "code" | "link",
  origin: string,
  options: GmailVerificationOptions,
  signal: AbortSignal,
) => Promise<GmailVerificationResult>;

interface MailRow {
  selector: string;
  sender: string;
  subject: string;
  date: string;
}

interface MailMessage {
  sender: string;
  date: string;
  recipients: string[];
  body: string;
  links: Array<{ url: string; text: string }>;
}

interface GmailTab {
  navigate(url: string): Promise<void>;
  evaluate<T>(script: () => T): Promise<T>;
  readonly gmailOrigin?: string;
}

const DEFAULT_GMAIL_ORIGIN = "https://mail.google.com";
const MAX_AGE_MS = 15 * 60_000;
const MAX_THREADS = 10;

export function gmailSlotBaseUrl(
  authUserIndex: number,
  gmailOrigin = DEFAULT_GMAIL_ORIGIN,
): string {
  const index = Number.isInteger(authUserIndex) && authUserIndex >= 0 ? authUserIndex : 0;
  return `${gmailOrigin.replace(/\/+$/, "")}/mail/u/${index}/`;
}

/**
 * Choose which Google multi-login slot index(es) to search for a verification
 * email. An explicit `recipient` pins to its matching signed-in account slot;
 * when `recipient` is omitted, the default (latest signed-in) slot is searched
 * first, followed by remaining signed-in slots from newest to oldest.
 */
export function selectGmailVerificationSlots(
  accounts: readonly GoogleAccountIdentity[] | undefined,
  recipient?: string,
): number[] | "recipient_not_signed_in" {
  if (accounts === undefined || accounts.length === 0) return [0];
  const normalizedRecipient = recipient?.trim().toLowerCase();
  if (normalizedRecipient !== undefined && normalizedRecipient.length > 0) {
    const matched = accounts.find(
      (account) => account.email.trim().toLowerCase() === normalizedRecipient,
    );
    return matched !== undefined ? [matched.authUserIndex] : "recipient_not_signed_in";
  }
  const ordered = [...accounts].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return b.authUserIndex - a.authUserIndex;
  });
  const slots: number[] = [];
  for (const account of ordered) {
    if (!slots.includes(account.authUserIndex)) {
      slots.push(account.authUserIndex);
    }
  }
  return slots.length > 0 ? slots : [0];
}

// These DOM readers and the search/All Mail fallback come from the
// pre-cutover capture/verification.ts and BrowserController Gmail reader.
// Each callback also verifies the origin inside the document being read.
function readListing() {
  if (location.origin !== "https://mail.google.com") return null;
  return {
    retry: /#2014|encountered a problem|retrying in\s*\d+|no messages matched your search/i.test(
      document.body?.innerText ?? "",
    ),
    rows: Array.from(document.querySelectorAll<HTMLElement>("tr.zA"))
      .filter((row) => row.getClientRects().length > 0)
      .map((row, index): MailRow => {
        row.setAttribute("data-ts-mail-row", String(index));
        return {
          selector: `[data-ts-mail-row="${index}"]`,
          sender: row.querySelector("span.zF[email], span[email]")?.getAttribute("email") ?? "",
          subject: row.querySelector(".bog, .y6")?.textContent?.trim() ?? "",
          date: row.querySelector("td.xW span[title]")?.getAttribute("title") ?? "",
        };
      }),
  };
}

function expandMessages() {
  if (location.origin !== "https://mail.google.com") return 0;
  const headers = Array.from(document.querySelectorAll<HTMLElement>(".kv, .kQ"));
  for (const header of headers) header.click();
  return headers.length;
}

function readMessages(): MailMessage[] {
  if (location.origin !== "https://mail.google.com") return [];
  return Array.from(document.querySelectorAll<HTMLElement>(".adn")).flatMap((card) => {
    const body = card.querySelector<HTMLElement>(".a3s, .ii");
    const sender = card.querySelector(".gD[email]")?.getAttribute("email") ?? "";
    if (body === null || body.getClientRects().length === 0 || !sender) return [];
    return [
      {
        sender,
        date: card.querySelector(".g3[title]")?.getAttribute("title") ?? "",
        recipients: Array.from(card.querySelectorAll(".g2[email], .hb [email]"))
          .map((el) => el.getAttribute("email") ?? "")
          .filter((email) => email.toLowerCase() !== sender.toLowerCase()),
        body: body.innerText.slice(0, 6_000),
        links: Array.from(body.querySelectorAll<HTMLAnchorElement>("a[href]")).map((link) => ({
          url: link.href,
          text: link.innerText.trim(),
        })),
      },
    ];
  });
}

export function verificationSite(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:"
      ? getDomain(parsed.hostname, { allowPrivateDomains: true })
      : null;
  } catch {
    return null;
  }
}

function isFromSite(sender: string, site: string): boolean {
  const address = sender.trim().toLowerCase();
  const hostname = /^[^@\s]+@([^@\s]+)$/.exec(address)?.[1];
  return hostname !== undefined && getDomain(hostname, { allowPrivateDomains: true }) === site;
}

export function verificationCodes(subject: string, body: string): string[] {
  // Match labelled codes first, including a code that exists only in the subject.
  const keyword = "(?:code|verification|verify|otp|passcode|one[- ]time)";
  const candidates = new Set<string>();
  for (const text of [subject, body]) {
    const standalone = /^\s*(\d{4,8})\s*$/.exec(text)?.[1];
    if (standalone !== undefined) candidates.add(standalone);
    for (const pattern of [
      new RegExp(`\\b${keyword}\\b\\D{0,40}?(\\d{4,8})(?!\\d)`, "gi"),
      new RegExp(`(?<!\\d)(\\d{4,8})[^\\d\\n]{0,12}?\\b${keyword}\\b`, "gi"),
    ]) {
      for (const match of text.matchAll(pattern)) candidates.add(match[1]!);
    }
  }
  return [...candidates];
}

export function verificationLinks(links: MailMessage["links"], site: string): string[] {
  // Retain the pre-cutover link cues, with the signup site's domain as a
  // requirement. Provider-operated tracking subdomains work when the label
  // identifies the link even if its URL is opaque.
  const candidates = new Set<string>();
  for (const { url, text } of links) {
    if (verificationSite(url) !== site) continue;
    const parsed = new URL(url);
    if (parsed.username || parsed.password) continue;
    const path = parsed.pathname;
    if (/unsubscribe|preferences|password[-_ ]?reset|reset[-_ ]?password/i.test(`${path} ${text}`))
      continue;
    if (
      /verify|verification|confirm|activat|magic[-_ ]?link|passwordless|link.*account/i.test(
        `${path} ${text}`,
      ) ||
      (/\/auth\/|\/callback\//i.test(path) &&
        /[?&#](?:token|otp|oobcode|confirmation_token|code|key)=/i.test(
          parsed.search + parsed.hash,
        ))
    )
      candidates.add(parsed.href);
  }
  return [...candidates];
}

function rowKey(row: MailRow): string {
  return JSON.stringify([row.sender, row.subject, row.date]);
}

export async function readGmailVerification(
  tab: GmailTab,
  kind: "code" | "link",
  origin: string,
  { since, recipient, accounts }: GmailVerificationOptions,
  openRow: (selector: string) => Promise<void>,
  signal: AbortSignal,
): Promise<GmailVerificationResult> {
  const site = verificationSite(origin);
  if (site === null) return { status: "unavailable" };
  const slots = selectGmailVerificationSlots(accounts, recipient);
  if (slots === "recipient_not_signed_in") return { status: "unavailable" };
  const now = Date.now();
  const cutoff = Math.floor(Math.max(since ?? 0, now - MAX_AGE_MS) / 60_000) * 60_000;
  const recent = (date: string): boolean => {
    const time = Date.parse(date);
    return time >= cutoff && time <= now + 60_000;
  };
  const query = `in:anywhere from:(${site}) newer_than:1d${recipient ? ` to:(${recipient})` : ""}`;
  let signedOutSlots = 0;

  for (const slotIndex of slots) {
    const gmailBase = gmailSlotBaseUrl(slotIndex, tab.gmailOrigin);
    const seen = new Set<string>();
    let slotSignedOut = false;
    for (const listing of [`#search/${encodeURIComponent(query)}`, "#all"]) {
      signal.throwIfAborted();
      await tab.navigate(gmailBase + listing);
      let threads = 0;
      let backoff = 0;
      while (threads < MAX_THREADS) {
        signal.throwIfAborted();
        const page = await tab.evaluate(readListing);
        if (page === null) {
          slotSignedOut = true;
          break;
        }
        const row = page.rows.find(
          (row) => isFromSite(row.sender, site) && recent(row.date) && !seen.has(rowKey(row)),
        );
        if (row === undefined) {
          if (threads > 0 || backoff === 3) break;
          await delay(page.retry ? 800 * 2 ** backoff : 400, undefined, { signal });
          if (page.retry) await tab.navigate(gmailBase + listing);
          backoff++;
          continue;
        }
        seen.add(rowKey(row));
        threads++;
        await openRow(row.selector);
        for (let attempt = 0; attempt < 8; attempt++) {
          if ((await tab.evaluate(expandMessages)) > 0) await delay(400, undefined, { signal });
          const messages = await tab.evaluate(readMessages);
          if (messages.length > 0) {
            for (const message of messages.reverse()) {
              if (!isFromSite(message.sender, site) || !recent(message.date || row.date)) continue;
              if (
                recipient !== undefined &&
                !message.recipients.some((email) => email.toLowerCase() === recipient.toLowerCase())
              )
                continue;
              const values =
                kind === "code"
                  ? verificationCodes(row.subject, message.body)
                  : verificationLinks(message.links, site);
              if (values.length > 1) return { status: "ambiguous" };
              if (values[0] !== undefined) return { status: "available", value: values[0] };
            }
            break;
          }
          await delay(250, undefined, { signal });
        }
        await tab.navigate(gmailBase + listing);
      }
      if (slotSignedOut) break;
    }
    if (slotSignedOut) signedOutSlots++;
  }
  return signedOutSlots === slots.length ? { status: "signed_out" } : { status: "unavailable" };
}
