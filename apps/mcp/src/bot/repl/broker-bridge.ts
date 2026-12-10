import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { composeOperatorSignals } from "../request-cancellation.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  type ClickMethod,
  type DocumentGeneration,
  type FrameTarget,
  type OpaqueContextId,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageId,
  type OpaquePageInfo,
  type PageHandle,
  type ReplDriverBackend,
} from "../driver/types.js";
import type { BrokerAuthority, BrokerPrincipal } from "../broker/authority.js";
import type { BrokerCallReceipt, BrokerRpcMethod } from "../broker/protocol.js";
import {
  assertFrameTargetBinding,
  assertSameOriginEvaluate,
  type FrameBindingActual,
} from "../broker/ceremony-gate.js";
import type {
  CeremonyJournal,
  CeremonyJournalRecord,
  CeremonyKind,
} from "../broker/ceremony-journal.js";
import { BrokerRefusal } from "../broker/refusal.js";
import { containsForbiddenCardToken, opaqueDriverTargetSchema } from "./protocol.js";

export type { ReplDriverBackend };

export interface VaultEntrySummary {
  readonly id: string;
  readonly service: string;
  readonly kind: "login" | "api_key" | "otp" | "note";
  readonly usernameHint?: string;
  readonly origins: readonly string[];
}

export interface VaultCardSummary {
  readonly cardId: string;
  readonly brand: string;
  readonly last4: string;
  readonly expMonth: string;
  readonly expYear: string;
  readonly label?: string;
}

export interface VaultLoginSecret {
  readonly username: string;
  readonly password: string;
}

export interface VaultCardSecret {
  readonly pan: string;
  readonly cvv: string;
  readonly expMonth?: string;
  readonly expYear?: string;
  readonly holder?: string;
}

export interface VaultSignedCheckoutTerms {
  readonly merchant: string;
  readonly origin: string;
  readonly amountCents: number;
  readonly currency: string;
  readonly cardId: string;
  readonly mandateId?: string;
}

export interface ObservedCheckoutAmount {
  readonly amountCents: number;
  readonly currency: string | null;
  readonly symbol: string | null;
  readonly raw: string;
}

