"use client";

import { isThirdPartyVaultsEnabled } from "../lib/feature-flags";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppShell } from "../components/AppShell";
import { errorText } from "../lib/error-text";
import { CardDetails, unlockCard, type RevealedCard } from "../components/CardDetails";
import {
  BitwardenIcon,
  ChevronDownIcon,
  ConsoleServiceIcon,
  CredentialCopyIcon,
  CredentialDotsIcon,
  DeleteIcon,
  DotsIcon,
  EditIcon,
  EyeIcon,
  OnePasswordIcon,
} from "../components/ConsoleIcons";
import { Modal } from "../components/Modal";
import { isTotpFieldName, validateTotpSecret } from "@trusty-squire/vault/totp";
import { ApiError, apiGet, apiPatch, apiPost, timeAgo } from "../lib/api";
import { decodeQrFromImageFile } from "../lib/qr";
import {
  PasskeyNotEnrolledError,
  REVEAL_TIMEOUT_MS,
  REVEAL_TIMEOUT_SECONDS,
  copySecretWithAutoClear,
  deleteCardWithVouchflow,
  deleteCredentialWithVouchflow,
  formatCurrencyAmount,
  formatRevealedFields,
  revealCredentialSessionWithVouchflow,
  revealCredentialWithVouchflow,
} from "../lib/console";
import { parseHostList } from "../lib/hosts";
import { type CardMeta, isLegacyCard } from "../lib/wallet";
import styles from "./console.module.css";

interface Cred {
  id: string;
  reference: string;
  service: string | null;
  label: string;
  field_names: string[];
  key_name: string | null;
  type: string | null;
  allowed_hosts: string[];
  auth_strategy: string | null;
  login_hosts: string[];
  has_totp?: boolean;
  require_vouchflow_for_2fa?: boolean;
  favicon_domain: string | null;
  created_at: string;
  last_retrieved_at: string | null;
  retrieval_count: number;
  rotated_at: string | null;
  last_changed_at: string;
  age_days: number;
  stale: boolean;
}

interface PaymentAuditEvent {
  id: string;
  emitted_at: string;
  merchant?: string;
  amount_cents?: number;
  currency?: string;
  last4?: string;
  payment_status?: string;
  card_ref?: string;
}

interface CompletedCardSpend {
  merchant: string;
  amountCents: number;
  currency: string;
  emittedAt: string;
}

type CardSpendState =
  | { kind: "loading" }
  | { kind: "spend"; spend: CompletedCardSpend }
  | { kind: "none" }
  | { kind: "unavailable" };

