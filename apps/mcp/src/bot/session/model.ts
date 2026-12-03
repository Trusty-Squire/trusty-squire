// Phase 1 of the operator session-management restructure: the Session data
// model and the single factory that builds it.
//
// This module owns the SHAPE of a live operator session plus the pure
// session-state helpers that only read and write a Session value: element
// retention and the sealed <select> bookkeeping. The registry and every
// operation that touches the browser or the page stay out — lifecycle.ts owns
// the registry transaction, registry.ts the host-scope state.
//
// The factory exists because operate_start and the harness start built the
// same ~60-field object twice, side by side, and a field added to one could
// silently miss the other. createSession is the one construction contract:
// empty Maps/Sets, null overlays, a fresh random 32-byte compact-v2 secret,
// `initializing: true`, and `api` ABSENT (never present-and-undefined) when
// the tool layer passed none.
import { createHmac, randomBytes } from "node:crypto";
import type { Buffer } from "node:buffer";
import type { ActControlIdentity } from "../act/identity.js";
import type { DriveRefAnchor } from "../drive-ref-bridge.js";
import type { BrowserController, CheckoutCard, InteractiveElement } from "../browser.js";
import type { PendingApprovalWait } from "../card-release-approval.js";
import {
  sealRetainedInteractiveElementsV2,
  type SafeObservationBaselineV2,
  type SafeObservationIndexV2,
} from "../compact-observation-v2.js";
import type { ApiClient } from "../../api-client.js";
import type { DriveTrailEntry } from "../drive-feedback.js";

// Credential-egress seed provenance: start is the service host, auto_widen
// is an observed same-base-domain redirect. mid_session is retained for legacy
// metadata and excluded from credential egress. None filters browser requests.
export type HostSource = "start" | "mid_session" | "auto_widen";

export type SlotOrigin =
  | { origin: "prepare_signup"; signupPairId: string; signupRole: "login" | "password" }
  | { origin: "vault_fill" | "extract" | "drive_signup" | "verification" };
export type SecretSlot = { value: string } & SlotOrigin;

export interface AllowedHostEntry {
  host: string;
  source: HostSource;
}

export interface CartMutation {
  productIdentity: string | null;
  optionsHash: string | null;
  cartDelta: "+1" | "0" | "unknown";
  origin: string;
}

export interface SessionTerminalTeardownOwner {
  forced: boolean;
  forcePromise: Promise<unknown | undefined> | null;
  routinePromise: Promise<void> | null;
  requireProvenBrowserClose: boolean;
}

