import { apiGet, apiPost } from "./api";
import {
  approvalErrorMessage,
  getPairingState,
  isDeviceEnrollmentRequired,
  registerEnrolledDevice,
} from "./pairing";
import { getVouchflow } from "./vouchflow";

export const REVEAL_TIMEOUT_SECONDS = 30;
export const REVEAL_TIMEOUT_MS = REVEAL_TIMEOUT_SECONDS * 1000;
export const CLIPBOARD_CLEAR_MS = 30_000;

export class PasskeyNotEnrolledError extends Error {
  constructor() {
    super(
      "Enroll this device in Settings to approve vault actions with your passkey.",
    );
    this.name = "PasskeyNotEnrolledError";
  }
}

export class PasskeyCancelledError extends Error {
  constructor(message = "Biometric verification was cancelled — nothing was changed or revealed.") {
    super(message);
    this.name = "PasskeyCancelledError";
  }
}

function isBiometricCancelled(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string }).code;
  if (code === "biometric_cancelled" || code === "user_cancelled") return true;
  if (error.name === "AbortError" || error.name === "NotAllowedError") return true;
  return /cancel(l)?ed|aborted/i.test(error.message);
}

/**
 * Compact browser and OS hint for the current device.
 */
export function detectBrowserLabel(userAgent?: string): string | null {
  const ua =
    userAgent ??
    (typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "");

  let browser: string | null = null;
  if (/Edg\//.test(ua)) browser = "Edge";
  else if (/Chrome\//.test(ua)) browser = "Chrome";
  else if (/Safari\//.test(ua) && !/Chrome\//.test(ua)) browser = "Safari";
  else if (/Firefox\//.test(ua)) browser = "Firefox";

  let os: string | null = null;
  if (/iPhone|iPad/.test(ua)) os = "iOS";
  else if (/Android/.test(ua)) os = "Android";
  else if (/Mac OS X/.test(ua)) os = "macOS";
  else if (/Linux/.test(ua)) os = "Linux";
  else if (/Windows/.test(ua)) os = "Windows";

  if (browser === null || os === null) return browser ?? os;
  return `${browser} · ${os}`;
}

/**
 * Format revealed credential fields for clipboard copy. A lone field copies its
 * raw value; multi-field credentials format as `name=value` lines so nothing is
 * silently dropped.
 */
export function formatRevealedFields(fields: Record<string, string>): string {
  const keys = Object.keys(fields);
  if (keys.length === 0) return "";
  if (keys.length === 1) return fields[keys[0]!] ?? "";
  return keys.map((k) => `${k}=${fields[k] ?? ""}`).join("\n");
}

/**
 * Format minor currency units (e.g. cents) for card spend summaries.
 * Respects zero-decimal currencies (JPY, KRW, etc.) via Intl.NumberFormat.
 */
export function formatCurrencyAmount(amountCents: number, currency: string): string {
  try {
    const formatter = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
    });
    const minorDigits = formatter.resolvedOptions().maximumFractionDigits ?? 2;
    return formatter.format(amountCents / 10 ** minorDigits);
  } catch {
    return `${currency} ${amountCents}`;
  }
}

export interface VouchflowCeremonyDeps {
  getPairingState: typeof getPairingState;
  registerEnrolledDevice: typeof registerEnrolledDevice;
  signPayload: (args: {
    context: string;
    payload: unknown;
    minConfidence: "low";
  }) => Promise<{ assertion: string }>;
  apiGet: typeof apiGet;
  apiPost: typeof apiPost;
}

function resolveDeps(deps?: Partial<VouchflowCeremonyDeps>): VouchflowCeremonyDeps {
  return {
    getPairingState: deps?.getPairingState ?? getPairingState,
    registerEnrolledDevice: deps?.registerEnrolledDevice ?? registerEnrolledDevice,
    signPayload: deps?.signPayload ?? ((args) => getVouchflow().signPayload(args)),
    apiGet: deps?.apiGet ?? apiGet,
    apiPost: deps?.apiPost ?? apiPost,
  };
}

async function ensureClaimedPasskey(d: VouchflowCeremonyDeps): Promise<void> {
  const pairing = await d.getPairingState();
  if (!pairing.enrolled) {
    throw new PasskeyNotEnrolledError();
  }
  let claimed: boolean;
  try {
    claimed = await d.registerEnrolledDevice({ auto: true });
  } catch (err) {
    if (isDeviceEnrollmentRequired(err)) {
      throw new PasskeyNotEnrolledError();
    }
    throw err;
  }
  if (!claimed) {
    throw new PasskeyNotEnrolledError();
  }
}

async function signCeremonyPayload(
  d: VouchflowCeremonyDeps,
  context: string,
  payload: unknown,
  cancelledMessage: string,
): Promise<string> {
  try {
    const signed = await d.signPayload({
      context,
      payload,
      minConfidence: "low",
    });
    return signed.assertion;
  } catch (err) {
    if (isBiometricCancelled(err)) {
      throw new PasskeyCancelledError(cancelledMessage);
    }
    throw new Error(approvalErrorMessage(err, "Biometric verification failed."));
  }
}

export interface CredentialRevealResult {
  fields: Record<string, string>;
  editToken: string | null;
}

/**
 * Live Vouchflow passkey-gated credential reveal via /v1/vault/fetch-approvals:
 *   1. Ensure this browser has an enrolled & claimed passkey
 *   2. POST /v1/vault/fetch-approvals { reference }
 *   3. GET  /v1/vault/fetch-approvals/:id/ceremony
 *   4. Vouchflow WebAuthn passkey assertion (live Face ID / Touch ID)
 *   5. POST /v1/vault/fetch-approvals/:id/approve { jws }
 *   6. GET  /v1/vault/fetch-approvals/:id (single-use decrypt + audit log + web edit_token)
 */
export async function revealCredentialSessionWithVouchflow(
  reference: string,
  reason: string,
  deps?: Partial<VouchflowCeremonyDeps>,
): Promise<CredentialRevealResult> {
  const d = resolveDeps(deps);
  await ensureClaimedPasskey(d);

  const created = await d.apiPost<{ approval_id: string }>("/v1/vault/fetch-approvals", {
    reference,
    reason,
  });

  const ceremony = await d.apiGet<{ payload: unknown; payload_sha256: string }>(
    `/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}/ceremony`,
  );

  const jws = await signCeremonyPayload(
    d,
    "vault_credential_fetch",
    ceremony.payload,
    "Biometric verification was cancelled — secret remains hidden.",
  );

  await d.apiPost(
    `/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}/approve`,
    { jws },
  );

  const consumed = await d.apiGet<{
    status: string;
    fields?: Record<string, string>;
    edit_token?: string;
  }>(`/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}`);

  if (consumed.fields === undefined) {
    throw new Error("Credential reveal did not return secret fields.");
  }

  return {
    fields: consumed.fields,
    editToken: typeof consumed.edit_token === "string" ? consumed.edit_token : null,
  };
}

/**
 * Backward-compatible reveal helper returning only the decrypted field map
 * for Show/Copy flows.
 */
export async function revealCredentialWithVouchflow(
  reference: string,
  reason: string,
  deps?: Partial<VouchflowCeremonyDeps>,
): Promise<Record<string, string>> {
  const revealed = await revealCredentialSessionWithVouchflow(reference, reason, deps);
  return revealed.fields;
}

/**
 * Passkey-gated credential soft-delete via /v1/vault/mutation-approvals.
 * Leaves the credential intact if unenrolled or cancelled; still recoverable
 * via POST /v1/vault/credentials/:id/restore (Undo).
 */
export async function deleteCredentialWithVouchflow(
  reference: string,
  deps?: Partial<VouchflowCeremonyDeps>,
): Promise<void> {
  const d = resolveDeps(deps);
  await ensureClaimedPasskey(d);

  const created = await d.apiPost<{ approval_id: string }>("/v1/vault/mutation-approvals", {
    operation: "delete",
    reference,
  });

  const ceremony = await d.apiGet<{ payload: unknown }>(
    `/v1/vault/mutation-approvals/${encodeURIComponent(created.approval_id)}/ceremony`,
  );

  const jws = await signCeremonyPayload(
    d,
    "vault_credential_mutation",
    ceremony.payload,
    "Biometric verification was cancelled — credential was not deleted.",
  );

  await d.apiPost(
    `/v1/vault/mutation-approvals/${encodeURIComponent(created.approval_id)}/approve`,
    { jws },
  );
}

/**
 * Passkey-gated payment card deletion via /v1/vault/card-mutation-approvals.
 * Leaves the card intact if unenrolled or cancelled.
 */
export async function deleteCardWithVouchflow(
  cardId: string,
  deps?: Partial<VouchflowCeremonyDeps>,
): Promise<void> {
  const d = resolveDeps(deps);
  await ensureClaimedPasskey(d);

  const created = await d.apiPost<{ approval_id: string }>("/v1/vault/card-mutation-approvals", {
    operation: "delete_card",
    card_id: cardId,
  });

  const ceremony = await d.apiGet<{ payload: unknown }>(
    `/v1/vault/card-mutation-approvals/${encodeURIComponent(created.approval_id)}/ceremony`,
  );

  const jws = await signCeremonyPayload(
    d,
    "vault_credential_mutation",
    ceremony.payload,
    "Biometric verification was cancelled — card was not deleted.",
  );

  await d.apiPost(
    `/v1/vault/card-mutation-approvals/${encodeURIComponent(created.approval_id)}/approve`,
    { jws },
  );
}

// Module-scoped clipboard cleanup timer so navigating away from /vault,
// removing a row, or failing a subsequent copy retry NEVER cancels a pending
// 30s cleanup for a secret that was already written to the clipboard.
let activeClipboardClearTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleGlobalClipboardClear(
  clipboard: Pick<Clipboard, "writeText"> & Partial<Pick<Clipboard, "readText">>,
  copiedText: string,
  clearDelayMs: number,
): void {
  if (activeClipboardClearTimer !== null) {
    clearTimeout(activeClipboardClearTimer);
    activeClipboardClearTimer = null;
  }
  const timer = setTimeout(() => {
    if (activeClipboardClearTimer === timer) {
      activeClipboardClearTimer = null;
    }
    void (async () => {
      try {
        if (typeof clipboard.readText === "function") {
          const current = await clipboard.readText();
          if (current === copiedText) {
            await clipboard.writeText("");
          }
        }
      } catch {
        // Best-effort clear; browsers may restrict readText without focus.
      }
    })();
  }, clearDelayMs);
  activeClipboardClearTimer = timer;
}

/** Test-only helper to reset the module-scoped clipboard clear timer between specs. */
export function resetClipboardClearTimerForTest(): void {
  if (activeClipboardClearTimer !== null) {
    clearTimeout(activeClipboardClearTimer);
    activeClipboardClearTimer = null;
  }
}

export interface ClipboardCopyResult {
  copied: boolean;
  text: string;
}

/**
 * Copy a secret resolved asynchronously (e.g., after Vouchflow Face ID) using
 * ClipboardItem promise registration to preserve transient user activation in
 * Safari/Firefox where supported.
 *
 * - Memoizes `resolveSecret()` so an early `ClipboardItem` rejection awaits the
 *   EXACT same promise instead of invoking a second ceremony.
 * - Schedules a module-scoped 30s best-effort clipboard clear ONLY after a
 *   successful write, so navigation away or a failed retry never leaves an
 *   earlier copied secret behind.
 * - If the browser rejects the async clipboard write (activation expired),
 *   resolves with `{ copied: false, text }` so the caller can show an inline
 *   fallback `Copy now` button inside a fresh user gesture.
 */
export async function copySecretWithAutoClear(
  resolveSecret: () => Promise<string>,
  options?: {
    clearDelayMs?: number;
    clipboard?: Pick<Clipboard, "writeText"> & Partial<Pick<Clipboard, "write" | "readText">>;
    clipboardItemCtor?: typeof ClipboardItem | undefined;
  },
): Promise<ClipboardCopyResult> {
  const clearDelayMs = options?.clearDelayMs ?? CLIPBOARD_CLEAR_MS;
  const clipboard =
    options?.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
  const ClipboardItemCtor =
    options !== undefined && "clipboardItemCtor" in options
      ? options.clipboardItemCtor
      : typeof ClipboardItem !== "undefined"
        ? ClipboardItem
        : undefined;

  // Single memoized secret resolution promise — never call resolveSecret twice.
  let secretPromise: Promise<string> | null = null;
  let secretRejected = false;
  const getSecret = (): Promise<string> => {
    if (secretPromise === null) {
      secretPromise = resolveSecret().catch((err) => {
        secretRejected = true;
        throw err;
      });
    }
    return secretPromise;
  };

  let copied = false;
  let finalText = "";

  if (clipboard !== undefined) {
    try {
      if (ClipboardItemCtor !== undefined && typeof clipboard.write === "function") {
        const blobPromise = getSecret().then((t) => new Blob([t], { type: "text/plain" }));
        await clipboard.write([new ClipboardItemCtor({ "text/plain": blobPromise })]);
        finalText = await getSecret();
        copied = true;
      } else {
        finalText = await getSecret();
        await clipboard.writeText(finalText);
        copied = true;
      }
    } catch {
      // Await the SAME secret promise: if it rejected (passkey cancelled /
      // unenrolled / network error), rethrow that error so the caller surfaces
      // the auth failure rather than a clipboard fallback.
      if (secretRejected) {
        await getSecret();
      }
      finalText = await getSecret();
      copied = false;
    }
  } else {
    finalText = await getSecret();
  }

  if (copied && clipboard !== undefined && finalText.length > 0) {
    scheduleGlobalClipboardClear(clipboard, finalText, clearDelayMs);
  }

  return {
    copied,
    text: finalText,
  };
}
