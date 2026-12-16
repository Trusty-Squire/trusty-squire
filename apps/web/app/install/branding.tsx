"use client";

import { useEffect, useState } from "react";
import { SquireMark } from "../components/SquireMark";
import styles from "../daylight.module.css";

export type KnownPartnerSlug = "grunt" | "claude-code" | "cursor" | "codex" | "opencode";

export interface InstallBrandPayload {
  agent_identity?: string | null;
  app_name?: string | null;
  app_domain?: string | null;
  app_icon?: string | null;
}

export interface ResolvedInstallBrand {
  displayName: string;
  knownSlug: KnownPartnerSlug | null;
  appDomain: string | null;
  appIcon: string | null;
  monogram: string;
}

export const INSTALL_CHANNELS_BRAND_STORAGE_KEY = "ts-install-channels-brand";
export const INSTALL_DONE_BRAND_STORAGE_KEY = "ts-install-done-brand";

const CHANNELS_BRAND_TTL_MS = 10 * 60 * 1000;
const DONE_BRAND_TTL_MS = 2 * 60 * 1000;

interface StoredScopedBrand {
  brand: InstallBrandPayload;
  expiresAt: number;
}

const KNOWN_PARTNER_NAMES = new Map<KnownPartnerSlug, string>([
  ["grunt", "Grunt"],
  ["claude-code", "Claude Code"],
  ["cursor", "Cursor"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
]);

const MAX_APP_NAME_LENGTH = 40;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const SAFE_RASTER_DATA_URI_RE = /^data:image\/(png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_SAFE_ICON_URI_LENGTH = 44_000;
const SAFE_PUBLIC_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function sanitizeAppName(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_APP_NAME_LENGTH) return null;
  return trimmed;
}

export function sanitizeAppIconUri(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_SAFE_ICON_URI_LENGTH) return null;
  return SAFE_RASTER_DATA_URI_RE.test(raw) ? raw : null;
}

export function sanitizeAppDomain(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 253) return null;
  return SAFE_PUBLIC_DOMAIN_RE.test(normalized) ? normalized : null;
}

function matchKnownSlug(raw: string | null | undefined): KnownPartnerSlug | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  if (KNOWN_PARTNER_NAMES.has(normalized as KnownPartnerSlug)) {
    return normalized as KnownPartnerSlug;
  }
  return null;
}

function formatAgentIdentity(raw: string): string {
  const trimmed = raw.trim();
  const known = matchKnownSlug(trimmed);
  if (known !== null) return KNOWN_PARTNER_NAMES.get(known)!;
  if (/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(trimmed)) {
    return trimmed
      .split(/[-_]+/)
      .filter((part) => part.length > 0)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  }
  return trimmed;
}

function extractMonogram(displayName: string): string {
  const match = /[A-Za-z0-9]/.exec(displayName);
  return (match?.[0] ?? displayName.charAt(0) ?? "?").toUpperCase();
}

export function resolveInstallBrand(
  payload: InstallBrandPayload | null | undefined,
): ResolvedInstallBrand | null {
  if (payload === null || payload === undefined) return null;
  const explicitName = sanitizeAppName(payload.app_name);
  const rawIdentity =
    typeof payload.agent_identity === "string" && !CONTROL_CHAR_RE.test(payload.agent_identity)
      ? payload.agent_identity.trim()
      : "";

  if (explicitName === null && rawIdentity.length === 0) {
    return null;
  }

  const knownSlug = matchKnownSlug(rawIdentity) ?? matchKnownSlug(explicitName);
  const displayName = explicitName ?? formatAgentIdentity(rawIdentity);
  const appDomain = sanitizeAppDomain(payload.app_domain);
  const appIcon = sanitizeAppIconUri(payload.app_icon);

  return {
    displayName,
    knownSlug,
    appDomain,
    appIcon,
    monogram: extractMonogram(displayName),
  };
}

function normalizeBrandForStorage(
  payload: InstallBrandPayload | null | undefined,
): InstallBrandPayload | null {
  const resolved = resolveInstallBrand(payload);
  if (resolved === null) return null;
  return {
    agent_identity:
      typeof payload?.agent_identity === "string" && !CONTROL_CHAR_RE.test(payload.agent_identity)
        ? payload.agent_identity.trim()
        : null,
    app_name: sanitizeAppName(payload?.app_name),
    app_domain: resolved.appDomain,
    app_icon: resolved.appIcon,
  };
}

function readScopedBrandRecord(storageKey: string): InstallBrandPayload | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (raw === null || raw.length === 0) return null;
    const parsed = JSON.parse(raw) as Partial<StoredScopedBrand>;
    if (
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt) ||
      Date.now() > parsed.expiresAt
    ) {
      window.sessionStorage.removeItem(storageKey);
      return null;
    }
    return parsed.brand ?? null;
  } catch {
    return null;
  }
}