export interface Session {
  id: string;
  browser: BrowserController;
  allowedHosts: AllowedHostEntry[];
  generation: number;
  // Credential slots: secret values extracted in-session and held here so a
  // later type_secret can enter them into another site's form without the host
  // having to relay them. This is a transfer convenience, not a read seal —
  // observations show whatever the page renders, including a slotted value.
  secretSlots: Map<string, SecretSlot>;
  preparedSignupPairId?: string;
  // The last extracted elements, kept so resolveTarget can be unit-tested
  // against a snapshot, but act() always RE-extracts first (re-resolution).
  lastElements: InteractiveElement[];
  lastCompactObservation: {
    url: string;
    session_id?: string;
    stage?: string;
    safe_table?: unknown;
    semantic?: { title?: string; headings?: string[]; blockers?: Array<{ text: string }> };
  } | null;
  compactV2Secret: Buffer;
  compactV2HintPages: string[];
  /** True once this session has emitted V2; target resolution stays sealed until finish. */
  compactV2Active: boolean;
  compactV2Refs: Map<string, string>;
  compactV2DriveAnchors: Map<string, DriveRefAnchor>;
  compactV2Index: SafeObservationIndexV2 | null;
  // Safe enum-only prior map. Repeat observes diff this representation, never
  // raw DOM output, so every delta remains inside the allowlist
  // seal even when a page mutates confidential values or live regions.
  compactV2Previous: SafeObservationBaselineV2 | null;
  committedSelectValues: Map<string, string>;
  startedAt: number;
  // The session's START url (service_url at operate_start). Used as the
  // canonical entry_url metadata.
  startUrl: string;
  // PR2 — whether this session may read the inbox for email verification. From
  // the install-time consent flag; gates awaitVerification (fail-closed).
  consentInboxRead: boolean;
  // PR3 — the user's own email (Google identity captured at login), or null when
  // unknown. The authoritative signup email + the identity whose inbox is read.
  userEmail: string | null;
  // Identifier entered in this session's signup form, which may be a plus alias
  // of the enrolled Google address. Never replace the Google identity itself.
  signupIdentifier: string | null;
  // The MCP api-client (when the tool layer passed one through). Lets the
  // provision captcha gate and the operate drive's auto-solve spend a VAULTED
  // 2Captcha key through the injecting proxy instead of a raw env key.
  // Undefined → both fall back to TWOCAPTCHA_API_KEY.
  api?: ApiClient;
  // The human has not approved or denied yet. A later inject_card call resumes
  // the same approval. A terminal outcome clears this, so the next call mints
  // a fresh approval instead of replaying a dead one.
  activePayment: { status: "awaiting_approval"; state: PendingApprovalWait } | null;
  /** Internal card released by the existing purchase approval; never serialized. */
  releasedPaymentCard: {
    approvalId: string;
    approvalUrl: string;
    checkout: { merchant: string; checkout_origin: string; amount_cents: number; currency: string };
    cardRef: string;
    last4: string;
    deadline: number;
    card: CheckoutCard;
    /** True once the operator has nudged the cardholder about a 3-D Secure challenge. */
    threeDsNotified?: boolean;
  } | null;
  // Per-line idempotency records are local to the one active browser/cart. A
  // retry must inspect this before it ever reaches a merchant add button.
  cartUrls: Map<string, string>;
  lastCartMutation: CartMutation | null;
  // A finish first flips this bit, then waits for outstanding call leases.  A
  // session-addressed operation always captures the Session object before it
  // awaits, so a later session can never be substituted into an old callback.
  closing: boolean;
  // The session is visible before operate_start's initial navigation and
  // observation finish. Idle cleanup must not cross that action boundary.
  initializing: boolean;
  // Tool activity is recorded at both entry and terminal completion. An idle
  // browser is eligible only when no action lease is held.
  lastActivityAt: number;
  callCount: number;
  callDrainWaiters: Set<() => void>;
  // Session ownership is the opening connection. The field remains so
  // characterization can pin the Session shape; no expiry timer is armed.
  watchdog: NodeJS.Timeout | null;
  terminalTeardownOwner: SessionTerminalTeardownOwner | null;
  // Jev-driven operate_drive loop. Null until the first drive call; finish
  // clears it. `running` is the busy lock so a second in-flight drive refuses
  // instead of interleaving.
  drive: SessionDriveState | null;
}

export interface DriveActProfile {
  act_ms: number;
  settle_ms: number;
  observe_ms: number;
  snapshot_script_ms?: number;
  snapshot_wall_ms?: number;
  prepare_ms?: number;
  dispatch_ms?: number;
  jev_question_count?: number;
  jev_state_bytes?: number;
}

export interface DriveTrajectoryStep {
  action: string;
  target: string;
  confidence: number;
  url: string;
  reason?: string;
  stage?: string;
  jev_ms?: number;
  act_ms?: number;
  settle_ms?: number;
  observe_ms?: number;
  snapshot_script_ms?: number;
  snapshot_wall_ms?: number;
  prepare_ms?: number;
  dispatch_ms?: number;
  jev_question_count?: number;
  jev_state_bytes?: number;
}

export interface DriveHandoffQuestion {
  question: string;
  options: Record<string, string>;
  probabilities?: Record<string, number>;
}

/** A refused submit's stable key and the stable key of the empty field it waits on. */
export interface DriveWaitingControl {
  control: string;
  field: string;
}

