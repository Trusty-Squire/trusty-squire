"use client";

// Screen 2 of web-first onboarding — runs in the user's REAL browser or phone
// (via noVNC outer-page transition, local OS browser auto-open, or desktop QR).
//
// Combines optional Vouchflow biometric device pairing and optional Telegram
// notification linking on one Daylight Ledger screen, with automatic Email
// fallback always active.

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ApiError, apiGet, apiPost } from "../../lib/api";
import { errorText } from "../../lib/error-text";
import { pairDevice, registerEnrolledDevice } from "../../lib/pairing";
import { useQueryParam } from "../../lib/use-query-param";
import { QrCodeSvg } from "../../components/QrCodeSvg";
import { SquireMark } from "../../components/SquireMark";
import styles from "../../daylight.module.css";
import {
  CoBrandCompactLockup,
  armInstallDoneBrand,
  clearInstallFlowBrands,
  readInstallChannelsBrandPayload,
  resolveInstallBrand,
  writeInstallChannelsBrand,
  type InstallBrandPayload,
  type ResolvedInstallBrand,
} from "../branding";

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
  agent_identity?: string | null;
  app_name?: string | null;
  app_domain?: string | null;
  app_icon?: string | null;
}

interface VouchflowDeviceItem {
  id: string;
}

type PageState = "loading" | "ready" | "needs_login" | "error";

const POLL_MS = 3_000;
const PHONE_QR_DEFAULT_TTL_MS = 5 * 60 * 1000;
const TG_QR_DEFAULT_TTL_MS = 15 * 60 * 1000;
const QR_REFRESH_LEAD_MS = 30 * 1000;

type HandoffOutcome =
  | {
      kind: "ready";
      email: string | null;
      telegramConnected: boolean;
      deviceEnrolled: boolean;
      brandingPayload: InstallBrandPayload | null;
    }
  | {
      kind: "requires_login";
      email: string | null;
      brandingPayload: InstallBrandPayload | null;
    }
  | { kind: "fallback_whoami" }
  | { kind: "error"; message: string };

function extractBrandingPayload(res: HandoffExchangeResponse): InstallBrandPayload | null {
  if (
    res.agent_identity === undefined &&
    res.app_name === undefined &&
    res.app_domain === undefined &&
    res.app_icon === undefined
  ) {
    return null;
  }
  return {
    agent_identity: res.agent_identity ?? null,
    app_name: res.app_name ?? null,
    app_domain: res.app_domain ?? null,
    app_icon: res.app_icon ?? null,
  };
}

function parseExpiryMs(iso: string | undefined, fallbackTtlMs: number): number {
  if (typeof iso === "string") {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now() + fallbackTtlMs;
}

function isSameTabNavigationClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

function stripHandoffFromUrl(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("handoff")) return;
  url.searchParams.delete("handoff");
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", next);
}

