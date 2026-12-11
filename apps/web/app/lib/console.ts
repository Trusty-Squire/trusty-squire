import { apiGet, apiPost } from "./api";
import { approvalErrorMessage, getPairingState, registerEnrolledDevice } from "./pairing";
import { getVouchflow } from "./vouchflow";

export const REVEAL_TIMEOUT_SECONDS = 30;
export const CLIPBOARD_CLEAR_MS = 30_000;

export class PasskeyNotEnrolledError extends Error {
  constructor() {
    super(
      "This browser doesn't have a claimed passkey yet. Enroll this browser in Connections & Settings to show or copy credentials.",
    );
    this.name = "PasskeyNotEnrolledError";
  }
}

export class PasskeyCancelledError extends Error {
  constructor() {
    super("Biometric verification was cancelled — secret remains hidden.");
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
 * Dynamic browser/OS label from navigator.userAgent so desktop browsers are
 * never misidentified as mobile OSes. Falls back cleanly to "This browser".
 */
export function detectBrowserLabel(userAgent?: string): string {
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

  if (browser === null && os === null) return "This browser";
  return `${browser ?? "Browser"} · ${os ?? "This device"} (This browser)`;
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

export interface FetchApprovalRevealDeps {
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

/**
 * Live Vouchflow passkey-gated credential reveal via /v1/vault/fetch-approvals:
 *   1. Ensure this browser has an enrolled & claimed passkey
 *   2. POST /v1/vault/fetch-approvals { reference }
 *   3. GET  /v1/vault/fetch-approvals/:id/ceremony
 *   4. Vouchflow WebAuthn passkey assertion (live Face ID / Touch ID)
 *   5. POST /v1/vault/fetch-approvals/:id/approve { jws }
 *   6. GET  /v1/vault/fetch-approvals/:id (single-use decrypt + audit log)
 */
export async function revealCredentialWithVouchflow(
  reference: string,
  reason: string,
  deps?: Partial<FetchApprovalRevealDeps>,
): Promise<Record<string, string>> {
  const d: FetchApprovalRevealDeps = {
    getPairingState: deps?.getPairingState ?? getPairingState,
    registerEnrolledDevice: deps?.registerEnrolledDevice ?? registerEnrolledDevice,
    signPayload: deps?.signPayload ?? ((args) => getVouchflow().signPayload(args)),
    apiGet: deps?.apiGet ?? apiGet,
    apiPost: deps?.apiPost ?? apiPost,
  };

  const pairing = await d.getPairingState();
  if (!pairing.enrolled) {
    throw new PasskeyNotEnrolledError();
  }

  const claimed = await d.registerEnrolledDevice();
  if (!claimed) {
    throw new PasskeyNotEnrolledError();
  }

  const created = await d.apiPost<{ approval_id: string }>("/v1/vault/fetch-approvals", {
    reference,
    reason,
  });

  const ceremony = await d.apiGet<{ payload: unknown; payload_sha256: string }>(
    `/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}/ceremony`,
  );

  let signed: { assertion: string };
  try {
    signed = await d.signPayload({
      context: "vault_credential_fetch",
      payload: ceremony.payload,
      minConfidence: "low",
    });
  } catch (err) {
    if (isBiometricCancelled(err)) {
      throw new PasskeyCancelledError();
    }
    throw new Error(approvalErrorMessage(err, "Biometric verification failed."));
  }

  await d.apiPost(
    `/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}/approve`,
    { jws: signed.assertion },
  );

  const consumed = await d.apiGet<{ status: string; fields?: Record<string, string> }>(
    `/v1/vault/fetch-approvals/${encodeURIComponent(created.approval_id)}`,
  );

  if (consumed.fields === undefined) {
    throw new Error("Credential reveal did not return secret fields.");
  }

  return consumed.fields;
}

export interface ClipboardClearHandle {
  copied: boolean;
  text: string;
  cancelClear: () => void;
}

/**
 * Copy a secret resolved asynchronously (e.g., after Vouchflow Face ID) using
 * ClipboardItem promise registration to preserve transient user activation in
 * Safari/Firefox where supported. Schedules a 30s best-effort clipboard clear
 * that wipes the clipboard only if it still holds the copied value.
 *
 * If the browser rejects the async clipboard write (activation expired),
 * resolves with `{ copied: false, text }` so the caller can show an inline
 * fallback Copy button inside a fresh user gesture.
 */
export async function copySecretWithAutoClear(
  resolveSecret: () => Promise<string>,
  options?: {
    clearDelayMs?: number;
    clipboard?: Pick<Clipboard, "writeText"> & Partial<Pick<Clipboard, "write" | "readText">>;
    clipboardItemCtor?: typeof ClipboardItem | undefined;
  },
): Promise<ClipboardClearHandle> {
  const clearDelayMs = options?.clearDelayMs ?? CLIPBOARD_CLEAR_MS;
  const clipboard =
    options?.clipboard ?? (typeof navigator !== "undefined" ? navigator.clipboard : undefined);
  const ClipboardItemCtor =
    options !== undefined && "clipboardItemCtor" in options
      ? options.clipboardItemCtor
      : typeof ClipboardItem !== "undefined"
        ? ClipboardItem
        : undefined;

  let resolvedText: string | null = null;
  let resolveErr: unknown = null;

  const getText = async (): Promise<string> => {
    try {
      const value = await resolveSecret();
      resolvedText = value;
      return value;
    } catch (err) {
      resolveErr = err;
      throw err;
    }
  };

  let copied = false;
  if (clipboard !== undefined) {
    try {
      if (ClipboardItemCtor !== undefined && typeof clipboard.write === "function") {
        const blobPromise = getText().then((t) => new Blob([t], { type: "text/plain" }));
        await clipboard.write([new ClipboardItemCtor({ "text/plain": blobPromise })]);
        copied = true;
      } else {
        const text = await getText();
        await clipboard.writeText(text);
        copied = true;
      }
    } catch (err) {
      // If secret resolution itself failed (e.g., passkey cancelled / unenrolled),
      // rethrow so callers surface the auth error instead of a clipboard fallback.
      if (resolveErr !== null) {
        throw resolveErr;
      }
      // Otherwise clipboard write failed (e.g., Safari transient user-activation
      // expiry). Make sure we have the resolved text if it wasn't awaited yet.
      if (resolvedText === null) {
        resolvedText = await resolveSecret();
      }
      void err;
      copied = false;
    }
  } else {
    resolvedText = await resolveSecret();
  }

  const finalText = resolvedText ?? "";
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (copied && clipboard !== undefined && finalText.length > 0) {
    timer = setTimeout(() => {
      timer = null;
      void (async () => {
        try {
          if (typeof clipboard.readText === "function") {
            const current = await clipboard.readText();
            if (current === finalText) {
              await clipboard.writeText("");
            }
          }
        } catch {
          // Best-effort clear; browsers may restrict readText without focus.
        }
      })();
    }, clearDelayMs);
  }

  return {
    copied,
    text: finalText,
    cancelClear: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
