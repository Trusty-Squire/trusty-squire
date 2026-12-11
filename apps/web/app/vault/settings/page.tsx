"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { AppShell } from "../../components/AppShell";
import {
  BitwardenIcon,
  ChromeIcon,
  GitHubIcon,
  GoogleIcon,
  OnePasswordIcon,
  PasskeyLockIcon,
  TelegramIcon,
} from "../../components/ConsoleIcons";
import { Modal } from "../../components/Modal";
import { PasskeySetup } from "../../components/PasskeySetup";
import { SquireMark } from "../../components/SquireMark";
import { ApiError, apiDelete, apiGet, apiPost, timeAgo } from "../../lib/api";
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

type PmKey = "onepassword" | "bitwarden" | "google-passwords";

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

  // Browser biometric passkey & enrolled devices
  const browserLabel = useSyncExternalStore(
    noopSubscribe,
    detectBrowserLabel,
    () => "This browser",
  );
  const [passkeyEnrolled, setPasskeyEnrolled] = useState<boolean | null>(null);
  const [localDeviceHash, setLocalDeviceHash] = useState<string | null>(null);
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
    "google-passwords": drawerOverrides["google-passwords"] ?? initialPm === "google-passwords",
  };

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
    if (
      initialPm === "onepassword" ||
      initialPm === "bitwarden" ||
      initialPm === "google-passwords"
    ) {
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
    const res = await apiGet<{ devices: VouchflowDeviceItem[] }>("/v1/vouchflow/devices");
    setDevices(res.devices);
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
        const res = await apiGet<{ devices: VouchflowDeviceItem[] }>("/v1/vouchflow/devices");
        if (!cancelled) {
          setDevices(res.devices);
          setDevicesError(null);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        setDevicesError(
          err instanceof Error ? err.message : "Failed to load enrolled biometric devices.",
        );
      }
    })();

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
        setPasskeyEnrolled(state.enrolled);
        const hash = state.deviceId !== null ? await sha256Hex(state.deviceId) : null;
        if (!cancelled) setLocalDeviceHash(hash);
      })
      .catch(() => {
        if (!cancelled) {
          setPasskeyEnrolled(false);
          setLocalDeviceHash(null);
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

  const enrollThisBrowser = useCallback(
    async (forceNew = false) => {
      setPasskeyBusy(true);
      setPasskeyError(null);
      try {
        await pairDevice({ forceNew });
        const claimed = await registerEnrolledDevice();
        if (!claimed) {
          throw new Error("Couldn't claim this browser's passkey for your account.");
        }
        setPasskeyEnrolled(true);
        setShowPasskeyRecovery(false);
        const state = await getPairingState().catch(() => ({ enrolled: true, deviceId: null }));
        if (state.deviceId !== null) {
          setLocalDeviceHash(await sha256Hex(state.deviceId));
        }
        await loadDevices().catch(() => {
          /* keep enrollment success visible even if list refresh fails */
        });
        showToast("Passkey enrolled and claimed for this browser.");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        if (isPasskeyRecoveryRequired(err)) {
          setShowPasskeyRecovery(true);
          setPasskeyError("We couldn't recover your existing passkey. Choose how to continue.");
        } else {
          setPasskeyError(errorText(err, "Failed to enroll this browser."));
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
        showToast("Passkey device removed.");
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault/settings");
          return;
        }
        if (err instanceof ApiError && err.status === 409) {
          setDevicesError(
            "You can't remove your last enrolled passkey device. Enroll another browser first.",
          );
          void loadDevices().catch(() => {});
          return;
        }
        setDevicesError(errorText(err, "Failed to remove passkey device."));
      } finally {
        setRemovingDeviceId(null);
      }
    },
    [loadDevices, router, showToast],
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
          <h1 className={styles.pageTitle}>Connections &amp; Settings</h1>
          <p className={styles.pageSub}>
            Alerts, biometric approval, external password manager routing, and account identities.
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

          <div className={styles.rowStack} id="biometric-approval">
            <div className={styles.rowTop}>
              <div className={styles.rowMain}>
                <span className={styles.icoSvg}>
                  <PasskeyLockIcon size={20} />
                </span>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <span>{browserLabel}</span>
                    {passkeyEnrolled === true && (
                      <span className={`${styles.tag} ${styles.tagPay}`}>Passkey enrolled</span>
                    )}
                    {passkeyEnrolled === false && (
                      <span className={`${styles.tag} ${styles.tagMuted}`}>Not enrolled</span>
                    )}
                  </div>
                  <div className={styles.rowSub}>
                    Signs Vouchflow approvals for spends, reveals, edits, and deletes. Sign in on
                    another phone or laptop with the same synced passkey (iCloud / Google) to
                    approve from there too.
                  </div>
                </div>
              </div>
              <div className={styles.rowEnd}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={() => void enrollThisBrowser(false)}
                  disabled={passkeyBusy}
                >
                  {passkeyBusy ? "Enrolling…" : "Enroll this browser"}
                </button>
              </div>
            </div>
            {passkeyError !== null && <div className={styles.inlineAlert}>{passkeyError}</div>}
            {showPasskeyRecovery && (
              <div className={styles.inlineBox}>
                <PasskeySetup
                  onSetup={enrollThisBrowser}
                  busy={passkeyBusy}
                  label="Recover or create passkey"
                />
              </div>
            )}

            <div className={styles.devicePanel} aria-label="Enrolled biometric devices">
              <div className={styles.devicePanelHead}>
                <span className={styles.devicePanelTitle}>
                  Enrolled biometric devices{devices !== null ? ` (${devices.length})` : ""}
                </span>
                {devices !== null && devices.length === 1 && (
                  <span className={styles.devicePanelHint}>
                    Enroll another browser before removing your last passkey device.
                  </span>
                )}
              </div>

              {devicesError !== null && (
                <div className={styles.inlineAlert} role="alert">
                  {devicesError}
                </div>
              )}

              {devices === null && devicesError === null && (
                <span className={styles.devicePanelHint}>Loading enrolled devices…</span>
              )}

              {devices !== null && devices.length === 0 && (
                <span className={styles.devicePanelHint}>
                  No passkey devices are claimed on your account yet. Enroll this browser above to
                  approve spends and vault changes.
                </span>
              )}

              {devices !== null && devices.length > 0 && (
                <div className={styles.deviceList}>
                  {devices.map((device) => {
                    const isThisBrowser =
                      localDeviceHash !== null && device.id === localDeviceHash;
                    const isLastDevice = devices.length <= 1;
                    const isRemoving = removingDeviceId === device.id;
                    return (
                      <div className={styles.deviceRow} key={device.id}>
                        <div className={styles.deviceMeta}>
                          <div className={styles.deviceName}>
                            <span>Passkey device</span>
                            <span className={styles.codeInline}>···{device.token_suffix}</span>
                            {isThisBrowser && (
                              <span className={`${styles.tag} ${styles.tagAuth}`}>
                                This browser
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
                          disabled={isLastDevice || removingDeviceId !== null}
                          title={
                            isLastDevice
                              ? "Enroll another browser before removing your last passkey device."
                              : undefined
                          }
                          aria-label={`Remove device ending in ${device.token_suffix}`}
                          onClick={() => void removeDevice(device.id)}
                        >
                          {isRemoving ? "Removing…" : "Remove"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* 2. External Password Managers */}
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

          <div className={styles.rowStack} id="pm-google-passwords">
            <div className={styles.rowTop}>
              <div className={styles.rowMain}>
                <span className={styles.ico}>
                  <ChromeIcon size={20} />
                </span>
                <div className={styles.rowCopy}>
                  <div className={styles.rowTitle}>
                    <span>Google Password Manager</span>
                    <span className={`${styles.tag} ${styles.tagMuted}`}>
                      Chrome profile autofill
                    </span>
                  </div>
                  <div className={styles.rowSub}>
                    Google Passwords has no public read API. Passwords synced to Chrome work via
                    browser autofill when your broker attaches to a signed-in Chrome profile.
                  </div>
                </div>
              </div>
              <div className={styles.rowEnd}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  aria-expanded={openDrawers["google-passwords"]}
                  onClick={() => toggleDrawer("google-passwords")}
                >
                  How it works
                </button>
              </div>
            </div>
            {openDrawers["google-passwords"] && (
              <div className={styles.setupDrawer}>
                <pre className={styles.cliBlock}>
                  <code>
                    <span className={styles.cliDim}>
                      # Connect Squire to a signed-in Chrome profile on your desktop host:
                    </span>
                    {"\n$ npx @trusty-squire/mcp connect\n"}
                    <span className={styles.cliOk}>✓</span>
                    {" Chrome fills saved credentials directly on matching origins\n"}
                    <span className={styles.cliDim}>
                      # For headless Linux servers without Chrome sync, store credentials in Squire
                      Vault.
                    </span>
                  </code>
                </pre>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 3. Account & Sign-in */}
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