export default function InstallChannelsPage() {
  const router = useRouter();
  const handoffParam = useQueryParam("handoff");
  const isMobileHandoff = useQueryParam("mobile") === "1";

  const [page, setPage] = useState<PageState>("loading");
  const [email, setEmail] = useState<string | null>(null);
  const [brandPayload, setBrandPayload] = useState<InstallBrandPayload | null>(null);
  const [brand, setBrand] = useState<ResolvedInstallBrand | null>(null);
  const [errorMsg, setErrorMsg] = useState("");

  // Vouchflow state
  const [deviceEnrolled, setDeviceEnrolled] = useState(false);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [phoneQrUrl, setPhoneQrUrl] = useState<string | null>(null);
  const [phoneQrExpiresAt, setPhoneQrExpiresAt] = useState<number | null>(null);
  const [phoneQrExpired, setPhoneQrExpired] = useState(false);
  const [phoneQrBusy, setPhoneQrBusy] = useState(false);

  // Telegram state
  const [tgConnected, setTgConnected] = useState(false);
  const [tgUrl, setTgUrl] = useState<string | null>(null);
  const [tgExpiresAt, setTgExpiresAt] = useState<number | null>(null);
  const [tgExpired, setTgExpired] = useState(false);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);

  // Single-flight handoff exchange promise keyed by token so React StrictMode
  // or query-param updates never skip awaiting the exchange or race whoami.
  const handoffPromiseRef = useRef<{
    token: string;
    promise: Promise<HandoffOutcome>;
    settled: boolean;
  } | null>(null);
  // Monotonic generation counter: any stale/late response from an earlier load
  // is discarded before mutating component state.
  const loadGenRef = useRef(0);

  const loadAccountChannels = useCallback(async (gen: number, isCancelled: () => boolean) => {
    const [whoami, tg, devices] = await Promise.all([
      apiGet<WhoamiResponse>("/v1/auth/whoami"),
      apiGet<{ connected: boolean }>("/v1/telegram/status").catch(() => ({ connected: false })),
      apiGet<VouchflowDeviceItem[]>("/v1/vouchflow/devices").catch(
        () => [] as VouchflowDeviceItem[],
      ),
    ]);
    if (isCancelled() || loadGenRef.current !== gen) return;
    if (!whoami.signed_in) {
      setPage("needs_login");
      return;
    }
    setEmail(whoami.email ?? null);
    const storedPayload = readInstallChannelsBrandPayload();
    if (storedPayload !== null) {
      setBrandPayload((prev) => prev ?? storedPayload);
      setBrand((prev) => prev ?? resolveInstallBrand(storedPayload));
    }
    setTgConnected(tg.connected);
    setDeviceEnrolled(devices.length > 0);
    setPage("ready");
  }, []);

  const refreshTelegramLink = useCallback(async (): Promise<string | null> => {
    setTgBusy(true);
    try {
      const res = await apiPost<{ url: string; expires_at?: string }>("/v1/telegram/link", {});
      setTgUrl(res.url);
      setTgExpiresAt(parseExpiryMs(res.expires_at, TG_QR_DEFAULT_TTL_MS));
      setTgExpired(false);
      setTgError(null);
      return res.url;
    } catch {
      if (tgExpiresAt !== null && Date.now() >= tgExpiresAt) {
        setTgExpired(true);
      }
      return null;
    } finally {
      setTgBusy(false);
    }
  }, [tgExpiresAt]);

  const refreshPhoneQrLink = useCallback(async (): Promise<void> => {
    setPhoneQrBusy(true);
    try {
      const res = await apiPost<{ url: string; expires_at?: string; requires_login?: boolean }>(
        "/v1/mcp/install/handoff/phone",
        {},
      );
      if (res.requires_login === true) {
        setPhoneQrUrl(null);
        setPhoneQrExpiresAt(null);
        setPhoneQrExpired(false);
        return;
      }
      setPhoneQrUrl(res.url);
      setPhoneQrExpiresAt(parseExpiryMs(res.expires_at, PHONE_QR_DEFAULT_TTL_MS));
      setPhoneQrExpired(false);
    } catch {
      if (phoneQrExpiresAt !== null && Date.now() >= phoneQrExpiresAt) {
        setPhoneQrExpired(true);
      }
    } finally {
      setPhoneQrBusy(false);
    }
  }, [phoneQrExpiresAt]);

  useEffect(() => {
    let cancelled = false;
    const gen = ++loadGenRef.current;
    const isStale = () => cancelled || loadGenRef.current !== gen;
    // Read synchronously from location.search as well so we always resolve
    // ?handoff= before issuing any signed-out /v1/auth/whoami request.
    const liveHandoff =
      handoffParam ??
      (typeof window !== "undefined"
        ? new URLSearchParams(window.location.search).get("handoff")
        : null);

    void (async () => {
      try {
        const existingEntry = handoffPromiseRef.current;
        const hasLiveHandoff = liveHandoff !== null && liveHandoff.length > 0;
        if (!hasLiveHandoff && existingEntry !== null && existingEntry.settled) {
          // ?handoff= was stripped via replaceState and its exchange already
          // settled; skip re-running on the follow-up render.
          return;
        }
        const tokenToExchange = hasLiveHandoff ? liveHandoff : (existingEntry?.token ?? null);

        if (tokenToExchange !== null) {
          // Immediately remove the single-use handoff token from browser history
          // so reload or back navigation never replays a stale token.
          stripHandoffFromUrl();
          let entry = existingEntry;
          if (entry === null || entry.token !== tokenToExchange) {
            const promise: Promise<HandoffOutcome> = apiPost<HandoffExchangeResponse>(
              "/v1/mcp/install/handoff/exchange",
              { token: tokenToExchange },
            )
              .then((exchanged): HandoffOutcome => {
                const brandingPayload = extractBrandingPayload(exchanged);
                if (exchanged.requires_login) {
                  return {
                    kind: "requires_login",
                    email: exchanged.email ?? null,
                    brandingPayload,
                  };
                }
                if (exchanged.ok) {
                  return {
                    kind: "ready",
                    email: exchanged.email ?? null,
                    telegramConnected: exchanged.telegram_connected === true,
                    deviceEnrolled: exchanged.vouchflow_enrolled === true,
                    brandingPayload,
                  };
                }
                return { kind: "fallback_whoami" };
              })
              .catch((err): HandoffOutcome => {
                if (err instanceof ApiError && (err.status === 410 || err.status === 400)) {
                  return { kind: "fallback_whoami" };
                }
                return {
                  kind: "error",
                  message: errorText(err, "Couldn't load your onboarding handoff."),
                };
              });
            entry = { token: tokenToExchange, promise, settled: false };
            handoffPromiseRef.current = entry;
          }

          const outcome = await entry.promise;
          if (isStale()) return;

          if (outcome.kind === "ready") {
            entry.settled = true;
            if (outcome.brandingPayload !== null) {
              writeInstallChannelsBrand(outcome.brandingPayload);
              setBrandPayload(outcome.brandingPayload);
              setBrand(resolveInstallBrand(outcome.brandingPayload));
            } else {
              const storedPayload = readInstallChannelsBrandPayload();
              if (storedPayload !== null) {
                setBrandPayload((prev) => prev ?? storedPayload);
                setBrand((prev) => prev ?? resolveInstallBrand(storedPayload));
              }
            }
            if (outcome.deviceEnrolled) {
              clearInstallFlowBrands();
              // Returning accounts with an enrolled approval device go straight
              // to /vault without flashing /install/channels.
              router.replace("/vault");
              return;
            }
            setEmail(outcome.email);
            setTgConnected(outcome.telegramConnected);
            setDeviceEnrolled(outcome.deviceEnrolled);
            setPage("ready");
            return;
          }
          if (outcome.kind === "requires_login") {
            if (outcome.brandingPayload !== null) {
              const resolved = resolveInstallBrand(outcome.brandingPayload);
              if (resolved !== null) {
                setBrandPayload(outcome.brandingPayload);
                setBrand(resolved);
              }
            }
            const whoami = await apiGet<WhoamiResponse>("/v1/auth/whoami");
            if (isStale()) return;
            const sameAccount =
              outcome.email === null ||
              (typeof whoami.email === "string" &&
                whoami.email.toLowerCase() === outcome.email.toLowerCase());
            if (whoami.signed_in && sameAccount) {
              await loadAccountChannels(gen, () => cancelled);
              if (!isStale()) {
                entry.settled = true;
              }
            } else {
              entry.settled = true;
              setEmail(outcome.email);
              setPage("needs_login");
            }
            return;
          }
          if (outcome.kind === "error") {
            entry.settled = true;
            setPage("error");
            setErrorMsg(outcome.message);
            return;
          }
          await loadAccountChannels(gen, () => cancelled);
          if (!isStale()) {
            entry.settled = true;
          }
          return;
        }
        if (!isStale()) {
          await loadAccountChannels(gen, () => cancelled);
        }
      } catch (err) {
        if (isStale()) return;
        if (handoffPromiseRef.current !== null) {
          handoffPromiseRef.current.settled = true;
        }
        setPage("error");
        setErrorMsg(errorText(err, "Couldn't load setup status."));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [handoffParam, loadAccountChannels, router]);

  // Pre-mint Telegram deep link + optional desktop-to-phone Vouchflow QR once ready.
  useEffect(() => {
    if (page !== "ready") return;
    let cancelled = false;
    if (!tgConnected && tgUrl === null && !tgExpired) {
      void apiPost<{ url: string; expires_at?: string }>("/v1/telegram/link", {})
        .then((res) => {
          if (cancelled) return;
          setTgUrl(res.url);
          setTgExpiresAt(parseExpiryMs(res.expires_at, TG_QR_DEFAULT_TTL_MS));
          setTgExpired(false);
        })
        .catch(() => {
          /* user can still click Connect Telegram to retry */
        });
    }
    if (!deviceEnrolled && !isMobileHandoff && phoneQrUrl === null && !phoneQrExpired) {
      void apiPost<{ url: string; expires_at?: string; requires_login?: boolean }>(
        "/v1/mcp/install/handoff/phone",
        {},
      )
        .then((res) => {
          if (cancelled || res.requires_login === true) return;
          setPhoneQrUrl(res.url);
          setPhoneQrExpiresAt(parseExpiryMs(res.expires_at, PHONE_QR_DEFAULT_TTL_MS));
          setPhoneQrExpired(false);
        })
        .catch(() => {
          /* best-effort QR */
        });
    }
    return () => {
      cancelled = true;
    };
  }, [
    page,
    tgConnected,
    tgUrl,
    tgExpired,
    deviceEnrolled,
    isMobileHandoff,
    phoneQrUrl,
    phoneQrExpired,
  ]);

  // Auto-refresh phone pairing QR before expiry, and mark expired if refresh fails before deadline.
  useEffect(() => {
    if (page !== "ready" || deviceEnrolled || isMobileHandoff || phoneQrExpiresAt === null) {
      return;
    }
    const msUntilRefresh = Math.max(0, phoneQrExpiresAt - Date.now() - QR_REFRESH_LEAD_MS);
    const msUntilExpire = Math.max(0, phoneQrExpiresAt - Date.now());
    const refreshId = window.setTimeout(() => {
      void refreshPhoneQrLink();
    }, msUntilRefresh);
    const expireId = window.setTimeout(() => {
      setPhoneQrExpired(true);
    }, msUntilExpire);
    return () => {
      window.clearTimeout(refreshId);
      window.clearTimeout(expireId);
    };
  }, [page, deviceEnrolled, isMobileHandoff, phoneQrExpiresAt, refreshPhoneQrLink]);

  // Auto-refresh Telegram deep-link QR before expiry, and mark expired if refresh fails before deadline.
  useEffect(() => {
    if (page !== "ready" || tgConnected || tgExpiresAt === null) return;
    const msUntilRefresh = Math.max(0, tgExpiresAt - Date.now() - QR_REFRESH_LEAD_MS);
    const msUntilExpire = Math.max(0, tgExpiresAt - Date.now());
    const refreshId = window.setTimeout(() => {
      void refreshTelegramLink();
    }, msUntilRefresh);
    const expireId = window.setTimeout(() => {
      setTgExpired(true);
    }, msUntilExpire);
    return () => {
      window.clearTimeout(refreshId);
      window.clearTimeout(expireId);
    };
  }, [page, tgConnected, tgExpiresAt, refreshTelegramLink]);

  // If the tab slept past a QR expiry, refresh immediately upon returning.
  useEffect(() => {
    if (page !== "ready") return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (
        !deviceEnrolled &&
        !isMobileHandoff &&
        phoneQrExpiresAt !== null &&
        now >= phoneQrExpiresAt - QR_REFRESH_LEAD_MS
      ) {
        void refreshPhoneQrLink();
      }
      if (!tgConnected && tgExpiresAt !== null && now >= tgExpiresAt - QR_REFRESH_LEAD_MS) {
        void refreshTelegramLink();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [
    page,
    deviceEnrolled,
    isMobileHandoff,
    phoneQrExpiresAt,
    refreshPhoneQrLink,
    tgConnected,
    tgExpiresAt,
    refreshTelegramLink,
  ]);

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
      const stale = tgUrl === null || tgExpired || (tgExpiresAt !== null && Date.now() >= tgExpiresAt);
      let url = tgUrl;
      if (stale) {
        const res = await apiPost<{ url: string; expires_at?: string }>("/v1/telegram/link", {});
        url = res.url;
        setTgUrl(res.url);
        setTgExpiresAt(parseExpiryMs(res.expires_at, TG_QR_DEFAULT_TTL_MS));
        setTgExpired(false);
      }
      if (url !== null) {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setTgError(errorText(err, "Couldn't start Telegram linking."));
    } finally {
      setTgBusy(false);
    }
  }, [tgBusy, tgUrl, tgExpired, tgExpiresAt]);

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
      <Shell brand={brand}>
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
    <Shell wide brand={brand}>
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
        {brand !== null ? (
          <>
            <strong>{brand.displayName}</strong> is already connected. Pair a biometric approval
            device or Telegram below — both are optional.
          </>
        ) : (
          <>
            Your CLI is already connected. Pair a biometric approval device or Telegram below — both
            are optional.
          </>
        )}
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
                  {!phoneQrExpired ? (
                    <div className={styles.qrWrap}>
                      <QrCodeSvg value={phoneQrUrl} size={84} label="QR code to pair your phone" />
                    </div>
                  ) : null}
                  <div className={styles.qrText}>
                    <b>{phoneQrExpired ? "Phone pairing QR expired" : "Prefer your phone?"}</b>
                    {phoneQrExpired
                      ? "Generate a fresh QR code to pair your phone."
                      : "Scan to enroll Face ID on mobile. This page checks off automatically."}
                    <div>
                      <button
                        className={styles.btn}
                        type="button"
                        disabled={phoneQrBusy}
                        onClick={() => void refreshPhoneQrLink()}
                        style={{ marginTop: 6, padding: "4px 10px", fontSize: 12 }}
                      >
                        {phoneQrBusy ? "Refreshing…" : "Refresh phone QR"}
                      </button>
                    </div>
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
                  {!tgExpired ? (
                    <div className={styles.qrWrap}>
                      <QrCodeSvg value={tgUrl} size={84} label="QR code to connect Telegram bot" />
                    </div>
                  ) : null}
                  <div className={styles.qrText}>
                    <b>{tgExpired ? "Telegram QR expired" : "Or scan with your phone"}</b>
                    {tgExpired
                      ? "Generate a fresh Telegram link to scan."
                      : "Opens Trusty Squire in Telegram → tap Start. Checks off live here."}
                    <div>
                      <button
                        className={styles.btn}
                        type="button"
                        disabled={tgBusy}
                        onClick={() => void refreshTelegramLink()}
                        style={{ marginTop: 6, padding: "4px 10px", fontSize: 12 }}
                      >
                        {tgBusy ? "Refreshing…" : "Refresh Telegram QR"}
                      </button>
                    </div>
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
          <Link
            className={styles.btn}
            href="/install/done"
            onClick={(event) => {
              if (isSameTabNavigationClick(event)) {
                armInstallDoneBrand(brandPayload);
              }
            }}
          >
            Skip for now
          </Link>
          <Link
            className={`${styles.btn} ${styles.btnInk}`}
            href="/vault"
            onClick={(event) => {
              if (isSameTabNavigationClick(event)) {
                clearInstallFlowBrands();
              }
            }}
          >
            Finish setup &rarr;
          </Link>
        </div>
      </div>
    </Shell>
  );
}

function Shell({
  children,
  wide = false,
  brand = null,
}: {
  children: React.ReactNode;
  wide?: boolean;
  brand?: ResolvedInstallBrand | null;
}) {
  return (
    <main className={`${styles.daylight} ${styles.installWrap}`}>
      <div className={`${styles.installCard}${wide ? ` ${styles.installCardWide}` : ""}`}>
        {brand !== null ? (
          <CoBrandCompactLockup brand={brand} />
        ) : (
          <div className={styles.installBrand}>
            <span className={styles.brand}>
              <SquireMark size={24} />
              <span>trusty squire.</span>
            </span>
          </div>
        )}
        {children}
      </div>
    </main>
  );
}