export interface SessionDriveState {
  running: boolean;
  goal: string;
  facts: Record<string, string>;
  trajectory: DriveTrajectoryStep[];
  history: string[];
  filledRefs: string[];
  expiryShortWrittenRefs: string[];
  expiryLongAttemptedRefs: string[];
  lastQuestion: DriveHandoffQuestion | null;
  lastActionKey: string | null;
  pendingCopyCapture?: { url: string; documentEpoch: string } | null;
  lastFingerprint: string | null;
  jevCalls: number;
  staleNonWait: number;
  exhaustedProgressKey?: string | null;
  exhaustedActionKeys?: string[];
  /** Role+label identities that already failed this drive, including remounts. */
  failedActionKeys?: string[];
  /** Submits refused because a field of their own form was empty. They stay
   *  offered, marked with that field, instead of joining failedActionKeys. */
  waitingControls?: DriveWaitingControl[];
  boundFingerprint: string | null;
  consumedActionKey: string | null;
  lastActProfile: DriveActProfile | null;
  /** Identity stored behind each drive `@e:` token for this snapshot. */
  identities?: Map<string, ActControlIdentity>;
  /** Control state at the snapshot the current decision was made from.
   *  `null` means the snapshot fell back and never read it. */
  snapshotControlDigest?: string | null;
  maskedValueRefs?: string[];
  lastDocumentEpoch?: string | null;
  resumeCompactRows?: Array<[string, string, string?]>;
  cardFillPending?: boolean;
  /** Progress key that already received a delivered captcha token this drive. */
  captchaDeliveredProgressKey?: string | null;
  /** Progress keys whose untargeted checkbox challenge the drive already pressed. */
  checkboxChallengePressedKeys?: string[];
  /** Visible text kept from the last submit-like click, for the page's answer. */
  submitBeforeText?: string | null;
  submitExcludeLabels?: string[];
  /** Text that appeared inside the submitted form itself after that click. */
  submitFormResponse?: string | null;
  lastSubmitResponse?: string | null;
  /** Wall clock when post-submit in-flight waiting started. */
  inFlightStartedAt?: number | null;
  seenProgressKeys?: string[];
  leftProgressKeys?: string[];
  progressReturnCounts?: Record<string, number>;
  silentSubmitKeys?: string[];
  /** Section tabs / sidebar / app entries already opened this drive. */
  visitedSectionKeys?: string[];
  /** Origin+path of each navigated page, for destination alternation. */
  seenDestinations?: string[];
  /** Explorer supplied one click; the next loop must consult the decider. */
  awaitingDecideAfterExplore?: boolean;
  /** Last click's ref+identity, so a reminted ordinal is not reused after nav. */
  lastActBinding?: {
    ref: string;
    binding: string;
    url: string;
    label: string;
    credentialRow?: boolean;
  } | null;
  /** True after this drive clicked a submit-like control. */
  submittedThisDrive?: boolean;
  /** Already tried logout+restart for a pre-existing session. */
  preexistingRestarted?: boolean;
  /** Next snapshot should look for an unmasked secret after reveal/show/copy. */
  /** A chosen control left the page at act time while an input the drive
   *  itself typed still narrows the page. The input is cleared once, then the
   *  same control (by snapshot binding) is re-offered. */
  pendingAbsentBinding?: string | null;
  /** OAuth hand-offs that returned to the same login page this drive. */
  oauthReturnAttempts?: number;
  /** Why the last attempted action never reached the page, if it did not.
   *  A dispatch failure is the loop's own account; it must never be replaced
   *  by the unchanged page's text when the drive reports why it stopped. */
  lastDispatchFailure?: string | null;
  /** The reason a hand-off that returned to its start page produced. Named
   *  ahead of a generic cycle description when the drive stops there. */
  lastOauthBounceReason?: string | null;
  /** Structured trail of what each executed action actually did (capped). */
  outcomeTrail?: DriveTrailEntry[];
  /** Origin+path the last trail entry recorded, for arrival counting. */
  lastTrailPage?: string | null;
  /** Origin+path -> times this drive arrived there. */
  visitedPages?: Record<string, number>;
  /** Stable control keys already acted on for the current page+goal. */
  triedHere?: string[];
  triedHereLabels?: string[];
  /** `page+goal` identity the tried list belongs to. */
  triedHereKey?: string | null;
  /** Progress keys where the decider already answered NONE_OF_THESE/re-plan. */
  stallKeys?: string[];
  /** Login whose invented password sits in the drive's slot and has been delivered. */
  inventedLogin?: { host: string; login: string; reset?: true } | null;
}

