"use client";

import { useState, useSyncExternalStore } from "react";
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

export const INSTALL_BRAND_STORAGE_KEY = "ts-install-brand";

const KNOWN_PARTNER_NAMES: Record<KnownPartnerSlug, string> = {
  grunt: "Grunt",
  "claude-code": "Claude Code",
  cursor: "Cursor",
  codex: "Codex",
  opencode: "OpenCode",
};

const MAX_APP_NAME_LENGTH = 40;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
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
  if (normalized in KNOWN_PARTNER_NAMES) {
    return normalized as KnownPartnerSlug;
  }
  return null;
}

function formatAgentIdentity(raw: string): string {
  const trimmed = raw.trim();
  const known = matchKnownSlug(trimmed);
  if (known !== null) return KNOWN_PARTNER_NAMES[known];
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

export function writeInstallBrand(payload: InstallBrandPayload | null | undefined): void {
  if (typeof window === "undefined") return;
  try {
    const resolved = resolveInstallBrand(payload);
    if (resolved === null) {
      window.sessionStorage.removeItem(INSTALL_BRAND_STORAGE_KEY);
      return;
    }
    const stored: InstallBrandPayload = {
      agent_identity: payload?.agent_identity ?? null,
      app_name: payload?.app_name ?? null,
      app_domain: resolved.appDomain,
      app_icon: resolved.appIcon,
    };
    window.sessionStorage.setItem(INSTALL_BRAND_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Best-effort session persistence.
  }
}

export function clearInstallBrand(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(INSTALL_BRAND_STORAGE_KEY);
  } catch {
    // Best-effort cleanup.
  }
}

export function readInstallBrand(): ResolvedInstallBrand | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(INSTALL_BRAND_STORAGE_KEY);
    if (raw === null || raw.length === 0) return null;
    const parsed = JSON.parse(raw) as InstallBrandPayload;
    return resolveInstallBrand(parsed);
  } catch {
    return null;
  }
}

const subscribeNoop = () => () => {};

function readInstallBrandRaw(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(INSTALL_BRAND_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function useStoredInstallBrand(): ResolvedInstallBrand | null {
  const raw = useSyncExternalStore(subscribeNoop, readInstallBrandRaw, () => null);
  if (raw === null || raw.length === 0) return null;
  try {
    return resolveInstallBrand(JSON.parse(raw) as InstallBrandPayload);
  } catch {
    return null;
  }
}

function PartnerMarkSvg({ slug, compact }: { slug: KnownPartnerSlug; compact: boolean }) {
  const size = compact ? 14 : 24;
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
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <path
            d="M16 6v20M6 16h20M9 9l14 14M23 9L9 23"
            stroke="currentColor"
            strokeWidth={compact ? 2.6 : 2.2}
            strokeLinecap="round"
          />
          <circle cx="16" cy="16" r="3" fill="currentColor" />
        </svg>
      );
    case "cursor":
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <path
            d="M16 5.5 26 11.2v9.6L16 26.5 6 20.8v-9.6L16 5.5Z"
            stroke="currentColor"
            strokeWidth={compact ? 2.4 : 2}
            strokeLinejoin="round"
          />
          <path
            d="M16 5.5 26 11.2 16 16.5 6 11.2 16 5.5Z"
            fill="currentColor"
            fillOpacity={0.28}
          />
          <path
            d="M16 16.5v10M16 16.5l10-5.3"
            stroke="currentColor"
            strokeWidth={compact ? 2.2 : 1.9}
            strokeLinecap="round"
          />
        </svg>
      );
    case "codex":
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <path
            d="m9.5 11 5.5 5-5.5 5M16.5 21h6"
            stroke="currentColor"
            strokeWidth={compact ? 2.8 : 2.5}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "opencode":
      return (
        <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
          <rect
            x="6.5"
            y="8"
            width="19"
            height="16"
            rx="3.5"
            stroke="currentColor"
            strokeWidth={compact ? 2.4 : 2.2}
          />
          <path
            d="m12 13.5-2.5 2.5 2.5 2.5M20 13.5l2.5 2.5-2.5 2.5M17.2 12.5l-2.4 7"
            stroke="currentColor"
            strokeWidth={compact ? 2.2 : 2}
            strokeLinecap="round"
            strokeLinejoin="round"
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
        <span>{brand.displayName}</span>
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
        <span>{brand.displayName}</span>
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
