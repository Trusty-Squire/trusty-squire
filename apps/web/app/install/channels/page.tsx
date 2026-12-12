"use client";

// Screen 2 of web-first onboarding — runs in the user's REAL browser or phone
// (via noVNC outer-page transition, local OS browser auto-open, or desktop QR).
//
// Combines optional Vouchflow biometric device pairing and optional Telegram
// notification linking on one Daylight Ledger screen, with automatic Email
// fallback always active.

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ApiError, apiGet, apiPost } from "../../lib/api";
import { errorText } from "../../lib/error-text";
import { pairDevice, registerEnrolledDevice } from "../../lib/pairing";
import { useQueryParam } from "../../lib/use-query-param";
import { QrCodeSvg } from "../../components/QrCodeSvg";
import { SquireMark } from "../../components/SquireMark";
import styles from "../../daylight.module.css";

interface WhoamiResponse {
  signed_in: boolean;
  email?: string | null;
}

interface HandoffExchangeResponse {
  ok: boolean;
  requires_login: boolean;
  email?: string | null;
  telegram_connected?: boolean;
  vouchflow_enrolled?: boolean;
}

interface VouchflowDeviceItem {
  id: string;
}

type PageState = "loading" | "ready" | "needs_login" | "error";

const POLL_MS = 3_000;

