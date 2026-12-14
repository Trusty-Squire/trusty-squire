import { ApiError, apiPost } from "./api";
import { errorText } from "./error-text";
import { getVouchflow } from "./vouchflow";

const SUPPORT_ERROR =
  "This device can't set up payments — a platform passkey with PRF is required.";

type ErrorWithCode = Error & { code?: string; reason?: string };

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as ErrorWithCode).code : undefined;
}

function errorReason(error: unknown): string | undefined {
  return error instanceof Error ? (error as ErrorWithCode).reason : undefined;
}

export function isPaymentPasskeyUnavailable(error: unknown): boolean {
  const code = errorCode(error);
  if (
    code === "platform_authenticator_unavailable" ||
    code === "prf_unsupported" ||
    code === "credential_not_found"
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    message.includes("prf result") ||
    message.includes("no passkey") ||
    message.includes("not configured")
  );
}

export async function getPairingState(): Promise<{ enrolled: boolean; deviceId: string | null }> {
  try {
    const { enrolled, deviceId } = await getVouchflow().getEnrollmentState();
    return { enrolled, deviceId };
  } catch (error) {
    if (error instanceof Error && error.message.toLowerCase().includes("not configured")) {
      return { enrolled: false, deviceId: null };
    }
    throw error;
  }
}

/**
 * Claim this browser's enrolled device for the signed-in account. Enrollment
 * goes browser → Vouchflow and never touches our API, so without this call the
 * sessionless approval ceremonies see an assertion from a signer they cannot
 * attribute and refuse it. `deviceId` is the same value the SDK sends as the
 * assertion's `device_token`. Idempotent; safe to call on every signed-in visit.
 *
 * Resolves `true` only when a claim actually landed — which also means this
 * browser holds a live session. A later `mandate_signer_not_authorized` on a
 * browser that DID claim is therefore a wrong-account session, not a missing
 * one, and signing in again cannot fix it.
 */
export async function registerEnrolledDevice(options?: { auto?: boolean }): Promise<boolean> {
  const { enrolled, deviceId } = await getPairingState();
  if (!enrolled || deviceId === null) return false;
  await apiPost(
    "/v1/vouchflow/devices",
    options?.auto === true ? { device_token: deviceId, auto: true } : { device_token: deviceId },
  );
  return true;
}

/**
 * The server refused an automatic mount-time claim because this account
 * already has other enrolled device(s) and this browser is not among them
 * (for example, it was explicitly removed from Settings). Explicit re-enrollment
 * is required before this browser can approve requests again.
 */
export function isDeviceEnrollmentRequired(caught: unknown): boolean {
  return (
    caught instanceof ApiError &&
    caught.status === 409 &&
    caught.message === "device_enrollment_required"
  );
}

export const DEVICE_ENROLLMENT_REQUIRED_MESSAGE =
  "This device isn't enrolled for your account. Enroll this device to approve.";

export const DEVICE_CLAIM_FAILED_MESSAGE =
  "Couldn't verify this device's passkey for your account. Try setting up your passkey again.";

export const BIOMETRIC_CANCELLED_MESSAGE = "Passkey verification was cancelled. Try again.";

export const PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE =
  "Passkey check was cancelled or no passkey was found on this device. Try again, or sign in to set up a passkey.";

/**
 * The passkey that signed was never claimed by the account whose approval it
 * answers. Recoverable: a signed-in visit claims this browser's device, so the
 * ceremony pages answer it by sending the human through login and back.
 */
export function isUnlinkedSigningDevice(caught: unknown): boolean {
  return caught instanceof ApiError && caught.message === "mandate_signer_not_authorized";
}

/**
 * This browser holds a session and its device IS claimed, yet the approval was
 * still refused — so the session belongs to some other account than the one
 * that owns this approval, and another trip through login changes nothing.
 */
export const WRONG_ACCOUNT_DEVICE_MESSAGE =
  "This request belongs to another Trusty Squire account.";

// The assertion named no signing device at all, so there is nothing for a
// signed-in visit to claim — unlike an unlinked device, signing in cannot help.
const UNVERIFIABLE_DEVICE_MESSAGE =
  "We couldn't verify which device signed this approval, so it was not accepted. " +
  "Nothing was released or changed. Please contact support.";

/** One wording of an approval refusal the human cannot act on, shared by both ceremonies. */
export function approvalErrorMessage(caught: unknown, fallback: string): string {
  if (caught instanceof ApiError && caught.message === "missing_device_token") {
    return UNVERIFIABLE_DEVICE_MESSAGE;
  }
  return errorText(caught, fallback);
}

export function isPasskeyRecoveryRequired(error: unknown): boolean {
  return errorCode(error) === "passkey_recovery_required";
}

/**
 * Cold-cache Vouchflow recovery maps both a dismissed biometric prompt and an
 * absent passkey to `passkey_recovery_required` with `not_found_or_cancelled`,
 * because WebAuthn intentionally hides credential existence behind
 * `NotAllowedError`.
 */
export function isAmbiguousPasskeyRecovery(error: unknown): boolean {
  return isPasskeyRecoveryRequired(error) && errorReason(error) === "not_found_or_cancelled";
}

export function isBiometricCancelled(error: unknown): boolean {
  return (
    errorCode(error) === "biometric_cancelled" ||
    (error instanceof Error && error.name === "NotAllowedError")
  );
}

export async function pairDevice(options: { forceNew?: boolean } = {}): Promise<void> {
  const client = getVouchflow();
  if (!options.forceNew && (await getPairingState()).enrolled) return;

  try {
    const support = await client.checkSupport();
    if (!support.platformAuthenticator) {
      throw new Error(SUPPORT_ERROR);
    }

    const prfSupport = support as typeof support & {
      prf?: boolean;
      prfSupported?: boolean;
    };
    const sdkPrf = prfSupport.prf ?? prfSupport.prfSupported;
    if (sdkPrf === false) {
      throw new Error(SUPPORT_ERROR);
    }
    if (sdkPrf === undefined) {
      const capabilities = await Promise.resolve()
        .then(() => window.PublicKeyCredential?.getClientCapabilities?.())
        .catch((): PublicKeyCredentialClientCapabilities => ({}));
      // Only reject when the browser explicitly reports PRF unsupported;
      // Android Chrome builds without getClientCapabilities() or omitting
      // extension:prf can still recover or enroll a platform passkey.
      if (capabilities?.["extension:prf"] === false) {
        throw new Error(SUPPORT_ERROR);
      }
    }

    // 0.3.2 recovers the existing passkey before creating. Only the explicit,
    // confirmed forceNew path may replace it.
    await client.enroll(options.forceNew ? { forceNew: true } : undefined);
  } catch (error) {
    if (isBiometricCancelled(error)) {
      throw new Error("Passkey setup was cancelled. Please try again.");
    }
    switch (errorCode(error)) {
      case "platform_authenticator_unavailable":
      case "prf_unsupported":
        throw new Error(SUPPORT_ERROR);
      default:
        throw error;
    }
  }
}