export interface ObservedCheckoutSnapshot {
  readonly url: string;
  readonly origin: string;
  readonly strictTotalAmounts: readonly ObservedCheckoutAmount[];
  readonly allAmounts: readonly ObservedCheckoutAmount[];
  readonly textLower: string;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "JPY",
  "KMF",
  "KRW",
  "MGA",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const DOLLAR_CURRENCIES = new Set([
  "USD",
  "CAD",
  "AUD",
  "NZD",
  "SGD",
  "HKD",
  "MXN",
  "TWD",
  "CLP",
  "COP",
  "ARS",
]);

const CHECKOUT_OBSERVE_EXPRESSION = `(() => {
  const totalTexts = [];
  const seen = new Set();
  const nodes = document.querySelectorAll(
    '[id*="total" i], [class*="total" i], [data-testid*="total" i], [aria-label*="total" i], [id*="amount" i], [data-testid*="amount" i], [id*="due" i]'
  );
  for (const el of nodes) {
    const meta = [
      el.id || "",
      typeof el.className === "string" ? el.className : "",
      el.getAttribute("data-testid") || "",
      el.getAttribute("aria-label") || "",
    ].join(" ").toLowerCase();
    if (meta.includes("subtotal") || meta.includes("sub-total") || meta.includes("sub_total")) continue;
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (text.length > 0 && text.length <= 160 && !seen.has(text)) {
      seen.add(text);
      totalTexts.push(text);
    }
  }
  const bodyText = (document.body ? (document.body.innerText || document.body.textContent || "") : "").slice(0, 16000);
  return {
    title: typeof document.title === "string" ? document.title : "",
    totalTexts,
    bodyText,
  };
})()`;

function parseNumericAmountToMinorUnits(rawNumber: string, currencyHint: string): number | null {
  const compact = rawNumber.replace(/\s+/g, "");
  if (compact.length === 0) return null;
  let normalized = compact;
  const hasComma = normalized.includes(",");
  const hasDot = normalized.includes(".");
  if (hasComma && hasDot) {
    if (normalized.lastIndexOf(",") > normalized.lastIndexOf(".")) {
      // European format: 1.234,56
      normalized = normalized.replace(/\./g, "").replace(",", ".");
    } else {
      // US/UK format: 1,234.56
      normalized = normalized.replace(/,/g, "");
    }
  } else if (hasComma) {
    const parts = normalized.split(",");
    const last = parts[parts.length - 1] ?? "";
    if (parts.length === 2 && last.length === 2) {
      normalized = `${parts[0]}.${last}`;
    } else {
      normalized = normalized.replace(/,/g, "");
    }
  }
  const value = Number(normalized);
  if (!Number.isFinite(value) || value < 0) return null;
  const zeroDecimal = ZERO_DECIMAL_CURRENCIES.has(currencyHint.toUpperCase());
  return zeroDecimal ? Math.round(value) : Math.round(value * 100);
}

function currencyFromSymbol(sym: string): { currency: string | null; symbol: string } {
  const upper = sym.toUpperCase();
  if (upper === "US$") return { currency: "USD", symbol: "$" };
  if (upper === "CA$") return { currency: "CAD", symbol: "$" };
  if (upper === "A$") return { currency: "AUD", symbol: "$" };
  if (upper === "NZ$") return { currency: "NZD", symbol: "$" };
  if (upper === "HK$") return { currency: "HKD", symbol: "$" };
  if (upper === "S$") return { currency: "SGD", symbol: "$" };
  if (sym === "€") return { currency: "EUR", symbol: "€" };
  if (sym === "£") return { currency: "GBP", symbol: "£" };
  if (sym === "¥") return { currency: "JPY", symbol: "¥" };
  if (sym === "₩") return { currency: "KRW", symbol: "₩" };
  return { currency: null, symbol: "$" };
}

export function parseObservedMonetaryAmounts(
  text: string,
  targetCurrency: string,
): ObservedCheckoutAmount[] {
  const results: ObservedCheckoutAmount[] = [];
  const seen = new Set<string>();
  const add = (entry: ObservedCheckoutAmount): void => {
    const key = `${entry.amountCents}:${entry.currency ?? ""}:${entry.symbol ?? ""}:${entry.raw}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push(entry);
    }
  };
  const symbolRe =
    /(US\$|CA\$|A\$|NZ\$|HK\$|S\$|[$€£¥₩])\s*([0-9][0-9.,\s]*[0-9]|[0-9])(?:\s*(USD|EUR|GBP|CAD|AUD|NZD|JPY|KRW|CHF|SGD|HKD|MXN|INR|BRL))?/gi;
  let match: RegExpExecArray | null;
  while ((match = symbolRe.exec(text)) !== null) {
    const { currency: symCurrency, symbol } = currencyFromSymbol(match[1]!);
    const trailingIso = match[3] ? match[3].toUpperCase() : null;
    const resolvedCurrency = trailingIso ?? symCurrency;
    const cents = parseNumericAmountToMinorUnits(match[2]!, resolvedCurrency ?? targetCurrency);
    if (cents !== null) {
      add({ amountCents: cents, currency: resolvedCurrency, symbol, raw: match[0] });
    }
  }
  const isoPrefixRe =
    /\b(USD|EUR|GBP|CAD|AUD|NZD|JPY|KRW|CHF|SGD|HKD|MXN|INR|BRL)\s*([0-9][0-9.,]*[0-9]|[0-9])\b/gi;
  while ((match = isoPrefixRe.exec(text)) !== null) {
    const iso = match[1]!.toUpperCase();
    const cents = parseNumericAmountToMinorUnits(match[2]!, iso);
    if (cents !== null) {
      add({ amountCents: cents, currency: iso, symbol: null, raw: match[0] });
    }
  }
  const isoSuffixRe =
    /\b([0-9][0-9.,]*[0-9]|[0-9])\s*(USD|EUR|GBP|CAD|AUD|NZD|JPY|KRW|CHF|SGD|HKD|MXN|INR|BRL)\b/gi;
  while ((match = isoSuffixRe.exec(text)) !== null) {
    const iso = match[2]!.toUpperCase();
    const cents = parseNumericAmountToMinorUnits(match[1]!, iso);
    if (cents !== null) {
      add({ amountCents: cents, currency: iso, symbol: null, raw: match[0] });
    }
  }
  return results;
}

function observedAmountMatchesSignedTerms(
  observed: ObservedCheckoutAmount,
  signed: VaultSignedCheckoutTerms,
): boolean {
  if (observed.amountCents !== signed.amountCents) return false;
  const expectedCurrency = signed.currency.toUpperCase();
  if (observed.currency !== null) {
    if (observed.currency === "JPY" && expectedCurrency === "CNY" && observed.symbol === "¥") {
      return true;
    }
    return observed.currency === expectedCurrency;
  }
  if (observed.symbol === "$") {
    return DOLLAR_CURRENCIES.has(expectedCurrency);
  }
  return true;
}

function normalizeCheckoutUrlForComparison(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return rawUrl;
  }
}

function assertLiveCheckoutMatchesSignedTerms(
  signed: VaultSignedCheckoutTerms,
  grantSnapshot: ObservedCheckoutSnapshot | null,
  liveSnapshot: ObservedCheckoutSnapshot | null,
): void {
  if (liveSnapshot === null) {
    if (grantSnapshot !== null) {
      throw new BrokerRefusal(
        "checkout_terms_mismatch",
        `Unable to verify live checkout terms before card release (expected ${signed.amountCents} ${signed.currency})`,
      );
    }
    return;
  }
  if (liveSnapshot.origin !== signed.origin) {
    throw new BrokerRefusal(
      "checkout_terms_mismatch",
      `Live checkout origin changed after approval (expected ${signed.origin}, got ${liveSnapshot.origin})`,
    );
  }
  if (
    grantSnapshot !== null &&
    normalizeCheckoutUrlForComparison(liveSnapshot.url) !==
      normalizeCheckoutUrlForComparison(grantSnapshot.url)
  ) {
    throw new BrokerRefusal(
      "checkout_terms_mismatch",
      `Live checkout URL changed after approval (expected ${grantSnapshot.url}, got ${liveSnapshot.url})`,
    );
  }
  const matches = (amt: ObservedCheckoutAmount) => observedAmountMatchesSignedTerms(amt, signed);
  if (liveSnapshot.strictTotalAmounts.length > 0) {
    const conflicting = liveSnapshot.strictTotalAmounts.find((amt) => !matches(amt));
    if (conflicting !== undefined || !liveSnapshot.strictTotalAmounts.some(matches)) {
      const sample = conflicting ?? liveSnapshot.strictTotalAmounts[0]!;
      throw new BrokerRefusal(
        "checkout_terms_mismatch",
        `Live checkout total (${sample.raw} -> ${sample.amountCents} ${sample.currency ?? sample.symbol ?? ""}) does not match approved terms (${signed.amountCents} ${signed.currency})`,
      );
    }
  } else if (liveSnapshot.allAmounts.length > 0) {
    if (!liveSnapshot.allAmounts.some(matches)) {
      const sample = liveSnapshot.allAmounts[0]!;
      throw new BrokerRefusal(
        "checkout_terms_mismatch",
        `Live checkout amounts (e.g. ${sample.raw}) do not match approved terms (${signed.amountCents} ${signed.currency})`,
      );
    }
  } else if (
    grantSnapshot !== null &&
    (grantSnapshot.strictTotalAmounts.length > 0 || grantSnapshot.allAmounts.length > 0)
  ) {
    throw new BrokerRefusal(
      "checkout_terms_mismatch",
      `Live checkout total disappeared after approval (expected ${signed.amountCents} ${signed.currency})`,
    );
  }
  const merchantLower = signed.merchant.trim().toLowerCase();
  if (
    merchantLower.length > 0 &&
    grantSnapshot !== null &&
    grantSnapshot.textLower.includes(merchantLower) &&
    !liveSnapshot.textLower.includes(merchantLower)
  ) {
    throw new BrokerRefusal(
      "checkout_terms_mismatch",
      `Live checkout merchant changed after approval (expected ${signed.merchant})`,
    );
  }
}

export interface VaultApprovalRequest {
  readonly approvalId: string;
  readonly explicitApprovalId?: boolean;
  readonly kind: CeremonyKind;
  readonly principal: BrokerPrincipal;
  readonly contextId: OpaqueContextId;
  readonly pageId: OpaquePageId;
  readonly docGen: DocumentGeneration;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly frameId?: string;
  readonly frameDocGen?: DocumentGeneration;
  readonly detail?: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface VaultApprovalDecision {
  readonly approved: boolean;
  readonly pending?: boolean;
  readonly approvalId?: string;
  readonly approvalUrl?: string;
  readonly checkoutTerms?: VaultSignedCheckoutTerms;
  readonly code?: string;
  readonly message?: string;
}

export interface LiveCheckoutVerificationContext {
  readonly topOrigin: string;
  readonly currentUrl?: string;
  readonly amountCents?: number;
  readonly currency?: string;
  readonly merchant?: string;
}

/**
 * Broker-side vault provider. Secret resolution and approval authorization run
 * ONLY inside the privileged broker process and never cross the REPL IPC bridge.
 */
export interface ReplVaultProvider {
  list(filter?: { service?: string; origin?: string }): Promise<VaultEntrySummary[]>;
  cards(): Promise<VaultCardSummary[]>;
  resolveLoginSecret(credentialId: string, topOrigin: string): Promise<VaultLoginSecret | null>;
  resolveOtpSecret(
    sourceId: string | undefined,
    topOrigin: string,
  ): Promise<{ code: string } | null>;
  resolveCardSecret(
    cardId: string,
    approvalId: string,
    liveCheckout?: LiveCheckoutVerificationContext,
  ): Promise<VaultCardSecret | null>;
  requestApproval?(request: VaultApprovalRequest): Promise<VaultApprovalDecision>;
  capture?(params: {
    name: string;
    origin: string;
    kind: "login" | "api_key" | "note";
    fields?: Record<string, string>;
  }): Promise<{ entryId: string; stored: true }>;
  fetch?(params: {
    credentialId: string;
    url: string;
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    headers?: Record<string, string>;
    body?: string;
  }): Promise<{
    status: number;
    headers?: Record<string, string>;
    body: string;
    truncated?: boolean;
  }>;
  reveal?(params: {
    credentialId: string;
    approvalId?: string;
    reason: string;
  }): Promise<{ allowed: boolean; value?: string; code?: string; message?: string }>;
}

export interface ReplBrokerBridgeOptions {
  authority: BrokerAuthority;
  sessionId: string;
  principal: BrokerPrincipal;
  driver: ReplDriverBackend;
  vault: ReplVaultProvider;
  journal?: CeremonyJournal;
  getAccountId?: () => string | null;
}

export interface RpcDispatchResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly receipt: BrokerCallReceipt;
}

const pageScopedBase = {
  contextId: z.string().min(1).optional(),
  pageId: z.string().min(1).optional(),
  docGen: z.number().int().nonnegative().optional(),
};

const navigateSchema = z.object({ ...pageScopedBase, url: z.string().min(1) }).strict();
const clickSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    method: z.enum(["click", "js_click"]).default("click"),
  })
  .strict();
const typeSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    text: z.string(),
    sealed: z.boolean().optional(),
  })
  .strict();
const selectSchema = z
  .object({
    ...pageScopedBase,
    target: opaqueDriverTargetSchema,
    optionMatcher: z.string().optional(),
  })
  .strict();
const pressSchema = z.object({ ...pageScopedBase, key: z.string().min(1) }).strict();
const scrollSchema = z
  .object({
    ...pageScopedBase,
    direction: z.enum(["up", "down", "top", "bottom"]),
    target: opaqueDriverTargetSchema.optional(),
  })
  .strict();
const screenshotSchema = z.object({ ...pageScopedBase }).strict();
const observeSchema = z.object({ ...pageScopedBase, settlePage: z.boolean().optional() }).strict();
const framesSchema = z.object({ ...pageScopedBase }).strict();
const evaluateSchema = z.object({ ...pageScopedBase, expression: z.string().min(1) }).strict();
const frameRefSchema = z
  .object({
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameOrigin: z.string().min(1).optional(),
  })
  .strict()
  .refine((v) => v.frameId !== undefined || v.framePath !== undefined, {
    message: "frameId or framePath is required",
  });
const frameEvaluateSchema = z
  .object({
    ...pageScopedBase,
    frame: frameRefSchema,
    expression: z.string().min(1),
  })
  .strict();

const vaultListSchema = z
  .object({
    service: z.string().min(1).optional(),
    origin: z.string().min(1).optional(),
  })
  .strict();

const vaultLoginSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    credentialId: z.string().min(1),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    approvalId: z.string().min(1).optional(),
    submitIntentId: z.string().min(1).optional(),
    fields: z
      .object({
        usernameTarget: opaqueDriverTargetSchema.optional(),
        passwordTarget: opaqueDriverTargetSchema,
        submitTarget: opaqueDriverTargetSchema.optional(),
      })
      .strict(),
  })
  .strict();

const vaultOtpSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    sourceId: z.string().min(1).optional(),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1).optional(),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    target: opaqueDriverTargetSchema,
    submitTarget: opaqueDriverTargetSchema.optional(),
  })
  .strict();

const vaultPaySchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    approvalId: z.string().min(1),
    cardId: z.string().min(1),
    submitIntentId: z.string().min(1),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
    frameId: z.string().min(1).optional(),
    framePath: z.string().min(1),
    frameDocGen: z.number().int().nonnegative(),
    amountCents: z.number().int().nonnegative().optional(),
    currency: z.string().min(3).max(8).optional(),
    merchant: z.string().min(1).optional(),
    fields: z
      .object({
        panTarget: opaqueDriverTargetSchema,
        cvvTarget: opaqueDriverTargetSchema,
        expMonthTarget: opaqueDriverTargetSchema.optional(),
        expYearTarget: opaqueDriverTargetSchema.optional(),
        holderTarget: opaqueDriverTargetSchema.optional(),
        submitTarget: opaqueDriverTargetSchema,
      })
      .strict(),
  })
  .strict();

const vaultCaptureSchema = z
  .object({
    name: z.string().min(1),
    origin: z.string().min(1),
    kind: z.enum(["login", "api_key", "note"]).default("note"),
    fields: z.record(z.string()).optional(),
  })
  .strict();

const SECRET_PLACEHOLDER_IN_URL = /\$\{SECRET(?:_JSON|_BASIC)?(?:\.[^}]+)?\}/i;

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function parseMappedIpv4(hexOrDotted: string): string | null {
  if (isIP(hexOrDotted) === 4) return hexOrDotted;
  const groups = hexOrDotted.split(":");
  if (groups.length === 2) {
    const hi = parseInt(groups[0]!, 16);
    const lo = parseInt(groups[1]!, 16);
    if (
      Number.isInteger(hi) &&
      Number.isInteger(lo) &&
      hi >= 0 &&
      hi <= 0xffff &&
      lo >= 0 &&
      lo <= 0xffff
    ) {
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:0" || ip === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (ip.startsWith("::ffff:")) {
    const mapped = parseMappedIpv4(ip.slice("::ffff:".length));
    return mapped === null ? true : isBlockedIpv4(mapped);
  }
  if (ip.startsWith("64:ff9b::")) {
    const mapped = parseMappedIpv4(ip.slice("64:ff9b::".length));
    return mapped === null ? true : isBlockedIpv4(mapped);
  }
  const firstGroup = parseInt(ip.split(":")[0] || "0", 16);
  if (!Number.isInteger(firstGroup)) return true;
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Broker-edge SSRF & transport guard for `vault.fetch`:
 * requires HTTPS, rejects secret placeholders and userinfo in the URL, and
 * refuses localhost, internal suffixes, and private/loopback/link-local/metadata IPs.
 */
export function assertSafeVaultFetchUrl(rawUrl: string): URL {
  if (SECRET_PLACEHOLDER_IN_URL.test(rawUrl)) {
    throw new BrokerRefusal("secret_in_url", "Secret placeholders are not allowed in vault.fetch URLs");
  }
  let decoded = rawUrl;
  try {
    decoded = decodeURIComponent(rawUrl);
  } catch {
    // Keep rawUrl if not valid percent-encoding; URL parser validates syntax below.
  }
  if (SECRET_PLACEHOLDER_IN_URL.test(decoded)) {
    throw new BrokerRefusal("secret_in_url", "Secret placeholders are not allowed in vault.fetch URLs");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BrokerRefusal("invalid_url", `Invalid vault.fetch URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BrokerRefusal(
      "not_https",
      `vault.fetch requires an https:// URL (got ${parsed.protocol})`,
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BrokerRefusal("invalid_url", "vault.fetch URLs must not contain embedded credentials");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host.length === 0) {
    throw new BrokerRefusal("invalid_url", "vault.fetch URL must include a hostname");
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  ) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private or local target host: ${host}`,
    );
  }
  const ipKind = isIP(host);
  if (ipKind === 4 && isBlockedIpv4(host)) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private, loopback, or metadata IPv4 address: ${host}`,
    );
  }
  if (ipKind === 6 && isBlockedIpv6(host)) {
    throw new BrokerRefusal(
      "blocked_address",
      `vault.fetch refuses private, loopback, or link-local IPv6 address: ${host}`,
    );
  }
  return parsed;
}