export default function InstallChannelsPage() {
  const handoff = useQueryParam("handoff");
  const isMobileHandoff = useQueryParam("mobile") === "1";

  const [page, setPage] = useState<PageState>("loading");
  const [email, setEmail] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState("");

  // Vouchflow state
  const [deviceEnrolled, setDeviceEnrolled] = useState(false);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [phoneQrUrl, setPhoneQrUrl] = useState<string | null>(null);

  // Telegram state
  const [tgConnected, setTgConnected] = useState(false);
  const [tgUrl, setTgUrl] = useState<string | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);

  const exchangedRef = useRef<string | null>(null);

  const loadAccountChannels = useCallback(async () => {
    const [whoami, tg, devices] = await Promise.all([
      apiGet<WhoamiResponse>("/v1/auth/whoami"),
      apiGet<{ connected: boolean }>("/v1/telegram/status").catch(() => ({ connected: false })),
      apiGet<VouchflowDeviceItem[]>("/v1/vouchflow/devices").catch(() => [] as VouchflowDeviceItem[]),
    ]);
    if (!whoami.signed_in) {
      setPage("needs_login");
      return;
    }
    setEmail(whoami.email ?? null);
    setTgConnected(tg.connected);
    setDeviceEnrolled(devices.length > 0);
    setPage("ready");
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (handoff !== null && handoff.length > 0 && exchangedRef.current !== handoff) {
          exchangedRef.current = handoff;
          try {
            const exchanged = await apiPost<HandoffExchangeResponse>(
              "/v1/mcp/install/handoff/exchange",
              { token: handoff },
            );
            if (cancelled) return;
            if (exchanged.requires_login) {
              setEmail(exchanged.email ?? null);
              const whoami = await apiGet<WhoamiResponse>("/v1/auth/whoami");
              if (cancelled) return;
              if (whoami.signed_in) {
                await loadAccountChannels();
              } else {
                setPage("needs_login");
              }
              return;
            }
            if (exchanged.ok) {
              setEmail(exchanged.email ?? null);
              setTgConnected(exchanged.telegram_connected === true);
              setDeviceEnrolled(exchanged.vouchflow_enrolled === true);
              setPage("ready");
              return;
            }
          } catch (err) {
            if (cancelled) return;
            // Expired/used handoff token: fall through to existing web session if signed in.
            if (!(err instanceof ApiError && (err.status === 410 || err.status === 400))) {
              setPage("error");
              setErrorMsg(errorText(err, "Couldn't load your onboarding handoff."));
              return;
            }
          }
        }
        if (!cancelled) {
          await loadAccountChannels();
        }
      } catch (err) {
        if (cancelled) return;
        setPage("error");
        setErrorMsg(errorText(err, "Couldn't load setup status."));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [handoff, loadAccountChannels]);

  // Pre-mint Telegram deep link + optional desktop-to-phone Vouchflow QR once ready.
  useEffect(() => {
    if (page !== "ready") return;
    let cancelled = false;
    if (!tgConnected && tgUrl === null) {
      void apiPost<{ url: string }>("/v1/telegram/link", {})
        .then((res) => {
          if (!cancelled) setTgUrl(res.url);
        })
        .catch(() => {
          /* user can still click Connect Telegram to retry */
        });
    }
    if (!deviceEnrolled && !isMobileHandoff && phoneQrUrl === null) {
      void apiPost<{ url: string; requires_login?: boolean }>("/v1/mcp/install/handoff/phone", {})
        .then((res) => {
          if (!cancelled && res.requires_login !== true) setPhoneQrUrl(res.url);
        })
        .catch(() => {
          /* best-effort QR */
        });
    }
    return () => {
      cancelled = true;
    };
  }, [page, tgConnected, tgUrl, deviceEnrolled, isMobileHandoff, phoneQrUrl]);

  // Poll Telegram & Vouchflow status every 3s while either is pending so
  // scanning a QR code on a phone checks off desktop automatically.
  useEffect(() => {
    if (page !== "ready") return;
    if (tgConnected && deviceEnrolled) return;
    let cancelled = false;
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      if (!tgConnected) {
        void apiGet<{ connected: boolean }>("/v1/telegram/status")
          .then((res) => {
            if (!cancelled && res.connected) setTgConnected(true);
          })
          .catch(() => {});
      }
      if (!deviceEnrolled) {
        void apiGet<VouchflowDeviceItem[]>("/v1/vouchflow/devices")
          .then((list) => {
            if (!cancelled && list.length > 0) setDeviceEnrolled(true);
          })
          .catch(() => {});
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [page, tgConnected, deviceEnrolled]);

  const handleEnrollHere = useCallback(async () => {
    if (pairBusy) return;
    setPairBusy(true);
    setPairError(null);
    try {
      await pairDevice();
      const claimed = await registerEnrolledDevice();
      if (claimed) {
        setDeviceEnrolled(true);
      } else {
        setPairError("Passkey enrollment finished, but no device token was returned.");
      }
    } catch (err) {
      setPairError(errorText(err, "Couldn't enroll this device."));
    } finally {
      setPairBusy(false);
    }
  }, [pairBusy]);

  const handleOpenTelegram = useCallback(async () => {
    if (tgBusy) return;
    setTgBusy(true);
    setTgError(null);
    try {
      const url = tgUrl ?? (await apiPost<{ url: string }>("/v1/telegram/link", {})).url;
      setTgUrl(url);
      window.open(url, "_blank", "noopener,noreferrer");
    } catch (err) {
      setTgError(errorText(err, "Couldn't start Telegram linking."));
    } finally {
      setTgBusy(false);
    }
  }, [tgBusy, tgUrl]);

  if (page === "loading") {
    return (
      <Shell wide>
        <p className={styles.installLoading}>
          <span className={styles.spinner} aria-hidden="true" /> Preparing approvals &amp;
          alerts&hellip;
        </p>
      </Shell>
    );
  }

  if (page === "needs_login") {
    return (
      <Shell>
        <h1 className={styles.installTitle}>Sign in to continue</h1>
        <p className={styles.installSub}>
          {email !== null
            ? `Sign in as ${email} in your browser to manage approval devices and Telegram alerts.`
            : "Sign in in your browser to pair an approval device or connect Telegram."}
        </p>
        <a
          className={`${styles.btn} ${styles.btnInk} ${styles.wizardFinish}`}
          href={`/v1/auth/oauth/google/start?next=${encodeURIComponent("/install/channels")}`}
        >
          Continue with Google
        </a>
      </Shell>
    );
  }

  if (page === "error") {
    return (
      <Shell>
        <h1 className={styles.installTitle}>Something went wrong</h1>
        <p className={styles.installSub}>{errorMsg}</p>
        <div className={styles.doneActions}>
          <Link className={`${styles.btn} ${styles.btnInk}`} href="/vault/settings">
            Open Vault settings
          </Link>
        </div>
      </Shell>
    );
  }

  return (
    <Shell wide>
      <div className={styles.progressBar} aria-label="Onboarding progress">
        <span className={`${styles.progressStep} ${styles.progressStepDone}`}>
          &#10003; 1. Accounts &amp; Terms
        </span>
        <span className={styles.progressSep} aria-hidden="true">
          &rarr;
        </span>
        <span className={`${styles.progressStep} ${styles.progressStepActive}`}>
          2. Approvals &amp; Alerts
        </span>
      </div>

      <h1 className={styles.installTitle}>Set up approvals &amp; alerts</h1>
      <p className={styles.installSub}>
        Your CLI is already connected. Pair a biometric approval device or Telegram below — both are
        optional.
      </p>

      <div className={styles.channelsGrid}>
        {/* Card A: Vouchflow device pairing */}
        <section className={styles.channelCard} aria-label="Approval device setup">
          <div>
            <div className={styles.channelCardHead}>
              <span className={styles.channelCardTitle}>Approval device (Vouchflow)</span>
              <span className={`${styles.statusPill}${deviceEnrolled ? ` ${styles.statusPillOn}` : ""}`}>
                <span
                  className={`${styles.statusDot}${deviceEnrolled ? ` ${styles.statusDotOn}` : ""}`}
                  aria-hidden="true"
                />
                {deviceEnrolled ? "Paired" : "Optional"}
              </span>
            </div>
            <p className={styles.channelCardSub}>
              Require Touch ID / Face ID before agents edit, delete, reveal secrets, or spend.
            </p>
          </div>

          {!deviceEnrolled ? (
            <>
              <button
                className={`${styles.btn} ${styles.btnInk}`}
                type="button"
                disabled={pairBusy}
                onClick={() => void handleEnrollHere()}
              >
                {pairBusy ? "Waiting for passkey…" : "Enable Face ID / Touch ID here"}
              </button>
              {pairError !== null && (
                <p className={`${styles.banner} ${styles.bannerErr}`} role="alert">
                  {pairError}
                </p>
              )}
              {phoneQrUrl !== null && !isMobileHandoff && (
                <div className={styles.qrPanel}>
                  <div className={styles.qrWrap}>
                    <QrCodeSvg value={phoneQrUrl} size={84} label="QR code to pair your phone" />
                  </div>
                  <div className={styles.qrText}>
                    <b>Prefer your phone?</b>
                    Scan to enroll Face ID on mobile. This page checks off automatically.
                  </div>
                </div>
              )}
              <div className={`${styles.callout} ${styles.calloutWarn}`}>
                <strong>If skipped:</strong>{" "}Credential edits &amp; deletes run automatically with
                alerts. Payments &amp; raw secret reveals still require pairing a device first.
              </div>
            </>
          ) : (
            <div className={`${styles.callout} ${styles.calloutPay}`}>
              <strong>Approval device paired.</strong> Sensitive edits, secret reveals, and payments
              will prompt for live biometric confirmation.
            </div>
          )}
        </section>

        {/* Card B: Telegram + Email fallback */}
        <section className={styles.channelCard} aria-label="Notification channel setup">
          <div>
            <div className={styles.channelCardHead}>
              <span className={styles.channelCardTitle}>Notifications &amp; tap codes</span>
              <span className={`${styles.statusPill}${tgConnected ? ` ${styles.statusPillOn}` : ""}`}>
                <span
                  className={`${styles.statusDot}${tgConnected ? ` ${styles.statusDotOn}` : ""}`}
                  aria-hidden="true"
                />
                {tgConnected ? "Telegram connected" : "Recommended"}
              </span>
            </div>
            <p className={styles.channelCardSub}>
              Instant pings for Google number-tap challenges (~2 min window), approvals, and vault
              alerts.
            </p>
          </div>

          {!tgConnected ? (
            <>
              <button
                className={`${styles.btn} ${styles.btnInk}`}
                type="button"
                disabled={tgBusy}
                onClick={() => void handleOpenTelegram()}
              >
                {tgBusy ? "Preparing link…" : "Connect Telegram"}
              </button>
              {tgError !== null && (
                <p className={`${styles.banner} ${styles.bannerErr}`} role="alert">
                  {tgError}
                </p>
              )}
              {tgUrl !== null && (
                <div className={styles.qrPanel}>
                  <div className={styles.qrWrap}>
                    <QrCodeSvg value={tgUrl} size={84} label="QR code to connect Telegram bot" />
                  </div>
                  <div className={styles.qrText}>
                    <b>Or scan with your phone</b>
                    Opens Trusty Squire in Telegram &rarr; tap Start. Checks off live here.
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className={`${styles.callout} ${styles.calloutPay}`}>
              <strong>Telegram linked.</strong> Google tap codes, approvals, and vault alerts will
              arrive in Telegram.
            </div>
          )}

          <div className={`${styles.callout} ${styles.calloutPay}`}>
            <strong>Email fallback active:</strong> Without Telegram, Google tap codes, approvals,
            and vault alerts go to <code>{email ?? "your Google email"}</code>.
          </div>
        </section>
      </div>

      <div className={styles.channelsFooter}>
        <span className={styles.channelsFooterNote}>
          You can update devices or Telegram anytime in <strong>Vault &rarr; Settings</strong>.
        </span>
        <div className={styles.channelsFooterActions}>
          <Link className={styles.btn} href="/install/done">
            Skip for now
          </Link>
          <Link className={`${styles.btn} ${styles.btnInk}`} href="/vault">
            Finish setup &rarr;
          </Link>
        </div>
      </div>
    </Shell>
  );
}

function Shell({ children, wide = false }: { children: React.ReactNode; wide?: boolean }) {
  return (
    <main className={`${styles.daylight} ${styles.installWrap}`}>
      <div className={`${styles.installCard}${wide ? ` ${styles.installCardWide}` : ""}`}>
        <div className={styles.installBrand}>
          <span className={styles.brand}>
            <SquireMark size={24} />
            <span>trusty squire.</span>
          </span>
        </div>
        {children}
      </div>
    </main>
  );
}
