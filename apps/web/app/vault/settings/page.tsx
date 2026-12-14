"use client";

import { isThirdPartyVaultsEnabled } from "../../lib/feature-flags";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "../../components/AppShell";
import {
  BitwardenIcon,
  GitHubIcon,
  GoogleIcon,
  OnePasswordIcon,
  PasskeyLockIcon,
  TelegramIcon,
} from "../../components/ConsoleIcons";
import { Modal } from "../../components/Modal";
import { PasskeySetup } from "../../components/PasskeySetup";
import { SquireMark } from "../../components/SquireMark";
import { ApiError, apiDelete, apiGet, apiPost, apiPut, timeAgo } from "../../lib/api";
import { detectBrowserLabel } from "../../lib/console";
import { errorText } from "../../lib/error-text";
import {
  getPairingState,
  isPasskeyRecoveryRequired,
  pairDevice,
  registerEnrolledDevice,
} from "../../lib/pairing";
import { useQueryParam } from "../../lib/use-query-param";
import styles from "../console.module.css";

const noopSubscribe = (): (() => void) => () => {};

interface WhoamiState {
  signed_in: boolean;
  email: string | null;
  display_name: string | null;
  identities: string[];
}

interface VouchflowDeviceItem {
  id: string;
  token_suffix: string;
  first_seen_at: string;
  last_seen_at: string;
}

interface BrowserProxyState {
  configured: boolean;
  display_server: string | null;
  has_credentials: boolean;
}

interface AccountPreferencesState {
  registry_enabled: boolean;
  consent_operator_inbox_otp: boolean;
  revision: number;
}

type PreferenceKey = "registry_enabled" | "consent_operator_inbox_otp";

function extractConflictPreferences(data: unknown): AccountPreferencesState | null {
  if (data === null || typeof data !== "object") return null;
  const prefs = (data as { preferences?: unknown }).preferences;
  if (prefs === null || typeof prefs !== "object") return null;
  const record = prefs as Record<string, unknown>;
  if (
    typeof record.registry_enabled === "boolean" &&
    typeof record.consent_operator_inbox_otp === "boolean" &&
    typeof record.revision === "number"
  ) {
    return {
      registry_enabled: record.registry_enabled,
      consent_operator_inbox_otp: record.consent_operator_inbox_otp,
      revision: record.revision,
    };
  }
  return null;
}