interface ToastState {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

const HOST_VALIDATION_ERRORS = new Set([
  "invalid_allowed_host",
  "invalid_login_host",
  "login_hosts_required",
]);

// Explicit completed-payment allowlist: pending approvals, 3DS challenges,
// place-order attempts, expired approvals, and merchant failures never appear
// as completed spends on saved cards.
const COMPLETED_PAYMENT_STATUSES = new Set([
  "merchant_order_confirmed",
  "approved",
  "completed",
  "succeeded",
]);

function isCompletedPaymentStatus(status: string | undefined): boolean {
  if (typeof status !== "string") return false;
  return COMPLETED_PAYMENT_STATUSES.has(status.trim().toLowerCase());
}

interface PaymentAuditPage {
  events?: PaymentAuditEvent[];
  next_before?: string | null;
}

const MAX_PAYMENT_AUDIT_PAGES = 10;

function attributeCardSpends(
  cards: CardMeta[],
  events: PaymentAuditEvent[] | null,
  unresolvedKind: "none" | "unavailable" | "loading" = "none",
): Map<string, CardSpendState> {
  const result = new Map<string, CardSpendState>();
  if (events === null) {
    for (const card of cards) {
      result.set(card.id, { kind: "unavailable" });
    }
    return result;
  }

  const latestByCardId = new Map<string, CompletedCardSpend>();
  const latestUnattributedByLast4 = new Map<string, number>();
  let latestUnattributedNoLast4 = Number.NEGATIVE_INFINITY;

  for (const event of events) {
    if (!isCompletedPaymentStatus(event.payment_status)) continue;
    const merchant = typeof event.merchant === "string" ? event.merchant.trim() : "";
    const currency = typeof event.currency === "string" ? event.currency.trim() : "";
    const amountCents = event.amount_cents;
    if (
      merchant.length === 0 ||
      currency.length === 0 ||
      typeof amountCents !== "number" ||
      !Number.isFinite(amountCents)
    ) {
      continue;
    }

    const emittedMs = Date.parse(event.emitted_at);
    const cardRef = typeof event.card_ref === "string" ? event.card_ref.trim() : "";
    if (cardRef.length > 0) {
      const existing = latestByCardId.get(cardRef);
      if (existing === undefined || emittedMs > Date.parse(existing.emittedAt)) {
        latestByCardId.set(cardRef, {
          merchant,
          amountCents,
          currency,
          emittedAt: event.emitted_at,
        });
      }
      continue;
    }

    // Without a stable card_ref, completed audit rows cannot be reliably
    // attributed to a specific saved card (especially when cards share last4).
    const last4 = typeof event.last4 === "string" ? event.last4.trim() : "";
    if (last4.length > 0) {
      const prev = latestUnattributedByLast4.get(last4);
      if (prev === undefined || emittedMs > prev) {
        latestUnattributedByLast4.set(last4, emittedMs);
      }
    } else if (emittedMs > latestUnattributedNoLast4) {
      latestUnattributedNoLast4 = emittedMs;
    }
  }

  for (const card of cards) {
    const attributed = latestByCardId.get(card.id);
    const attributedMs =
      attributed !== undefined ? Date.parse(attributed.emittedAt) : Number.NEGATIVE_INFINITY;

    const matchingUnattributedMs =
      card.last4 !== null
        ? Math.max(
            latestUnattributedByLast4.get(card.last4) ?? Number.NEGATIVE_INFINITY,
            latestUnattributedNoLast4,
          )
        : Math.max(
            latestUnattributedNoLast4,
            ...Array.from(latestUnattributedByLast4.values()),
          );

    if (matchingUnattributedMs >= attributedMs && matchingUnattributedMs > Number.NEGATIVE_INFINITY) {
      result.set(card.id, { kind: "unavailable" });
    } else if (attributed !== undefined) {
      result.set(card.id, { kind: "spend", spend: attributed });
    } else {
      result.set(card.id, { kind: unresolvedKind });
    }
  }

  return result;
}

function hasUnresolvedCard(cards: CardMeta[], spends: Map<string, CardSpendState>): boolean {
  return cards.some((card) => {
    const state = spends.get(card.id);
    return state === undefined || state.kind === "none" || state.kind === "loading";
  });
}

interface ServiceGroup {
  key: string;
  displayName: string;
  service: string | null;
  faviconDomain: string | null;
  primaryHost: string | undefined;
  totalRetrievals: number;
  latestRetrievedAt: string | null;
  creds: Cred[];
}

function isWebsiteLoginCredential(cred: Pick<Cred, "type" | "auth_strategy">): boolean {
  return cred.type === "username_password" || cred.auth_strategy === "username_password";
}

function getPrimaryHost(cred: Cred): string | undefined {
  const isLogin =
    isWebsiteLoginCredential(cred) ||
    cred.field_names.some((n) => /^(password|pass|passwd|secret)$/i.test(n));
  return isLogin
    ? (cred.login_hosts[0] ?? cred.allowed_hosts[0])
    : (cred.allowed_hosts[0] ?? cred.login_hosts[0]);
}

function groupCredentialsByService(creds: Cred[]): ServiceGroup[] {
  const groups: ServiceGroup[] = [];
  const byKey = new Map<string, ServiceGroup>();

  for (const cred of creds) {
    const trimmed = cred.service?.trim() ?? "";
    const normalized = trimmed.toLowerCase();
    const key = normalized.length > 0 ? `service:${normalized}` : `single:${cred.id}`;
    const host = getPrimaryHost(cred);
    const existing = byKey.get(key);

    if (existing === undefined) {
      const group: ServiceGroup = {
        key,
        displayName: trimmed.length > 0 ? trimmed : "Unknown service",
        service: cred.service,
        faviconDomain: cred.favicon_domain,
        primaryHost: host,
        totalRetrievals: cred.retrieval_count,
        latestRetrievedAt: cred.last_retrieved_at,
        creds: [cred],
      };
      byKey.set(key, group);
      groups.push(group);
      continue;
    }

    existing.creds.push(cred);
    if (existing.faviconDomain === null && cred.favicon_domain !== null) {
      existing.faviconDomain = cred.favicon_domain;
    }
    if (existing.primaryHost === undefined && host !== undefined) {
      existing.primaryHost = host;
    }
    existing.totalRetrievals += cred.retrieval_count;
    if (cred.last_retrieved_at !== null) {
      if (
        existing.latestRetrievedAt === null ||
        Date.parse(cred.last_retrieved_at) > Date.parse(existing.latestRetrievedAt)
      ) {
        existing.latestRetrievedAt = cred.last_retrieved_at;
      }
    }
  }

  return groups;
}

function findCommonLabelPrefix(labels: string[]): string {
  if (labels.length < 2) return "";
  let prefix = labels[0] ?? "";
  for (let i = 1; i < labels.length; i += 1) {
    const label = labels[i] ?? "";
    let j = 0;
    const limit = Math.min(prefix.length, label.length);
    while (j < limit && prefix[j] === label[j]) {
      j += 1;
    }
    prefix = prefix.slice(0, j);
    if (prefix.length === 0) return "";
  }

  // Split cleanly on a delimiter boundary so the distinguishing suffix is readable.
  let cut = -1;
  for (let i = prefix.length - 1; i >= 0; i -= 1) {
    const ch = prefix[i];
    if (ch === "-" || ch === "_" || ch === "/" || ch === ":") {
      cut = i + 1;
      break;
    }
  }
  if (cut < 4) return "";
  const candidate = prefix.slice(0, cut);
  if (labels.some((label) => label.length <= candidate.length)) {
    return "";
  }
  return candidate;
}

function formatCompactUsage(count: number, lastRetrievedAt: string | null): string {
  if (count > 0 && lastRetrievedAt !== null) {
    return `Used ${count}× · ${timeAgo(lastRetrievedAt)}`;
  }
  if (count > 0) {
    return `Used ${count}×`;
  }
  return "Never used";
}

function formatMobileRecency(count: number, lastRetrievedAt: string | null): string {
  if (lastRetrievedAt !== null) {
    return timeAgo(lastRetrievedAt);
  }
  if (count > 0) {
    return `Used ${count}×`;
  }
  return "Never used";
}

export default function VaultPage() {
  const router = useRouter();
  const [creds, setCreds] = useState<Cred[] | null>(null);
  const [cards, setCards] = useState<CardMeta[] | null>(null);
  const [paymentSpends, setPaymentSpends] = useState<Map<string, CardSpendState>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((next: ToastState, durationMs = 5000) => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    setToast(next);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast(null);
    }, durationMs);
  }, []);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    setToast(null);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const [credRes, cardRes, firstPaymentPage] = await Promise.all([
      apiGet<{ credentials: Cred[] }>("/v1/vault/credentials"),
      apiGet<CardMeta[]>("/v1/vault/e2e"),
      apiGet<PaymentAuditPage>("/v1/vault/audit?type=vault.payment_executed&limit=50").catch(
        () => null,
      ),
    ]);
    setCreds(credRes.credentials);
    setCards(cardRes);

    if (firstPaymentPage === null) {
      setPaymentSpends(attributeCardSpends(cardRes, null));
      return;
    }

    const allEvents: PaymentAuditEvent[] = [...(firstPaymentPage.events ?? [])];
    let nextBefore = firstPaymentPage.next_before ?? null;
    let pagesRead = 1;
    let spends = attributeCardSpends(
      cardRes,
      allEvents,
      nextBefore !== null ? "loading" : "none",
    );

    if (cardRes.length > 0 && nextBefore !== null && hasUnresolvedCard(cardRes, spends)) {
      setPaymentSpends(spends);
    }

    // Follow next_before while older pages exist and at least one saved card
    // still has no confirmed/unattributed spend in the pages read so far.
    while (
      cardRes.length > 0 &&
      nextBefore !== null &&
      hasUnresolvedCard(cardRes, spends) &&
      pagesRead < MAX_PAYMENT_AUDIT_PAGES
    ) {
      const cursor = nextBefore;
      const page = await apiGet<PaymentAuditPage>(
        `/v1/vault/audit?type=vault.payment_executed&limit=50&before=${encodeURIComponent(cursor)}`,
      ).catch(() => null);
      if (page === null) {
        // Incomplete history: keep spends already resolved on earlier pages,
        // and show unavailable for any card still unresolved.
        setPaymentSpends(attributeCardSpends(cardRes, allEvents, "unavailable"));
        return;
      }
      allEvents.push(...(page.events ?? []));
      const nextCursor = page.next_before ?? null;
      pagesRead += 1;
      if (nextCursor === cursor) {
        // Defensive guard against a stuck cursor looping forever.
        setPaymentSpends(attributeCardSpends(cardRes, allEvents, "unavailable"));
        return;
      }
      nextBefore = nextCursor;
      spends = attributeCardSpends(
        cardRes,
        allEvents,
        nextBefore !== null ? "loading" : "none",
      );
      if (nextBefore !== null && hasUnresolvedCard(cardRes, spends)) {
        setPaymentSpends(spends);
      }
    }

    setPaymentSpends(
      attributeCardSpends(cardRes, allEvents, nextBefore !== null ? "unavailable" : "none"),
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await load();
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          router.replace("/login?next=/vault");
          return;
        }
        setError(err instanceof Error ? err.message : "Failed to load your vault.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, load]);

  const onDeleted = useCallback(
    (cred: Cred) => {
      setCreds((prev) => prev?.filter((c) => c.id !== cred.id) ?? prev);
      showToast(
        {
          message: `Deleted ${cred.service ?? "credential"}.`,
          actionLabel: "Undo",
          onAction: () => {
            dismissToast();
            void (async () => {
              try {
                await apiPost(`/v1/vault/credentials/${cred.id}/restore`);
                await load();
                showToast({ message: `Restored ${cred.service ?? "credential"}.` });
              } catch {
                await load().catch(() => undefined);
              }
            })();
          },
        },
        8000,
      );
    },
    [dismissToast, load, showToast],
  );

  const onCardDeleted = useCallback(
    (id: string, label: string) => {
      setCards((prev) => prev?.filter((c) => c.id !== id) ?? prev);
      showToast({ message: `Face ID verified — deleted ${label}.` });
    },
    [showToast],
  );

  const onCardRenamed = useCallback(
    (id: string, label: string) => {
      setCards((prev) => prev?.map((c) => (c.id === id ? { ...c, label } : c)) ?? prev);
      showToast({ message: `Renamed card to ${label}.` });
    },
    [showToast],
  );

  const redirectToLogin = useCallback(() => {
    router.replace("/login?next=/vault");
  }, [router]);

  const totalCount =
    creds !== null && cards !== null ? creds.length + cards.length : undefined;
  const serviceGroups = useMemo(
    () => (creds !== null ? groupCredentialsByService(creds) : []),
    [creds],
  );

  return (
    <AppShell vaultCount={totalCount}>
      {toast !== null && (
        <div className={styles.toast} role="status" aria-live="polite">
          <span>{toast.message}</span>
          <div className={styles.toastActions}>
            {toast.actionLabel !== undefined && toast.onAction !== undefined && (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSm}`}
                onClick={toast.onAction}
              >
                {toast.actionLabel}
              </button>
            )}
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              onClick={dismissToast}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      <div className={styles.pageHead}>
        <div>
          <h1 className={styles.pageTitle}>Vault</h1>
          <p className={styles.pageSub}>
            Your payment cards and sealed credentials. Agents use and add silently; spending,
            showing, copying, editing, or deleting requires live Face ID via Vouchflow.
          </p>
        </div>
        <div className={styles.headActions}>
          <Link className={`${styles.btn} ${styles.btnSm}`} href="/vault/card">
            + Add card
          </Link>
          <Link
            className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
            href="/vault/new"
          >
            + Add credential
          </Link>
        </div>
      </div>

      {error !== null && (
        <div className={styles.stateBox}>
          <div className={styles.stateTitle}>Couldn&apos;t load the vault</div>
          <p className={styles.stateSub}>{error}</p>
        </div>
      )}

      {error === null && (creds === null || cards === null) && (
        <div className={styles.stateBox}>
          <p className={styles.stateSub}>Loading…</p>
        </div>
      )}

      {error === null && creds !== null && cards !== null && (
        <>
          {/* 1. Payment Cards */}
          <section className={styles.block} aria-labelledby="payment-cards-heading">
            <div className={styles.blockHead}>
              <h2 className={styles.blockTitle} id="payment-cards-heading">
                Payment Cards
              </h2>
              <span className={styles.blockNote}>
                Passkey-sealed on your device · Face ID required on every spend
              </span>
            </div>

            {cards.length === 0 ? (
              <div className={styles.emptyBox}>
                <p className={styles.emptyCopy}>
                  No card yet — add one so agents can pay on your behalf.
                </p>
                <Link className={`${styles.btn} ${styles.btnSm}`} href="/vault/card">
                  Add card
                </Link>
              </div>
            ) : (
              <div className={styles.list}>
                {cards.map((card) => (
                  <CardRow
                    key={card.id}
                    card={card}
                    spendState={paymentSpends.get(card.id) ?? { kind: "loading" }}
                    onDeleted={onCardDeleted}
                    onRenamed={onCardRenamed}
                    onUnauthorized={redirectToLogin}
                  />
                ))}
              </div>
            )}
          </section>

          {/* 2. Credentials + External Password Managers Jump Bar */}
          <section className={styles.block} aria-labelledby="credentials-heading">
            <div className={styles.blockHead}>
              <h2 className={styles.blockTitle} id="credentials-heading">
                Credentials
              </h2>
              {creds.length > 0 ? (
                <span className={styles.credCountNote}>
                  {`${serviceGroups.length} ${serviceGroups.length === 1 ? "service" : "services"} · ${creds.length} ${creds.length === 1 ? "key" : "keys"}`}
                </span>
              ) : (
                <span className={styles.blockNote}>
                  Stored in Squire Vault · Show or Copy verifies Face ID &amp; logs to Activity
                </span>
              )}
            </div>

            {isThirdPartyVaultsEnabled() && (
              <div className={styles.pmBar}>
                <div className={styles.pmLeft}>
                  <span className={styles.pmLabel}>
                    Already keep logins in another password manager?
                  </span>
                  <span className={styles.pmSub}>
                    Your local broker routes 1Password and Bitwarden references on your host
                    without copying secrets to Squire Cloud.
                  </span>
                </div>
                <div className={styles.pmChips}>
                  <Link
                    className={styles.pmChip}
                    href="/vault/settings?pm=onepassword#pm-onepassword"
                  >
                    <OnePasswordIcon size={16} />
                    <span>1Password · op://</span>
                  </Link>
                  <Link
                    className={styles.pmChip}
                    href="/vault/settings?pm=bitwarden#pm-bitwarden"
                  >
                    <BitwardenIcon size={16} />
                    <span>Bitwarden · bw://</span>
                  </Link>
                </div>
              </div>
            )}

            {creds.length === 0 ? (
              <div className={styles.emptyBox}>
                <p className={styles.emptyCopy}>
                  No credentials yet — pair a CLI and let your squire collect one, or{" "}
                  <Link href="/vault/new">add one by hand</Link>.
                </p>
              </div>
            ) : (
              <div className={styles.credLedger}>
                {serviceGroups.map((group) =>
                  group.creds.length === 1 ? (
                    <SingleCredentialRow
                      key={group.creds[0]!.id}
                      cred={group.creds[0]!}
                      onDeleted={onDeleted}
                      onChanged={() => {
                        void load();
                      }}
                      onToast={(message) => showToast({ message })}
                      onUnauthorized={redirectToLogin}
                    />
                  ) : (
                    <GroupedServiceRow
                      key={group.key}
                      group={group}
                      onDeleted={onDeleted}
                      onChanged={() => {
                        void load();
                      }}
                      onToast={(message) => showToast({ message })}
                      onUnauthorized={redirectToLogin}
                    />
                  ),
                )}
              </div>
            )}
          </section>
        </>
      )}
    </AppShell>
  );
}

interface RowMenuItem {
  key: string;
  label: string;
  onClick: () => void;
  danger?: boolean;
}

function OverflowMenu({
  items,
  label,
  disabled,
}: {
  items: RowMenuItem[];
  label: string;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent): void => {
      if (wrapRef.current !== null && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={styles.menuWrap} ref={wrapRef}>
      <button
        type="button"
        className={`${styles.btn} ${styles.btnSm} ${styles.btnIcon}`}
        aria-label={label}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <DotsIcon size={15} />
      </button>
      {open && (
        <div className={styles.menuPop} role="menu">
          {items.map((it) => (
            <button
              key={it.key}
              type="button"
              role="menuitem"
              className={`${styles.menuItem}${it.danger === true ? ` ${styles.menuItemDanger}` : ""}`}
              onClick={() => {
                setOpen(false);
                it.onClick();
              }}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function CardRow({
  card,
  spendState,
  onDeleted,
  onRenamed,
  onUnauthorized,
}: {
  card: CardMeta;
  spendState: CardSpendState;
  onDeleted: (id: string, label: string) => void;
  onRenamed: (id: string, label: string) => void;
  onUnauthorized: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [labelDraft, setLabelDraft] = useState(card.label);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [revealed, setRevealed] = useState<RevealedCard | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; needsEnroll: boolean } | null>(null);
  const legacy = isLegacyCard(card);

  async function revealOrHide() {
    if (revealed) {
      setRevealed(null);
      return;
    }
    if (revealing || busy) return;
    setEditing(false);
    setConfirmDelete(false);
    setRevealing(true);
    setError(null);
    try {
      setRevealed(await unlockCard(card.id));
    } catch (err) {
      setError({ message: errorText(err, "Couldn't reveal this card."), needsEnroll: false });
    } finally {
      setRevealing(false);
    }
  }

  const cancelEdit = useCallback(() => {
    setEditing(false);
    setLabelDraft(card.label);
    setError(null);
  }, [card.label]);

  const saveLabel = useCallback(async () => {
    const next = labelDraft.trim();
    if (next === "" || next === card.label) {
      cancelEdit();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiPatch(`/v1/vault/e2e/${card.id}/label`, { label: next });
      onRenamed(card.id, next);
      setEditing(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError({
        message: err instanceof Error ? err.message : "Couldn't rename this card.",
        needsEnroll: false,
      });
    } finally {
      setBusy(false);
    }
  }, [labelDraft, card.id, card.label, cancelEdit, onRenamed, onUnauthorized]);

  const del = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteCardWithVouchflow(card.id);
      onDeleted(card.id, card.label);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError({
        message: err instanceof Error ? err.message : "Couldn't delete this card.",
        needsEnroll: err instanceof PasskeyNotEnrolledError,
      });
      setBusy(false);
      setConfirmDelete(false);
    }
  }, [card.id, card.label, onDeleted, onUnauthorized]);

  const cardDisplayTitle = legacy
    ? card.label
    : `${card.brand !== null ? `${card.brand} ` : ""}•••• ${card.last4}`;

  const subText = legacy
    ? "Re-add to show ••••"
    : spendState.kind === "loading"
      ? "Loading spend history…"
      : spendState.kind === "spend"
        ? `Last approved spend ${timeAgo(spendState.spend.emittedAt)} · ${spendState.spend.merchant} (${formatCurrencyAmount(spendState.spend.amountCents, spendState.spend.currency)})`
        : spendState.kind === "unavailable"
          ? "Last approved spend unavailable"
          : "No approved spends yet";

  return (
    <div className={styles.rowStack}>
      <div className={`${styles.rowTop} ${styles.cardRowTop}`}>
        <div className={styles.rowMain}>
          <div className={styles.rowCopy}>
            <div className={styles.rowTitle}>
              <button
                type="button"
                className={styles.rowTitleBtn}
                aria-expanded={revealed !== null}
                disabled={revealing || (busy && !revealed)}
                aria-label={`Details for ${card.label}`}
                onClick={revealOrHide}
              >
                <span>{cardDisplayTitle}</span>
              </button>
              {!legacy && <span className={`${styles.tag} ${styles.tagMuted}`}>{card.label}</span>}
            </div>
            <div className={styles.rowSub}>{subText}</div>
          </div>
        </div>
        <div className={styles.rowEnd}>
          <OverflowMenu
            disabled={revealing || busy}
            label={`Actions for ${card.label}`}
            items={[
              {
                key: "details",
                label: revealed ? "Hide details" : "Show details",
                onClick: revealOrHide,
              },
              {
                key: "rename",
                label: "Rename card",
                onClick: () => {
                  setRevealed(null);
                  setLabelDraft(card.label);
                  setConfirmDelete(false);
                  setEditing(true);
                },
              },
              {
                key: "delete",
                label: "Delete card",
                onClick: () => {
                  setEditing(false);
                  setRevealed(null);
                  setConfirmDelete(true);
                },
                danger: true,
              },
            ]}
          />
        </div>
      </div>

      {revealing && <div className={styles.rowSub} role="status">Revealing…</div>}
      {revealed && (
        <div className={styles.inlineBox}>
          <CardDetails card={card} revealed={revealed} onHide={revealOrHide} />
        </div>
      )}

      {editing && (
        <div className={styles.inlineBox}>
          <div className={styles.inlineFormRow}>
            <input
              className={styles.inlineInput}
              value={labelDraft}
              autoFocus
              maxLength={256}
              aria-label="Card label"
              onChange={(e) => setLabelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void saveLabel();
                if (e.key === "Escape") cancelEdit();
              }}
            />
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
              onClick={() => void saveLabel()}
              disabled={busy}
            >
              {busy ? "Saving…" : "Save"}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              onClick={cancelEdit}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {confirmDelete && (
        <div className={styles.inlineBox}>
          <div className={styles.inlineFormRow}>
            <span className={styles.rowSub}>
              Delete this card? Verifies Face ID via Vouchflow.
            </span>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger} ${styles.btnSm}`}
              onClick={() => void del()}
              disabled={busy}
            >
              {busy ? "Verifying…" : "Delete"}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnSm}`}
              onClick={() => setConfirmDelete(false)}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {error !== null && (
        <div className={styles.inlineAlert} role="alert">
          <span>{error.message}</span>
          {error.needsEnroll && (
            <Link
              className={styles.inlineAlertLink}
              href="/vault/settings#biometric-approval"
            >
              Enroll this device
            </Link>
          )}
        </div>
      )}
    </div>
  );
}

function CredentialOverflowMenu({
  label,
  iconSize = 16,
  disabled = false,
  isRevealed,
  triggerRef: externalTriggerRef,
  onOpenChange,
  onShow,
  onCopy,
  onEdit,
  onDelete,
}: {
  label: string;
  iconSize?: number;
  disabled?: boolean;
  isRevealed: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  onOpenChange?: (open: boolean) => void;
  onShow: () => void;
  onCopy: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const internalTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusRef = useRef<"first" | "last" | null>(null);

  const updateOpen = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      updateOpen(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [triggerRef, updateOpen],
  );

  const focusItem = useCallback((index: number) => {
    const enabled = itemRefs.current.filter(
      (el): el is HTMLButtonElement => el !== null && !el.disabled,
    );
    if (enabled.length === 0) return;
    const target = enabled[((index % enabled.length) + enabled.length) % enabled.length];
    target?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const focusIntent = pendingFocusRef.current ?? "first";
    pendingFocusRef.current = null;
    const enabled = itemRefs.current.filter(
      (el): el is HTMLButtonElement => el !== null && !el.disabled,
    );
    if (enabled.length > 0) {
      const target = focusIntent === "last" ? enabled[enabled.length - 1] : enabled[0];
      target?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent): void => {
      if (wrapRef.current !== null && !wrapRef.current.contains(e.target as Node)) {
        closeMenu(false);
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu(true);
      }
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, closeMenu]);

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      pendingFocusRef.current = "first";
      updateOpen(true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      pendingFocusRef.current = "last";
      updateOpen(true);
    }
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = itemRefs.current.filter(
      (el): el is HTMLButtonElement => el !== null && !el.disabled,
    );
    if (enabled.length === 0) return;
    const currentIndex = enabled.indexOf(document.activeElement as HTMLButtonElement);

    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusItem(currentIndex < 0 ? 0 : currentIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusItem(currentIndex < 0 ? enabled.length - 1 : currentIndex - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusItem(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusItem(enabled.length - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  };

  const run = (fn: () => void) => {
    closeMenu(false);
    fn();
  };

  return (
    <div className={styles.credMenuWrap} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.credIconBtn}${open ? ` ${styles.credIconBtnActive}` : ""}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onKeyDown={onTriggerKeyDown}
        onClick={() => {
          if (!open) {
            pendingFocusRef.current = "first";
            updateOpen(true);
          } else {
            closeMenu(false);
          }
        }}
      >
        <CredentialDotsIcon size={iconSize} />
      </button>
      {open && (
        <div className={styles.credMenuPop} role="menu" onKeyDown={onMenuKeyDown}>
          <button
            ref={(el) => {
              itemRefs.current[0] = el;
            }}
            type="button"
            role="menuitem"
            className={styles.credMenuItem}
            disabled={disabled}
            onClick={() => run(onShow)}
          >
            <EyeIcon size={14} />
            <span>{isRevealed ? "Hide" : "Show"}</span>
          </button>
          <button
            ref={(el) => {
              itemRefs.current[1] = el;
            }}
            type="button"
            role="menuitem"
            className={styles.credMenuItem}
            disabled={disabled}
            onClick={() => run(onCopy)}
          >
            <CredentialCopyIcon size={14} />
            <span>Copy</span>
          </button>
          <div className={styles.credMenuDiv} role="separator" />
          <button
            ref={(el) => {
              itemRefs.current[2] = el;
            }}
            type="button"
            role="menuitem"
            className={styles.credMenuItem}
            disabled={disabled}
            onClick={() => run(onEdit)}
          >
            <EditIcon size={14} />
            <span>Edit</span>
          </button>
          <div className={styles.credMenuDiv} role="separator" />
          <button
            ref={(el) => {
              itemRefs.current[3] = el;
            }}
            type="button"
            role="menuitem"
            className={styles.credMenuItem}
            disabled={disabled}
            onClick={() => run(onDelete)}
          >
            <DeleteIcon size={14} />
            <span>Delete</span>
          </button>
        </div>
      )}
    </div>
  );
}

interface CredentialEditSession {
  fields: Record<string, string>;
  editToken: string | null;
}

function useCredentialActions({
  cred,
  onDeleted,
  onChanged,
  onToast,
  onUnauthorized,
}: {
  cred: Cred;
  onDeleted: (cred: Cred) => void;
  onChanged: () => void;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const [revealedFields, setRevealedFields] = useState<Record<string, string> | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [fallbackCopyNeeded, setFallbackCopyNeeded] = useState(false);
  const [busyAction, setBusyAction] = useState<null | "show" | "copy" | "edit">(null);
  const [rowError, setRowError] = useState<{ message: string; needsEnroll: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editSession, setEditSession] = useState<CredentialEditSession | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const revealExpiresAtRef = useRef<number | null>(null);
  const hideIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const name = cred.service?.trim() || "Unknown service";

  const hideSecret = useCallback(() => {
    if (hideIntervalRef.current !== null) {
      clearInterval(hideIntervalRef.current);
      hideIntervalRef.current = null;
    }
    revealExpiresAtRef.current = null;
    if (!mountedRef.current) return;
    setRevealedFields(null);
    setSecondsLeft(0);
    setFallbackCopyNeeded(false);
  }, []);

  // Elapsed-time deadline check so background tab timer throttling can never
  // extend secret visibility past 30s.
  const syncRevealDeadline = useCallback(() => {
    if (!mountedRef.current) return;
    const expiresAt = revealExpiresAtRef.current;
    if (expiresAt === null) return;
    const remainingMs = expiresAt - Date.now();
    if (remainingMs <= 0) {
      hideSecret();
    } else {
      setSecondsLeft(Math.ceil(remainingMs / 1000));
    }
  }, [hideSecret]);

  const startRevealCountdown = useCallback(
    (fields: Record<string, string>, showFallbackCopy = false) => {
      if (!mountedRef.current) return;
      if (hideIntervalRef.current !== null) {
        clearInterval(hideIntervalRef.current);
      }
      revealExpiresAtRef.current = Date.now() + REVEAL_TIMEOUT_MS;
      setRevealedFields(fields);
      setSecondsLeft(REVEAL_TIMEOUT_SECONDS);
      setFallbackCopyNeeded(showFallbackCopy);
      hideIntervalRef.current = setInterval(syncRevealDeadline, 250);
    },
    [syncRevealDeadline],
  );

  useEffect(() => {
    mountedRef.current = true;
    const onVisibilityChange = () => {
      syncRevealDeadline();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      revealExpiresAtRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (hideIntervalRef.current !== null) {
        clearInterval(hideIntervalRef.current);
        hideIntervalRef.current = null;
      }
    };
  }, [syncRevealDeadline]);

  const handleAuthError = useCallback(
    (err: unknown) => {
      if (!mountedRef.current) return;
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      if (err instanceof PasskeyNotEnrolledError) {
        setRowError({ message: err.message, needsEnroll: true });
        return;
      }
      setRowError({
        message: err instanceof Error ? err.message : "Biometric verification failed.",
        needsEnroll: false,
      });
    },
    [onUnauthorized],
  );

  const onShow = useCallback(async () => {
    if (revealedFields !== null) {
      hideSecret();
      return;
    }
    const seq = ++requestSeqRef.current;
    setBusyAction("show");
    setRowError(null);
    try {
      const fields = await revealCredentialWithVouchflow(
        cred.reference,
        `Show ${name} in Trusty Squire web console`,
      );
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      startRevealCountdown(fields, false);
      onToast(
        `Face ID verified — ${name} visible for ${REVEAL_TIMEOUT_SECONDS}s (logged to Activity).`,
      );
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      handleAuthError(err);
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [
    cred.reference,
    handleAuthError,
    hideSecret,
    name,
    onToast,
    revealedFields,
    startRevealCountdown,
  ]);

  // Primary Copy ALWAYS runs a fresh Vouchflow fetch-approval ceremony (never
  // reuses previously revealed state) so every primary Copy is live-verified
  // and independently audited.
  const onCopy = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setBusyAction("copy");
    setRowError(null);
    let freshFields: Record<string, string> | null = null;
    try {
      const result = await copySecretWithAutoClear(async () => {
        const resolved = await revealCredentialWithVouchflow(
          cred.reference,
          `Copy ${name} in Trusty Squire web console`,
        );
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          throw new DOMException("Row unmounted before copy completed", "AbortError");
        }
        freshFields = resolved;
        return formatRevealedFields(resolved);
      });
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (result.copied) {
        onToast(
          `Face ID verified — copied ${name} (clipboard auto-clears in 30s, logged to Activity).`,
        );
      } else if (freshFields !== null) {
        // Browser expired transient user activation after Face ID (e.g. Safari).
        // Open the 30s reveal strip with an explicit one-tap Copy now button.
        startRevealCountdown(freshFields, true);
        onToast(
          `Face ID verified — click "Copy now" below to copy ${name} (visible for ${REVEAL_TIMEOUT_SECONDS}s).`,
        );
      }
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      handleAuthError(err);
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [cred.reference, handleAuthError, name, onToast, startRevealCountdown]);

  // Fallback Copy now reuses ONLY the already-approved secret from a failed
  // clipboard write so the user can complete the write inside a fresh gesture.
  const onFallbackCopyNow = useCallback(async () => {
    if (revealedFields === null) return;
    const text = formatRevealedFields(revealedFields);
    try {
      const result = await copySecretWithAutoClear(async () => text);
      if (!mountedRef.current) return;
      if (result.copied) {
        setFallbackCopyNeeded(false);
        onToast(`Copied ${name} (clipboard auto-clears in 30s).`);
      } else {
        setRowError({
          message:
            "Clipboard access was blocked by the browser. Select the secret above to copy.",
          needsEnroll: false,
        });
      }
    } catch {
      if (!mountedRef.current) return;
      setRowError({
        message: "Clipboard access was blocked by the browser. Select the secret above to copy.",
        needsEnroll: false,
      });
    }
  }, [name, onToast, revealedFields]);

  // Opening Edit runs ONE live Vouchflow Face ID ceremony, decrypts all active
  // fields, and opens the unified Edit modal with the KMS-sealed edit_token so
  // clicking Save commits both fields and metadata with zero second prompt.
  const onEdit = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setBusyAction("edit");
    setRowError(null);
    try {
      const revealed = await revealCredentialSessionWithVouchflow(
        cred.reference,
        `Edit ${name}`,
      );
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setEditSession({
        fields: revealed.fields,
        editToken: revealed.editToken,
      });
    } catch (err) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      handleAuthError(err);
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  }, [cred.reference, handleAuthError, name]);

  return {
    name,
    revealedFields,
    secondsLeft,
    fallbackCopyNeeded,
    busyAction,
    rowError,
    confirmDelete,
    setConfirmDelete,
    editSession,
    setEditSession,
    hideSecret,
    onShow,
    onCopy,
    onEdit,
    onFallbackCopyNow,
    onDeleted,
    onChanged,
    onToast,
    onUnauthorized,
  };
}

function CredentialActionFeedback({
  cred,
  actions,
  panelClassName,
  returnFocusRef,
}: {
  cred: Cred;
  actions: ReturnType<typeof useCredentialActions>;
  panelClassName: string;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const entries = actions.revealedFields !== null ? Object.entries(actions.revealedFields) : [];
  const multiField = entries.length > 1;
  const hasInlinePanel = actions.revealedFields !== null || actions.rowError !== null;

  return (
    <>
      {hasInlinePanel && (
        <div className={panelClassName}>
          {actions.revealedFields !== null && (
            <div
              className={styles.revealStrip}
              role="region"
              aria-label={`Revealed secret for ${actions.name}`}
            >
              <div className={styles.revealVals}>
                {entries.map(([fieldName, val]) => (
                  <div className={styles.revealLine} key={fieldName}>
                    {multiField && <span className={styles.revealFieldName}>{fieldName}</span>}
                    <span className={styles.revealVal}>{val}</span>
                  </div>
                ))}
              </div>
              <span className={styles.revealMeta}>
                <span>Hides in {actions.secondsLeft}s</span>
                {actions.fallbackCopyNeeded && (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary} ${styles.btnSm}`}
                    onClick={() => void actions.onFallbackCopyNow()}
                  >
                    Copy now
                  </button>
                )}
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnSm}`}
                  onClick={actions.hideSecret}
                >
                  Hide
                </button>
              </span>
            </div>
          )}

          {actions.rowError !== null && (
            <div className={styles.inlineAlert} role="alert">
              <span>{actions.rowError.message}</span>
              {actions.rowError.needsEnroll && (
                <Link
                  className={styles.inlineAlertLink}
                  href="/vault/settings#biometric-approval"
                >
                  Enroll this device
                </Link>
              )}
            </div>
          )}
        </div>
      )}

      {actions.confirmDelete && (
        <DeleteModal
          cred={cred}
          returnFocusRef={returnFocusRef}
          onClose={() => actions.setConfirmDelete(false)}
          onDeleted={() => {
            actions.setConfirmDelete(false);
            actions.hideSecret();
            actions.onDeleted(cred);
          }}
          onUnauthorized={actions.onUnauthorized}
        />
      )}

      {actions.editSession !== null && (
        <EditCredentialModal
          cred={cred}
          initialFields={actions.editSession.fields}
          editToken={actions.editSession.editToken}
          returnFocusRef={returnFocusRef}
          onClose={() => actions.setEditSession(null)}
          onSaved={() => {
            actions.setEditSession(null);
            actions.hideSecret();
            actions.onToast(`Updated ${actions.name}.`);
            actions.onChanged();
          }}
          onUnauthorized={actions.onUnauthorized}
        />
      )}
    </>
  );
}

function SingleCredentialRow({
  cred,
  onDeleted,
  onChanged,
  onToast,
  onUnauthorized,
}: {
  cred: Cred;
  onDeleted: (cred: Cred) => void;
  onChanged: () => void;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const [detailOpen, setDetailOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [nameTruncated, setNameTruncated] = useState(false);
  const svcNameRef = useRef<HTMLSpanElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);

  const measureNameTruncated = useCallback(() => {
    const el = svcNameRef.current;
    if (el === null) return;
    setNameTruncated(el.scrollWidth > el.clientWidth + 1);
  }, []);

  useEffect(() => {
    if (!detailOpen) return;
    window.addEventListener("resize", measureNameTruncated);
    return () => {
      window.removeEventListener("resize", measureNameTruncated);
    };
  }, [detailOpen, measureNameTruncated]);

  const actions = useCredentialActions({
    cred,
    onDeleted,
    onChanged,
    onToast,
    onUnauthorized,
  });

  const primaryHost = getPrimaryHost(cred);
  const compactUsage = formatCompactUsage(cred.retrieval_count, cred.last_retrieved_at);
  const mobileRecency = formatMobileRecency(cred.retrieval_count, cred.last_retrieved_at);
  const usageSummaryLong =
    cred.retrieval_count > 0
      ? `Used ${cred.retrieval_count} ${cred.retrieval_count === 1 ? "time" : "times"}`
      : "Never used";
  const lastUsedText =
    cred.last_retrieved_at !== null ? `Last used ${timeAgo(cred.last_retrieved_at)}` : null;

  return (
    <div className={`${styles.credItem}${menuOpen ? ` ${styles.credItemElevated}` : ""}`}>
      <div className={`${styles.credRow}${menuOpen ? ` ${styles.credRowActive}` : ""}`}>
        <button
          type="button"
          className={styles.credRowTrigger}
          aria-expanded={detailOpen}
          onClick={() => {
            measureNameTruncated();
            setDetailOpen((v) => !v);
          }}
        >
          <span className={styles.credSvcCell}>
            <ConsoleServiceIcon
              service={cred.service}
              domain={cred.favicon_domain}
              iconClassName={styles.credSvcIco}
              monogramClassName={styles.credSvcMonogram}
              imgClassName={styles.credSvcImg}
            />
            <span className={styles.credSvcCopy}>
              <span className={styles.credTopLine}>
                <span ref={svcNameRef} className={styles.credSvcName} title={actions.name}>
                  {actions.name}
                </span>
                {cred.label !== "default" && (
                  <span className={styles.credMutedRef} title={cred.label}>
                    {cred.label}
                  </span>
                )}
                {cred.has_totp === true && (
                  <span className={`${styles.tag} ${styles.tagMuted}`}>2FA</span>
                )}
              </span>
              <span className={styles.credMobileMeta}>
                {primaryHost !== undefined && (
                  <>
                    <span className={styles.credMobileHost}>{primaryHost}</span>
                    <span className={styles.credMetaSep} aria-hidden="true">
                      ·
                    </span>
                  </>
                )}
                <span className={styles.credMetaKeep}>{mobileRecency}</span>
              </span>
            </span>
          </span>
          <span className={styles.credHostCol}>{primaryHost ?? ""}</span>
          <span className={styles.credUsageCol}>{compactUsage}</span>
        </button>

        <div className={styles.credEnd}>
          <CredentialOverflowMenu
            label={`Actions for ${actions.name}`}
            disabled={actions.busyAction !== null}
            isRevealed={actions.revealedFields !== null}
            triggerRef={menuTriggerRef}
            onOpenChange={setMenuOpen}
            onShow={() => void actions.onShow()}
            onCopy={() => void actions.onCopy()}
            onEdit={() => void actions.onEdit()}
            onDelete={() => actions.setConfirmDelete(true)}
          />
        </div>
      </div>

      {detailOpen && (
        <div className={styles.credDetailKv}>
          {nameTruncated && (
            <>
              <span className={styles.credDetailK}>Service</span>
              <span className={styles.credDetailV}>{actions.name}</span>
            </>
          )}
          {cred.label !== "default" && (
            <>
              <span className={styles.credDetailK}>Label</span>
              <span className={styles.credDetailV}>{cred.label}</span>
            </>
          )}
          {primaryHost !== undefined && (
            <>
              <span className={styles.credDetailK}>Host</span>
              <span className={styles.credDetailV}>{primaryHost}</span>
            </>
          )}
          <span className={styles.credDetailK}>Usage</span>
          <span className={styles.credDetailV}>
            {usageSummaryLong}
            {lastUsedText !== null ? ` · ${lastUsedText}` : ""}
          </span>
        </div>
      )}

      <CredentialActionFeedback
        cred={cred}
        actions={actions}
        panelClassName={styles.credInlinePanel}
        returnFocusRef={menuTriggerRef}
      />
    </div>
  );
}

function GroupedServiceRow({
  group,
  onDeleted,
  onChanged,
  onToast,
  onUnauthorized,
}: {
  group: ServiceGroup;
  onDeleted: (cred: Cred) => void;
  onChanged: () => void;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [openMenuCredId, setOpenMenuCredId] = useState<string | null>(null);
  const [nameTruncated, setNameTruncated] = useState(false);
  const svcNameRef = useRef<HTMLSpanElement>(null);

  const measureNameTruncated = useCallback(() => {
    const el = svcNameRef.current;
    if (el === null) return;
    setNameTruncated(el.scrollWidth > el.clientWidth + 1);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    window.addEventListener("resize", measureNameTruncated);
    return () => {
      window.removeEventListener("resize", measureNameTruncated);
    };
  }, [expanded, measureNameTruncated]);

  const compactUsage = formatCompactUsage(group.totalRetrievals, group.latestRetrievedAt);
  const mobileRecency = formatMobileRecency(group.totalRetrievals, group.latestRetrievedAt);

  const subLabels = useMemo(
    () => group.creds.map((c) => (c.label !== "default" ? c.label : (c.key_name ?? "default"))),
    [group.creds],
  );
  const commonPrefix = useMemo(() => findCommonLabelPrefix(subLabels), [subLabels]);

  return (
    <div
      className={`${styles.credItem}${openMenuCredId !== null ? ` ${styles.credItemElevated}` : ""}`}
    >
      <button
        type="button"
        className={styles.credGroupTrigger}
        aria-expanded={expanded}
        onClick={() => {
          measureNameTruncated();
          setExpanded((v) => !v);
        }}
      >
        <span className={styles.credSvcCell}>
          <ConsoleServiceIcon
            service={group.service}
            domain={group.faviconDomain}
            iconClassName={styles.credSvcIco}
            monogramClassName={styles.credSvcMonogram}
            imgClassName={styles.credSvcImg}
          />
          <span className={styles.credSvcCopy}>
            <span className={styles.credTopLine}>
              <span ref={svcNameRef} className={styles.credSvcName} title={group.displayName}>
                {group.displayName}
              </span>
              <span className={styles.credGroupCount}>{`${group.creds.length} keys`}</span>
            </span>
            <span className={styles.credMobileMeta}>
              {group.primaryHost !== undefined && (
                <>
                  <span className={styles.credMobileHost}>{group.primaryHost}</span>
                  <span className={styles.credMetaSep} aria-hidden="true">
                    ·
                  </span>
                </>
              )}
              <span className={styles.credMetaKeep}>{mobileRecency}</span>
            </span>
          </span>
        </span>
        <span className={styles.credHostCol}>{group.primaryHost ?? ""}</span>
        <span className={styles.credUsageCol}>{compactUsage}</span>
        <span className={styles.credEnd}>
          <span
            className={`${styles.credChev}${expanded ? ` ${styles.credChevOpen}` : ""}`}
            aria-hidden="true"
          >
            <ChevronDownIcon size={16} />
          </span>
        </span>
      </button>

      {expanded && (
        <div className={styles.credShelf}>
          {nameTruncated && (
            <div className={styles.credShelfService}>
              <span className={styles.credDetailK}>Service</span>
              <span className={styles.credDetailV}>{group.displayName}</span>
            </div>
          )}
          {group.creds.map((cred, index) => (
            <GroupedSubRow
              key={cred.id}
              cred={cred}
              groupName={group.displayName}
              displayLabel={subLabels[index] ?? cred.label}
              commonPrefix={commonPrefix}
              groupHost={group.primaryHost}
              menuOpen={openMenuCredId === cred.id}
              onMenuOpenChange={(isOpen) =>
                setOpenMenuCredId((prev) =>
                  isOpen ? cred.id : prev === cred.id ? null : prev,
                )
              }
              onDeleted={onDeleted}
              onChanged={onChanged}
              onToast={onToast}
              onUnauthorized={onUnauthorized}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function GroupedSubRow({
  cred,
  groupName,
  displayLabel,
  commonPrefix,
  groupHost,
  menuOpen,
  onMenuOpenChange,
  onDeleted,
  onChanged,
  onToast,
  onUnauthorized,
}: {
  cred: Cred;
  groupName: string;
  displayLabel: string;
  commonPrefix: string;
  groupHost: string | undefined;
  menuOpen: boolean;
  onMenuOpenChange: (open: boolean) => void;
  onDeleted: (cred: Cred) => void;
  onChanged: () => void;
  onToast: (message: string) => void;
  onUnauthorized: () => void;
}) {
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const actions = useCredentialActions({
    cred,
    onDeleted,
    onChanged,
    onToast,
    onUnauthorized,
  });

  const host = getPrimaryHost(cred);
  const showHost = host !== undefined && host !== groupHost;
  const compactUsage = formatCompactUsage(cred.retrieval_count, cred.last_retrieved_at);
  const hasSharedPrefix = commonPrefix.length > 0 && displayLabel.startsWith(commonPrefix);
  const suffix = hasSharedPrefix ? displayLabel.slice(commonPrefix.length) : displayLabel;

  return (
    <div className={`${styles.credSubItem}${menuOpen ? ` ${styles.credItemElevated}` : ""}`}>
      <div className={`${styles.credSubRow}${menuOpen ? ` ${styles.credSubRowActive}` : ""}`}>
        <span className={styles.credSubBranch} aria-hidden="true" />
        <div className={styles.credSubMain}>
          <span className={styles.credSubLabel} title={displayLabel}>
            {hasSharedPrefix && (
              <span className={styles.credSubLabelPrefix}>{commonPrefix}</span>
            )}
            {suffix}
            {cred.has_totp === true && (
              <>
                {" "}
                <span className={`${styles.tag} ${styles.tagMuted}`}>2FA</span>
              </>
            )}
          </span>
          <span className={styles.credSubMeta}>
            {showHost && (
              <>
                <span>{host}</span>
                <span className={styles.credMetaSep} aria-hidden="true">
                  ·
                </span>
              </>
            )}
            <span>{compactUsage}</span>
          </span>
        </div>
        <CredentialOverflowMenu
          label={`Actions for ${groupName} (${displayLabel})`}
          iconSize={15}
          disabled={actions.busyAction !== null}
          isRevealed={actions.revealedFields !== null}
          triggerRef={menuTriggerRef}
          onOpenChange={onMenuOpenChange}
          onShow={() => void actions.onShow()}
          onCopy={() => void actions.onCopy()}
          onEdit={() => void actions.onEdit()}
          onDelete={() => actions.setConfirmDelete(true)}
        />
      </div>

      <CredentialActionFeedback
        cred={cred}
        actions={actions}
        panelClassName={styles.credSubInlinePanel}
        returnFocusRef={menuTriggerRef}
      />
    </div>
  );
}

function DeleteModal({
  cred,
  returnFocusRef,
  onClose,
  onDeleted,
  onUnauthorized,
}: {
  cred: Cred;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onDeleted: () => void;
  onUnauthorized: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; needsEnroll: boolean } | null>(null);

  const del = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await deleteCredentialWithVouchflow(cred.reference);
      onDeleted();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setError({
        message: err instanceof Error ? err.message : "Delete failed.",
        needsEnroll: err instanceof PasskeyNotEnrolledError,
      });
      setBusy(false);
    }
  }, [cred.reference, onDeleted, onUnauthorized]);

  return (
    <Modal
      title={`Delete ${cred.service ?? "credential"}?`}
      subtitle="Verifies Face ID via Vouchflow before soft-deleting. Your squire and agents lose access right away, and you can undo immediately."
      onClose={onClose}
      preventClose={busy}
      returnFocusRef={returnFocusRef}
    >
      <div className="form">
        {error !== null && (
          <div className="form-err" role="alert">
            {error.message}{" "}
            {error.needsEnroll && (
              <Link href="/vault/settings#biometric-approval">Enroll this device</Link>
            )}
          </div>
        )}
        <div className="form-actions">
          <button className="btn-deny" type="button" onClick={() => void del()} disabled={busy}>
            {busy ? "Verifying…" : "Delete credential"}
          </button>
          <button className="btn-secondary" type="button" onClick={onClose} disabled={busy}>
            Keep it
          </button>
        </div>
      </div>
    </Modal>
  );
}

interface EditFieldRow {
  id: string;
  name: string;
  value: string;
  touched: boolean;
  originalName?: string;
}

interface EditFieldsValidation {
  error: string | null;
  invalidNameIds: Set<string>;
  invalidValueIds: Set<string>;
  map: Record<string, string> | null;
  hasAnyIssue: boolean;
}

function validateEditFieldRows(
  rows: readonly EditFieldRow[],
  showAllHalfFilled: boolean,
  options?: { disallowTotpFieldNames?: boolean; hasValidTotp?: boolean },
): EditFieldsValidation {
  const invalidNameIds = new Set<string>();
  const invalidValueIds = new Set<string>();
  const seen = new Set<string>();
  const entries: Array<[string, string]> = [];

  let hardError: string | null = null;
  let softError: string | null = null;
  let populatedCount = 0;

  // Exclude the trailing completely-empty row from validation.
  const activeRows = rows.filter((row, index) => {
    const isTrailing = index === rows.length - 1;
    return !(isTrailing && row.name === "" && row.value === "");
  });

  for (const row of activeRows) {
    const untouchedExisting = row.originalName !== undefined && row.name === row.originalName;
    const effectiveName = untouchedExisting ? row.name : row.name.trim();
    const hasName = effectiveName.length > 0;
    const hasValue = row.value.length > 0;
    if (!hasName && !hasValue) continue;
    populatedCount += 1;

    if (!hasName && hasValue) {
      if (showAllHalfFilled || row.touched) {
        invalidNameIds.add(row.id);
      }
      if (softError === null) softError = "Enter a field name for every value.";
      continue;
    }

    if (effectiveName === "__proto__") {
      invalidNameIds.add(row.id);
      if (hardError === null) hardError = 'Field name "__proto__" is not allowed.';
      continue;
    }

    if (options?.disallowTotpFieldNames === true && isTotpFieldName(effectiveName)) {
      invalidNameIds.add(row.id);
      if (hardError === null) {
        hardError = "Use the Authenticator key (2FA) field below for 2FA keys.";
      }
      continue;
    }

    if (!untouchedExisting && effectiveName.length > 120) {
      invalidNameIds.add(row.id);
      if (hardError === null) hardError = "Field name must be 120 characters or fewer.";
      continue;
    }

    if (hasName && !hasValue) {
      if (showAllHalfFilled || row.touched) {
        invalidValueIds.add(row.id);
      }
      if (softError === null) softError = `Enter a value for "${effectiveName}".`;
      continue;
    }

    if (seen.has(effectiveName)) {
      invalidNameIds.add(row.id);
      if (hardError === null) hardError = `Duplicate field "${effectiveName}".`;
      continue;
    }
    seen.add(effectiveName);
    entries.push([effectiveName, row.value]);
  }

  if (populatedCount === 0 && options?.hasValidTotp !== true) {
    hardError = "Add at least one field.";
  }

  const showSoft =
    softError !== null &&
    (showAllHalfFilled || invalidNameIds.size > 0 || invalidValueIds.size > 0);
  const visibleError = hardError ?? (showSoft ? softError : null);
  const hasAnyIssue = hardError !== null || softError !== null;

  return {
    error: visibleError,
    invalidNameIds,
    invalidValueIds,
    map: hasAnyIssue ? null : Object.fromEntries(entries),
    hasAnyIssue,
  };
}

function sameFieldMaps(
  left: Record<string, string>,
  right: Record<string, string>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key],
  );
}

/**
 * Unified plain-text credential editor opened after ONE live Vouchflow Face ID
 * attestation. Edits fields (add/edit/remove), optional login authenticator
 * (2FA) key, and label + allowed/sign-in hosts, then commits in a single PATCH
 * request with zero second Face ID prompt.
 */
function EditCredentialModal({
  cred,
  initialFields,
  editToken,
  returnFocusRef,
  onClose,
  onSaved,
  onUnauthorized,
}: {
  cred: Cred;
  initialFields: Record<string, string>;
  editToken: string | null;
  returnFocusRef?: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onSaved: () => void;
  onUnauthorized: () => void;
}) {
  const supportsTotp = isWebsiteLoginCredential(cred);
  const isLogin =
    supportsTotp ||
    cred.field_names.some((n) => /^(password|pass|passwd|secret)$/i.test(n));
  const relevantHosts = isLogin ? cred.login_hosts : cred.allowed_hosts;

  const initialTotpEntries = useMemo<Array<[string, string]>>(() => {
    if (!supportsTotp) return [];
    return Object.entries(initialFields).filter(([name]) => isTotpFieldName(name));
  }, [initialFields, supportsTotp]);

  const initialTotpEntry = useMemo(() => {
    if (initialTotpEntries.length === 0) return null;
    const canonical = initialTotpEntries.find(([name]) => name.toLowerCase() === "totp_secret");
    const chosen = canonical ?? initialTotpEntries[0]!;
    return { name: chosen[0], value: chosen[1] };
  }, [initialTotpEntries]);

  const labelId = useId();
  const fieldsLabelId = useId();
  const totpId = useId();
  const totpErrorId = useId();
  const totpStatusId = useId();
  const hostsId = useId();
  const qrInputRef = useRef<HTMLInputElement>(null);
  const rowSeqRef = useRef(0);
  const nextRowId = useCallback(() => {
    rowSeqRef.current += 1;
    return `edit-row-${rowSeqRef.current}`;
  }, []);

  const [label, setLabel] = useState(cred.label);
  const [hostsText, setHostsText] = useState(relevantHosts.join("\n"));
  const [totpSecret, setTotpSecret] = useState(initialTotpEntry?.value ?? "");
  const [totpExplicitlyModified, setTotpExplicitlyModified] = useState(false);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  const [totpServerError, setTotpServerError] = useState<string | null>(null);
  const [rows, setRows] = useState<EditFieldRow[]>(() => {
    const existing: EditFieldRow[] = Object.entries(initialFields)
      .filter(([name]) => !(supportsTotp && isTotpFieldName(name)))
      .map(([name, value], idx) => ({
        id: `init-${idx + 1}`,
        name,
        value,
        touched: true,
        originalName: name,
      }));
    existing.push({ id: "init-trailing", name: "", value: "", touched: false });
    return existing;
  });
  const [showAllValidation, setShowAllValidation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const trimmedTotp = totpSecret.trim();
  const totpValidation = useMemo(
    () => (supportsTotp && trimmedTotp.length > 0 ? validateTotpSecret(trimmedTotp) : null),
    [supportsTotp, trimmedTotp],
  );
  const totpValidationError =
    totpValidation !== null && !totpValidation.ok
      ? totpValidation.error === "unsupported_otp_type"
        ? "Counter-based (HOTP) keys aren't supported — use a time-based (TOTP) authenticator key."
        : "Enter a valid Base32 setup key (at least 16 characters) or otpauth://totp/… URI."
      : null;

  const validation = useMemo(
    () =>
      validateEditFieldRows(rows, showAllValidation, {
        disallowTotpFieldNames: supportsTotp,
        hasValidTotp: totpValidation !== null && totpValidation.ok,
      }),
    [rows, showAllValidation, supportsTotp, totpValidation],
  );

  const handleQrFile = useCallback(async (file: File | null | undefined) => {
    if (!file) return;
    setQrBusy(true);
    setQrError(null);
    setTotpServerError(null);
    setServerError(null);
    try {
      const decoded = await decodeQrFromImageFile(file);
      if (decoded === null) {
        setQrError(
          "Couldn't find a QR code in that image. Try cropping closer or pasting the setup key.",
        );
        return;
      }
      const checked = validateTotpSecret(decoded);
      if (!checked.ok) {
        setQrError(
          checked.error === "unsupported_otp_type"
            ? "That QR code is counter-based (HOTP). Trusty Squire supports time-based (TOTP) authenticators."
            : "That QR code doesn't contain a valid TOTP authenticator key.",
        );
        return;
      }
      setTotpExplicitlyModified(true);
      setTotpSecret(checked.normalized);
    } catch {
      setQrError("Couldn't read that image file. Try PNG or JPG, or paste the setup key directly.");
    } finally {
      setQrBusy(false);
      if (qrInputRef.current) qrInputRef.current.value = "";
    }
  }, []);

  const updateRow = useCallback(
    (id: string, key: "name" | "value", nextValue: string) => {
      setServerError(null);
      setRows((prev) => {
        const next = prev.map((row) => (row.id === id ? { ...row, [key]: nextValue } : row));
        const last = next[next.length - 1];
        if (last !== undefined && (last.name !== "" || last.value !== "")) {
          next.push({ id: nextRowId(), name: "", value: "", touched: false });
        }
        return next;
      });
    },
    [nextRowId],
  );

  const markRowTouchedOnBlur = useCallback(
    (id: string, rowElement: HTMLElement, nextFocused: EventTarget | null) => {
      // Keep half-filled validation quiet while moving between name & value of the same row.
      if (nextFocused instanceof Node && rowElement.contains(nextFocused)) return;
      setRows((prev) =>
        prev.map((row, index) => {
          const isTrailing = index === prev.length - 1;
          if (row.id !== id || (isTrailing && row.name === "" && row.value === "")) return row;
          return row.touched ? row : { ...row, touched: true };
        }),
      );
    },
    [],
  );

  const removeRow = useCallback((id: string) => {
    setServerError(null);
    setRows((prev) => prev.filter((row) => row.id !== id));
  }, []);

  const save = useCallback(async () => {
    setShowAllValidation(true);
    const totpCheck =
      supportsTotp && trimmedTotp.length > 0 ? validateTotpSecret(trimmedTotp) : null;
    if (totpCheck !== null && !totpCheck.ok) {
      return;
    }
    const checked = validateEditFieldRows(rows, true, {
      disallowTotpFieldNames: supportsTotp,
      hasValidTotp: totpCheck !== null && totpCheck.ok,
    });
    if (checked.map === null) {
      return;
    }

    const nextFields: Record<string, string> = { ...checked.map };
    if (supportsTotp) {
      const unchangedExisting =
        !totpExplicitlyModified &&
        initialTotpEntry !== null &&
        totpSecret === initialTotpEntry.value;
      if (unchangedExisting) {
        for (const [name, value] of initialTotpEntries) {
          nextFields[name] = value;
        }
      } else if (totpCheck !== null && totpCheck.ok) {
        nextFields.totp_secret = totpCheck.normalized;
      }
    }

    const nextLabel = label.trim() === "" ? "default" : label.trim();
    const hosts = parseHostList(hostsText);
    const prevHosts = isLogin ? cred.login_hosts : cred.allowed_hosts;
    const fieldsChanged = !sameFieldMaps(nextFields, initialFields);
    const labelChanged = nextLabel !== cred.label;
    const hostsChanged =
      hosts.length !== prevHosts.length || hosts.some((host, index) => host !== prevHosts[index]);

    if (!fieldsChanged && !labelChanged && !hostsChanged) {
      onClose();
      return;
    }

    const payload: Record<string, unknown> = {};
    if (editToken !== null) payload.edit_token = editToken;
    if (fieldsChanged) payload.fields = nextFields;
    if (labelChanged) payload.label = nextLabel;
    if (hostsChanged) {
      payload[isLogin ? "login_hosts" : "allowed_hosts"] = hosts;
    }

    setBusy(true);
    setServerError(null);
    setTotpServerError(null);
    try {
      await apiPatch(`/v1/vault/credentials/${cred.id}`, payload);
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401 && err.message !== "edit_token_invalid") {
        onUnauthorized();
        return;
      }
      if (err instanceof ApiError && HOST_VALIDATION_ERRORS.has(err.message)) {
        setServerError(
          "One of the hosts isn't valid — use a bare hostname like api.example.com (no https://, no path).",
        );
      } else if (
        err instanceof ApiError &&
        (err.message === "credential_name_conflict" || err.message === "name_conflict")
      ) {
        setServerError("Another entry for this service already uses that label.");
      } else if (err instanceof ApiError && err.message === "unsupported_otp_type") {
        const message =
          "Counter-based (HOTP) keys aren't supported — use a time-based (TOTP) authenticator key.";
        if (supportsTotp) setTotpServerError(message);
        else setServerError(message);
      } else if (err instanceof ApiError && err.message === "invalid_totp_secret") {
        const message = "Enter a valid Base32 setup key or otpauth://totp/… URI.";
        if (supportsTotp) setTotpServerError(message);
        else setServerError(message);
      } else if (err instanceof ApiError && err.message === "edit_token_invalid") {
        setServerError("Edit session expired — close and re-open Edit to verify Face ID again.");
      } else if (err instanceof ApiError && err.message === "edit_token_consumed") {
        setServerError("This edit session was already saved — close and re-open Edit.");
      } else {
        setServerError(err instanceof Error ? err.message : "Couldn't save your changes.");
      }
      setBusy(false);
    }
  }, [
    cred.allowed_hosts,
    cred.id,
    cred.label,
    cred.login_hosts,
    editToken,
    hostsText,
    initialFields,
    initialTotpEntries,
    initialTotpEntry,
    isLogin,
    label,
    onClose,
    onSaved,
    onUnauthorized,
    rows,
    supportsTotp,
    totpExplicitlyModified,
    totpSecret,
    trimmedTotp,
  ]);

  const totpError = supportsTotp ? (qrError ?? totpValidationError ?? totpServerError) : null;
  const activeError = validation.error ?? serverError;
  const saveDisabled = busy || qrBusy || validation.hasAnyIssue || totpValidationError !== null;

  return (
    <Modal
      variant="ledger"
      title={`Edit ${cred.service ?? "credential"}`}
      onClose={onClose}
      preventClose={busy}
      returnFocusRef={returnFocusRef}
      footer={
        <>
          <button type="button" className={styles.btn} onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            onClick={() => void save()}
            disabled={saveDisabled}
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <div className={styles.editForm}>
        {activeError !== null && (
          <div className={styles.editAlert} role="alert">
            {activeError}
          </div>
        )}

        <div className={styles.editFieldGroup}>
          <label htmlFor={labelId} className={styles.editFieldLabel}>
            Label
          </label>
          <input
            id={labelId}
            type="text"
            className={styles.editInput}
            value={label}
            onChange={(e) => {
              setServerError(null);
              setLabel(e.target.value);
            }}
            placeholder="default"
            maxLength={60}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
        </div>

        <div
          className={styles.editFieldGroup}
          role="group"
          aria-labelledby={fieldsLabelId}
        >
          <span id={fieldsLabelId} className={styles.editFieldLabel}>
            Fields
          </span>
          <div className={styles.editFieldsList}>
            {rows.map((row, index) => {
              const isTrailing = index === rows.length - 1 && row.name === "" && row.value === "";
              const trimmedName = row.name.trim();
              const nameInvalid = validation.invalidNameIds.has(row.id);
              const valueInvalid = validation.invalidValueIds.has(row.id);
              const nameClass = [
                styles.editInput,
                styles.editFieldRowName,
                isTrailing ? styles.editInputPlaceholder : "",
                nameInvalid ? styles.editInputErr : "",
              ]
                .filter(Boolean)
                .join(" ");
              const valueClass = [
                styles.editInput,
                isTrailing ? styles.editFieldRowTrailingValue : "",
                isTrailing ? styles.editInputPlaceholder : "",
                valueInvalid ? styles.editInputErr : "",
              ]
                .filter(Boolean)
                .join(" ");

              return (
                <div
                  key={row.id}
                  className={styles.editFieldRow}
                  onBlur={(e) =>
                    markRowTouchedOnBlur(row.id, e.currentTarget, e.relatedTarget)
                  }
                >
                  <input
                    type="text"
                    className={nameClass}
                    value={row.name}
                    onChange={(e) => updateRow(row.id, "name", e.target.value)}
                    placeholder="name"
                    aria-label={isTrailing ? "New field name" : `Field ${index + 1} name`}
                    aria-invalid={nameInvalid ? "true" : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                  <input
                    type="text"
                    className={valueClass}
                    value={row.value}
                    onChange={(e) => updateRow(row.id, "value", e.target.value)}
                    placeholder="value"
                    aria-label={
                      isTrailing
                        ? "New field value"
                        : trimmedName.length > 0
                          ? `${trimmedName} value`
                          : `Field ${index + 1} value`
                    }
                    aria-invalid={valueInvalid ? "true" : undefined}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                  {isTrailing ? (
                    <span className={styles.editRemoveSpacer} aria-hidden="true" />
                  ) : (
                    <button
                      type="button"
                      className={styles.editRemoveBtn}
                      aria-label={
                        trimmedName.length > 0
                          ? `Remove ${trimmedName} field`
                          : `Remove field ${index + 1}`
                      }
                      onClick={() => removeRow(row.id)}
                      disabled={busy}
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 14 14"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
                          stroke="currentColor"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                        />
                      </svg>
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {supportsTotp && (
          <div className={styles.editFieldGroup}>
            <div className={styles.editFieldHeader}>
              <label htmlFor={totpId} className={styles.editFieldLabel}>
                Authenticator key (2FA)
              </label>
              <button
                type="button"
                className={styles.editTotpUploadBtn}
                onClick={() => qrInputRef.current?.click()}
                disabled={busy || qrBusy}
              >
                {qrBusy ? "Reading QR…" : "Upload QR image"}
              </button>
              <input
                ref={qrInputRef}
                type="file"
                accept="image/*"
                aria-label="Upload authenticator QR code image"
                className={styles.editHiddenFileInput}
                onChange={(e) => void handleQrFile(e.target.files?.[0])}
              />
            </div>
            <div
              className={`${styles.editTotpRow}${totpSecret.length > 0 ? ` ${styles.editTotpRowWithRemove}` : ""}`}
            >
              <input
                id={totpId}
                type="text"
                className={`${styles.editInput}${totpError !== null ? ` ${styles.editInputErr}` : ""}`}
                value={totpSecret}
                onChange={(e) => {
                  setQrError(null);
                  setTotpServerError(null);
                  setServerError(null);
                  setTotpExplicitlyModified(false);
                  setTotpSecret(e.target.value);
                }}
                placeholder="Base32 setup key or otpauth://totp/…"
                aria-invalid={totpError !== null ? "true" : undefined}
                aria-describedby={
                  totpError !== null
                    ? totpErrorId
                    : totpValidation !== null && totpValidation.ok
                      ? totpStatusId
                      : undefined
                }
                autoComplete="off"
                spellCheck={false}
                disabled={busy || qrBusy}
              />
              {totpSecret.length > 0 && (
                <button
                  type="button"
                  className={styles.editRemoveBtn}
                  aria-label="Remove 2FA key"
                  onClick={() => {
                    setQrError(null);
                    setTotpServerError(null);
                    setServerError(null);
                    setTotpExplicitlyModified(true);
                    setTotpSecret("");
                  }}
                  disabled={busy || qrBusy}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 14 14"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M3.5 3.5L10.5 10.5M10.5 3.5L3.5 10.5"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  </svg>
                </button>
              )}
            </div>
            {totpError !== null ? (
              <div id={totpErrorId} className={styles.editTotpError} role="alert">
                {totpError}
              </div>
            ) : (
              totpValidation !== null &&
              totpValidation.ok && (
                <span id={totpStatusId} className={styles.editTotpStatus} role="status">
                  Valid {totpValidation.config.digits}-digit TOTP ({totpValidation.config.period}s
                  {totpValidation.config.issuer ? ` · ${totpValidation.config.issuer}` : ""}
                  {totpValidation.config.accountName
                    ? ` (${totpValidation.config.accountName})`
                    : ""}
                  )
                </span>
              )
            )}
          </div>
        )}

        <div className={styles.editFieldGroup}>
          <label htmlFor={hostsId} className={styles.editFieldLabel}>
            {isLogin ? "Sign-in hosts" : "Allowed hosts"}
          </label>
          <textarea
            id={hostsId}
            className={`${styles.editInput} ${styles.editTextarea}`}
            value={hostsText}
            onChange={(e) => {
              setServerError(null);
              setHostsText(e.target.value);
            }}
            placeholder={isLogin ? "example.com" : "api.example.com"}
            rows={3}
            autoComplete="off"
            spellCheck={false}
            disabled={busy}
          />
        </div>
      </div>
    </Modal>
  );
}
