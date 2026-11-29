import { randomUUID } from "node:crypto";
import type { Page } from "playwright";

// Non-enumerable symbol key on the isolated-world globalThis holding a
// WeakMap<Document, string> that binds each clipboard capture lifecycle to the
// exact initiating Document instance (and its origin). Any navigation — cross-
// origin, same-origin, or reload — replaces the Document and isolated world so
// stale capture attempts cannot continue, write to the vault, or restore the
// old clipboard onto the destination document.
const CAPTURE_DOCUMENT_TOKEN_SYMBOL_KEY = "ts.captureDocumentToken";

export interface CaptureDocumentBinding {
  readonly token: string;
  readonly origin: string;
}

export interface ClipboardPermissionResult {
  readonly granted: boolean;
  readonly origin?: string;
  readonly reason?: string;
}

export type ClipboardReadResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string };

export interface ReadClipboardOptions {
  /** Grant per-origin clipboard permissions before reading. Defaults to true
   * for standalone reads; document-bound post-click reads pass false so a
   * navigated destination never receives a fresh grant to continue an old attempt. */
  grantPermission?: boolean;
  /** Focus the page before reading. Defaults to true for standalone and
   * pre-click baseline reads; post-click reads pass false so focus loss between
   * click and read is detected instead of masked. */
  focusPage?: boolean;
  /** When set, abort with document_changed if the live document or origin no
   * longer matches the initiating capture document. */
  expectedDocument?: CaptureDocumentBinding;
  /** Maximum time in ms to wait for navigator.clipboard.readText(). */
  timeoutMs?: number;
}