async function sha256Hex(value: string): Promise<string | null> {
  if (typeof globalThis.crypto?.subtle?.digest !== "function") return null;
  try {
    const bytes = new TextEncoder().encode(value);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

type PmKey = "onepassword" | "bitwarden";

const DEVICE_LOAD_ERROR = "Couldn't load enrolled devices.";
const LAST_DEVICE_HINT = "Enroll another device before removing your last enrolled device.";
const TG_POLL_INTERVAL_MS = 3000;
const TG_POLL_TIMEOUT_MS = 30000;

export default function SettingsPage() {
  const router = useRouter();
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Telegram
  const [tgConnected, setTgConnected] = useState<boolean | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgDisconnecting, setTgDisconnecting] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const tgPollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Local passkey state and account-wide enrolled devices
  const browserLabel = useSyncExternalStore(noopSubscribe, detectBrowserLabel, () => null);
  const [localDevice, setLocalDevice] = useState<{ enrolled: boolean; hash: string | null } | null>(
    null,
  );
  const [devices, setDevices] = useState<VouchflowDeviceItem[] | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [removingDeviceId, setRemovingDeviceId] = useState<string | null>(null);
  const [passkeyBusy, setPasskeyBusy] = useState(false);
  const [passkeyError, setPasskeyError] = useState<string | null>(null);
  const [showPasskeyRecovery, setShowPasskeyRecovery] = useState(false);

  // External password manager setup drawers (seed from ?pm=... without setState in effect)
  const initialPm = useQueryParam("pm");
  const [drawerOverrides, setDrawerOverrides] = useState<Partial<Record<PmKey, boolean>>>({});
  const openDrawers: Record<PmKey, boolean> = {
    onepassword: drawerOverrides.onepassword ?? initialPm === "onepassword",
    bitwarden: drawerOverrides.bitwarden ?? initialPm === "bitwarden",
  };

  // Browser proxy
  const [proxyState, setProxyState] = useState<BrowserProxyState | null>(null);
  const [proxyInput, setProxyInput] = useState("");
  const [proxySaving, setProxySaving] = useState(false);
  const [proxyClearing, setProxyClearing] = useState(false);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const proxyCommittedVersionRef = useRef(0);
  const proxyMutationAttemptRef = useRef(0);

  // Playbooks & Verification preferences
  const [prefsState, setPrefsState] = useState<AccountPreferencesState | null>(null);
  const [prefsSavingKey, setPrefsSavingKey] = useState<PreferenceKey | null>(null);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const prefsCommittedVersionRef = useRef(0);
  const prefsMutationAttemptRef = useRef(0);

  // Account & OAuth identities
  const [whoami, setWhoami] = useState<WhoamiState | null>(null);

  // Delete account modal
  const [deleteOpen, setDeleteOpen] = useState(false);

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    setToast(message);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, 4400);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    setToast(null);
  }, []);

  useEffect(() => {
    if (isThirdPartyVaultsEnabled() && (initialPm === "onepassword" || initialPm === "bitwarden")) {
      const target = document.getElementById(`pm-${initialPm}`);
      if (target !== null && typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    return () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
      clearTimeout(tgPollRef.current);
    };
  }, [initialPm]);

  const checkTelegramStatus = useCallback(async (): Promise<boolean> => {
    const res = await apiGet<{ connected: boolean }>("/v1/telegram/status");
    setTgConnected(res.connected);
    return res.connected;
  }, []);

  const loadDevices = useCallback(async (): Promise<void> => {
    const res = await apiGet<VouchflowDeviceItem[]>("/v1/vouchflow/devices");
    setDevices(res);
    setDevicesError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await checkTelegramStatus();
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setTgError(err instanceof Error ? err.message : "Failed to load Telegram status.");
      }
    })();

    void (async () => {
      try {
        const res = await apiGet<VouchflowDeviceItem[]>("/v1/vouchflow/devices");
        if (!cancelled) {
          setDevices(res);
          setDevicesError(null);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setDevicesError(errorText(err, DEVICE_LOAD_ERROR));
      }
    })();

    const loadCommittedVersion = proxyCommittedVersionRef.current;
    const loadMutationAttempt = proxyMutationAttemptRef.current;
    void apiGet<BrowserProxyState>("/v1/account/proxy")
      .then((res) => {
        if (cancelled || proxyCommittedVersionRef.current !== loadCommittedVersion) return;
        setProxyState(res);
        // Preserve any validation/save error produced by a failed mutation while load was in flight.
        if (proxyMutationAttemptRef.current === loadMutationAttempt) {
          setProxyError(null);
        }
      })
      .catch((err: unknown) => {
        if (
          cancelled ||
          proxyCommittedVersionRef.current !== loadCommittedVersion ||
          proxyMutationAttemptRef.current !== loadMutationAttempt
        ) {
          return;
        }
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setProxyState(null);
        setProxyError(errorText(err, "Failed to load browser proxy setting."));
      });

    const loadPrefsCommittedVersion = prefsCommittedVersionRef.current;
    const loadPrefsMutationAttempt = prefsMutationAttemptRef.current;
    void apiGet<{ preferences: AccountPreferencesState }>("/v1/mcp/install/preferences")
      .then((res) => {
        if (cancelled || prefsCommittedVersionRef.current !== loadPrefsCommittedVersion) return;
        setPrefsState(res.preferences);
        if (prefsMutationAttemptRef.current === loadPrefsMutationAttempt) {
          setPrefsError(null);
        }
      })
      .catch((err: unknown) => {
        if (
          cancelled ||
          prefsCommittedVersionRef.current !== loadPrefsCommittedVersion ||
          prefsMutationAttemptRef.current !== loadPrefsMutationAttempt
        ) {
          return;
        }
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setPrefsState(null);
        setPrefsError(errorText(err, "Failed to load playbook and verification settings."));
      });

    void apiGet<WhoamiState>("/v1/auth/whoami")
      .then((res) => {
        if (!cancelled) setWhoami(res);
      })
      .catch(() => {
        /* best-effort identity read */
      });

    void getPairingState()
      .then(async (state) => {
        if (cancelled) return;
        const hash = state.deviceId !== null ? await sha256Hex(state.deviceId) : null;
        if (!cancelled) setLocalDevice({ enrolled: state.enrolled, hash });
      })
      .catch(() => {
        if (!cancelled) {
          setLocalDevice({ enrolled: false, hash: null });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [checkTelegramStatus, router]);

  const disconnectTelegram = useCallback(async () => {
    setTgDisconnecting(true);
    setTgError(null);
    try {
      await apiDelete("/v1/telegram/link");
      clearTimeout(tgPollRef.current);
      setTgConnected(false);
      showToast("Telegram disconnected.");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/login?next=/vault/settings");
        return;
      }
      setTgError(err instanceof Error ? err.message : "Couldn't disconnect Telegram.");
    } finally {
      setTgDisconnecting(false);
    }
  }, [router, showToast]);

  const linkTelegram = useCallback(async () => {
    setTgBusy(true);
    setTgError(null);
    try {
      const res = await apiPost<{ url: string }>("/v1/telegram/link");
      window.open(res.url, "_blank", "noopener,noreferrer");
      showToast("Opened one-time @trusty_squire_bot link in Telegram.");

      const startedAt = Date.now();
      const poll = async (): Promise<void> => {
        try {
          const connected = await checkTelegramStatus();
          if (connected || Date.now() - startedAt >= TG_POLL_TIMEOUT_MS) return;
          tgPollRef.current = setTimeout(() => void poll(), TG_POLL_INTERVAL_MS);
        } catch {
          /* stop polling on transient failure */
        }
      };
      tgPollRef.current = setTimeout(() => void poll(), TG_POLL_INTERVAL_MS);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/login?next=/vault/settings");
        return;
      }
      setTgError(err instanceof Error ? err.message : "Couldn't create Telegram link.");
    } finally {
      setTgBusy(false);
    }
  }, [checkTelegramStatus, router, showToast]);

  const enrollThisDevice = useCallback(
    async (forceNew = false) => {
      setPasskeyBusy(true);
      setPasskeyError(null);
      try {
        await pairDevice({ forceNew });
        const claimed = await registerEnrolledDevice();
        if (!claimed) {
          throw new Error("Couldn't enroll this device on your account.");
        }
        setShowPasskeyRecovery(false);
        const state = await getPairingState().catch(() => ({ enrolled: true, deviceId: null }));
        const hash = state.deviceId !== null ? await sha256Hex(state.deviceId) : null;
        setLocalDevice({ enrolled: state.enrolled, hash });
        await loadDevices().catch((err: unknown) => {
          setDevices(null);
          setDevicesError(errorText(err, DEVICE_LOAD_ERROR));
        });
        showToast("Device enrolled.");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        if (isPasskeyRecoveryRequired(err)) {
          setShowPasskeyRecovery(true);
          setPasskeyError("We couldn't recover your existing passkey. Choose how to continue.");
        } else {
          setPasskeyError(errorText(err, "Couldn't enroll this device."));
        }
      } finally {
        setPasskeyBusy(false);
      }
    },
    [loadDevices, router, showToast],
  );

  const removeDevice = useCallback(
    async (deviceId: string) => {
      setRemovingDeviceId(deviceId);
      setDevicesError(null);
      try {
        await apiDelete(`/v1/vouchflow/devices/${encodeURIComponent(deviceId)}`);
        setDevices((prev) => (prev === null ? prev : prev.filter((d) => d.id !== deviceId)));
        showToast("Device removed.");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          await loadDevices().catch(() => {});
          setDevicesError(LAST_DEVICE_HINT);
          return;
        }
        setDevicesError(errorText(err, "Failed to remove passkey device."));
      } finally {
        setRemovingDeviceId(null);
      }
    },
    [loadDevices, router, showToast],
  );

  const saveProxy = useCallback(async () => {
    const trimmed = proxyInput.trim();
    if (trimmed.length === 0) return;
    const opAttempt = ++proxyMutationAttemptRef.current;
    setProxySaving(true);
    setProxyError(null);
    try {
      const updated = await apiPut<BrowserProxyState>("/v1/account/proxy", {
        proxy_url: trimmed,
      });
      if (proxyMutationAttemptRef.current !== opAttempt) return;
      proxyCommittedVersionRef.current += 1;
      setProxyState(updated);
      setProxyInput("");
      showToast("Browser proxy saved.");
    } catch (err) {
      if (proxyMutationAttemptRef.current !== opAttempt) return;
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/login?next=/vault/settings");
        return;
      }
      setProxyError(errorText(err, "Couldn't save browser proxy."));
    } finally {
      if (proxyMutationAttemptRef.current === opAttempt) {
        setProxySaving(false);
      }
    }
  }, [proxyInput, router, showToast]);

  const clearProxy = useCallback(async () => {
    const opAttempt = ++proxyMutationAttemptRef.current;
    setProxyClearing(true);
    setProxyError(null);
    try {
      await apiDelete("/v1/account/proxy");
      if (proxyMutationAttemptRef.current !== opAttempt) return;
      proxyCommittedVersionRef.current += 1;
      setProxyState({ configured: false, display_server: null, has_credentials: false });
      setProxyInput("");
      showToast("Browser proxy cleared.");
    } catch (err) {
      if (proxyMutationAttemptRef.current !== opAttempt) return;
      if (err instanceof ApiError && err.status === 401) {
        router.replace("/login?next=/vault/settings");
        return;
      }
      setProxyError(errorText(err, "Couldn't clear browser proxy."));
    } finally {
      if (proxyMutationAttemptRef.current === opAttempt) {
        setProxyClearing(false);
      }
    }
  }, [router, showToast]);

  const togglePreference = useCallback(
    async (key: PreferenceKey) => {
      if (prefsState === null || prefsSavingKey !== null) return;
      const nextValue = !prefsState[key];
      const opAttempt = ++prefsMutationAttemptRef.current;
      setPrefsSavingKey(key);
      setPrefsError(null);

      const toastMessage =
        key === "registry_enabled"
          ? nextValue
            ? "Playbook publishing enabled."
            : "Playbook publishing turned off."
          : nextValue
            ? "Gmail OTP & verification links enabled."
            : "Gmail OTP & verification links turned off.";

      const submitWithRevision = async (expectedRevision: number) =>
        apiPut<{ ok: boolean; revision: number; preferences: AccountPreferencesState }>(
          "/v1/mcp/install/preferences",
          {
            expected_revision: expectedRevision,
            [key]: nextValue,
          },
        );

      try {
        let updated: { ok: boolean; revision: number; preferences: AccountPreferencesState };
        try {
          updated = await submitWithRevision(prefsState.revision);
        } catch (err) {
          if (prefsMutationAttemptRef.current !== opAttempt) return;
          if (err instanceof ApiError && err.status === 409) {
            const fresh = extractConflictPreferences(err.data);
            if (fresh === null) {
              setPrefsError("Settings changed in another tab or device. Refresh and try again.");
              return;
            }
            prefsCommittedVersionRef.current += 1;
            setPrefsState(fresh);
            try {
              updated = await submitWithRevision(fresh.revision);
            } catch (retryErr) {
              if (prefsMutationAttemptRef.current !== opAttempt) return;
              if (retryErr instanceof ApiError && retryErr.status === 401) {
                router.replace("/login?next=/vault/settings");
                return;
              }
              if (retryErr instanceof ApiError && retryErr.status === 409) {
                const latest = extractConflictPreferences(retryErr.data);
                if (latest !== null) {
                  prefsCommittedVersionRef.current += 1;
                  setPrefsState(latest);
                }
                setPrefsError("Settings changed in another tab or device. Please try again.");
                return;
              }
              setPrefsError(errorText(retryErr, "Couldn't save setting."));
              return;
            }
          } else {
            throw err;
          }
        }
        if (prefsMutationAttemptRef.current !== opAttempt) return;
        prefsCommittedVersionRef.current += 1;
        setPrefsState(updated.preferences);
        showToast(toastMessage);
      } catch (err) {
        if (prefsMutationAttemptRef.current !== opAttempt) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setPrefsError(errorText(err, "Couldn't save setting."));
      } finally {
        if (prefsMutationAttemptRef.current === opAttempt) {
          setPrefsSavingKey(null);
        }
      }
    },
    [prefsSavingKey, prefsState, router, showToast],
  );

  const toggleDrawer = useCallback(
    (key: PmKey) => {
      setDrawerOverrides((prev) => {
        const current = prev[key] ?? initialPm === key;
        return { ...prev, [key]: !current };
      });
    },
    [initialPm],
  );

  const identities = whoami?.identities ?? [];
  const googleLinked = identities.includes("google");
  const githubLinked = identities.includes("github");
  const localDeviceHash = localDevice?.enrolled === true ? localDevice.hash : null;
  const isCurrentDeviceEnrolled =
    localDeviceHash !== null && devices !== null && devices.some((d) => d.id === localDeviceHash);
  const canEnroll =
    devices !== null &&
    (localDevice?.enrolled === false || localDeviceHash !== null) &&
    !isCurrentDeviceEnrolled;

  return (
    <AppShell>
      {toast !== null && (
        <div className={styles.toast} role="status" aria-live="polite">
          <span>{toast}</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnSm}`}
            onClick={dismissToast}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className={styles.pageHead}>
        <div>
          <h1 className={styles.pageTitle}>Settings</h1>
          <p className={styles.pageSub}>
            Alerts, biometric approval, {isThirdPartyVaultsEnabled() && "external password manager routing, "}and account identities.
          </p>
        </div>
      </div>

      {/* 1. Alerts & Biometric Approval */}
      <section className={styles.block} aria-labelledby="alerts-heading">
        <div className={styles.blockHead}>
          <h2 className={styles.blockTitle} id="alerts-heading">
            Alerts &amp; Biometric Approval
          </h2>
          <span className={styles.blockNote}>
            Where Trusty Squire notifies you and verifies Face ID
          </span>
        </div>

        <div className={styles.list}>
          <div className={styles.rowStack}>
            <div className={styles.rowTop}>
              <div className={styles.rowMain}>
                <span className={styles.ico}>
                  <TelegramIcon size={22} />
                </span>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <span>Telegram</span>
                    {tgConnected === true && (
                      <span className={`${styles.tag} ${styles.tagPay}`}>Connected</span>
                    )}
                    {tgConnected === false && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Not connected</span>
                    )}
                  </div>
                  <div className={styles.rowSub}>
                    Pushes payment approval links and vault activity alerts via @trusty_squire_bot.
                  </div>
                </div>
              </div>
              <div className={styles.rowEnd}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() => void linkTelegram()}
                  disabled={tgBusy || tgDisconnecting}
                >
                  {tgBusy
                    ? "Opening…"
                    : tgConnected === true
                      ? "Re-link Telegram"
                      : "Connect Telegram"}
                </button>
                {tgConnected === true && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnDanger} ${styles.btnSm}`}
                    onClick={() => void disconnectTelegram()}
                    disabled={tgBusy || tgDisconnecting}
                  >
                    {tgDisconnecting ? "Disconnecting…" : "Disconnect"}
                  </button>
                )}
              </div>
            </div>
            {tgError !== null && <div className={styles.inlineAlert}>{tgError}</div>}
          </div>

          <section className={styles.rowStack} id="biometric-approval" aria-labelledby="biometric-heading">
            <div className={styles.rowTop}>
              <div className={styles.rowMain}>
                <span className={styles.icoSvg}>
                  <PasskeyLockIcon size={20} />
                </span>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <h3 id="biometric-heading">Vouchflow Biometric Approval</h3>
                    {isCurrentDeviceEnrolled && (
                      <span className={`${styles.tag} ${styles.tagPay}`}>Enrolled</span>
                    )}
                    {canEnroll && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Not enrolled</span>
                    )}
                  </div>
                  <div className={styles.rowSub}>
                    Uses a hardware-backed passkey to approve spending, credential reveals, edits,
                    and deletions.
                  </div>
                </div>
              </div>
              {canEnroll && !showPasskeyRecovery && (
                <div className={styles.rowEnd}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    onClick={() => void enrollThisDevice()}
                    disabled={passkeyBusy || removingDeviceId !== null}
                  >
                    {passkeyBusy ? "Enrolling…" : "Enroll this device"}
                  </button>
                </div>
              )}
            </div>
            {passkeyError !== null && <div className={styles.inlineAlert}>{passkeyError}</div>}
            {showPasskeyRecovery && (
              <div className={styles.inlineBox}>
                <PasskeySetup
                  onSetup={enrollThisDevice}
                  busy={passkeyBusy}
                  label="Recover or create passkey"
                />
              </div>
            )}

            <div className={styles.devicePanel}>
              <div>
                <h4 className={styles.devicePanelTitle} id="enrolled-devices-heading">
                  Enrolled devices{devices !== null ? ` (${devices.length})` : ""}
                </h4>
                <p className={styles.devicePanelHint}>
                  Sign in on another phone or laptop and enroll it here with your synced passkey.
                </p>
              </div>

              {devicesError !== null && (
                <div className={styles.inlineAlert} role="alert">
                  {devicesError}
                </div>
              )}

              {devices === null && devicesError === null && (
                <p className={styles.devicePanelHint}>Loading enrolled devices…</p>
              )}

              {devices !== null && devices.length === 0 && (
                <p className={styles.devicePanelHint}>No devices enrolled yet.</p>
              )}

              {devices !== null && devices.length > 0 && (
                <ul className={styles.deviceList} aria-labelledby="enrolled-devices-heading">
                  {devices.map((device) => {
                    const isThisDevice = device.id === localDeviceHash;
                    const isLastDevice = devices.length <= 1;
                    const isRemoving = removingDeviceId === device.id;
                    return (
                      <li className={styles.deviceRow} key={device.id}>
                        <div className={styles.deviceMeta}>
                          <div className={styles.deviceName}>
                            <span>{(isThisDevice && browserLabel) || "Passkey device"}</span>
                            <span className={styles.codeInline}>···{device.token_suffix}</span>
                            {isThisDevice && (
                              <span className={`${styles.tag} ${styles.tagAuth}`}>
                                This device
                              </span>
                            )}
                          </div>
                          <div className={styles.deviceDates}>
                            Added {timeAgo(device.first_seen_at)} · Last active{" "}
                            {timeAgo(device.last_seen_at)}
                          </div>
                        </div>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnDanger} ${styles.btnSm}`}
                          disabled={isLastDevice || removingDeviceId !== null || passkeyBusy}
                          title={isLastDevice ? LAST_DEVICE_HINT : undefined}
                          aria-label={`Remove device ending in ${device.token_suffix}`}
                          onClick={() => void removeDevice(device.id)}
                        >
                          {isRemoving ? "Removing…" : "Remove"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {devices?.length === 1 && devicesError !== LAST_DEVICE_HINT && (
                <p className={styles.devicePanelHint}>{LAST_DEVICE_HINT}</p>
              )}
            </div>
          </section>
        </div>
      </section>

      {/* 2. External Password Managers */}
      {isThirdPartyVaultsEnabled() && (
        <section className={styles.block} id="pm-section" aria-labelledby="pm-heading">
          <div className={styles.blockHead}>
            <h2 className={styles.blockTitle} id="pm-heading">
              External Password Managers
            </h2>
            <span className={styles.blockNote}>
              Configured locally on the host running Squire · Squire Vault always holds payment cards
            </span>
          </div>

          <div className={styles.list}>
            <div className={styles.row}>
              <div className={styles.rowMain}>
                <span className={styles.icoSvg}>
                  <SquireMark size={20} />
                </span>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <span>Squire Vault</span>
                    <span className={`${styles.tag} ${styles.tagPay}`}>Default · Active</span>
                  </div>
                  <div className={styles.rowSub}>
                    Routes <span className={styles.codeInline}>vault://</span> refs and all
                    passkey-sealed payment cards across laptops, Linux boxes, and cloud servers.
                  </div>
                </div>
              </div>
            </div>

            <div className={styles.rowStack} id="pm-onepassword">
              <div className={styles.rowTop}>
                <div className={styles.rowMain}>
                  <span className={styles.ico}>
                    <OnePasswordIcon size={20} />
                  </span>
                  <div className={styles.rowCopy}>
                    <div className={styles.rowTitle}>
                      <span>1Password</span>
                      <span className={`${styles.tag} ${styles.tagAuth}`}>
                        Host-local · op://
                      </span>
                    </div>
                    <div className={styles.rowSub}>
                      Nothing is copied to Squire Cloud. Your local broker routes{" "}
                      <span className={styles.codeInline}>op://</span> references directly through
                      the 1Password CLI on your host.
                    </div>
                  </div>
                </div>
                <div className={styles.rowEnd}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    aria-expanded={openDrawers.onepassword}
                    onClick={() => toggleDrawer("onepassword")}
                  >
                    Setup guide
                  </button>
                </div>
              </div>
              {openDrawers.onepassword && (
                <div className={styles.setupDrawer}>
                  <pre className={styles.cliBlock}>
                    <code>
                      <span className={styles.cliDim}>
                        # Host-local setup (macOS / Linux):
                      </span>
                      {"\n$ op signin\n$ npx @trusty-squire/mcp connect\n"}
                      <span className={styles.cliOk}>✓</span>
                      {" Broker routes op://<vault>/<item>[/<field>] locally via the 1Password CLI\n"}
                      <span className={styles.cliDim}>
                        # Secrets stay in 1Password and are never uploaded to Squire Cloud.
                      </span>
                    </code>
                  </pre>
                </div>
              )}
            </div>

            <div className={styles.rowStack} id="pm-bitwarden">
              <div className={styles.rowTop}>
                <div className={styles.rowMain}>
                  <span className={styles.ico}>
                    <BitwardenIcon size={20} />
                  </span>
                  <div className={styles.rowCopy}>
                    <div className={styles.rowTitle}>
                      <span>Bitwarden</span>
                      <span className={`${styles.tag} ${styles.tagAuth}`}>
                        Host-local · bw://
                      </span>
                    </div>
                    <div className={styles.rowSub}>
                      Nothing is copied to Squire Cloud. Your local broker routes{" "}
                      <span className={styles.codeInline}>bw://</span> references directly through
                      the Bitwarden CLI on your host.
                    </div>
                  </div>
                </div>
                <div className={styles.rowEnd}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnSm}`}
                    aria-expanded={openDrawers.bitwarden}
                    onClick={() => toggleDrawer("bitwarden")}
                  >
                    Setup guide
                  </button>
                </div>
              </div>
              {openDrawers.bitwarden && (
                <div className={styles.setupDrawer}>
                  <pre className={styles.cliBlock}>
                    <code>
                      <span className={styles.cliDim}>
                        # Host-local setup (Linux / macOS):
                      </span>
                      {'\n$ bw login && export BW_SESSION="$(bw unlock --raw)"\n$ npx @trusty-squire/mcp connect\n'}
                      <span className={styles.cliOk}>✓</span>
                      {" Broker routes bw://<item>[/<field>] locally via the Bitwarden CLI\n"}
                      <span className={styles.cliDim}>
                        # Secrets stay in Bitwarden and are never uploaded to Squire Cloud.
                      </span>
                    </code>
                  </pre>
                </div>
              )}
            </div>

          </div>
        </section>
      )}

      {/* 3. Browser Proxy */}
      <section className={styles.block} id="browser-proxy" aria-labelledby="proxy-heading">
        <div className={styles.blockHead}>
          <h2 className={styles.blockTitle} id="proxy-heading">
            Browser Proxy
          </h2>
          <span className={styles.blockNote}>
            Default egress proxy for new Squirewright browser sessions
          </span>
        </div>

        <div className={styles.list}>
          <div className={styles.rowStack}>
            <div className={styles.rowTop}>
              <div className={styles.rowMain}>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <span>Default proxy</span>
                    {proxyState?.configured === true && (
                      <span className={`${styles.tag} ${styles.tagPay}`}>Configured</span>
                    )}
                    {proxyState?.configured === false && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Direct</span>
                    )}
                    {proxyState === null && proxyError === null && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Loading…</span>
                    )}
                    {proxyState === null && proxyError !== null && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Unknown</span>
                    )}
                  </div>
                  <div className={styles.rowSub}>
                    {proxyState === null ? (
                      proxyError === null ? (
                        <>Checking current browser proxy setting…</>
                      ) : (
                        <>
                          Couldn&apos;t confirm the current browser proxy setting. Save a new URL
                          below to update it.
                        </>
                      )
                    ) : proxyState.configured && proxyState.display_server !== null ? (
                      <>
                        Routing via{" "}
                        <span className={styles.codeInline}>{proxyState.display_server}</span>
                        {proxyState.has_credentials ? " (authenticated)" : ""}. Override or bypass
                        per host with <span className={styles.codeInline}>TRUSTY_SQUIRE_PROXY_URL</span>.
                      </>
                    ) : (
                      <>
                        New browser sessions connect directly. Set an HTTP, HTTPS, or SOCKS proxy
                        URL to route egress through your own host.
                      </>
                    )}
                  </div>
                </div>
              </div>
              {proxyState?.configured === true && (
                <div className={styles.rowEnd}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnDanger} ${styles.btnSm}`}
                    onClick={() => void clearProxy()}
                    disabled={proxySaving || proxyClearing}
                  >
                    {proxyClearing ? "Clearing…" : "Clear"}
                  </button>
                </div>
              )}
            </div>

            <form
              className={styles.proxyForm}
              onSubmit={(event) => {
                event.preventDefault();
                void saveProxy();
              }}
            >
              <input
                type="text"
                className={styles.proxyInput}
                aria-label="Browser proxy URL"
                value={proxyInput}
                onChange={(event) => setProxyInput(event.target.value)}
                placeholder="socks5://host:1080 or http://user:pass@host:8080"
                autoComplete="off"
                spellCheck={false}
                disabled={proxySaving || proxyClearing}
              />
              <button
                type="submit"
                className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                disabled={proxySaving || proxyClearing || proxyInput.trim().length === 0}
              >
                {proxySaving ? "Saving…" : "Save"}
              </button>
            </form>

            {proxyError !== null && (
              <div className={`${styles.inlineAlert} ${styles.inlineAlertFlush}`} role="alert">
                {proxyError}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 4. Playbooks & Verification */}
      <section className={styles.block} id="preferences" aria-labelledby="preferences-heading">
        <div className={styles.blockHead}>
          <h2 className={styles.blockTitle} id="preferences-heading">
            Playbooks &amp; Verification
          </h2>
          <span className={styles.blockNote}>
            Account-wide behavior synced across all connected brokers
          </span>
        </div>

        <div className={styles.list}>
          <div className={`${styles.row} ${styles.prefRow}`}>
            <div className={styles.rowMain}>
              <div className={styles.rowCopy}>
                <div className={styles.rowTitle}>
                  <span>Playbook publishing</span>
                  {prefsState?.registry_enabled === true && (
                    <span className={`${styles.tag} ${styles.tagPay}`}>Enabled</span>
                  )}
                  {prefsState?.registry_enabled === false && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Off</span>
                  )}
                  {prefsState === null && prefsError === null && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Loading…</span>
                  )}
                  {prefsState === null && prefsError !== null && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Unknown</span>
                  )}
                </div>
                <div className={styles.rowSub}>
                  Allow connected agents to publish sanitized site playbooks. Public playbook
                  lookup and issue reporting remain available.
                </div>
              </div>
            </div>
            <div className={styles.rowEnd}>
              <button
                type="button"
                role="switch"
                className={styles.switchBtn}
                aria-label="Playbook publishing"
                aria-checked={prefsState?.registry_enabled === true}
                disabled={prefsState === null || prefsSavingKey !== null}
                onClick={() => void togglePreference("registry_enabled")}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className={`${styles.row} ${styles.prefRow}`}>
            <div className={styles.rowMain}>
              <div className={styles.rowCopy}>
                <div className={styles.rowTitle}>
                  <span>Gmail OTP &amp; verification links</span>
                  {prefsState?.consent_operator_inbox_otp === true && (
                    <span className={`${styles.tag} ${styles.tagPay}`}>Enabled</span>
                  )}
                  {prefsState?.consent_operator_inbox_otp === false && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Off</span>
                  )}
                  {prefsState === null && prefsError === null && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Loading…</span>
                  )}
                  {prefsState === null && prefsError !== null && (
                    <span className={`${styles.tag} ${styles.tagMuted}`}>Unknown</span>
                  )}
                </div>
                <div className={styles.rowSub}>
                  Allow connected brokers to read your signed-in Gmail tab for one-time codes and
                  email verification links during sign-in and signup flows.
                </div>
              </div>
            </div>
            <div className={styles.rowEnd}>
              <button
                type="button"
                role="switch"
                className={styles.switchBtn}
                aria-label="Gmail OTP & verification links"
                aria-checked={prefsState?.consent_operator_inbox_otp === true}
                disabled={prefsState === null || prefsSavingKey !== null}
                onClick={() => void togglePreference("consent_operator_inbox_otp")}
              >
                <span className={styles.switchThumb} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>

        {prefsError !== null && (
          <div
            className={`${styles.inlineAlert} ${styles.inlineAlertFlush} ${styles.prefAlert}`}
            role="alert"
          >
            {prefsError}
          </div>
        )}
      </section>

      {/* 5. Account & Sign-in */}
      <section className={styles.block} aria-labelledby="account-heading">
        <div className={styles.blockHead}>
          <h2 className={styles.blockTitle} id="account-heading">
            Account &amp; Sign-in
          </h2>
          <span className={styles.blockNote}>
            Identities used to sign into this Trusty Squire console
          </span>
        </div>

        <div className={styles.list}>
          <div className={styles.row}>
            <div className={styles.rowMain}>
              <span className={styles.ico}>
                <GoogleIcon size={20} />
              </span>
              <div className={styles.rowCopy}>
                <div className={styles.rowTitle}>
                  <span>Google</span>
                  <span
                    className={`${styles.tag} ${googleLinked ? styles.tagPay : styles.tagMuted}`}
                  >
                    {googleLinked ? "Linked" : "Not linked"}
                  </span>
                </div>
                <div className={styles.rowSub}>
                  {googleLinked
                    ? `${whoami?.email ? `${whoami.email} · ` : ""}Signs into your Trusty Squire console account`
                    : "Link Google as an alternate sign-in identity for your Trusty Squire account."}
                </div>
              </div>
            </div>
            {!googleLinked && (
              <div className={styles.rowEnd}>
                <a
                  className={`${styles.btn} ${styles.btnSm}`}
                  href="/v1/auth/oauth/google/start?next=/vault/settings"
                >
                  Link Google
                </a>
              </div>
            )}
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain}>
              <span className={styles.ico}>
                <GitHubIcon size={20} />
              </span>
              <div className={styles.rowCopy}>
                <div className={styles.rowTitle}>
                  <span>GitHub</span>
                  <span
                    className={`${styles.tag} ${githubLinked ? styles.tagPay : styles.tagMuted}`}
                  >
                    {githubLinked ? "Linked" : "Not linked"}
                  </span>
                </div>
                <div className={styles.rowSub}>
                  {githubLinked
                    ? `${whoami?.email ? `${whoami.email} · ` : ""}Signs into your Trusty Squire console account`
                    : "Link GitHub as an alternate sign-in identity for your Trusty Squire account."}
                </div>
              </div>
            </div>
            {!githubLinked && (
              <div className={styles.rowEnd}>
                <a
                  className={`${styles.btn} ${styles.btnSm}`}
                  href="/v1/auth/oauth/github/start?next=/vault/settings"
                >
                  Link GitHub
                </a>
              </div>
            )}
          </div>

          <div className={styles.row}>
            <div className={styles.rowMain}>
              <div className={styles.rowCopy}>
                <div className={styles.rowTitle}>
                  <span>Export metadata or delete account</span>
                </div>
                <div className={styles.rowSub}>
                  Download all credential metadata, opaque card blobs, and audit trails, or
                  permanently purge your account and vault.
                </div>
              </div>
            </div>
            <div className={styles.rowEnd}>
              <a className={`${styles.btn} ${styles.btnSm}`} href="/v1/vault/export" download>
                Export
              </a>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger} ${styles.btnSm}`}
                onClick={() => setDeleteOpen(true)}
              >
                Delete account
              </button>
            </div>
          </div>
        </div>
      </section>

      {deleteOpen && (
        <ConfirmDangerModal
          title="Permanently delete your account?"
          subtitle="Your account, every credential, and the entire activity log are erased for good, and you'll be signed out. There is no undo. Export first if you want a copy."
          confirmWord="DELETE"
          actionLabel="Delete my account"
          run={async () => {
            await apiDelete("/v1/vault/account", { confirm: true });
            window.location.assign("/");
          }}
          onClose={() => setDeleteOpen(false)}
        />
      )}
    </AppShell>
  );
}

function ConfirmDangerModal({
  title,
  subtitle,
  confirmWord,
  actionLabel,
  run,
  onClose,
}: {
  title: string;
  subtitle: string;
  confirmWord: string;
  actionLabel: string;
  run: () => Promise<void>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const armed = typed.trim().toUpperCase() === confirmWord;

  const go = useCallback(async () => {
    if (!armed) return;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed.");
      setBusy(false);
    }
  }, [armed, run]);

  return (
    <Modal title={title} subtitle={subtitle} onClose={onClose}>
      <div className="form">
        {error !== null && <div className="form-err">{error}</div>}
        <label className="dz-confirm">
          <span>
            Type <code>{confirmWord}</code> to confirm
          </span>
          <input
            className="dz-input"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoFocus
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        <div className="form-actions">
          <button
            className="btn-deny"
            type="button"
            onClick={() => void go()}
            disabled={!armed || busy}
          >
            {busy ? "Working…" : actionLabel}
          </button>
          <button className="btn-secondary" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );
}