const vaultFetchSchema = z
  .object({
    credentialId: z.string().min(1),
    url: z.string().url(),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
  })
  .strict();

const vaultGrantSchema = z
  .object({
    contextId: z.string().min(1),
    pageId: z.string().min(1),
    docGen: z.number().int().nonnegative(),
    approvalId: z.string().min(1).optional(),
    kind: z.enum(["payment", "login", "otp", "submit"]),
    topOrigin: z.string().min(1),
    recipientFrameOrigin: z.string().min(1),
    frameId: z.string().min(1).optional(),
    frameDocGen: z.number().int().nonnegative().optional(),
    detail: z.record(z.unknown()).optional(),
  })
  .strict();

const vaultRevokeSchema = z
  .object({
    approvalId: z.string().min(1),
    reason: z.string().min(1).optional(),
  })
  .strict();

const vaultRevealSchema = z
  .object({
    credentialId: z.string().min(1),
    approvalId: z.string().min(1).optional(),
    reason: z.string().min(1),
  })
  .strict();

function normalizeTarget(raw: z.infer<typeof opaqueDriverTargetSchema>): OpaqueDriverTarget {
  if (raw.kind === "selector") return { kind: "selector", selector: raw.selector };
  if (raw.kind === "frame") {
    const frame: FrameTarget = {
      ...(raw.frame.frameId !== undefined ? { frameId: raw.frame.frameId } : {}),
      framePath: raw.frame.framePath,
      frameOrigin: raw.frame.frameOrigin,
      frameUrl: raw.frame.frameUrl,
      ...(raw.frame.frameDocGen !== undefined
        ? { frameDocGen: asDocumentGeneration(raw.frame.frameDocGen) }
        : {}),
    };
    return { kind: "frame", frame, selector: raw.selector };
  }
  const ref = asOpaqueTargetRef(raw.ref);
  if (raw.frame !== undefined) {
    const frame: FrameTarget = {
      ...(raw.frame.frameId !== undefined ? { frameId: raw.frame.frameId } : {}),
      framePath: raw.frame.framePath,
      frameOrigin: raw.frame.frameOrigin,
      frameUrl: raw.frame.frameUrl,
      ...(raw.frame.frameDocGen !== undefined
        ? { frameDocGen: asDocumentGeneration(raw.frame.frameDocGen) }
        : {}),
    };
    return { kind: "ref", ref, frame };
  }
  return { kind: "ref", ref };
}

interface PinnedRecipientSpec {
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly framePath: string;
  readonly frameDocGen: DocumentGeneration;
  readonly isMainFrame: boolean;
  frameId?: string;
}

function assertFrameMatchesRecipient(
  label: string,
  frame: FrameTarget | undefined,
  recipient: PinnedRecipientSpec,
): void {
  if (recipient.isMainFrame) {
    if (frame === undefined) return;
    if (
      frame.framePath !== "main" ||
      frame.frameOrigin !== recipient.recipientFrameOrigin ||
      (frame.frameDocGen !== undefined && frame.frameDocGen !== recipient.frameDocGen) ||
      (recipient.frameId !== undefined &&
        frame.frameId !== undefined &&
        frame.frameId !== recipient.frameId)
    ) {
      throw new BrokerRefusal(
        "target_binding_mismatch",
        `Field target ${label} does not match pinned main-frame recipient (${recipient.recipientFrameOrigin})`,
      );
    }
    return;
  }

  if (frame === undefined) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} must target pinned child frame ${recipient.framePath} (${recipient.recipientFrameOrigin}), not main document`,
    );
  }
  if (frame.framePath !== recipient.framePath) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} framePath (${frame.framePath}) does not match pinned recipient (${recipient.framePath})`,
    );
  }
  if (frame.frameOrigin !== recipient.recipientFrameOrigin) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameOrigin (${frame.frameOrigin}) does not match pinned recipient (${recipient.recipientFrameOrigin})`,
    );
  }
  let urlOrigin = "";
  try {
    urlOrigin = new URL(frame.frameUrl).origin;
  } catch {
    urlOrigin = "";
  }
  if (urlOrigin !== recipient.recipientFrameOrigin) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameUrl origin (${urlOrigin}) does not match pinned recipient (${recipient.recipientFrameOrigin})`,
    );
  }
  if (frame.frameDocGen === undefined || frame.frameDocGen !== recipient.frameDocGen) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameDocGen (${String(frame.frameDocGen)}) must match pinned recipient frameDocGen (${String(recipient.frameDocGen)})`,
    );
  }
  if (
    recipient.frameId !== undefined &&
    frame.frameId !== undefined &&
    frame.frameId !== recipient.frameId
  ) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Field target ${label} frameId (${frame.frameId}) does not match pinned recipient frameId (${recipient.frameId})`,
    );
  }
}

/**
 * Validate both the caller-supplied target AND any stored frame behind an
 * opaque `{ kind: "ref", ref }` target against the pinned recipient.
 */
async function validateAndUnwrapTarget(
  driver: ReplDriverBackend,
  handle: PageHandle,
  label: string,
  target: OpaqueDriverTarget,
  recipient: PinnedRecipientSpec,
): Promise<OpaqueDriverTarget> {
  if (target.kind === "selector") {
    assertFrameMatchesRecipient(label, undefined, recipient);
    return target;
  }
  if (target.kind === "frame") {
    assertFrameMatchesRecipient(label, target.frame, recipient);
    return target;
  }
  // Opaque ref: validate caller-supplied frame (if any) AND the stored frame behind the ref!
  if (target.frame !== undefined) {
    assertFrameMatchesRecipient(label, target.frame, recipient);
  }
  if (driver.resolveTargetRefInfo === undefined) {
    throw new BrokerRefusal(
      "target_binding_mismatch",
      `Driver does not support verifying opaque ref target ${label} for secret writes`,
    );
  }
  const stored = await driver.resolveTargetRefInfo(handle, target.ref);
  if (stored === null) {
    throw new BrokerRefusal("stale_ref", `Opaque ref target ${label} is unknown or stale`);
  }
  assertFrameMatchesRecipient(label, stored.frame, recipient);
  if (stored.frame !== undefined) {
    return { kind: "frame", frame: stored.frame, selector: stored.selector };
  }
  return { kind: "selector", selector: stored.selector };
}