export function clearInstallFlowBrands(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY);
    window.sessionStorage.removeItem(INSTALL_DONE_BRAND_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Persist non-sensitive branding for Step 2 (/install/channels) ONLY after a
 * completed Finish or authenticated handoff exchange. Never call on a pending
 * consent view, and never store raw setup or session tokens.
 */
export function writeInstallChannelsBrand(
  payload: InstallBrandPayload | null | undefined,
): void {
  if (typeof window === "undefined") return;
  try {
    const normalized = normalizeBrandForStorage(payload);
    if (normalized === null) {
      window.sessionStorage.removeItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY);
      return;
    }
    const record: StoredScopedBrand = {
      brand: normalized,
      expiresAt: Date.now() + CHANNELS_BRAND_TTL_MS,
    };
    window.sessionStorage.setItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Best-effort session persistence.
  }
}

export function readInstallChannelsBrandPayload(): InstallBrandPayload | null {
  return readScopedBrandRecord(INSTALL_CHANNELS_BRAND_STORAGE_KEY);
}

/**
 * Arm one-time branding for /install/done when transitioning from a completed
 * /install/channels screen. Consumed once on /install/done mount so direct
 * visits or abandoned installs always render the generic Trusty Squire copy.
 */
export function armInstallDoneBrand(payload: InstallBrandPayload | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY);
    const normalized = normalizeBrandForStorage(payload);
    if (normalized === null) {
      window.sessionStorage.removeItem(INSTALL_DONE_BRAND_STORAGE_KEY);
      return;
    }
    const record: StoredScopedBrand = {
      brand: normalized,
      expiresAt: Date.now() + DONE_BRAND_TTL_MS,
    };
    window.sessionStorage.setItem(INSTALL_DONE_BRAND_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Best-effort session persistence.
  }
}

export function clearArmedInstallDoneBrand(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(INSTALL_DONE_BRAND_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

export function readArmedInstallDoneBrand(): ResolvedInstallBrand | null {
  return resolveInstallBrand(readScopedBrandRecord(INSTALL_DONE_BRAND_STORAGE_KEY));
}

/**
 * Reads the one-time armed brand for /install/done and clears it after the
 * active mount commits (StrictMode-safe), so direct visits or reloads fall back
 * cleanly to generic Trusty Squire copy.
 */
export function useConsumedInstallDoneBrand(): ResolvedInstallBrand | null {
  const [brand, setBrand] = useState<ResolvedInstallBrand | null>(null);

  useEffect(() => {
    const armed = readArmedInstallDoneBrand();
    if (armed === null) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled) return;
      setBrand(armed);
      clearArmedInstallDoneBrand();
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return brand;
}

function PartnerMarkSvg({ slug, compact }: { slug: KnownPartnerSlug; compact: boolean }) {
  const size = compact ? 15 : 24;
  switch (slug) {
    case "grunt":
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <path
            d="M9 11h14M9 16h10M9 21h14"
            stroke="currentColor"
            strokeWidth={compact ? 3 : 2.6}
            strokeLinecap="round"
          />
          {!compact && <circle cx="23" cy="16" r="2.2" fill="currentColor" />}
        </svg>
      );
    case "claude-code":
      // Claude 12-ray starburst spark mark.
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="currentColor" aria-hidden="true">
          <g transform="translate(16 16)">
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(30)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(60)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(90)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(120)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(150)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(180)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(210)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(240)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(270)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(300)" />
            <rect x="-1.25" y="-11.5" width="2.5" height="9.2" rx="1.25" transform="rotate(330)" />
            <circle cx="0" cy="0" r="2.6" />
          </g>
        </svg>
      );
    case "cursor":
      // Cursor faceted 3D isometric cube mark.
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <path d="M16 4.5 26 10.25 16 16 6 10.25 16 4.5Z" fill="currentColor" fillOpacity={0.95} />
          <path d="M16 16 26 10.25v11.5L16 27.5V16Z" fill="currentColor" fillOpacity={0.62} />
          <path d="M16 16 6 10.25v11.5L16 27.5V16Z" fill="currentColor" fillOpacity={0.32} />
          <path
            d="M16 4.5 26 10.25v11.5L16 27.5 6 21.75v-11.5L16 4.5Z"
            stroke="currentColor"
            strokeWidth={compact ? 1.4 : 1.1}
            strokeLinejoin="round"
          />
          <path d="M16 16 25.5 10.5 16 27.5 16 16Z" fill="currentColor" fillOpacity={0.22} />
        </svg>
      );
    case "codex":
      // OpenAI / Codex 6-petal interlocking blossom mark.
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <g
            transform="translate(16 16)"
            stroke="currentColor"
            strokeWidth={compact ? 2.1 : 1.85}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z" />
            <path
              d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z"
              transform="rotate(60)"
            />
            <path
              d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z"
              transform="rotate(120)"
            />
            <path
              d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z"
              transform="rotate(180)"
            />
            <path
              d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z"
              transform="rotate(240)"
            />
            <path
              d="M-2.8-9.5a4.6 4.6 0 0 1 7.6 1.5l1.6 3.5-6.1 3.5-4.3-2.5v-4a2.3 2.3 0 0 1 1.2-2Z"
              transform="rotate(300)"
            />
          </g>
        </svg>
      );
    case "opencode":
      // Published OpenCode brand mark (https://opencode.ai/brand#logo):
      // 4:5 vertical outline with inner shading joined to the bottom edge.
      return (
        <svg
          viewBox="0 0 240 300"
          width={compact ? 12 : 18}
          height={compact ? 15 : 22.5}
          fill="none"
          aria-hidden="true"
        >
          <path d="M180 240H60V120H180V240Z" fill="currentColor" fillOpacity={0.45} />
          <path
            fillRule="evenodd"
            clipRule="evenodd"
            d="M180 60H60V240H180V60ZM240 300H0V0H240V300Z"
            fill="currentColor"
          />
        </svg>
      );
  }
}