function originOfUrl(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** Mint or retrieve the per-document capture token on the page's current
 * document in the isolated world. Returns null on closed/opaque documents. */
export async function mintCaptureDocumentToken(page: Page): Promise<CaptureDocumentBinding | null> {
  if (page.isClosed()) return null;
  const urlOrigin = originOfUrl(page.url());
  if (urlOrigin === null) return null;
  const candidateToken = randomUUID();
  try {
    const bound = await page.evaluate(
      ({ symbolKey, candidate }) => {
        const currentOrigin = window.location.origin;
        if (!currentOrigin || currentOrigin === "null") return null;
        const slot = Symbol.for(symbolKey);
        const store = globalThis as Record<symbol, unknown>;
        let map = store[slot];
        if (!(map instanceof WeakMap)) {
          map = new WeakMap<Document, string>();
          store[slot] = map;
        }
        const docMap = map as WeakMap<Document, string>;
        let token = docMap.get(document);
        if (token === undefined) {
          token = candidate;
          docMap.set(document, token);
        }
        return { token, origin: currentOrigin };
      },
      { symbolKey: CAPTURE_DOCUMENT_TOKEN_SYMBOL_KEY, candidate: candidateToken },
    );
    if (bound === null || bound.origin !== urlOrigin) return null;
    return bound;
  } catch {
    return null;
  }
}

/** Verify that the page still hosts the exact initiating Document instance and
 * origin captured by `mintCaptureDocumentToken`. */
export async function verifyCaptureDocument(
  page: Page | undefined,
  expected: CaptureDocumentBinding,
): Promise<boolean> {
  if (page === undefined || page.isClosed()) return false;
  const urlOrigin = originOfUrl(page.url());
  if (urlOrigin !== expected.origin) return false;
  try {
    return await page.evaluate(
      ({ symbolKey, expectedToken, expectedOrigin }) => {
        if (window.location.origin !== expectedOrigin) return false;
        const map = (globalThis as Record<symbol, unknown>)[Symbol.for(symbolKey)];
        return map instanceof WeakMap && map.get(document) === expectedToken;
      },
      {
        symbolKey: CAPTURE_DOCUMENT_TOKEN_SYMBOL_KEY,
        expectedToken: expected.token,
        expectedOrigin: expected.origin,
      },
    );
  } catch {
    return false;
  }
}

interface QueriedClipboardPermissions {
  ok: boolean;
  clipboardRead: string;
  clipboardWrite: string;
  geolocation: string;
  origin: string;
}

async function queryPageClipboardPermissions(page: Page): Promise<QueriedClipboardPermissions> {
  try {
    return await page.evaluate(async () => {
      const queryState = async (name: string): Promise<string> => {
        try {
          return (await navigator.permissions.query({ name: name as PermissionName })).state;
        } catch {
          return "prompt";
        }
      };
      const [clipboardRead, clipboardWrite, geolocation] = await Promise.all([
        queryState("clipboard-read"),
        queryState("clipboard-write"),
        queryState("geolocation"),
      ]);
      return {
        ok: true,
        clipboardRead,
        clipboardWrite,
        geolocation,
        origin: window.location.origin,
      };
    });
  } catch {
    return {
      ok: false,
      clipboardRead: "prompt",
      clipboardWrite: "prompt",
      geolocation: "prompt",
      origin: "null",
    };
  }
}

/** Ensure BOTH `clipboard-read` and `clipboard-write` are granted for the live
 * page's origin only, preserving `geolocation` when already granted. Returns an
 * explicit status so callers never treat a denied or failed grant as granted. */
export async function ensureOriginClipboardPermission(
  page: Page | undefined,
  expectedDocument?: CaptureDocumentBinding,
): Promise<ClipboardPermissionResult> {
  if (page === undefined || page.isClosed()) {
    return { granted: false, reason: "page_unavailable" };
  }
  if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
    return { granted: false, reason: "document_changed" };
  }
  const origin = originOfUrl(page.url());
  if (origin === null) {
    return { granted: false, reason: "opaque_origin" };
  }
  if (expectedDocument !== undefined && origin !== expectedDocument.origin) {
    return { granted: false, origin, reason: "origin_changed" };
  }
  const before = await queryPageClipboardPermissions(page);
  if (!before.ok) {
    return { granted: false, origin, reason: "permission_query_failed" };
  }
  if (before.origin !== origin) {
    return { granted: false, origin, reason: "origin_changed" };
  }
  // Return early ONLY when BOTH clipboard-read and clipboard-write are granted:
  // a delayed async writeText() after transient user activation expires needs
  // clipboard-write granted as well.
  if (before.clipboardRead === "granted" && before.clipboardWrite === "granted") {
    if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
      return { granted: false, origin, reason: "document_changed" };
    }
    return { granted: true, origin };
  }
  if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
    return { granted: false, origin, reason: "document_changed" };
  }
  try {
    await page
      .context()
      .grantPermissions(
        [
          "clipboard-read",
          "clipboard-write",
          ...(before.geolocation === "granted" ? ["geolocation"] : []),
        ],
        { origin },
      );
  } catch (error) {
    return {
      granted: false,
      origin,
      reason: `grant_denied: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
    return { granted: false, origin, reason: "document_changed" };
  }
  const after = await queryPageClipboardPermissions(page);
  if (!after.ok || after.origin !== origin) {
    return { granted: false, origin, reason: "origin_changed" };
  }
  if (after.clipboardRead === "granted" && after.clipboardWrite === "granted") {
    return { granted: true, origin };
  }
  return {
    granted: false,
    origin,
    reason:
      after.clipboardRead === "denied" || after.clipboardWrite === "denied"
        ? "permission_denied"
        : `permission_not_granted(read=${after.clipboardRead},write=${after.clipboardWrite})`,
  };
}

/** Read clipboard text with an explicit ok/failure result so permission denial,
 * focus loss, document navigation, timeout, or read error never collapses to ""
 * and masquerades as a valid empty clipboard baseline. */
export async function readPageClipboardResult(
  page: Page,
  options: ReadClipboardOptions = {},
): Promise<ClipboardReadResult> {
  const { grantPermission = true, focusPage = true, expectedDocument, timeoutMs = 1_000 } = options;
  if (page.isClosed()) {
    return { ok: false, reason: "page_closed" };
  }
  if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
    return { ok: false, reason: "document_changed" };
  }
  if (grantPermission) {
    const perm = await ensureOriginClipboardPermission(page, expectedDocument);
    if (!perm.granted) {
      return { ok: false, reason: perm.reason ?? "permission_denied" };
    }
  }
  if (focusPage) {
    await page.bringToFront().catch(() => undefined);
    await page.evaluate(() => window.focus()).catch(() => undefined);
  }
  if (expectedDocument !== undefined && !(await verifyCaptureDocument(page, expectedDocument))) {
    return { ok: false, reason: "document_changed" };
  }
  const boundedTimeoutMs = Math.max(50, Math.min(timeoutMs, 10_000));
  try {
    return await page.evaluate(
      async ({ symbolKey, expectedToken, expectedOrigin, timeout, requireFocus }) => {
        const matchesDocument = (): boolean => {
          if (expectedOrigin !== null && window.location.origin !== expectedOrigin) return false;
          if (expectedToken !== null) {
            const map = (globalThis as Record<symbol, unknown>)[Symbol.for(symbolKey)];
            if (!(map instanceof WeakMap) || map.get(document) !== expectedToken) return false;
          }
          return true;
        };
        if (!matchesDocument()) {
          return { ok: false as const, reason: "document_changed" };
        }
        if (requireFocus && (document.visibilityState !== "visible" || !document.hasFocus())) {
          return { ok: false as const, reason: "document_not_focused" };
        }
        if (
          navigator.clipboard === undefined ||
          typeof navigator.clipboard.readText !== "function"
        ) {
          return { ok: false as const, reason: "clipboard_api_unavailable" };
        }
        let timer: number | undefined;
        try {
          const outcome = await Promise.race<
            { ok: true; text: string } | { ok: false; reason: string }
          >([
            navigator.clipboard.readText().then(
              (text) => ({ ok: true as const, text }),
              (err: unknown) => {
                const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
                const lower = msg.toLowerCase();
                if (lower.includes("not focused") || lower.includes("focus")) {
                  return { ok: false as const, reason: "document_not_focused" };
                }
                if (
                  lower.includes("permission") ||
                  lower.includes("denied") ||
                  lower.includes("notallowed")
                ) {
                  return { ok: false as const, reason: "permission_denied" };
                }
                return { ok: false as const, reason: `read_error: ${msg}` };
              },
            ),
            new Promise<{ ok: false; reason: string }>((resolve) => {
              // A headed Chrome permission prompt can leave readText pending
              // indefinitely even though the page remains responsive.
              timer = window.setTimeout(() => resolve({ ok: false, reason: "timeout" }), timeout);
            }),
          ]);
          if (!matchesDocument()) {
            return { ok: false as const, reason: "document_changed" };
          }
          if (requireFocus && (document.visibilityState !== "visible" || !document.hasFocus())) {
            return { ok: false as const, reason: "document_not_focused" };
          }
          return outcome;
        } finally {
          if (timer !== undefined) window.clearTimeout(timer);
        }
      },
      {
        symbolKey: CAPTURE_DOCUMENT_TOKEN_SYMBOL_KEY,
        expectedToken: expectedDocument?.token ?? null,
        expectedOrigin: expectedDocument?.origin ?? null,
        timeout: boundedTimeoutMs,
        requireFocus: !focusPage,
      },
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (/execution context was destroyed|navigation|target closed/i.test(msg)) {
      return { ok: false, reason: "document_changed" };
    }
    return { ok: false, reason: `evaluate_error: ${msg}` };
  }
}

/** Write clipboard text ONLY while the exact initiating Document and origin
 * still match and the document remains focused. Never writes onto a navigated
 * destination document. */
export async function writeDocumentBoundClipboard(
  page: Page,
  expectedDocument: CaptureDocumentBinding,
  text: string,
): Promise<{ ok: boolean; reason?: string }> {
  if (!(await verifyCaptureDocument(page, expectedDocument))) {
    return { ok: false, reason: "document_changed" };
  }
  try {
    return await page.evaluate(
      async ({ symbolKey, expectedToken, expectedOrigin, value }) => {
        if (window.location.origin !== expectedOrigin) {
          return { ok: false, reason: "origin_changed" };
        }
        const map = (globalThis as Record<symbol, unknown>)[Symbol.for(symbolKey)];
        if (!(map instanceof WeakMap) || map.get(document) !== expectedToken) {
          return { ok: false, reason: "document_changed" };
        }
        if (document.visibilityState !== "visible" || !document.hasFocus()) {
          return { ok: false, reason: "document_not_focused" };
        }
        if (
          navigator.clipboard === undefined ||
          typeof navigator.clipboard.writeText !== "function"
        ) {
          return { ok: false, reason: "clipboard_api_unavailable" };
        }
        try {
          await navigator.clipboard.writeText(value);
          return { ok: true };
        } catch (err: unknown) {
          const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
          return { ok: false, reason: `write_error: ${msg}` };
        }
      },
      {
        symbolKey: CAPTURE_DOCUMENT_TOKEN_SYMBOL_KEY,
        expectedToken: expectedDocument.token,
        expectedOrigin: expectedDocument.origin,
        value: text,
      },
    );
  } catch {
    return { ok: false, reason: "document_changed" };
  }
}