function pinTargetToLiveFrame(
  target: OpaqueDriverTarget,
  liveFrame: OpaqueFrameInfo | null,
  recipient: PinnedRecipientSpec,
): OpaqueDriverTarget {
  if (recipient.isMainFrame) {
    if (target.kind === "selector") return target;
    if (target.kind === "ref") return { kind: "ref", ref: target.ref };
    return { kind: "selector", selector: target.selector };
  }
  if (liveFrame === null) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Pinned recipient frame ${recipient.framePath} is detached or missing`,
    );
  }
  if (recipient.frameId !== undefined && liveFrame.frameId !== recipient.frameId) {
    throw new BrokerRefusal(
      "frame_replaced_mid_fill",
      `Recipient frame replaced: expected frameId=${recipient.frameId}, live=${liveFrame.frameId}`,
    );
  }
  const pinnedFrame: FrameTarget = {
    frameId: liveFrame.frameId,
    framePath: liveFrame.framePath,
    frameOrigin: liveFrame.frameOrigin,
    frameUrl: liveFrame.frameUrl,
    frameDocGen: liveFrame.frameDocGen,
  };
  if (target.kind === "ref") {
    return { kind: "ref", ref: target.ref, frame: pinnedFrame };
  }
  if (target.kind === "frame") {
    return { kind: "frame", frame: pinnedFrame, selector: target.selector };
  }
  throw new BrokerRefusal(
    "target_binding_mismatch",
    "Child-frame secret target must not be a bare main-frame selector",
  );
}

function journalRecordToCallReceipt(
  record: CeremonyJournalRecord,
  method: BrokerRpcMethod,
): BrokerCallReceipt {
  return {
    version: 1,
    callId: `wal_${record.approvalId}`,
    method,
    status: record.status === "outcome_unknown" ? "outcome_unknown" : "refused",
    code: record.status === "outcome_unknown" ? "outcome_unknown" : record.status,
    message:
      record.receipt.reason ??
      `Approval ${record.approvalId} is ${record.status} (dispatchCount=${record.dispatchCount})`,
    principal: { ...record.principal },
    contextId: record.contextId,
    pageId: record.pageId,
    docGen: record.docGen,
    approvalId: record.approvalId,
    ...(record.submitIntentId !== null ? { submitIntentId: record.submitIntentId } : {}),
    dispatchCount: record.dispatchCount,
    reconciliationRequired: record.receipt.reconciliationRequired,
    startedAt: record.createdAt,
    finishedAt: record.updatedAt,
  };
}

/**
 * Privileged broker-side RPC dispatcher for an unprivileged REPL worker.
 */
export class ReplBrokerBridge {
  private readonly authority: BrokerAuthority;
  private readonly sessionId: string;
  private principal: BrokerPrincipal;
  private readonly driver: ReplDriverBackend;
  private readonly vault: ReplVaultProvider;
  private readonly journal?: CeremonyJournal;
  private readonly getAccountIdFn: () => string | null;
  private readonly inFlightApprovals = new Map<string, BrokerRpcMethod>();
  private readonly disconnectedApprovals = new Set<string>();
  private readonly signedCheckoutTerms = new Map<
    string,
    {
      readonly terms: VaultSignedCheckoutTerms;
      readonly grantSnapshot: ObservedCheckoutSnapshot | null;
    }
  >();
  private readonly receipts: BrokerCallReceipt[] = [];
  private bridgeAbort = new AbortController();
  private closed = false;

  constructor(options: ReplBrokerBridgeOptions) {
    this.authority = options.authority;
    this.sessionId = options.sessionId;
    this.principal = { ...options.principal };
    this.driver = options.driver;
    this.vault = options.vault;
    this.getAccountIdFn = options.getAccountId ?? (() => null);
    const journal = options.journal ?? options.authority.ceremonyJournal;
    if (journal !== undefined) {
      this.journal = journal;
    }
  }

  private currentAccountId(): string | null {
    return this.getAccountIdFn() ?? null;
  }

  /** Transfer bridge principal ownership after a broker-authorized handoff/resume. */
  transferPrincipal(nextPrincipal: BrokerPrincipal): void {
    this.principal = { ...nextPrincipal };
  }

  allReceipts(): readonly BrokerCallReceipt[] {
    return this.receipts;
  }

  /**
   * Called when the child worker or client connection crashes/disconnects.
   * Fences any in-flight ceremony work, transitions in-flight journaled
   * approvals to `outcome_unknown` in WAL, and returns the durable
   * `outcome_unknown` receipts so the interrupted caller receives them directly.
   */
  onWorkerDisconnect(reason = "worker_disconnected_post_submit"): BrokerCallReceipt[] {
    const abortReason = new BrokerRefusal("worker_disconnected", reason);
    if (!this.bridgeAbort.signal.aborted) {
      this.bridgeAbort.abort(abortReason);
    }
    const unknownReceipts: BrokerCallReceipt[] = [];
    const seen = new Set<string>();
    for (const [approvalId, method] of this.inFlightApprovals) {
      this.disconnectedApprovals.add(approvalId);
      const rec = this.journal?.markWorkerDisconnected(approvalId, reason);
      if (rec !== null && rec !== undefined && rec.status === "outcome_unknown") {
        seen.add(rec.approvalId);
        const receipt = journalRecordToCallReceipt(rec, method);
        this.receipts.push(receipt);
        unknownReceipts.push(receipt);
      }
    }
    const principalUnknowns =
      this.journal?.markPrincipalInFlightUnknown(this.principal.clientId, reason) ?? [];
    for (const rec of principalUnknowns) {
      if (seen.has(rec.approvalId)) continue;
      seen.add(rec.approvalId);
      const method: BrokerRpcMethod = rec.kind === "login" ? "vault.login" : "vault.pay";
      const receipt = journalRecordToCallReceipt(rec, method);
      this.receipts.push(receipt);
      unknownReceipts.push(receipt);
    }
    if (!this.closed) {
      this.bridgeAbort = new AbortController();
    }
    return unknownReceipts;
  }

  close(reason = "session_closed"): BrokerCallReceipt[] {
    this.closed = true;
    this.signedCheckoutTerms.clear();
    return this.onWorkerDisconnect(reason);
  }

  private assertNotFenced(signal?: AbortSignal): void {
    if (this.closed) {
      throw new BrokerRefusal("stale_lease", "REPL session bridge is closed");
    }
    if (signal?.aborted) {
      const reason = signal.reason;
      if (reason instanceof BrokerRefusal) throw reason;
      throw new BrokerRefusal("cancelled", "Operation fenced by disconnect or cancellation");
    }
  }

  private async observeLiveCheckoutSnapshot(
    handle: PageHandle,
    livePage: OpaquePageInfo,
    targetCurrency: string,
  ): Promise<ObservedCheckoutSnapshot | null> {
    const rawFrames: Array<{ title: string; totalTexts: string[]; bodyText: string }> = [];
    const extractObservation = (
      val: unknown,
    ): { title: string; totalTexts: string[]; bodyText: string } | null => {
      if (val === null || typeof val !== "object" || Array.isArray(val)) return null;
      const rec = val as Record<string, unknown>;
      if (typeof rec.bodyText !== "string" || !Array.isArray(rec.totalTexts)) return null;
      return {
        title: typeof rec.title === "string" ? rec.title : "",
        totalTexts: rec.totalTexts.filter((t): t is string => typeof t === "string"),
        bodyText: rec.bodyText,
      };
    };
    if (this.driver.readSameOriginCheckoutDom !== undefined) {
      const entries = await this.driver.readSameOriginCheckoutDom(
        handle,
        CHECKOUT_OBSERVE_EXPRESSION,
      );
      for (const entry of entries) {
        if (entry.frameOrigin !== livePage.origin) continue;
        const parsed = extractObservation(entry.value);
        if (parsed !== null) rawFrames.push(parsed);
      }
    } else {
      try {
        const mainRaw = await this.driver.evaluate(handle, CHECKOUT_OBSERVE_EXPRESSION);
        const parsedMain = extractObservation(mainRaw);
        if (parsedMain !== null) rawFrames.push(parsedMain);
      } catch {
        // Synthetic drivers without DOM evaluate fall through cleanly.
      }
      try {
        const frames = await this.driver.listFrames(handle);
        for (const frame of frames) {
          // Strictly same-origin child frames ONLY — never evaluate cross-origin frames!
          if (frame.framePath === "main" || frame.frameOrigin !== livePage.origin) continue;
          try {
            const frameRaw = await this.driver.evaluateInFrame(
              handle,
              frame,
              CHECKOUT_OBSERVE_EXPRESSION,
            );
            const parsedFrame = extractObservation(frameRaw);
            if (parsedFrame !== null) rawFrames.push(parsedFrame);
          } catch {
            // Skip detached or non-evaluable same-origin helper frames.
          }
        }
      } catch {
        // Ignore frame-listing errors on synthetic drivers.
      }
    }
    if (rawFrames.length === 0) return null;

    const strictTotalAmounts: ObservedCheckoutAmount[] = [];
    const allAmounts: ObservedCheckoutAmount[] = [];
    const textChunks: string[] = [];
    for (const obs of rawFrames) {
      if (obs.title.length > 0) textChunks.push(obs.title);
      if (obs.bodyText.length > 0) textChunks.push(obs.bodyText);
      for (const totalText of obs.totalTexts) {
        const parsed = parseObservedMonetaryAmounts(totalText, targetCurrency);
        strictTotalAmounts.push(...parsed);
        allAmounts.push(...parsed);
      }
      for (const line of obs.bodyText.split(/\r?\n/)) {
        if (
          /\b(?:grand\s+total|order\s+total|amount\s+due|total\s+due|total)\b/i.test(line) &&
          !/\bsub[-_\s]?total\b/i.test(line)
        ) {
          strictTotalAmounts.push(...parseObservedMonetaryAmounts(line, targetCurrency));
        }
      }
      allAmounts.push(...parseObservedMonetaryAmounts(obs.bodyText, targetCurrency));
    }
    return {
      url: livePage.url,
      origin: livePage.origin,
      strictTotalAmounts,
      allAmounts,
      textLower: textChunks.join("\n").toLowerCase(),
    };
  }

  private async resolveAndBindPage(scoped: {
    contextId?: string | undefined;
    pageId?: string | undefined;
    docGen?: number | undefined;
  }): Promise<{
    pageInfo: OpaquePageInfo;
    handle: PageHandle & { readonly docGen: DocumentGeneration };
  }> {
    const pages = await this.driver.listPages();
    const liveInfo =
      scoped.pageId !== undefined
        ? pages.find((p) => p.handle.pageId === scoped.pageId)
        : await this.driver.currentPage();
    if (liveInfo === undefined) {
      throw new BrokerRefusal("stale_lease", "Opaque pageId does not name a live page");
    }
    const expectedContextId =
      scoped.contextId !== undefined
        ? asOpaqueContextId(scoped.contextId)
        : liveInfo.handle.contextId;
    const expectedPageId =
      scoped.pageId !== undefined ? asOpaquePageId(scoped.pageId) : liveInfo.handle.pageId;
    const expectedDocGen =
      scoped.docGen !== undefined ? asDocumentGeneration(scoped.docGen) : liveInfo.handle.docGen;

    try {
      this.authority.revalidateHandle(this.principal, this.sessionId, {
        contextId: liveInfo.handle.contextId,
        pageId: liveInfo.handle.pageId,
        docGen: liveInfo.handle.docGen,
        topOrigin: liveInfo.origin,
      });
    } catch (err) {
      if (err instanceof BrokerRefusal && err.code === "stale_lease") {
        this.authority.bindSessionHandle(this.principal, this.sessionId, {
          contextId: liveInfo.handle.contextId,
          pageId: liveInfo.handle.pageId,
          docGen: liveInfo.handle.docGen,
          topOrigin: liveInfo.origin,
        });
      } else if (
        err instanceof BrokerRefusal &&
        (err.code === "stale_doc_gen" || err.code === "binding_mismatch")
      ) {
        this.authority.updateHandleGeneration(
          this.sessionId,
          liveInfo.handle.pageId,
          liveInfo.handle.docGen,
          liveInfo.origin,
        );
      } else {
        throw err;
      }
    }

    this.authority.revalidateHandle(this.principal, this.sessionId, {
      contextId: expectedContextId,
      pageId: expectedPageId,
      docGen: expectedDocGen,
    });

    return { pageInfo: liveInfo, handle: liveInfo.handle };
  }

  private async revalidateLiveDelivery(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    expectedOrigin?: string,
    opts?: { allowActiveCeremony?: boolean; ceremonyEpochBefore?: number },
  ): Promise<OpaquePageInfo> {
    if (opts?.allowActiveCeremony !== true) {
      if (opts?.ceremonyEpochBefore !== undefined) {
        this.authority.ceremonyGate.assertCeremonyEpochUnchanged(
          opts.ceremonyEpochBefore,
          "REPL delivery",
        );
      } else {
        this.authority.ceremonyGate.assertNoActiveCeremony("REPL delivery");
      }
    }
    const live = (await this.driver.listPages()).find((p) => p.handle.pageId === handle.pageId);
    if (live === undefined) {
      throw new BrokerRefusal("stale_lease", "Page closed before result delivery");
    }
    if (live.handle.contextId !== handle.contextId) {
      throw new BrokerRefusal("binding_mismatch", "Page context changed before result delivery");
    }
    if (live.handle.docGen !== handle.docGen) {
      this.authority.updateHandleGeneration(
        this.sessionId,
        live.handle.pageId,
        live.handle.docGen,
        live.origin,
      );
      throw new BrokerRefusal(
        "stale_doc_gen",
        `Document generation changed before delivery (expected ${String(handle.docGen)}, live ${String(live.handle.docGen)})`,
      );
    }
    if (expectedOrigin !== undefined && live.origin !== expectedOrigin) {
      throw new BrokerRefusal(
        "binding_mismatch",
        `Page origin changed before delivery (expected ${expectedOrigin}, live ${live.origin})`,
      );
    }
    this.authority.revalidateHandle(this.principal, this.sessionId, {
      contextId: handle.contextId,
      pageId: handle.pageId,
      docGen: handle.docGen,
      ...(expectedOrigin !== undefined ? { topOrigin: expectedOrigin } : {}),
    });
    return live;
  }

  private async resolveLiveRecipientFrame(
    handle: PageHandle & { readonly docGen: DocumentGeneration },
    recipient: PinnedRecipientSpec,
  ): Promise<{ livePage: OpaquePageInfo; liveFrame: OpaqueFrameInfo | null }> {
    const livePage = await this.revalidateLiveDelivery(handle, recipient.topOrigin, {
      allowActiveCeremony: true,
    });
    if (recipient.isMainFrame) {
      const actual: FrameBindingActual = {
        topOrigin: livePage.origin,
        frameOrigin: livePage.origin,
        framePath: "main",
        frameDocGen: livePage.handle.docGen,
      };
      assertFrameTargetBinding(
        {
          topOrigin: recipient.topOrigin,
          recipientFrameOrigin: recipient.recipientFrameOrigin,
          framePath: "main",
          frameDocGen: recipient.frameDocGen,
        },
        actual,
      );
      return { livePage, liveFrame: null };
    }

    // Resolve by framePath AND pin/verify exact original `frameId` so a same-origin,
    // same-path, same-docGen=1 replacement iframe with a new frameId is ALWAYS rejected!
    const info = await this.driver.resolveFrameInfo(livePage.handle, {
      framePath: recipient.framePath,
    });
    const actual: FrameBindingActual | null =
      info === null
        ? null
        : {
            topOrigin: livePage.origin,
            frameOrigin: info.frameOrigin,
            frameId: info.frameId,
            framePath: info.framePath,
            frameDocGen: info.frameDocGen,
          };
    assertFrameTargetBinding(
      {
        topOrigin: recipient.topOrigin,
        recipientFrameOrigin: recipient.recipientFrameOrigin,
        ...(recipient.frameId !== undefined ? { frameId: recipient.frameId } : {}),
        framePath: recipient.framePath,
        frameDocGen: recipient.frameDocGen,
      },
      actual,
    );
    if (info !== null && recipient.frameId === undefined) {
      // Lock the original frameId on first resolution for the entire ceremony!
      recipient.frameId = info.frameId;
    }
    return { livePage, liveFrame: info };
  }

  private buildRecipientSpec(params: {
    topOrigin: string;
    recipientFrameOrigin?: string | undefined;
    frameId?: string | undefined;
    framePath?: string | undefined;
    frameDocGen?: number | undefined;
    pageDocGen: DocumentGeneration;
  }): PinnedRecipientSpec {
    const framePath = params.framePath ?? "main";
    const isMainFrame = framePath === "main";
    const recipientFrameOrigin = params.recipientFrameOrigin ?? params.topOrigin;
    if (isMainFrame) {
      if (recipientFrameOrigin !== params.topOrigin) {
        throw new BrokerRefusal(
          "target_binding_mismatch",
          `Main-frame recipient origin (${recipientFrameOrigin}) must equal topOrigin (${params.topOrigin})`,
        );
      }
      return {
        topOrigin: params.topOrigin,
        recipientFrameOrigin,
        framePath: "main",
        frameDocGen: params.pageDocGen,
        isMainFrame: true,
        ...(params.frameId !== undefined ? { frameId: params.frameId } : {}),
      };
    }
    if (params.frameDocGen === undefined) {
      throw new BrokerRefusal(
        "target_binding_mismatch",
        `Child-frame secret target (${framePath}) requires an explicit frameDocGen`,
      );
    }
    return {
      topOrigin: params.topOrigin,
      recipientFrameOrigin,
      framePath,
      frameDocGen: asDocumentGeneration(params.frameDocGen),
      isMainFrame: false,
      ...(params.frameId !== undefined ? { frameId: params.frameId } : {}),
    };
  }

  async dispatch(
    callId: string,
    method: BrokerRpcMethod,
    rawParams: Record<string, unknown>,
    requestSignal?: AbortSignal,
  ): Promise<RpcDispatchResult> {
    const startedAt = Date.now();
    const composedSignal = composeOperatorSignals([
      this.bridgeAbort.signal,
      ...(requestSignal !== undefined ? [requestSignal] : []),
    ]);
    const callSignal = composedSignal.signal;

    let receiptContextId: OpaqueContextId | undefined;
    let receiptPageId: OpaquePageId | undefined;
    let receiptDocGen: DocumentGeneration | undefined;
    let receiptApprovalId: string | undefined;
    let receiptSubmitIntentId: string | undefined;
    let receiptDispatchCount: number | undefined;
    let receiptReconciliationRequired: boolean | undefined;

    const recordReceipt = (
      status: BrokerCallReceipt["status"],
      extra?: { code?: string; message?: string },
    ): BrokerCallReceipt => {
      const scrubbedCode =
        extra?.code !== undefined ? this.authority.ceremonyGate.scrubValue(extra.code) : undefined;
      const scrubbedMessage =
        extra?.message !== undefined
          ? this.authority.ceremonyGate.scrubValue(extra.message)
          : undefined;
      const receipt: BrokerCallReceipt = {
        version: 1,
        callId,
        method,
        status,
        principal: { ...this.principal },
        startedAt,
        finishedAt: Date.now(),
        ...(receiptContextId !== undefined ? { contextId: receiptContextId } : {}),
        ...(receiptPageId !== undefined ? { pageId: receiptPageId } : {}),
        ...(receiptDocGen !== undefined ? { docGen: receiptDocGen } : {}),
        ...(receiptApprovalId !== undefined ? { approvalId: receiptApprovalId } : {}),
        ...(receiptSubmitIntentId !== undefined ? { submitIntentId: receiptSubmitIntentId } : {}),
        ...(receiptDispatchCount !== undefined ? { dispatchCount: receiptDispatchCount } : {}),
        ...(receiptReconciliationRequired !== undefined
          ? { reconciliationRequired: receiptReconciliationRequired }
          : {}),
        ...(scrubbedCode !== undefined ? { code: scrubbedCode } : {}),
        ...(scrubbedMessage !== undefined ? { message: scrubbedMessage } : {}),
      };
      this.receipts.push(receipt);
      return receipt;
    };

    try {
      this.assertNotFenced(callSignal);

      let result: unknown;

      switch (method) {
        case "browser.pages": {
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const pages = await this.driver.listPages();
              this.assertNotFenced(signal);
              return pages.map((p) => ({
                contextId: p.handle.contextId,
                pageId: p.handle.pageId,
                docGen: p.handle.docGen,
                url: p.url,
                origin: p.origin,
              }));
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "browser.currentPage": {
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const current = await this.driver.currentPage();
              this.assertNotFenced(signal);
              this.authority.bindSessionHandle(this.principal, this.sessionId, {
                contextId: current.handle.contextId,
                pageId: current.handle.pageId,
                docGen: current.handle.docGen,
                topOrigin: current.origin,
              });
              receiptContextId = current.handle.contextId;
              receiptPageId = current.handle.pageId;
              receiptDocGen = current.handle.docGen;
              return {
                contextId: current.handle.contextId,
                pageId: current.handle.pageId,
                docGen: current.handle.docGen,
                url: current.url,
                origin: current.origin,
              };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "browser.newPage": {
          const parsed = z
            .object({ url: z.string().min(1).optional() })
            .strict()
            .parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const created = await this.driver.newPage(
                parsed.url !== undefined ? { url: parsed.url } : undefined,
              );
              this.assertNotFenced(signal);
              this.authority.bindSessionHandle(this.principal, this.sessionId, {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                topOrigin: created.origin,
              });
              receiptContextId = created.handle.contextId;
              receiptPageId = created.handle.pageId;
              receiptDocGen = created.handle.docGen;
              return {
                contextId: created.handle.contextId,
                pageId: created.handle.pageId,
                docGen: created.handle.docGen,
                url: created.url,
                origin: created.origin,
              };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "browser.closePage": {
          const parsed = z
            .object({ pageId: z.string().min(1) })
            .strict()
            .parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage({ pageId: parsed.pageId });
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.driver.closePage(handle);
              return { closed: true, pageId: handle.pageId };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.navigate": {
          const parsed = navigateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              this.assertNotFenced(signal);
              const { handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              await this.driver.navigate(parsed.url, handle);
              this.assertNotFenced(signal);
              const updated = (await this.driver.listPages()).find(
                (p) => p.handle.pageId === handle.pageId,
              );
              if (updated !== undefined) {
                this.authority.updateHandleGeneration(
                  this.sessionId,
                  updated.handle.pageId,
                  updated.handle.docGen,
                  updated.origin,
                );
                receiptDocGen = updated.handle.docGen;
                return {
                  contextId: updated.handle.contextId,
                  pageId: updated.handle.pageId,
                  docGen: updated.handle.docGen,
                  url: updated.url,
                  origin: updated.origin,
                };
              }
              receiptDocGen = handle.docGen;
              return { navigated: true };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.click": {
          const parsed = clickSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const target = normalizeTarget(parsed.target);
              await this.driver.click({ ...target, method: parsed.method as ClickMethod }, handle);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { clicked: true };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.type": {
          const parsed = typeSchema.parse(rawParams);
          if (containsForbiddenCardToken(parsed.text)) {
            throw new BrokerRefusal(
              "forbidden_card_token",
              "Per-digit and raw card tokens ({{pan:N}}, {{cvv:N}}) are disallowed in vNext REPL; use vault.pay()",
            );
          }
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const target = normalizeTarget(parsed.target);
              await this.driver.type(target, parsed.text, parsed.sealed, handle);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { typed: true };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.select": {
          const parsed = selectSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const selected = await this.driver.select(
                normalizeTarget(parsed.target),
                parsed.optionMatcher,
                handle,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { selected: this.authority.ceremonyGate.scrubValue(selected) };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.press": {
          const parsed = pressSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.driver.press(parsed.key, handle);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { pressed: parsed.key };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.scroll": {
          const parsed = scrollSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              await this.driver.scroll(
                parsed.direction,
                handle,
                parsed.target !== undefined ? normalizeTarget(parsed.target) : undefined,
              );
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { scrolled: parsed.direction };
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.screenshot": {
          const parsed = screenshotSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const image = await this.driver.screenshot(handle);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return { image: this.authority.ceremonyGate.scrubValue(image) };
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.observe": {
          const parsed = observeSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const capture = await this.driver.observe(handle, parsed.settlePage);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(capture);
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.frames": {
          const parsed = framesSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const frames = await this.driver.listFrames(handle);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return frames;
            },
            { serialize: false, signal: callSignal },
          );
          break;
        }

        case "page.evaluate": {
          const parsed = evaluateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const evalResult = await this.driver.evaluate(handle, parsed.expression);
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(evalResult);
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "page.frame.evaluate": {
          const parsed = frameEvaluateSchema.parse(rawParams);
          result = await this.authority.executeFencedRpc(
            this.principal,
            this.sessionId,
            async (signal) => {
              const epochBefore = this.authority.ceremonyGate.ceremonyEpoch;
              this.assertNotFenced(signal);
              const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
              this.assertNotFenced(signal);
              receiptContextId = handle.contextId;
              receiptPageId = handle.pageId;
              receiptDocGen = handle.docGen;
              const frameInfo = await this.driver.resolveFrameInfo(handle, {
                ...(parsed.frame.frameId !== undefined ? { frameId: parsed.frame.frameId } : {}),
                ...(parsed.frame.framePath !== undefined
                  ? { framePath: parsed.frame.framePath }
                  : {}),
              });
              this.assertNotFenced(signal);
              if (frameInfo === null) {
                throw new BrokerRefusal("frame_not_found", "Target frame is detached or unknown");
              }
              assertSameOriginEvaluate(pageInfo.origin, frameInfo.frameOrigin);
              if (frameInfo.isCrossOrigin) {
                throw new BrokerRefusal(
                  "cross_origin_frame_evaluate_blocked",
                  `Cross-origin frame.evaluate is unconditionally blocked (frame=${frameInfo.frameOrigin})`,
                );
              }
              const evalResult = await this.driver.evaluateInFrame(
                handle,
                frameInfo,
                parsed.expression,
              );
              this.assertNotFenced(signal);
              await this.revalidateLiveDelivery(handle, pageInfo.origin, {
                ceremonyEpochBefore: epochBefore,
              });
              return this.authority.ceremonyGate.scrubValue(evalResult);
            },
            { serialize: true, signal: callSignal },
          );
          break;
        }

        case "vault.list": {
          const parsed = vaultListSchema.parse(rawParams);
          result = await this.vault.list({
            ...(parsed.service !== undefined ? { service: parsed.service } : {}),
            ...(parsed.origin !== undefined ? { origin: parsed.origin } : {}),
          });
          break;
        }

        case "vault.cards": {
          result = await this.vault.cards();
          break;
        }

        case "vault.login": {
          const parsed = vaultLoginSchema.parse(rawParams);
          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (parsed.submitIntentId !== undefined) receiptSubmitIntentId = parsed.submitIntentId;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          const rawUsernameTarget =
            parsed.fields.usernameTarget !== undefined
              ? normalizeTarget(parsed.fields.usernameTarget)
              : undefined;
          const rawPasswordTarget = normalizeTarget(parsed.fields.passwordTarget);
          const rawSubmitTarget =
            parsed.fields.submitTarget !== undefined
              ? normalizeTarget(parsed.fields.submitTarget)
              : undefined;

          // Validate EVERY field/submit target (including stored frames behind opaque refs) BEFORE filling!
          const usernameTarget =
            rawUsernameTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "usernameTarget",
                  rawUsernameTarget,
                  recipient,
                )
              : undefined;
          const passwordTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "passwordTarget",
            rawPasswordTarget,
            recipient,
          );
          const submitTarget =
            rawSubmitTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "submitTarget",
                  rawSubmitTarget,
                  recipient,
                )
              : undefined;
          this.assertNotFenced(callSignal);

          result = await this.authority.runExclusiveCeremony(
            {
              principal: this.principal,
              sessionId: this.sessionId,
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              kind: "login",
              ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
            },
            async () => {
              this.assertNotFenced(callSignal);
              const secret = await this.vault.resolveLoginSecret(
                parsed.credentialId,
                parsed.topOrigin,
              );
              this.assertNotFenced(callSignal);
              if (secret === null) {
                throw new BrokerRefusal(
                  "credential_not_found",
                  `Credential ${parsed.credentialId} not available for origin ${parsed.topOrigin}`,
                );
              }
              this.authority.ceremonyGate.registerSecretMarker(secret.password);

              // Pin the original frameId once at ceremony start.
              const { liveFrame: initialFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);

              if (this.journal !== undefined && parsed.approvalId !== undefined) {
                const verified = this.journal.verifyPendingApproval({
                  approvalId: parsed.approvalId,
                  kind: "login",
                  ...(parsed.submitIntentId !== undefined
                    ? { submitIntentId: parsed.submitIntentId }
                    : {}),
                  binding: {
                    principal: this.principal,
                    accountId: this.currentAccountId(),
                    contextId: handle.contextId,
                    pageId: handle.pageId,
                    docGen: handle.docGen,
                    topOrigin: pageInfo.origin,
                    recipientFrameOrigin: recipient.recipientFrameOrigin,
                    ...(initialFrame !== null ? { frameId: initialFrame.frameId } : {}),
                    frameDocGen: recipient.frameDocGen,
                  },
                });
                if (!verified.ok) {
                  receiptDispatchCount = verified.record?.dispatchCount ?? 0;
                  receiptReconciliationRequired = verified.reason === "outcome_unknown";
                  throw new BrokerRefusal(verified.reason, verified.message);
                }
              }

              let fieldsFilled = 0;
              if (usernameTarget !== undefined) {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedUsername = pinTargetToLiveFrame(usernameTarget, liveFrame, recipient);
                await this.driver.type(pinnedUsername, secret.username, false, handle);
                fieldsFilled += 1;
              }

              {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedPassword = pinTargetToLiveFrame(passwordTarget, liveFrame, recipient);
                await this.driver.type(pinnedPassword, secret.password, true, handle);
                fieldsFilled += 1;
              }

              let submitted = false;
              if (submitTarget !== undefined) {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinnedSubmit = pinTargetToLiveFrame(submitTarget, liveFrame, recipient);
                if (this.journal !== undefined && parsed.approvalId !== undefined) {
                  const submitIntentId = parsed.submitIntentId ?? `login_${randomUUID()}`;
                  receiptSubmitIntentId = submitIntentId;
                  const consumed = this.journal.consumeApprovalAndRecordIntent({
                    approvalId: parsed.approvalId,
                    kind: "login",
                    submitIntentId,
                    binding: {
                      principal: this.principal,
                      accountId: this.currentAccountId(),
                      contextId: handle.contextId,
                      pageId: handle.pageId,
                      docGen: handle.docGen,
                      topOrigin: pageInfo.origin,
                      recipientFrameOrigin: recipient.recipientFrameOrigin,
                      ...(liveFrame !== null ? { frameId: liveFrame.frameId } : {}),
                      frameDocGen: recipient.frameDocGen,
                    },
                  });
                  if (!consumed.ok) {
                    receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                    receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                    throw new BrokerRefusal(consumed.reason, consumed.message);
                  }
                  receiptDispatchCount = consumed.record.dispatchCount;
                  this.inFlightApprovals.set(parsed.approvalId, "vault.login");
                }
                await this.driver.click({ ...pinnedSubmit, method: "click" }, handle);
                submitted = true;
                if (parsed.approvalId !== undefined && this.journal !== undefined) {
                  this.inFlightApprovals.delete(parsed.approvalId);
                  if (this.disconnectedApprovals.has(parsed.approvalId) || callSignal.aborted) {
                    this.journal.markWorkerDisconnected(parsed.approvalId);
                    receiptReconciliationRequired = true;
                    throw new BrokerRefusal(
                      "outcome_unknown",
                      `Worker disconnected after login submit for ${parsed.approvalId}`,
                    );
                  }
                  this.journal.markSettled(parsed.approvalId, "succeeded", {
                    fieldsFilled,
                    submitted: true,
                  });
                }
              }

              return {
                authenticated: true,
                recipientOrigin: recipient.recipientFrameOrigin,
                fieldsFilled,
                submitted,
              };
            },
          );
          break;
        }

        case "vault.otp": {
          const parsed = vaultOtpSchema.parse(rawParams);
          const { handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });
          const otpTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "target",
            normalizeTarget(parsed.target),
            recipient,
          );
          const submitTarget =
            parsed.submitTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "submitTarget",
                  normalizeTarget(parsed.submitTarget),
                  recipient,
                )
              : undefined;
          this.assertNotFenced(callSignal);

          result = await this.authority.runExclusiveCeremony(
            {
              principal: this.principal,
              sessionId: this.sessionId,
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              kind: "otp",
            },
            async () => {
              this.assertNotFenced(callSignal);
              const otp = await this.vault.resolveOtpSecret(parsed.sourceId, parsed.topOrigin);
              this.assertNotFenced(callSignal);
              if (otp === null) {
                throw new BrokerRefusal("otp_unavailable", "No OTP code available for origin");
              }
              this.authority.ceremonyGate.registerSecretMarker(otp.code);

              const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
              this.assertNotFenced(callSignal);
              const pinnedOtpTarget = pinTargetToLiveFrame(otpTarget, liveFrame, recipient);
              await this.driver.type(pinnedOtpTarget, otp.code, true, handle);

              let submitted = false;
              if (submitTarget !== undefined) {
                const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                  handle,
                  recipient,
                );
                this.assertNotFenced(callSignal);
                const pinnedSubmit = pinTargetToLiveFrame(submitTarget, submitFrame, recipient);
                await this.driver.click({ ...pinnedSubmit, method: "click" }, handle);
                submitted = true;
              }
              return {
                injected: true,
                length: otp.code.length,
                submitted,
              };
            },
          );
          break;
        }

        case "vault.pay": {
          if (containsForbiddenCardToken(rawParams)) {
            throw new BrokerRefusal(
              "forbidden_card_token",
              "Per-digit and raw card tokens ({{pan:N}}, {{cvv:N}}) are disallowed in vault.pay",
            );
          }
          const parsed = vaultPaySchema.parse(rawParams);
          receiptApprovalId = parsed.approvalId;
          receiptSubmitIntentId = parsed.submitIntentId;

          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.pay",
            );
          }

          const currentAccountId = this.currentAccountId();
          const existingByIntent = this.journal.getBySubmitIntent(parsed.submitIntentId);
          const existingByApproval = this.journal.getApproval(parsed.approvalId);
          const blockingScope = this.journal.findBlockingUnresolvedForScope({
            kind: "payment",
            accountId: currentAccountId,
            topOrigin: parsed.topOrigin,
          });

          // Non-pending exact matches block immediately; otherwise an unresolved payment
          // on the same (accountId, topOrigin) — or a pre-migration NULL-account row on
          // the same checkout origin — blocks EVEN IF `parsed.approvalId` is newly pending.
          const exactBlocking =
            (existingByIntent !== null && existingByIntent.status !== "pending"
              ? existingByIntent
              : null) ??
            (existingByApproval !== null && existingByApproval.status !== "pending"
              ? existingByApproval
              : null);

          if (exactBlocking === null && blockingScope?.kind === "legacy_unscoped") {
            receiptApprovalId = parsed.approvalId;
            receiptSubmitIntentId = parsed.submitIntentId;
            receiptReconciliationRequired = true;
            const message =
              "An unresolved pre-migration payment exists for this checkout; reconcile before retrying";
            const receipt = recordReceipt("outcome_unknown", {
              code: "outcome_unknown",
              message,
            });
            return {
              ok: false,
              error: { code: "outcome_unknown", message },
              receipt,
            };
          }

          const blockingRecord =
            exactBlocking ?? (blockingScope?.kind === "scoped" ? blockingScope.record : null);

          if (blockingRecord !== null) {
            const sameAccount = (blockingRecord.accountId ?? null) === currentAccountId;
            if (!sameAccount) {
              throw new BrokerRefusal(
                "duplicate_submit_blocked",
                "Payment approval or submit intent is not available for this account",
              );
            }
            const isUnknown =
              blockingRecord.status === "outcome_unknown" ||
              blockingRecord.status === "consumed" ||
              blockingRecord.status === "dispatched";
            receiptApprovalId = blockingRecord.approvalId;
            if (blockingRecord.submitIntentId !== null) {
              receiptSubmitIntentId = blockingRecord.submitIntentId;
            }
            receiptDispatchCount = blockingRecord.dispatchCount;
            receiptReconciliationRequired = isUnknown;
            const status = isUnknown ? "outcome_unknown" : "refused";
            const code = isUnknown ? "outcome_unknown" : "duplicate_submit_blocked";
            const message = isUnknown
              ? `Payment ${blockingRecord.approvalId} has outcome_unknown (dispatchCount=${blockingRecord.dispatchCount}); reconcile before retrying`
              : `Payment ${blockingRecord.approvalId} already finalized/dispatched (${blockingRecord.status}, dispatchCount=${blockingRecord.dispatchCount})`;
            const receipt = recordReceipt(status, { code, message });
            return {
              ok: false,
              error: { code, message },
              receipt,
            };
          }

          const { pageInfo, handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;

          const recipient = this.buildRecipientSpec({
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            frameId: parsed.frameId,
            framePath: parsed.framePath,
            frameDocGen: parsed.frameDocGen,
            pageDocGen: handle.docGen,
          });

          // Pin the original live frameId BEFORE checking approval & filling any field!
          const { liveFrame: pinnedInitialFrame } = await this.resolveLiveRecipientFrame(
            handle,
            recipient,
          );
          this.assertNotFenced(callSignal);

          // Validate EVERY field and submit target (including opaque refs!) against the pinned recipient.
          const panTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "panTarget",
            normalizeTarget(parsed.fields.panTarget),
            recipient,
          );
          const cvvTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "cvvTarget",
            normalizeTarget(parsed.fields.cvvTarget),
            recipient,
          );
          const expMonthTarget =
            parsed.fields.expMonthTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "expMonthTarget",
                  normalizeTarget(parsed.fields.expMonthTarget),
                  recipient,
                )
              : undefined;
          const expYearTarget =
            parsed.fields.expYearTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "expYearTarget",
                  normalizeTarget(parsed.fields.expYearTarget),
                  recipient,
                )
              : undefined;
          const holderTarget =
            parsed.fields.holderTarget !== undefined
              ? await validateAndUnwrapTarget(
                  this.driver,
                  handle,
                  "holderTarget",
                  normalizeTarget(parsed.fields.holderTarget),
                  recipient,
                )
              : undefined;
          const submitTarget = await validateAndUnwrapTarget(
            this.driver,
            handle,
            "submitTarget",
            normalizeTarget(parsed.fields.submitTarget),
            recipient,
          );
          this.assertNotFenced(callSignal);

          const approvalBinding = {
            principal: this.principal,
            accountId: currentAccountId,
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: pageInfo.origin,
            recipientFrameOrigin: recipient.recipientFrameOrigin,
            ...(pinnedInitialFrame !== null ? { frameId: pinnedInitialFrame.frameId } : {}),
            frameDocGen: recipient.frameDocGen,
          };

          const preCheck = this.journal.verifyPendingApproval({
            approvalId: parsed.approvalId,
            kind: "payment",
            submitIntentId: parsed.submitIntentId,
            binding: approvalBinding,
          });
          if (!preCheck.ok) {
            receiptDispatchCount = preCheck.record?.dispatchCount ?? 0;
            receiptReconciliationRequired = preCheck.reason === "outcome_unknown";
            throw new BrokerRefusal(preCheck.reason, preCheck.message);
          }

          result = await this.authority.runExclusiveCeremony(
            {
              principal: this.principal,
              sessionId: this.sessionId,
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              kind: "payment",
              approvalId: parsed.approvalId,
            },
            async () => {
              this.assertNotFenced(callSignal);
              // Recheck checkout-wide unresolved payments inside the exclusive
              // ceremony BEFORE releasing any card secret so concurrent approvals
              // racing on the same checkout fail closed without filling card fields.
              const inCeremonyBlock = this.journal!.findBlockingUnresolvedForScope({
                kind: "payment",
                accountId: currentAccountId,
                topOrigin: pageInfo.origin,
                excludeApprovalId: parsed.approvalId,
              });
              if (inCeremonyBlock !== null) {
                receiptReconciliationRequired = true;
                if (inCeremonyBlock.kind === "scoped") {
                  receiptApprovalId = inCeremonyBlock.record.approvalId;
                  if (inCeremonyBlock.record.submitIntentId !== null) {
                    receiptSubmitIntentId = inCeremonyBlock.record.submitIntentId;
                  }
                  receiptDispatchCount = inCeremonyBlock.record.dispatchCount;
                  throw new BrokerRefusal(
                    "outcome_unknown",
                    `Payment ${inCeremonyBlock.record.approvalId} is ${inCeremonyBlock.record.status} (dispatchCount=${inCeremonyBlock.record.dispatchCount}); reconcile before retrying`,
                  );
                }
                throw new BrokerRefusal(
                  "outcome_unknown",
                  "An unresolved pre-migration payment exists for this checkout; reconcile before retrying",
                );
              }
              const { livePage: verifiedLivePage } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);
              const signedEntry = this.signedCheckoutTerms.get(parsed.approvalId);
              if (signedEntry !== undefined) {
                const signedTerms = signedEntry.terms;
                if (signedTerms.cardId !== parsed.cardId) {
                  throw new BrokerRefusal(
                    "checkout_terms_mismatch",
                    `Approved card ${signedTerms.cardId} does not match requested card ${parsed.cardId}`,
                  );
                }
                if (verifiedLivePage.origin !== signedTerms.origin) {
                  throw new BrokerRefusal(
                    "checkout_terms_mismatch",
                    `Live checkout origin changed after approval (expected ${signedTerms.origin}, got ${verifiedLivePage.origin})`,
                  );
                }
                if (
                  parsed.amountCents !== undefined &&
                  parsed.amountCents !== signedTerms.amountCents
                ) {
                  throw new BrokerRefusal(
                    "checkout_terms_mismatch",
                    `Checkout amount changed after approval (approved ${signedTerms.amountCents}, got ${parsed.amountCents})`,
                  );
                }
                if (
                  parsed.currency !== undefined &&
                  parsed.currency.toUpperCase() !== signedTerms.currency.toUpperCase()
                ) {
                  throw new BrokerRefusal(
                    "checkout_terms_mismatch",
                    `Checkout currency changed after approval (approved ${signedTerms.currency}, got ${parsed.currency})`,
                  );
                }
                if (
                  parsed.merchant !== undefined &&
                  parsed.merchant.trim().toLowerCase() !== signedTerms.merchant.trim().toLowerCase()
                ) {
                  throw new BrokerRefusal(
                    "checkout_terms_mismatch",
                    `Checkout merchant changed after approval (approved ${signedTerms.merchant}, got ${parsed.merchant})`,
                  );
                }
                // Verify signed checkout terms directly against broker-observed live checkout DOM
                // (main frame + same-origin frames only) BEFORE releasing card secrets or filling fields.
                const liveSnapshot = await this.observeLiveCheckoutSnapshot(
                  handle,
                  verifiedLivePage,
                  signedTerms.currency,
                );
                this.assertNotFenced(callSignal);
                assertLiveCheckoutMatchesSignedTerms(
                  signedTerms,
                  signedEntry.grantSnapshot,
                  liveSnapshot,
                );
              }
              const card = await this.vault.resolveCardSecret(parsed.cardId, parsed.approvalId, {
                topOrigin: verifiedLivePage.origin,
                currentUrl: verifiedLivePage.url,
                ...(parsed.amountCents !== undefined ? { amountCents: parsed.amountCents } : {}),
                ...(parsed.currency !== undefined ? { currency: parsed.currency } : {}),
                ...(parsed.merchant !== undefined ? { merchant: parsed.merchant } : {}),
              });
              this.assertNotFenced(callSignal);
              if (card === null) {
                throw new BrokerRefusal(
                  "card_not_available",
                  `Card ${parsed.cardId} is not authorized for approval ${parsed.approvalId}`,
                );
              }
              this.authority.ceremonyGate.registerCardMask({ pan: card.pan, cvv: card.cvv });

              const fillPinned = async (
                target: OpaqueDriverTarget,
                value: string,
                sealed: boolean,
              ): Promise<void> => {
                const { liveFrame } = await this.resolveLiveRecipientFrame(handle, recipient);
                this.assertNotFenced(callSignal);
                const pinned = pinTargetToLiveFrame(target, liveFrame, recipient);
                await this.driver.type(pinned, value, sealed, handle);
              };

              await fillPinned(panTarget, card.pan, true);
              await fillPinned(cvvTarget, card.cvv, true);
              if (expMonthTarget !== undefined && card.expMonth !== undefined) {
                await fillPinned(expMonthTarget, card.expMonth, false);
              }
              if (expYearTarget !== undefined && card.expYear !== undefined) {
                await fillPinned(expYearTarget, card.expYear, false);
              }
              if (holderTarget !== undefined && card.holder !== undefined) {
                await fillPinned(holderTarget, card.holder, false);
              }

              const { liveFrame: submitFrame } = await this.resolveLiveRecipientFrame(
                handle,
                recipient,
              );
              this.assertNotFenced(callSignal);
              const pinnedSubmit = pinTargetToLiveFrame(submitTarget, submitFrame, recipient);

              const consumed = this.journal!.consumeApprovalAndRecordIntent({
                approvalId: parsed.approvalId,
                kind: "payment",
                submitIntentId: parsed.submitIntentId,
                binding: approvalBinding,
                detail: {
                  cardId: parsed.cardId,
                  ...(parsed.amountCents !== undefined ? { amountCents: parsed.amountCents } : {}),
                  ...(parsed.currency !== undefined ? { currency: parsed.currency } : {}),
                },
              });
              if (!consumed.ok) {
                if (consumed.record !== null && !consumed.legacyUnscoped) {
                  receiptApprovalId = consumed.record.approvalId;
                  if (consumed.record.submitIntentId !== null) {
                    receiptSubmitIntentId = consumed.record.submitIntentId;
                  }
                }
                receiptDispatchCount = consumed.record?.dispatchCount ?? 0;
                receiptReconciliationRequired = consumed.reason === "outcome_unknown";
                throw new BrokerRefusal(consumed.reason, consumed.message);
              }
              this.signedCheckoutTerms.delete(parsed.approvalId);
              receiptDispatchCount = consumed.record.dispatchCount;
              this.inFlightApprovals.set(parsed.approvalId, "vault.pay");

              let onSubmitAbort: (() => void) | undefined;
              const abortWhileSubmitting = new Promise<never>((_resolve, reject) => {
                onSubmitAbort = () => {
                  this.disconnectedApprovals.add(parsed.approvalId);
                  this.journal!.markWorkerDisconnected(
                    parsed.approvalId,
                    "worker_disconnected_post_submit",
                  );
                  reject(
                    new BrokerRefusal(
                      "outcome_unknown",
                      `Worker disconnected after submit dispatch for ${parsed.approvalId}`,
                    ),
                  );
                };
                if (callSignal.aborted) {
                  onSubmitAbort();
                  return;
                }
                callSignal.addEventListener("abort", onSubmitAbort, { once: true });
              });

              let submitSettled = false;
              const submitPromise = (
                this.driver.submitPayment !== undefined
                  ? this.driver.submitPayment(handle, pinnedSubmit, {
                      approvalId: parsed.approvalId,
                      submitIntentId: parsed.submitIntentId,
                    })
                  : this.driver.click({ ...pinnedSubmit, method: "click" }, handle)
              )
                .then(
                  () => undefined,
                  (err: unknown) => {
                    if (callSignal.aborted || this.disconnectedApprovals.has(parsed.approvalId)) {
                      return undefined;
                    }
                    throw err;
                  },
                )
                .finally(() => {
                  submitSettled = true;
                });
              // Prevent unhandled rejection if abort wins the race and submit fails later.
              void submitPromise.catch(() => undefined);

              try {
                await Promise.race([submitPromise, abortWhileSubmitting]);
              } catch (submitError) {
                this.inFlightApprovals.delete(parsed.approvalId);
                if (!submitSettled) {
                  // Keep the underlying browser submit fenced as an active mutation until it
                  // settles so no second ceremony can start secret work while it is still running.
                  this.authority.trackDetachedMutation(
                    this.principal,
                    this.sessionId,
                    submitPromise,
                  );
                }
                this.journal!.markWorkerDisconnected(
                  parsed.approvalId,
                  submitError instanceof Error ? submitError.message : "submit_interrupted",
                );
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Payment submit interrupted after WAL commit for ${parsed.approvalId}`,
                );
              } finally {
                if (onSubmitAbort !== undefined) {
                  callSignal.removeEventListener("abort", onSubmitAbort);
                }
              }

              this.inFlightApprovals.delete(parsed.approvalId);
              if (this.disconnectedApprovals.has(parsed.approvalId) || callSignal.aborted) {
                this.journal!.markWorkerDisconnected(
                  parsed.approvalId,
                  "worker_disconnected_post_submit",
                );
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Worker disconnected after submit dispatch for ${parsed.approvalId}`,
                );
              }

              const settled = this.journal!.markSettled(parsed.approvalId, "succeeded", {
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: recipient.recipientFrameOrigin,
              });
              if (settled?.status === "outcome_unknown") {
                receiptReconciliationRequired = true;
                throw new BrokerRefusal(
                  "outcome_unknown",
                  `Payment ${parsed.approvalId} transitioned to outcome_unknown before settlement`,
                );
              }

              return {
                submitted: true,
                approvalId: parsed.approvalId,
                submitIntentId: parsed.submitIntentId,
                recipientFrameOrigin: recipient.recipientFrameOrigin,
                dispatchCount: receiptDispatchCount ?? 1,
              };
            },
          );
          break;
        }

        case "vault.capture": {
          const parsed = vaultCaptureSchema.parse(rawParams);
          if (this.vault.capture === undefined) {
            throw new BrokerRefusal(
              "vault_capture_not_configured",
              "Vault capture is not configured on this broker",
            );
          }
          result = await this.vault.capture({
            name: parsed.name,
            origin: parsed.origin,
            kind: parsed.kind,
            ...(parsed.fields !== undefined ? { fields: parsed.fields } : {}),
          });
          break;
        }

        case "vault.fetch": {
          const parsed = vaultFetchSchema.parse(rawParams);
          assertSafeVaultFetchUrl(parsed.url);
          if (this.vault.fetch === undefined) {
            throw new BrokerRefusal(
              "vault_fetch_not_configured",
              "Broker vault.fetch provider is not configured",
            );
          }
          const fetched = await this.vault.fetch({
            credentialId: parsed.credentialId,
            url: parsed.url,
            ...(parsed.method !== undefined ? { method: parsed.method } : {}),
            ...(parsed.headers !== undefined ? { headers: parsed.headers } : {}),
            ...(parsed.body !== undefined ? { body: parsed.body } : {}),
          });
          result = this.authority.ceremonyGate.scrubValue(fetched);
          break;
        }

        case "vault.grant": {
          const parsed = vaultGrantSchema.parse(rawParams);
          const { pageInfo: grantPageInfo, handle } = await this.resolveAndBindPage(parsed);
          this.assertNotFenced(callSignal);
          receiptContextId = handle.contextId;
          receiptPageId = handle.pageId;
          receiptDocGen = handle.docGen;
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.grant",
            );
          }
          if (this.vault.requestApproval === undefined) {
            throw new BrokerRefusal(
              "approval_denied",
              "Approval requests require a privileged broker approval authority",
            );
          }
          const requestedApprovalId = parsed.approvalId ?? `appr_${randomUUID()}`;
          receiptApprovalId = requestedApprovalId;
          const decision = await this.vault.requestApproval({
            approvalId: requestedApprovalId,
            explicitApprovalId: parsed.approvalId !== undefined,
            kind: parsed.kind,
            principal: { ...this.principal },
            contextId: handle.contextId,
            pageId: handle.pageId,
            docGen: handle.docGen,
            topOrigin: parsed.topOrigin,
            recipientFrameOrigin: parsed.recipientFrameOrigin,
            ...(parsed.frameId !== undefined ? { frameId: parsed.frameId } : {}),
            ...(parsed.frameDocGen !== undefined
              ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
              : {}),
            ...(parsed.detail !== undefined ? { detail: parsed.detail } : {}),
            signal: callSignal,
          });
          this.assertNotFenced(callSignal);
          if (!decision.approved) {
            if (decision.pending === true) {
              const pendingId = decision.approvalId ?? requestedApprovalId;
              receiptApprovalId = pendingId;
              result = {
                approved: false,
                status: "approval_pending",
                approvalId: pendingId,
                ...(decision.approvalUrl !== undefined ? { approvalUrl: decision.approvalUrl } : {}),
                ...(decision.message !== undefined ? { message: decision.message } : {}),
              };
              break;
            }
            throw new BrokerRefusal(
              decision.code ?? "approval_denied",
              decision.message ?? "Approval request denied by broker authority",
            );
          }
          const approvalId = decision.approvalId ?? requestedApprovalId;
          receiptApprovalId = approvalId;
          if (decision.checkoutTerms !== undefined) {
            const grantSnapshot = await this.observeLiveCheckoutSnapshot(
              handle,
              grantPageInfo,
              decision.checkoutTerms.currency,
            );
            this.assertNotFenced(callSignal);
            this.signedCheckoutTerms.set(approvalId, {
              terms: decision.checkoutTerms,
              grantSnapshot,
            });
          }
          const detailWithTerms =
            decision.checkoutTerms !== undefined
              ? { ...(parsed.detail ?? {}), signedCheckoutTerms: decision.checkoutTerms }
              : parsed.detail;
          const rec = this.journal.recordApproval({
            approvalId,
            kind: parsed.kind,
            authorizedBy: "broker_authority",
            binding: {
              principal: this.principal,
              accountId: this.currentAccountId(),
              contextId: handle.contextId,
              pageId: handle.pageId,
              docGen: handle.docGen,
              topOrigin: parsed.topOrigin,
              recipientFrameOrigin: parsed.recipientFrameOrigin,
              ...(parsed.frameId !== undefined ? { frameId: parsed.frameId } : {}),
              ...(parsed.frameDocGen !== undefined
                ? { frameDocGen: asDocumentGeneration(parsed.frameDocGen) }
                : {}),
            },
            ...(detailWithTerms !== undefined ? { detail: detailWithTerms } : {}),
          });
          result = {
            approved: true,
            approvalId: rec.approvalId,
            status: rec.status,
            topOrigin: rec.topOrigin,
            recipientFrameOrigin: rec.recipientFrameOrigin,
            ...(rec.frameId !== null ? { frameId: rec.frameId } : {}),
            ...(decision.approvalUrl !== undefined ? { approvalUrl: decision.approvalUrl } : {}),
            ...(decision.checkoutTerms !== undefined
              ? { checkoutTerms: decision.checkoutTerms }
              : {}),
          };
          break;
        }

        case "vault.revoke": {
          const parsed = vaultRevokeSchema.parse(rawParams);
          receiptApprovalId = parsed.approvalId;
          if (this.journal === undefined) {
            throw new BrokerRefusal(
              "journal_unavailable",
              "Durable ceremony WAL journal is required for vault.revoke",
            );
          }
          this.journal.revokeApproval(
            parsed.approvalId,
            this.principal,
            parsed.reason ?? "revoked_by_owner",
          );
          this.signedCheckoutTerms.delete(parsed.approvalId);
          result = { revoked: true, approvalId: parsed.approvalId };
          break;
        }

        case "vault.reveal": {
          const parsed = vaultRevealSchema.parse(rawParams);
          if (parsed.approvalId !== undefined) receiptApprovalId = parsed.approvalId;
          if (this.vault.reveal === undefined) {
            throw new BrokerRefusal(
              "reveal_requires_approval",
              "Direct secret reveal is gated and unavailable without explicit human approval",
            );
          }
          const revealed = await this.vault.reveal({
            credentialId: parsed.credentialId,
            reason: parsed.reason,
            ...(parsed.approvalId !== undefined ? { approvalId: parsed.approvalId } : {}),
          });
          if (!revealed.allowed) {
            throw new BrokerRefusal(
              revealed.code ?? "reveal_requires_approval",
              revealed.message ?? "Secret reveal denied",
            );
          }
          result = { revealed: true, value: revealed.value };
          break;
        }
      }

      const scrubbedResult = this.authority.ceremonyGate.scrubValue(result);
      const receipt = recordReceipt("ok");
      return { ok: true, result: scrubbedResult, receipt };
    } catch (error) {
      if (error instanceof z.ZodError) {
        const message = this.authority.ceremonyGate.scrubValue(
          `Invalid RPC arguments for ${method}: ${error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
        );
        const receipt = recordReceipt("refused", { code: "invalid_arguments", message });
        return { ok: false, error: { code: "invalid_arguments", message }, receipt };
      }
      if (error instanceof BrokerRefusal) {
        const status: BrokerCallReceipt["status"] =
          error.code === "outcome_unknown"
            ? "outcome_unknown"
            : error.code === "frame_replaced_mid_fill"
              ? "aborted"
              : "refused";
        if (error.code === "outcome_unknown") {
          receiptReconciliationRequired = true;
        }
        const scrubbedMessage = this.authority.ceremonyGate.scrubValue(error.message);
        const receipt = recordReceipt(status, { code: error.code, message: scrubbedMessage });
        return { ok: false, error: { code: error.code, message: scrubbedMessage }, receipt };
      }
      const message = this.authority.ceremonyGate.scrubValue(
        error instanceof Error ? error.message : String(error),
      );
      const receipt = recordReceipt("refused", { code: "broker_execution_failed", message });
      return { ok: false, error: { code: "broker_execution_failed", message }, receipt };
    } finally {
      composedSignal.dispose();
    }
  }
}