export function PartnerEmblem({
  brand,
  compact = false,
}: {
  brand: ResolvedInstallBrand;
  compact?: boolean;
}) {
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  const [failedDomain, setFailedDomain] = useState<string | null>(null);

  const baseClass = compact ? styles.coEmblemSm : styles.coEmblem;
  const imgSize = compact ? 16 : 28;

  // Priority 1: Validated raster PNG/WebP data URI from API.
  if (brand.appIcon !== null && failedIcon !== brand.appIcon) {
    return (
      <span
        className={`${baseClass} ${styles.coEmblemImage}`}
        data-partner-source="icon"
        aria-hidden="true"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={brand.appIcon}
          alt=""
          width={imgSize}
          height={imgSize}
          className={compact ? styles.coEmblemImgSm : styles.coEmblemImg}
          onError={() => setFailedIcon(brand.appIcon)}
        />
      </span>
    );
  }

  // Priority 2: Built-in crisp inline vector mark for known apps/harnesses.
  if (brand.knownSlug !== null) {
    return (
      <span
        className={`${baseClass} ${styles.coEmblemKnown}`}
        data-partner-source="builtin"
        data-partner-slug={brand.knownSlug}
        aria-hidden="true"
      >
        <PartnerMarkSvg slug={brand.knownSlug} compact={compact} />
      </span>
    );
  }

  // Priority 3: First-party cached /api/favicon proxy when app_domain is present.
  if (brand.appDomain !== null && failedDomain !== brand.appDomain) {
    return (
      <span
        className={`${baseClass} ${styles.coEmblemImage}`}
        data-partner-source="favicon"
        aria-hidden="true"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={`/api/favicon?domain=${encodeURIComponent(brand.appDomain)}`}
          alt=""
          width={imgSize}
          height={imgSize}
          className={compact ? styles.coEmblemImgSm : styles.coEmblemImg}
          onError={() => setFailedDomain(brand.appDomain)}
        />
      </span>
    );
  }

  // Priority 4: Monochrome monogram badge.
  return (
    <span
      className={`${baseClass} ${compact ? styles.coEmblemMonoSm : styles.coEmblemMono}`}
      data-partner-source="monogram"
      aria-hidden="true"
    >
      {brand.monogram}
    </span>
  );
}

export function CoBrandHeroLockup({
  brand,
  connected = false,
}: {
  brand: ResolvedInstallBrand;
  connected?: boolean;
}) {
  return (
    <div className={styles.coHeroWrap}>
      <div
        className={styles.twinLockup}
        aria-label={
          connected
            ? `${brand.displayName} connected to Trusty Squire`
            : `${brand.displayName} and Trusty Squire`
        }
      >
        <PartnerEmblem brand={brand} />
        <span className={styles.coBridge} aria-hidden="true">
          <span className={styles.coBridgeLine} />
          <span
            className={`${styles.coBridgeNode}${connected ? ` ${styles.coBridgeNodeOk}` : ""}`}
          >
            {connected ? (
              <svg
                width={12}
                height={12}
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth={2.4}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
              </svg>
            ) : (
              <svg
                width={11}
                height={11}
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 6h8M10 3l3 3-3 3M11 10H3M6 13l-3-3 3-3" />
              </svg>
            )}
          </span>
        </span>
        <span className={`${styles.coEmblem} ${styles.coEmblemSquire}`} aria-hidden="true">
          <SquireMark size={26} />
        </span>
      </div>
      <div className={styles.pairNames}>
        <span className={styles.coBrandNameText}>{brand.displayName}</span>
        <span className={styles.pairNamesSep} aria-hidden="true">
          &times;
        </span>
        <span>trusty squire.</span>
      </div>
    </div>
  );
}

export function CoBrandCompactLockup({ brand }: { brand: ResolvedInstallBrand }) {
  return (
    <div
      className={styles.compactLockup}
      aria-label={`${brand.displayName} and Trusty Squire`}
    >
      <span className={styles.compactBrand}>
        <PartnerEmblem brand={brand} compact />
        <span className={styles.coBrandNameText}>{brand.displayName}</span>
      </span>
      <span className={styles.pairNamesSep} aria-hidden="true">
        &times;
      </span>
      <span className={styles.compactBrand}>
        <span className={`${styles.coEmblemSm} ${styles.coEmblemSquire}`} aria-hidden="true">
          <SquireMark size={15} />
        </span>
        <span>trusty squire.</span>
      </span>
    </div>
  );
}