// The last extracted elements are resealed on every retain so each retained
// element carries the session-secret correlation selector act() re-resolves
// against. Kept so resolveTarget can be unit-tested against a snapshot, but
// act() always RE-extracts first (re-resolution).
// Unsealed <select> option labels for operate_drive SELECT targets. Kept off
// lastElements because sealRetainedInteractiveElementsV2 nulls selectOptions
// so raw page text does not sit on the retained inventory.
export const lastSelectOptions = new WeakMap<Session, Map<string, string[]>>();

export function retainSessionElements(session: Session, elements: InteractiveElement[]): void {
  const options = new Map<string, string[]>();
  for (const element of elements) {
    const texts = (element.selectOptions ?? [])
      .map((option) => option.text)
      .filter((text) => text.length > 0);
    if (texts.length === 0) continue;
    for (const label of [element.ariaLabel, element.labelText, element.visibleText]) {
      if (label !== null && label !== undefined && label.length > 0) {
        options.set(label.toLowerCase(), texts);
      }
    }
  }
  lastSelectOptions.set(session, options);
  session.lastElements = sealRetainedInteractiveElementsV2(elements, (element) =>
    compactV2CorrelationSelector(session, element),
  );
}

// Sealed <select> bookkeeping: committed option values are stored keyed by an
// HMAC of the selector/value under the session's compact-v2 secret so raw
// page text never round-trips through the observation state.
export function compactV2CommittedSelectKey(session: Session, selector: string): string {
  return createHmac("sha256", session.compactV2Secret)
    .update(`select-key\0${selector}`)
    .digest("base64url");
}

export function compactV2CommittedSelectValue(session: Session, value: string): string {
  return createHmac("sha256", session.compactV2Secret)
    .update(`select-value\0${value}`)
    .digest("base64url");
}

export function clearCommittedSelectValue(session: Session, selector: string): void {
  session.committedSelectValues.delete(compactV2CommittedSelectKey(session, selector));
}

function compactV2CorrelationSelector(session: Session, element: InteractiveElement): string {
  const binding = JSON.stringify([
    element.frameOrigin ?? null,
    element.framePath ?? null,
    element.selector,
  ]);
  return `@c:${createHmac("sha256", session.compactV2Secret)
    .update(binding)
    .digest("base64url")
    .slice(0, 22)}`;
}

/** Everything the two starts genuinely differ on. Everything else is fixed. */
export interface CreateSessionInput {
  id: string;
  browser: BrowserController;
  allowedHosts: AllowedHostEntry[];
  startUrl: string;
  consentInboxRead: boolean;
  userEmail: string | null;
  api?: ApiClient;
}

/**
 * The single construction contract for a live operator session. Property
 * order, the two independent Date.now() reads, and the conditional `api` key
 * reproduce the initializers this replaced exactly — see
 * session-characterization.test.ts, which snapshots the result of both starts
 * field for field.
 */
export function createSession(input: CreateSessionInput): Session {
  return {
    id: input.id,
    browser: input.browser,
    allowedHosts: input.allowedHosts,
    generation: 0,
    secretSlots: new Map(),
    lastElements: [],
    lastCompactObservation: null,
    compactV2Secret: randomBytes(32),
    compactV2HintPages: [],
    compactV2Active: false,
    compactV2Refs: new Map(),
    compactV2DriveAnchors: new Map(),
    compactV2Index: null,
    compactV2Previous: null,
    committedSelectValues: new Map(),
    activePayment: null,
    releasedPaymentCard: null,
    cartUrls: new Map(),
    lastCartMutation: null,
    closing: false,
    initializing: true,
    lastActivityAt: Date.now(),
    callCount: 0,
    callDrainWaiters: new Set(),
    startedAt: Date.now(),
    watchdog: null,
    terminalTeardownOwner: null,
    drive: null,
    startUrl: input.startUrl,
    consentInboxRead: input.consentInboxRead,
    userEmail: input.userEmail,
    signupIdentifier: null,
    // ABSENT, not present-and-undefined, when the tool layer passed no client.
    ...(input.api !== undefined ? { api: input.api } : {}),
  };
}
