// Phase 5 — the act executor moved out of provision-session.ts. This module
// owns the whole act path: actInternally/act (target resolution → dispatch →
// post-settle observation), actDriverTarget/resolveFreshActTarget/executeAct
// (the seven frozen driver verbs + observe hook), the OAuth action boundaries
// (withOAuthActionBoundary/runSerializedOAuthBoundary over the oauth-login
// lease), the compact-v2 failure-reason mapping, and the opened-tab adoption /
// post-state-change settle helpers. The target-resolution cluster it depends
// on lives in act/targets.ts. One-directional imports only: act must never
// runtime-import provision-session; `ProvisionAction`/`Observation` come back
// as type-only imports (the tool layer keeps importing `act` from
// provision-session, which re-exports it).
import type { ElementHandle, Frame, Page } from "playwright";
import { randomUUID } from "node:crypto";
import {
  BrowserClickDispatchError,
  DRIVE_DISPATCH_PACING,
  clickDispatchStatusForError,
  type BrowserController,
  type InteractiveElement,
} from "../browser.js";
import {
  abortPendingOAuthAttempt,
  loginWithOAuth,
  oauthActionDeadline,
  oauthActionRemainingMs,
  oauthAutomatedActionTimeoutMs,
  oauthHumanHandoffTimeoutMs,
  oauthLoginLeaseCooldownMs,
  resetOAuthActionDeadline,
  settleAfterOAuth,
  withOAuthActionLease,
  withinOAuthActionDeadline,
  withinOAuthCallerDeadline,
  type OAuthActionDeadline,
  OAuthAccountChoiceRequiredError,
  OAuthAwaitingHumanError,
  OAuthFailedError,
  OAuthOnboardingRequiredError,
} from "../oauth-login.js";
import { markCaptchaDocumentEngaged } from "../captcha-solve.js";
import type { ClickMethod, OpaqueDriverTarget } from "../driver/types.js";
import type { LegacyDriverTarget } from "../browser.js";
import { compactV2AuditUrl, safeStageV2 } from "../compact-observation-v2.js";
import { ProvenPreDispatchMutationError } from "../mutation-dispatch-evidence.js";
import type { OAuthProviderId } from "../oauth-providers.js";
import { registrableHost } from "../session/hosts.js";
import {
  clearCommittedSelectValue,
  compactV2CommittedSelectKey,
  compactV2CommittedSelectValue,
  retainSessionElements,
} from "../session/model.js";
import {
  compactV2EpochDoc,
  compactV2PublicObservation,
  invalidateCompactV2Snapshot,
  oauthCompletionSourcePage,
  observeSession,
  nativeDialogObservation,
  observedThreeDsChallenge,
  type ObserveDetail,
  operationPageForSession,
  rememberCompactV2SourcePage,
  rememberOAuthCompletionSourcePage,
  returnFromClosedPicker,
  terminalOAuthCompletionObservation,
} from "../observe/observe.js";
import { elementRef, provisionElementRefs } from "../observe/refs.js";
import { audit, googleSessionGateForSession, sessionForCall } from "../session/lifecycle.js";
import { substituteCardTokens } from "../card-secret-tokens.js";
import { clickScreenshot, ScreenshotClickError } from "../screenshot-click.js";
import { UploadError } from "../upload-error.js";
import {
  composeOperatorSignals,
  currentOperatorRequestSignal,
  currentOperatorOperationId,
  operatorMutationDispatchPhase,
} from "../request-cancellation.js";
import {
  AmbiguousProvisionTargetError,
  compactV2AuthorizationForTarget,
  frameTargetFor,
  isRequiredShippingAddressLine1,
  parseLocatorTarget,
  preparedOAuthLoginTarget,
  resolveAuthorizedCompactV2Target,
  resolveTarget,
  staleTargetError,
  TargetStaleError,
  throwCompactV2StaleRef,
  CompactV2ActionFailureError,
  CompactV2StaleRefError,
  CompactV2UnresolvedLabelError,
  ProvisionTargetMissingError,
  ProvisionTargetNotAllowedError,
  type CompactV2TargetAuthorization,
} from "./targets.js";
// Type-only cycle back to the facade is fine; no runtime import.
import type { Observation, ProvisionAction } from "../provision-session.js";
import type { Session } from "../session/model.js";
import {
  resolveIdentityScope,
  resolveLiveControlIdentity,
  type ActControlIdentity,
} from "./identity.js";
import { evaluateBound } from "../drive-evaluate.js";
import { waitForPageReady } from "../page-ready.js";
import {
  clickCrossOriginFrameTarget,
  commitDriveListOption,
  selectDriveOption,
  overlayOptionLabels,
} from "../drive-act.js";

// `detail:"none"` already owns "return no observation". `drive` is the one
// switch for everything the drive loop does differently: it settles on its own
// schedule and pacing, guards for occlusion, commits an option row, falls back
// to coordinates in a cross-origin frame, and types an overlay-opening control
// by writing into whatever the overlay focused. The tools' behaviour is the
// absent value. It is passed by the caller, never read off the session — a tool
// act issued while a drive session is open keeps tool behaviour.
export type ActExecutorOptions = {
  drive?: boolean;
  oauthDeadline?: OAuthActionDeadline;
};

const DRIVE_DISPATCH: ActExecutorOptions = { drive: true };

type ActPhase =
  | "preparation"
  | "target_resolution"
  | "browser_action"
  | "settle"
  | "captcha_probe"
  | "observation"
  | "reply";

// One companion audit line per public act, plus a live signal when a phase
// stays active for five seconds. Durations are monotonic offsets from act
// entry; the broker command audit carries the earlier transport receipt.
// No target, typed value, or page text enters this trail.
class ActStepTiming {
  readonly operationId = currentOperatorOperationId() ?? randomUUID();
  readonly receivedAtMs = Date.now();
  private readonly started = performance.now();
  private phase: ActPhase = "preparation";
  private phaseStarted = this.started;
  private readonly phaseMs: Record<ActPhase, number> = {
    preparation: 0,
    target_resolution: 0,
    browser_action: 0,
    settle: 0,
    captcha_probe: 0,
    observation: 0,
    reply: 0,
  };
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private actionStarted: number | undefined;
  private actionEnded: number | undefined;
  private finished = false;

  constructor(private readonly sessionId: string) {
    this.armSlowSignal();
  }

  private armSlowSignal(): void {
    this.slowTimer = setTimeout(() => {
      audit(this.sessionId, "act_phase_slow", {
        operation_id: this.operationId,
        phase: this.phase,
        elapsed_ms: Math.round(performance.now() - this.phaseStarted),
        recovery_action: "retain_session_and_observe_before_retry",
      });
      this.armSlowSignal();
    }, 5_000);
    this.slowTimer.unref?.();
  }

  enter(phase: ActPhase): void {
    if (this.finished) return;
    const now = performance.now();
    this.phaseMs[this.phase] += now - this.phaseStarted;
    if (this.slowTimer !== undefined) clearTimeout(this.slowTimer);
    this.phase = phase;
    this.phaseStarted = now;
    this.armSlowSignal();
  }

  startAction(): void {
    this.actionStarted = performance.now();
    this.enter("browser_action");
  }

  endAction(): void {
    this.actionEnded = performance.now();
    this.enter("observation");
  }

  finish(): void {
    if (this.finished) return;
    const now = performance.now();
    this.phaseMs[this.phase] += now - this.phaseStarted;
    if (this.slowTimer !== undefined) clearTimeout(this.slowTimer);
    this.finished = true;
    audit(this.sessionId, "act_timing", {
      operation_id: this.operationId,
      received_at_ms: this.receivedAtMs,
      action_start_ms: Math.round((this.actionStarted ?? now) - this.started),
      action_end_ms: Math.round((this.actionEnded ?? now) - this.started),
      reply_at_ms: Math.round(now - this.started),
      action_ms: Math.round((this.actionEnded ?? now) - (this.actionStarted ?? now)),
      ...Object.fromEntries(
        Object.entries(this.phaseMs).map(([phase, duration]) => [
          `${phase}_ms`,
          Math.round(duration),
        ]),
      ),
      total_ms: Math.round(now - this.started),
    });
  }
}

export type DriveActResult =
  | {
      kind: "ok";
      combobox: boolean;
      needsUser?: NonNullable<Observation["needs_user"]>;
      oauth?: Observation["oauth"];
    }
  | { kind: "stale"; reason: string }
  | { kind: "unsupported" };

async function withOAuthActionBoundary(
  session: Session,
  provider: OAuthProviderId | undefined,
  run: (deadline: OAuthActionDeadline) => Promise<InternalActResult>,
  outputFormat: "compact" | "full",
  deadline = oauthActionDeadline(provider),
): Promise<InternalActResult> {
  if (provider === "google") {
    const gate = await withinOAuthActionDeadline(googleSessionGateForSession(session.id), deadline);
    if (!gate.ok) {
      const observation = await withinOAuthActionDeadline(
        observeSession(
          session,
          outputFormat,
          undefined,
          undefined,
          false,
          outputFormat,
          false,
          true,
          true,
        ),
        deadline,
      );
      return {
        observation: { ...observation, needs_user: gate.needs_user },
        outcome: {},
      };
    }
  }
  const releaseCooldownMs = oauthLoginLeaseCooldownMs();
  // A deadline expiry must NOT terminalize the session: the in-flight OAuth
  // operation is budget-bounded (loginWithOAuth races its own completion
  // window), so unwinding needs no teardown. Force-closing here used to
  // deregister a healthy session mid-handoff, leaving the pending
  // chooser/consent screen unreachable — observe/screenshot/oauth_settle all
  // returned "unknown provision session" and the only recovery was a fresh
  // session that lost all progress. The timeout surfaces as a recoverable
  // error while the session, browser, and page stay valid for inspection and
  // a settle/retry. Serialization custody is unchanged: the lease below still
  // drains the in-flight work (plus the cooldown) before the next OAuth
  // action acquires it, and a genuinely dead browser still surfaces as
  // unavailable through its own close paths.
  return await withOAuthActionLease(
    deadline,
    async () => {
      try {
        return await withinOAuthActionDeadline(run(deadline), deadline);
      } catch (error) {
        const uncertain = oauthErrorAfterDispatchAttempt(session, error);
        if (
          uncertain !== null ||
          (error instanceof OAuthAwaitingHumanError && error.phase !== "not_attempted")
        ) {
          // Browser timeout/navigation errors need the same evidence check as
          // request cancellation. A failed read cannot erase dispatched uncertainty.
          const completion =
            deadline.completionCheck === undefined
              ? null
              : await withinOAuthCallerDeadline(deadline.completionCheck, deadline).catch(
                  () => null,
                );
          if (completion !== null) {
            return {
              observation: completion.terminal
                ? terminalOAuthCompletionObservation(session, completion.url!)
                : await withinOAuthCallerDeadline(
                    () => observeSession(session, "compact", undefined, completion.page),
                    deadline,
                  ).catch(() => {
                    if (uncertain !== null) return uncertain;
                    throw error;
                  }),
              outcome: {},
            };
          }
        }
        if (uncertain !== null) return { observation: uncertain, outcome: {} };
        throw error;
      }
    },
    releaseCooldownMs,
  );
}

export async function runSerializedGoogleIdentityOperation<T>(
  session: Session,
  operation: (browser: BrowserController) => Promise<T>,
  options: { deadline?: OAuthActionDeadline } = {},
): Promise<{ browser: BrowserController; result: T }> {
  const browser = session.browser;
  const result =
    options.deadline === undefined
      ? await operation(browser)
      : await withinOAuthActionDeadline(operation(browser), options.deadline);
  return { browser, result };
}

async function runSerializedOAuthBoundary(
  session: Session,
  authorizedElement: InteractiveElement,
  authorizedElements: readonly InteractiveElement[],
  provider: OAuthProviderId | undefined,
  deadline: OAuthActionDeadline,
  compactAuthorization?: CompactV2TargetAuthorization,
  bindPreparedTargetAtDispatch = false,
  driveResolved = false,
): Promise<BrowserController> {
  // The caller already proved public map membership and the live drive node,
  // or supplied a canonical target present in the extracted inventory.
  if (!driveResolved) {
    const authorizedRef = provisionElementRefs(authorizedElements).get(authorizedElement);
    if (authorizedRef === undefined) {
      throw new Error("OAuth action target was not present in the authorized action map");
    }
  }
  const expectedGoogleAccountEmail = session.userEmail ?? undefined;
  const completed = await runSerializedGoogleIdentityOperation(
    session,
    async (browser) => {
      const humanHandoffTimeoutMs = oauthHumanHandoffTimeoutMs();
      await loginWithOAuth(
        browser,
        authorizedElement.selector,
        oauthActionRemainingMs(deadline),
        provider,
        provider === "github" ? undefined : expectedGoogleAccountEmail,
        (check) => {
          deadline.completionCheck = check;
        },
        () => {
          // Browser setup and the authorized click completed inside the short
          // machine phase. Only the chooser/2FA/consent wait gets the longer
          // human budget; signalling re-arms every enclosing deadline race.
          resetOAuthActionDeadline(deadline, humanHandoffTimeoutMs);
          return deadline.expiresAt;
        },
        bindPreparedTargetAtDispatch && compactAuthorization !== undefined
          ? async (dispatch) => {
              let dispatchAttempted = false;
              let handle: Awaited<ReturnType<BrowserController["bindOAuthClickTarget"]>> = null;
              try {
                const resolveCurrentTarget = async (): Promise<InteractiveElement> => {
                  if (compactAuthorization.anchor.kind === "drive") {
                    const current = compactV2AuthorizationForTarget(
                      session,
                      compactAuthorization.row.ref,
                    );
                    if (current.anchor !== compactAuthorization.anchor) throwCompactV2StaleRef();
                    const page = operationPageForSession(session);
                    if (page === undefined) throwCompactV2StaleRef();
                    const anchor = compactAuthorization.anchor;
                    const live = await resolveLiveControlIdentity(
                      page,
                      anchor.privateRef,
                      anchor.identity,
                      {
                        frame: anchor.frame,
                        documentTimeOrigin: anchor.documentTimeOrigin,
                      },
                    );
                    if (live === null) throwCompactV2StaleRef();
                    return live;
                  }
                  const fresh = (await browser.extractBrowserUseObservation()).elements;
                  retainSessionElements(session, fresh);
                  return resolveAuthorizedCompactV2Target(session, fresh, compactAuthorization);
                };
                const resolved = await resolveCurrentTarget();
                handle = await browser.bindOAuthClickTarget(resolved.selector, async () => {
                  return (await resolveCurrentTarget()).selector;
                });
                if (handle === null) {
                  throw new Error(
                    "OAuth action target changed during the identity handoff; re-observe before retrying",
                  );
                }
                dispatchAttempted = true;
                await dispatch(handle, async () => {
                  const current = await resolveCurrentTarget();
                  if (await browser.matchesOAuthClickTarget(handle!, current.selector)) return;
                  throw new Error(
                    "OAuth action target changed during the identity handoff; re-observe before retrying",
                  );
                });
              } catch (error) {
                if (!dispatchAttempted || clickDispatchStatusForError(error) === "not_dispatched") {
                  throw new ProvenPreDispatchMutationError("stale_ref", { cause: error });
                }
                throw error;
              } finally {
                await handle?.dispose().catch(() => undefined);
              }
            }
          : undefined,
        async (challenge, signal) => {
          const composed = composeOperatorSignals([
            signal,
            ...(currentOperatorRequestSignal() ? [currentOperatorRequestSignal()!] : []),
          ]);
          try {
            if (session.api === null || session.api === undefined)
              throw new Error("notification_unavailable");
            return await session.api.notifyHeightenedAuth(
              {
                service: new URL(session.startUrl).hostname.slice(0, 120),
                attempt_id: challenge.attempt_id,
                challenge_revision: challenge.challenge_revision,
                digit: challenge.number,
                observed_at: challenge.observed_at,
                expires_at: challenge.expires_at,
                window_seconds: Math.max(
                  1,
                  Math.min(600, Math.ceil(humanHandoffTimeoutMs / 1_000)),
                ),
              },
              composed.signal,
            );
          } finally {
            composed.dispose();
          }
        },
        () => {
          deadline.dispatchAttempted = true;
        },
      );
      // Human completion returns custody to bounded machine work. Give DOM
      // readiness its own short window instead of spending the human budget.
      resetOAuthActionDeadline(deadline, oauthAutomatedActionTimeoutMs());
      if (browser.page) await waitForPageReady(browser.page, { kind: "manual-action" });
    },
    { deadline },
  );
  return completed.browser;
}

export interface InternalActResult {
  observation: Observation;
  operationPage?: Page;
  outcome: {
    selectedOption?: string;
  };
  combobox?: boolean;
}

// Fix C: the honest, non-throwing "still waiting on a human" outcome for an
// oauth_login/oauth_click action. `reason` is OAuthAwaitingHumanError's own
// message — always something actually observed (no origin-return within
// budget), never a guessed cause. Mirrors observeSession's oauthInProgress()
// shape so both compact-v2 and legacy hosts get the same treatment: a normal
// (non-error) observation the host re-observes/retries against.
function oauthAwaitingHumanObservation(
  session: Session,
  error: OAuthAwaitingHumanError,
): Observation {
  invalidateCompactV2Snapshot(session);
  const url = session.browser.currentUrl();
  const reason = error.message;
  const guidance =
    error.phase === "not_attempted"
      ? "Not a failure: nothing was clicked, so no challenge is pending. Retry oauth_login."
      : "Not a failure: call operate_observe to check whether the pending challenge has resolved.";
  const oauth: NonNullable<Observation["oauth"]> = {
    state: "awaiting_human",
    reason,
    ...(error.challenge === undefined ? {} : { challenge: error.challenge }),
    ...(error.notification === undefined ? {} : { notification: error.notification }),
    next_action: "operate_observe",
  };
  return compactV2PublicObservation(session, { stage: "auth", guidance, oauth, url });
}

function oauthErrorAfterDispatchAttempt(session: Session, error: unknown): Observation | null {
  if (
    operatorMutationDispatchPhase() !== "dispatch_attempted" ||
    error instanceof ProvenPreDispatchMutationError ||
    clickDispatchStatusForError(error) === "not_dispatched" ||
    error instanceof OAuthFailedError ||
    error instanceof OAuthAwaitingHumanError ||
    error instanceof OAuthOnboardingRequiredError ||
    error instanceof OAuthAccountChoiceRequiredError
  ) {
    return null;
  }
  invalidateCompactV2Snapshot(session);
  const url = session.browser.currentUrl();
  const guidance =
    "OAuth progress is unconfirmed because an error interrupted the action after dispatch was attempted. " +
    "Call operate_observe before deciding the next action; do not repeat the OAuth action.";
  const oauth: NonNullable<Observation["oauth"]> = {
    state: "in_progress",
    completion: "unknown",
    next_action: "operate_observe",
  };
  return compactV2PublicObservation(session, { stage: "auth", guidance, oauth, url });
}

function oauthOnboardingRequiredObservation(
  session: Session,
  error: OAuthOnboardingRequiredError,
): Observation {
  invalidateCompactV2Snapshot(session);
  const url = session.browser.currentUrl();
  const guidance =
    "OAuth provider consent is complete. The relying party requires user-supplied onboarding information; inspect the current form and do not click OAuth consent again.";
  const oauth: NonNullable<Observation["oauth"]> = {
    state: "onboarding_required",
    reason: error.message,
    next_action: "operate_observe",
  };
  return compactV2PublicObservation(session, { stage: "form", guidance, oauth, url });
}

function oauthAccountChoiceRequiredObservation(
  session: Session,
  error: OAuthAccountChoiceRequiredError,
): Observation {
  invalidateCompactV2Snapshot(session);
  const url = session.browser.currentUrl();
  const guidance =
    "Google is asking which account to use. Call operate_observe to inspect the listed accounts and click the intended account; do not repeat operate_login.";
  const oauth: NonNullable<Observation["oauth"]> = {
    state: "awaiting_account_choice",
    reason: error.message,
    next_action: "operate_observe",
  };
  return compactV2PublicObservation(session, { stage: "auth", guidance, oauth, url });
}

export async function actInternally(
  sessionId: string,
  action: ProvisionAction,
  detail: ObserveDetail = "compact",
  compactV2Authorization?: CompactV2TargetAuthorization,
  operationPage?: Page,
  options?: ActExecutorOptions,
): Promise<InternalActResult> {
  const session = sessionForCall(sessionId);
  const capturedOperationPage =
    operationPage ?? (session === undefined ? undefined : operationPageForSession(session));
  const oauthProvider =
    action.kind === "oauth_login" || action.kind === "oauth_click" ? action.provider : undefined;
  try {
    const execute = async (deadline?: OAuthActionDeadline): Promise<InternalActResult> => {
      const run = async (): Promise<InternalActResult> => {
        const act = async (): Promise<InternalActResult> =>
          await executeAct(
            sessionId,
            action,
            detail,
            true,
            compactV2Authorization,
            deadline,
            capturedOperationPage,
            false,
            undefined,
            "full",
            true,
            options,
          );
        return session === undefined || options?.drive !== true
          ? await act()
          : await session.browser.withDispatchPacing(DRIVE_DISPATCH_PACING, act);
      };
      return (action.kind === "click" ||
        action.kind === "js_click" ||
        action.kind === "oauth_login" ||
        action.kind === "oauth_click") &&
        session !== undefined
        ? await withOpenedTabAdoptionLease(session.browser, run)
        : await run();
    };
    return session !== undefined && (action.kind === "oauth_login" || action.kind === "oauth_click")
      ? await withOAuthActionBoundary(
          session,
          oauthProvider,
          execute,
          "compact",
          options?.oauthDeadline,
        )
      : await execute(undefined);
  } catch (error) {
    if (
      error instanceof OAuthAwaitingHumanError &&
      options?.oauthDeadline?.capAt !== undefined &&
      options.oauthDeadline.dispatchAttempted !== true
    ) {
      throw error;
    }
    if (session !== undefined && (action.kind === "oauth_login" || action.kind === "oauth_click")) {
      const progress = oauthErrorAfterDispatchAttempt(session, error);
      if (progress !== null) return { observation: progress, outcome: {} };
    }
    // Fix C: an OAuth wait timing out is honest uncertainty, not a failure —
    // return it as a normal (non-throwing) observation instead of an error.
    if (error instanceof OAuthAwaitingHumanError && session !== undefined) {
      return { observation: oauthAwaitingHumanObservation(session, error), outcome: {} };
    }
    if (error instanceof OAuthOnboardingRequiredError && session !== undefined) {
      return { observation: oauthOnboardingRequiredObservation(session, error), outcome: {} };
    }
    if (error instanceof OAuthAccountChoiceRequiredError && session !== undefined) {
      return { observation: oauthAccountChoiceRequiredObservation(session, error), outcome: {} };
    }
    if (session?.compactV2Active === true && !(error instanceof ProvisionTargetMissingError)) {
      throw new CompactV2ActionFailureError(
        compactV2ActionFailureReason(error, action.kind),
        clickDispatchStatusForError(error),
      );
    }
    throw error;
  }
}

export async function act(
  sessionId: string,
  action: ProvisionAction,
  detail: ObserveDetail = "compact",
  outputFormat: "compact" | "full" = "full",
  compactMapEmitted = true,
  oauthDeadline?: OAuthActionDeadline,
): Promise<Observation> {
  const timing = new ActStepTiming(sessionId);
  const session = sessionForCall(sessionId);
  const capturedOperationPage =
    session === undefined ? undefined : operationPageForSession(session);
  let screenshotDispatched = false;
  const oauthProvider =
    action.kind === "oauth_login" || action.kind === "oauth_click" ? action.provider : undefined;
  try {
    let queuedOAuthAuthorization: CompactV2TargetAuthorization | undefined;
    let preparedOAuthDispatch = false;
    const prepared = preparedOAuthLoginTarget.getStore();
    if (
      action.kind === "oauth_login" &&
      prepared?.sessionId === sessionId &&
      prepared.target === action.target
    ) {
      queuedOAuthAuthorization = prepared.authorization;
      preparedOAuthDispatch = true;
    } else if (session?.compactV2Active === true && action.kind === "oauth_login") {
      try {
        queuedOAuthAuthorization = compactV2AuthorizationForTarget(session, action.target);
      } catch (error) {
        audit(sessionId, "act", { kind: action.kind, target: "<rejected-v2-target>" });
        throw error;
      }
    }
    const execute = async (deadline?: OAuthActionDeadline): Promise<InternalActResult> => {
      const run = async (): Promise<InternalActResult> =>
        await executeAct(
          sessionId,
          action,
          detail,
          false,
          queuedOAuthAuthorization,
          deadline,
          capturedOperationPage,
          preparedOAuthDispatch,
          () => {
            screenshotDispatched = true;
          },
          outputFormat,
          compactMapEmitted,
          undefined,
          timing,
        );
      return (action.kind === "click" ||
        action.kind === "js_click" ||
        action.kind === "oauth_login" ||
        action.kind === "oauth_click") &&
        session !== undefined
        ? await withOpenedTabAdoptionLease(session.browser, run)
        : await run();
    };
    const result =
      session !== undefined && (action.kind === "oauth_login" || action.kind === "oauth_click")
        ? await withOAuthActionBoundary(
            session,
            oauthProvider,
            execute,
            outputFormat,
            oauthDeadline,
          )
        : await execute(undefined);
    timing.enter("reply");
    if (session !== undefined && nativeDialogObservation(session) !== undefined)
      return result.observation;
    if (oauthDeadline?.capAt !== undefined && Date.now() >= oauthDeadline.capAt) {
      return result.observation;
    }
    const threeDs = await withinOAuthCallerDeadline(
      () => observedThreeDsChallenge(sessionId),
      oauthDeadline,
    ).catch((error: unknown) => {
      if (error instanceof OAuthAwaitingHumanError) return undefined;
      throw error;
    });
    return threeDs === undefined
      ? result.observation
      : { ...result.observation, three_ds: threeDs };
  } catch (error) {
    if (
      error instanceof OAuthAwaitingHumanError &&
      oauthDeadline?.capAt !== undefined &&
      oauthDeadline.dispatchAttempted !== true
    ) {
      throw error;
    }
    timing.enter("reply");
    if ((action.kind === "click" || action.kind === "upload") && action.screenshot) {
      if (error instanceof ScreenshotClickError) throw error;
      if (screenshotDispatched)
        throw new ScreenshotClickError(
          "screenshot_click_uncertain",
          "dispatched",
          action.kind === "upload"
            ? error instanceof UploadError
              ? error.failure
              : { phase: "post_upload", cause: "post_upload_failed" }
            : undefined,
        );
    }
    if (session !== undefined && (action.kind === "oauth_login" || action.kind === "oauth_click")) {
      const progress = oauthErrorAfterDispatchAttempt(session, error);
      if (progress !== null) return progress;
    }
    // Fix C: an OAuth wait timing out is honest uncertainty, not a failure —
    // return it as a normal (non-throwing) observation instead of an error.
    if (error instanceof OAuthAwaitingHumanError && session !== undefined) {
      return oauthAwaitingHumanObservation(session, error);
    }
    if (error instanceof OAuthOnboardingRequiredError && session !== undefined) {
      return oauthOnboardingRequiredObservation(session, error);
    }
    if (error instanceof OAuthAccountChoiceRequiredError && session !== undefined) {
      return oauthAccountChoiceRequiredObservation(session, error);
    }
    if (
      ["oauth_login", "click", "js_click", "type", "type_secret", "select"].includes(action.kind) &&
      operatorMutationDispatchPhase() !== "dispatch_attempted"
    ) {
      if (error instanceof ProvenPreDispatchMutationError) throw error;
      if (error instanceof CompactV2StaleRefError) {
        throw new ProvenPreDispatchMutationError("stale_ref", { cause: error });
      }
    }
    if (session?.compactV2Active === true) {
      // Preserve only the retry evidence consumed by operate_click. Raw browser
      // diagnostics and every other action failure keep the existing mapping.
      if (
        action.kind === "click" &&
        clickDispatchStatusForError(error) === "not_dispatched" &&
        error instanceof Error &&
        /intercepts pointer events/.test(error.message)
      ) {
        throw new BrowserClickDispatchError(
          "not_dispatched",
          new Error("click failed: intercepts pointer events"),
        );
      }
      throw new Error(compactV2ActionFailureReason(error, action.kind));
    }
    throw error;
  } finally {
    timing.finish();
  }
}

// ── Contract C act targets ──
// The driver (BrowserController's Contract C verbs) owns frame-vs-page
// dispatch; executeAct only resolves a fresh observation element to a
// DriverTarget and picks the verb.

function actDriverTarget(el: InteractiveElement): OpaqueDriverTarget {
  const frame = frameTargetFor(el);
  if (frame !== null) return { kind: "frame", frame, selector: el.selector };
  return { kind: "selector", selector: el.selector };
}

function actsThroughOverlay(el: InteractiveElement, picker: boolean): boolean {
  if (picker) return true;
  const role = (el.role ?? "").toLowerCase();
  const type = (el.type ?? "").toLowerCase();
  return (
    role === "combobox" ||
    role === "searchbox" ||
    type === "search" ||
    type === "date" ||
    type === "datetime-local" ||
    type === "month"
  );
}

function submitsOnEnter(el: InteractiveElement, ariaLabel: string): boolean {
  const role = (el.role ?? "").toLowerCase();
  const type = (el.type ?? "").toLowerCase();
  return (
    role === "searchbox" ||
    type === "search" ||
    el.name === "q" ||
    /search/i.test(`${ariaLabel} ${el.placeholder ?? ""}`)
  );
}

async function submitTypedField(
  browser: BrowserController,
  page: Page | undefined,
  submit: boolean,
): Promise<void> {
  if (submit) await browser.press("Enter", page);
}

function scopeForElement(page: Page, el: InteractiveElement): Page | Frame {
  if (el.framePath === undefined || el.framePath === null || el.framePath.length === 0) return page;
  let frame: Frame = page.mainFrame();
  for (const part of el.framePath.split("/")) {
    const child = frame.childFrames()[Number(part)];
    if (child === undefined) return page;
    frame = child;
  }
  return frame;
}

// The occlusion guard the drive used to carry in its own dispatch: a cookie
// banner or sticky footer over the target swallows the click while the page
// still reports a dispatch, so the caller records a step that never landed.
// Absent a box (still loading) it says nothing and the actionability waits rule.
async function clickTargetOccluded(scope: Page | Frame, selector: string): Promise<boolean> {
  return await evaluateBound(
    scope,
    (sel: string) => {
      const registry = (
        window as Window & {
          __tsDriveRegistry?: { resolveSelector?: (selector: string) => Element[] };
        }
      ).__tsDriveRegistry;
      const element = registry?.resolveSelector?.(sel)[0] ?? document.querySelector(sel);
      if (element === null) return false;
      // The snapshot keeps offscreen fillables so the model can name them, and
      // the dispatch scrolls before clicking — so measure where the click will
      // actually land, not where the element sits right now. "instant" is
      // load-bearing: a page with scroll-behavior:smooth would animate and the
      // rect below would still be the pre-scroll one.
      const before = element.getBoundingClientRect();
      const inView =
        before.width > 0 &&
        before.height > 0 &&
        before.bottom > 0 &&
        before.top < innerHeight &&
        before.right > 0 &&
        before.left < innerWidth;
      if (!inView) {
        element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      const composedContains = (ancestor: Element, descendant: Element): boolean => {
        let current: Element | null = descendant;
        while (current !== null) {
          if (current === ancestor) return true;
          const root = current.getRootNode();
          current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
        }
        return false;
      };
      return hit !== null && !composedContains(element, hit) && !composedContains(hit, element);
    },
    selector,
  ).catch(() => false);
}

async function clickDriveCheckbox(
  scope: Page | Frame,
  ref: string,
  click: (handle: ElementHandle<Element>) => Promise<void>,
): Promise<void> {
  const inputHandle = await scope.evaluateHandle((key) => {
    const registry = (window as Window & { __tsDriveRegistry?: { nodes: Map<string, Element> } })
      .__tsDriveRegistry;
    const node = registry?.nodes.get(key);
    return node instanceof HTMLInputElement &&
      node.isConnected &&
      node.type === "checkbox" &&
      !node.matches(":disabled") &&
      node.closest('[aria-disabled="true"]') === null
      ? node
      : null;
  }, ref);
  const input = inputHandle.asElement();
  try {
    if (input === null) throw new CompactV2StaleRefError("stale_ref");
    const before = await input.evaluate((node) => node.checked);
    const targetHandle = await input.evaluateHandle((node) => {
      const canClick = (element: HTMLElement): boolean => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        if (
          box.width <= 0 ||
          box.height <= 0 ||
          style.visibility !== "visible" ||
          style.pointerEvents === "none" ||
          style.opacity === "0"
        )
          return false;
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        if (x < 0 || x >= innerWidth || y < 0 || y >= innerHeight) return true;
        const root = element.getRootNode() as Document | ShadowRoot;
        return element.contains(root.elementFromPoint(x, y));
      };
      if (canClick(node)) return node;
      const labels = Array.from(node.labels ?? []).filter(canClick);
      return labels.find((label) => label.htmlFor !== "") ?? labels[0] ?? node;
    });
    try {
      // When a custom skin intercepts the input, native label activation still
      // delivers one trusted click and the normal input/change events.
      await click(targetHandle);
    } catch (error) {
      if (clickDispatchStatusForError(error) !== "dispatched") throw error;
    } finally {
      await targetHandle.dispose().catch(() => undefined);
    }
    if (!(await input.evaluate((node) => node.isConnected && node.checked !== before))) {
      throw new CompactV2ActionFailureError("checkbox_unchanged");
    }
  } finally {
    await inputHandle.dispose().catch(() => undefined);
  }
}

// Re-resolve against FRESH elements — never trust a stale index. Shared by the
// type_secret / select / click-group ref paths; `internalLabel`/`noMatchPrefix`
// keep each caller's error wording, `withVisibleCandidates` its candidate list.
async function resolveFreshActTarget(
  session: Session,
  browser: BrowserController,
  compactV2ActionPage: Page | undefined,
  compactV2Authorization: CompactV2TargetAuthorization | undefined,
  resolutionTarget: string,
  internalAccess: boolean,
  internalLabel: string,
  noMatchPrefix: string,
  actionTarget: string,
  withVisibleCandidates: boolean,
): Promise<{
  el: InteractiveElement;
  fresh: InteractiveElement[];
  driveIdentity: ActControlIdentity | undefined;
}> {
  const driveAnchor =
    compactV2Authorization?.anchor.kind === "drive" ? compactV2Authorization.anchor : undefined;
  if (driveAnchor !== undefined) {
    const current = compactV2AuthorizationForTarget(session, compactV2Authorization!.row.ref);
    if (current.anchor !== driveAnchor) throwCompactV2StaleRef();
  }
  const driveIdentity = driveAnchor?.identity ?? session.drive?.identities?.get(resolutionTarget);
  const livePage = compactV2ActionPage ?? browser.page;
  if (driveIdentity !== undefined && livePage !== null) {
    const live = await resolveLiveControlIdentity(
      livePage,
      resolutionTarget,
      driveIdentity,
      driveAnchor === undefined
        ? undefined
        : {
            frame: driveAnchor.frame,
            documentTimeOrigin: driveAnchor.documentTimeOrigin,
          },
    );
    if (live !== null) {
      return { el: live, fresh: session.lastElements, driveIdentity };
    }
    if (session.compactV2Active) {
      if (!internalAccess) throwCompactV2StaleRef();
      throw new CompactV2StaleRefError("stale_ref");
    }
    const stale = staleTargetError(session, actionTarget, session.lastElements);
    if (stale !== null) throw stale;
    throw new CompactV2StaleRefError("stale_ref");
  }
  const fresh = (await browser.extractBrowserUseObservation(compactV2ActionPage)).elements;
  retainSessionElements(session, fresh);
  // resolveTarget recomputes identities (incl. volatile positional-group
  // fingerprints) from these FRESH elements, so a ref whose group fingerprint
  // changed since the last observe resolves to null, not a survivor (#399).
  const el =
    compactV2Authorization === undefined
      ? resolveTarget(fresh, resolutionTarget)
      : resolveAuthorizedCompactV2Target(session, fresh, compactV2Authorization);
  if (el !== null) return { el, fresh, driveIdentity: undefined };
  if (session.compactV2Active) {
    if (!internalAccess) throwCompactV2StaleRef();
    throw new Error(`${internalLabel}: internal live target changed`);
  }
  const stale = staleTargetError(session, actionTarget, fresh);
  if (stale !== null) throw stale;
  const prefix = noMatchPrefix === "" ? "" : `${noMatchPrefix}: `;
  const visible = withVisibleCandidates
    ? " Visible: " +
      fresh
        .map((e) => `"${e.screenPath ?? elementRef(e)}"`)
        .slice(0, 20)
        .join(", ")
    : "";
  throw new Error(`${prefix}no element matched target "${actionTarget}".${visible}`);
}

async function executeAct(
  sessionId: string,
  action: ProvisionAction,
  detail: ObserveDetail,
  internalAccess: boolean,
  internalAuthorization?: CompactV2TargetAuthorization,
  oauthDeadline?: OAuthActionDeadline,
  operationPage?: Page,
  preparedOAuthDispatch = false,
  onScreenshotDispatched?: () => void,
  outputFormat: "compact" | "full" = "full",
  compactMapEmitted = true,
  options?: ActExecutorOptions,
  timing?: ActStepTiming,
): Promise<InternalActResult> {
  const session = sessionForCall(sessionId);
  if (session === undefined) throw new Error(`unknown provision session ${sessionId}`);
  if (session.browser.nativeDialogs?.blocked)
    throw new Error("native_dialog_pending: use operate_dialog");
  let browser = session.browser;
  const compactV2ActionPage = operationPage ?? operationPageForSession(session);
  const driveSettle =
    session.drive !== null && action.kind !== "oauth_login" && action.kind !== "oauth_click";
  const skipToolSettle = options?.drive === true;
  let settleMs = 0;
  const settle = async (combobox = false) => {
    if (skipToolSettle || browser.nativeDialogs?.blocked) return;
    const started = Date.now();
    timing?.enter("settle");
    try {
      const target = compactV2ActionPage ?? browser.page;
      if (target)
        await waitForPageReady(
          target,
          driveSettle ? { kind: "drive-action", combobox } : { kind: "manual-action" },
        );
    } finally {
      settleMs += Date.now() - started;
      timing?.enter("browser_action");
    }
  };
  const actStarted = Date.now();
  let actedCombobox = false;
  let actionPageAfter = compactV2ActionPage;
  let completedAction: ProvisionAction = action;
  let resolutionTarget: string | undefined;
  let auditTarget: string | undefined;
  let compactV2Authorization = internalAuthorization;
  if (
    "target" in action &&
    action.target !== undefined &&
    !((action.kind === "click" || action.kind === "upload") && action.screenshot)
  ) {
    if (session.compactV2Active && !internalAccess) {
      try {
        compactV2Authorization ??= compactV2AuthorizationForTarget(
          session,
          action.target,
          action.kind === "click",
        );
        resolutionTarget = compactV2Authorization.legacyRef;
        auditTarget = action.target;
      } catch (error) {
        audit(sessionId, "act", { kind: action.kind, target: "<rejected-v2-target>" });
        throw error;
      }
    } else {
      resolutionTarget = action.target;
      auditTarget =
        session.compactV2Active && internalAccess
          ? "<internal-target>"
          : parseLocatorTarget(action.target) !== null
            ? "<mode>=<redacted>"
            : action.target;
    }
  }
  if (compactV2ActionPage?.isClosed()) {
    if ((action.kind === "click" || action.kind === "upload") && action.screenshot)
      throw new ScreenshotClickError("stale_screenshot", "not_dispatched");
    if (!("target" in action) || action.target === undefined)
      throw new Error("action source page is closed");
    if (session.compactV2Active) throwCompactV2StaleRef();
    throw new TargetStaleError({
      status: "target_stale",
      target: action.target,
      after_generation: session.generation,
      reobserve_required: true,
      replacement_candidates: {} as Record<string, string[]>,
      retry_policy: "do_not_retry_old_ref",
    });
  }
  timing?.startAction();
  audit(sessionId, "act", {
    ...(timing === undefined ? {} : { operation_id: timing.operationId }),
    kind: action.kind,
    ...(auditTarget !== undefined ? { target: auditTarget } : {}),
    ...("url" in action
      ? { url: session.compactV2Active ? compactV2AuditUrl(action.url) : action.url }
      : {}),
  });

  // The URL the action is taken ON — captured BEFORE the action navigates.
  const urlBeforeAction = compactV2ActionPage?.url() ?? browser.currentUrl();
  // Document identity BEFORE the action dispatches, so the return can report
  // honestly whether the document changed while the action was settling.
  let docBeforeAction: string | undefined;
  try {
    docBeforeAction = browser.mainDocumentIdentity(compactV2ActionPage);
  } catch {
    docBeforeAction = undefined;
  }

  // Contract C dispatch: every browser action below goes through exactly one
  // driver-verb call site per verb; the driver owns frame-vs-page dispatch.
  // An action page that is NOT the active page is dispatched untracked
  // (pre-existing semantics); the active page keeps dispatch tracking for
  // ordinary clicks and js_click never tracks.
  const actType = async (
    target: LegacyDriverTarget,
    text: string,
    sealed: boolean,
  ): Promise<void> => {
    await browser.type(target, text, sealed, compactV2ActionPage);
  };
  const actClick = async (
    target: LegacyDriverTarget & { method: ClickMethod },
  ): Promise<void> => {
    const dispatchPage =
      compactV2ActionPage !== undefined && !browser.isActivePage(compactV2ActionPage)
        ? compactV2ActionPage
        : undefined;
    await browser.click(target, dispatchPage);
  };

  try {
    switch (action.kind) {
      case "goto": {
        await browser.navigate(action.url, compactV2ActionPage);
        if (
          browser.oauthProductPage !== null ||
          browser.oauthProviderPage !== null ||
          browser.activeOAuthAttempt !== null
        ) {
          const retained = await abortPendingOAuthAttempt(
            browser,
            compactV2ActionPage ?? browser.page,
          );
          if (retained !== null) actionPageAfter = retained;
          rememberOAuthCompletionSourcePage(session, actionPageAfter);
        }
        break;
      }
      case "press": {
        await browser.press(action.key, compactV2ActionPage);
        break;
      }
      case "oauth_settle": {
        actionPageAfter = await settleAfterOAuth(browser, compactV2ActionPage);
        rememberOAuthCompletionSourcePage(session, actionPageAfter);
        break;
      }
      case "oauth_abort": {
        const retained = await abortPendingOAuthAttempt(browser);
        if (retained !== null) actionPageAfter = retained;
        rememberOAuthCompletionSourcePage(session, actionPageAfter);
        break;
      }
      case "scroll": {
        let target: OpaqueDriverTarget | undefined;
        if (action.target !== undefined) {
          timing?.enter("target_resolution");
          const { el } = await resolveFreshActTarget(
            session,
            browser,
            compactV2ActionPage,
            compactV2Authorization,
            resolutionTarget!,
            internalAccess,
            "scroll",
            "",
            action.target,
            false,
          );
          target = actDriverTarget(el);
          timing?.enter("browser_action");
        }
        await browser.scroll(action.direction ?? "down", compactV2ActionPage, target);
        if (target !== undefined) await settle();
        break;
      }
      case "type_secret": {
        const value = session.secretSlots.get(action.slot)?.value;
        if (value === undefined) {
          throw new CompactV2ActionFailureError(
            "missing_secret_slot: no sealed slot is loaded. For a saved login, call " +
              "operate_login with action='load_saved', session_id, reference (or service), and fields. " +
              "Use list_credentials to read the credential's field_names; pass those exact names " +
              '(for example fields:["username","password"], or ["login","password"]). ' +
              "Then call operate_type with ref and the returned slot name for each field. " +
              "For a page value instead, use operate_extract with into_slot first.",
          );
        }
        const locator = parseLocatorTarget(resolutionTarget!);
        if (locator !== null) {
          const resolved = await browser.resolvePageTarget(
            locator.mode,
            locator.value,
            "type",
            compactV2ActionPage,
          );
          if (!resolved.ok) {
            if (resolved.reason === "none") {
              throw new Error(`type_secret: no element matched locator "${action.target}".`);
            }
            throw new AmbiguousProvisionTargetError(action.target, resolved.candidates);
          }
          try {
            await browser.typeHandle(resolved.handle, value, true);
            await submitTypedField(browser, compactV2ActionPage, action.submit === true);
          } finally {
            await resolved.handle.dispose().catch(() => undefined);
          }
          audit(sessionId, "type_secret", {
            slot: action.slot,
            locator_mode: locator.mode,
            host: registrableHost(urlBeforeAction),
          });
          break;
        }
        const el = (
          await resolveFreshActTarget(
            session,
            browser,
            compactV2ActionPage,
            compactV2Authorization,
            resolutionTarget!,
            internalAccess,
            "type_secret",
            "type_secret",
            action.target,
            false,
          )
        ).el;
        // Type the REAL value into the page. It crosses only browser↔page; the
        // value is never returned to the host and never logged.
        await actType(actDriverTarget(el), value, true);
        await submitTypedField(browser, compactV2ActionPage, action.submit === true);
        audit(sessionId, "type_secret", {
          slot: action.slot,
          target: auditTarget,
          host: registrableHost(urlBeforeAction),
        });
        break;
      }
      case "select": {
        const el = (
          await resolveFreshActTarget(
            session,
            browser,
            compactV2ActionPage,
            compactV2Authorization,
            resolutionTarget!,
            internalAccess,
            "select",
            "select",
            action.target,
            true,
          )
        ).el;
        const driveSelectPage = compactV2ActionPage ?? browser.page;
        const committedText =
          options?.drive === true && driveSelectPage !== null && driveSelectPage !== undefined
            ? await selectDriveOptionOrRefuse(
                scopeForElement(driveSelectPage, el),
                el.selector,
                action.text ?? "",
              )
            : await browser.select(actDriverTarget(el), action.text, compactV2ActionPage);
        session.committedSelectValues.set(
          compactV2CommittedSelectKey(session, el.selector),
          compactV2CommittedSelectValue(session, committedText),
        );
        completedAction = { ...action, text: committedText };
        await settle();
        break;
      }
      case "set_phone_country": {
        // No captured element — the bot finds the phone-local native <select>.
        await browser.setPhoneCountry(action.country, compactV2ActionPage);
        await settle();
        break;
      }
      case "click":
      case "js_click":
      case "type":
      case "upload":
      case "oauth_click": {
        // Masked-secret boundary: a released card's PAN/CVV reach this path
        // only as opaque per-digit tokens ({{pan}}, {{pan:5}}, {{cvv}}, …).
        // Substitute the real digits HERE — after target resolution begins,
        // immediately before the keystroke write — so the agent's text never
        // carries them and the substituted value is never echoed (type
        // results carry no typed text). A session without a released card
        // leaves the text byte-identical.
        const typedText =
          action.kind !== "type"
            ? undefined
            : session.releasedPaymentCard === null
              ? action.text
              : substituteCardTokens(session.releasedPaymentCard.card, action.text);
        if (action.kind === "click" && action.screenshot) {
          if (!compactV2ActionPage)
            throw new ScreenshotClickError("stale_screenshot", "not_dispatched");
          actionPageAfter =
            (await adoptTabOpenedByClick(session, browser, async () => {
              await clickScreenshot(compactV2ActionPage, action.screenshot!, () => undefined);
              onScreenshotDispatched?.();
            })) ?? actionPageAfter;
          await settle();
          if (browser.isActivePage(compactV2ActionPage)) {
            actionPageAfter = (await adoptOpenedTab(session, browser, 0)) ?? actionPageAfter;
          }
          break;
        }
        if (action.kind === "upload" && action.screenshot) {
          if (!compactV2ActionPage)
            throw new ScreenshotClickError("stale_screenshot", "not_dispatched");
          await browser.uploadFileOnPage(
            compactV2ActionPage,
            async (armChooser) => {
              await clickScreenshot(
                compactV2ActionPage,
                action.screenshot!,
                () => undefined,
                armChooser,
              );
              onScreenshotDispatched?.();
            },
            action.path,
          );
          audit(sessionId, "upload", {
            target: "<screenshot-point>",
            path: "<local-file>",
            host: registrableHost(urlBeforeAction),
          });
          await settle();
          break;
        }
        // Locator-form target (`text=…` / `css=…`): the host is pointing at a
        // control that has NO `@e:` ref because the inventory never emitted it (a
        // bare click-handler <div> with no role/label, e.g. a SPA "Add To Cart"
        // that falls past the card-scan cap). Resolve it directly against the live
        // page instead of the extracted-element list.
        const locator = parseLocatorTarget(resolutionTarget!);
        if (locator !== null) {
          if (action.kind !== "click" && action.kind !== "js_click" && action.kind !== "type") {
            throw new Error(
              `operate_act kind="${action.kind}" does not accept a text=/css= locator target; ` +
                `use an @e: ref from operate_observe.`,
            );
          }
          const resolved = await browser.resolvePageTarget(
            locator.mode,
            locator.value,
            action.kind,
            compactV2ActionPage,
          );
          if (!resolved.ok) {
            if (resolved.reason === "none") {
              throw new ProvisionTargetMissingError(
                `no element matched locator "${action.target}". If the control is visible, ` +
                  `try a shorter/exact text= label or a css=<selector>.`,
              );
            }
            throw new AmbiguousProvisionTargetError(action.target, resolved.candidates);
          }
          // Mark the session non-promotable BEFORE the action: a locator action can't
          // be replayed from the inventory (the element was never in it), so a
          // skill synthesized from this run would silently omit the step. Setting
          // it up front means an action that lands but then throws still can't leave
          // the session promotable (see captureAndPromoteSession) (codex).
          try {
            if (action.kind === "click" || action.kind === "js_click") {
              actionPageAfter =
                (await adoptTabOpenedByClick(session, browser, async () => {
                  await actClick({
                    kind: "handle",
                    handle: resolved.handle,
                    method: action.kind,
                  });
                })) ?? actionPageAfter;
            } else {
              await actType({ kind: "handle", handle: resolved.handle }, typedText!, false);
              await submitTypedField(browser, compactV2ActionPage, action.submit === true);
            }
          } finally {
            await resolved.handle.dispose().catch(() => undefined);
          }
          audit(sessionId, action.kind, {
            locator_mode: locator.mode,
            host: registrableHost(urlBeforeAction),
          });
          if (action.kind !== "type") {
            await settle();
            // A tab opened by JS a tick after the click lands during the
            // settle above, not inside the click's own grace window. Drain it
            // here — the queue is already populated, so this costs nothing.
            if (compactV2ActionPage === undefined || browser.isActivePage(compactV2ActionPage)) {
              actionPageAfter = (await adoptOpenedTab(session, browser, 0)) ?? actionPageAfter;
            }
          }
          break;
        }
        // Re-resolve against FRESH elements every act — never trust a stale index.
        timing?.enter("target_resolution");
        const { el, fresh, driveIdentity } = await resolveFreshActTarget(
          session,
          browser,
          compactV2ActionPage,
          compactV2Authorization,
          resolutionTarget!,
          internalAccess,
          action.kind,
          "",
          action.target,
          true,
        );
        timing?.enter("browser_action");
        actedCombobox = actsThroughOverlay(el, driveIdentity?.picker === true);
        const ariaLabelAttribute =
          driveIdentity === undefined ? (el.ariaLabel ?? "") : (driveIdentity.ariaLabel ?? "");
        // Preserve frame identity (origin + path) for the frame-scoped fill.
        if (action.kind === "click" || action.kind === "js_click") {
          const clickPage = compactV2ActionPage ?? browser.page;
          // Only the drive's extra dispatch arms consume a frame scope; the
          // tools reach a frame through actDriverTarget's frame target, so
          // walking the positional frame path for them would be dead work.
          const clickScope =
            options?.drive !== true || clickPage === null || clickPage === undefined
              ? undefined
              : scopeForElement(clickPage, el);
          const checkbox =
            action.kind === "click" && clickScope !== undefined && el.type === "checkbox";
          if (
            action.kind === "click" &&
            clickScope !== undefined &&
            !checkbox &&
            (await clickTargetOccluded(clickScope, el.selector))
          ) {
            throw new BrowserClickDispatchError(
              "not_dispatched",
              "click target is occluded by an overlay",
            );
          }
          // One adoption arm/grace around whichever dispatch runs: an option row
          // or a cross-origin coordinate click can open a target=_blank tab
          // just as an ordinary click can, and paying the grace per candidate
          // would charge every click for the branches that declined.
          const commitsListOption =
            action.kind === "click" &&
            clickPage !== null &&
            clickPage !== undefined &&
            clickScope !== undefined;
          const crossOriginScope =
            action.kind === "click" && clickScope !== undefined && "parentFrame" in clickScope
              ? clickScope
              : undefined;
          actionPageAfter =
            (await adoptTabOpenedByClick(session, browser, async () => {
              if (checkbox) {
                await clickDriveCheckbox(clickScope, resolutionTarget!, (handle) =>
                  actClick({ kind: "handle", handle, method: "click" }),
                );
                return;
              }
              if (
                commitsListOption &&
                clickPage !== null &&
                clickPage !== undefined &&
                clickScope !== undefined &&
                (await commitDriveListOption(clickPage, clickScope, el.selector))
              ) {
                return;
              }
              if (
                crossOriginScope !== undefined &&
                clickPage !== null &&
                clickPage !== undefined &&
                (await clickCrossOriginFrameTarget(clickPage, crossOriginScope, el.selector))
              ) {
                return;
              }
              await actClick({ ...actDriverTarget(el), method: action.kind });
            })) ?? actionPageAfter;
        } else if (action.kind === "type") {
          clearCommittedSelectValue(session, el.selector);
          const actTarget = actDriverTarget(el);
          if (options?.drive === true && actedCombobox && compactV2ActionPage !== undefined) {
            // The click may remount the field into an overlay that takes focus,
            // so the text goes to whatever is focused — after an explicit
            // select-all, because insertText alone APPENDS to a committed value.
            // The suggestion baseline is read AFTER the overlay opens; reading
            // it before would make the refresh wait return on the stale rows.
            await actClick({ ...actTarget, method: "click" });
            await waitForPageReady(compactV2ActionPage, { kind: "overlay" }).catch(() => undefined);
            const overlayBefore = await overlayOptionLabels(compactV2ActionPage);
            await compactV2ActionPage.keyboard.press("ControlOrMeta+a");
            await compactV2ActionPage.keyboard.insertText(typedText ?? "");
            await waitForPageReady(compactV2ActionPage, {
              kind: "overlay-refresh",
              before: overlayBefore,
            });
          } else {
            await actType(actTarget, typedText!, false);
          }
          await submitTypedField(
            browser,
            compactV2ActionPage,
            action.submit === true ||
              (options?.drive === true && submitsOnEnter(el, ariaLabelAttribute)),
          );
          // #635 fix (not a gate on typing): Shopify only enables delivery-rate
          // selection after the required address line is committed by
          // blur/change, not merely after the raw keystrokes land.
          if (actTarget.kind === "selector" && isRequiredShippingAddressLine1(el)) {
            await browser.commitRequiredShippingAddressLine1(el.selector, compactV2ActionPage);
          }
          if (
            typedText !== undefined &&
            /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typedText) &&
            (el.type === "email" ||
              /\b(?:email|e-mail|username|login)\b/i.test(
                [el.name, el.placeholder, el.ariaLabel, el.labelText].filter(Boolean).join(" "),
              ))
          ) {
            session.signupIdentifier = typedText;
          }
        } else if (action.kind === "upload") {
          if (compactV2ActionPage !== undefined) {
            await browser.uploadFileOnPage(compactV2ActionPage, el.selector, action.path);
          } else {
            await browser.uploadFile(el.selector, action.path);
          }
          audit(sessionId, "upload", {
            target: auditTarget,
            path: session.compactV2Active ? "<local-file>" : action.path,
            host: registrableHost(urlBeforeAction),
          });
        } else {
          if (compactV2ActionPage !== undefined && !browser.isActivePage(compactV2ActionPage)) {
            throwCompactV2StaleRef();
          }
          if (oauthDeadline === undefined) {
            throw new Error("OAuth action deadline was not established");
          }
          browser = await runSerializedOAuthBoundary(
            session,
            el,
            fresh,
            action.provider,
            oauthDeadline,
            compactV2Authorization,
          );
          const completedPage = browser.completedOAuthPage() ?? undefined;
          rememberOAuthCompletionSourcePage(session, completedPage);
          actionPageAfter = completedPage ?? actionPageAfter;
        }
        if (action.kind !== "type" || driveSettle) {
          await settle(action.kind === "type" && (el.role ?? "").toLowerCase() === "combobox");
        }
        // Only a plain click follows a tab it opened. oauth_click owns its own
        // provider-page lifecycle and upload never opens one.
        if (
          (action.kind === "click" || action.kind === "js_click") &&
          (compactV2ActionPage === undefined || browser.isActivePage(compactV2ActionPage))
        ) {
          actionPageAfter = (await adoptOpenedTab(session, browser, 0)) ?? actionPageAfter;
        }
        break;
      }
      case "oauth_login": {
        if (compactV2ActionPage !== undefined && !browser.isActivePage(compactV2ActionPage)) {
          throwCompactV2StaleRef();
        }
        // Atomic OAuth deliberately accepts only the observed stable ref. A raw
        // locator would lose the same stale-reference guarantees as every other
        // action before the provider transition begins. Resolve it by the
        // identity it was OBSERVED under: a drive ref carries the drive's own
        // record, a tools ref the tools' authorization/fresh inventory. The
        // drive's internal dispatch still uses its private registry key.
        const driveAnchor =
          compactV2Authorization?.anchor.kind === "drive"
            ? compactV2Authorization.anchor
            : undefined;
        const driveResolved =
          driveAnchor !== undefined ||
          (internalAccess && session.drive?.identities?.get(resolutionTarget!) !== undefined);
        let fresh: InteractiveElement[];
        let el: InteractiveElement | null;
        if (driveResolved) {
          const livePage = compactV2ActionPage ?? browser.page;
          if (driveAnchor !== undefined) {
            const current = compactV2AuthorizationForTarget(
              session,
              compactV2Authorization!.row.ref,
            );
            if (current.anchor !== driveAnchor) throwCompactV2StaleRef();
          }
          const identity =
            driveAnchor?.identity ?? session.drive!.identities!.get(resolutionTarget!)!;
          fresh = session.lastElements;
          el =
            livePage === null
              ? null
              : await resolveLiveControlIdentity(
                  livePage,
                  resolutionTarget!,
                  identity,
                  driveAnchor === undefined
                    ? undefined
                    : {
                        frame: driveAnchor.frame,
                        documentTimeOrigin: driveAnchor.documentTimeOrigin,
                      },
                );
          if (el === null) {
            if (session.compactV2Active) throw new CompactV2StaleRefError("stale_ref");
            throw new Error("oauth_login: internal live target changed");
          }
        } else {
          fresh = (await browser.extractBrowserUseObservation(compactV2ActionPage)).elements;
          retainSessionElements(session, fresh);
          el =
            compactV2Authorization === undefined
              ? resolveTarget(fresh, resolutionTarget!)
              : resolveAuthorizedCompactV2Target(session, fresh, compactV2Authorization);
          if (el === null) {
            if (session.compactV2Active) {
              if (!internalAccess) throwCompactV2StaleRef();
              throw new Error("oauth_login: internal live target changed");
            }
            throw new Error(
              `oauth_login: no element matched target "${action.target}". Re-observe and use the OAuth control ref.`,
            );
          }
        }
        if (oauthDeadline === undefined) {
          throw new Error("OAuth action deadline was not established");
        }
        browser = await runSerializedOAuthBoundary(
          session,
          el,
          driveResolved ? [el] : fresh,
          action.provider,
          oauthDeadline,
          compactV2Authorization,
          preparedOAuthDispatch,
          driveResolved,
        );
        const completedPage = browser.completedOAuthPage() ?? undefined;
        rememberOAuthCompletionSourcePage(session, completedPage);
        actionPageAfter = completedPage ?? actionPageAfter;
        break;
      }
    }
  } finally {
    timing?.endAction();
    // An act no longer retires the action map. Refs are node-bound and
    // re-resolved live against the observed epoch on every act, so the agent can
    // fill a whole form from one observation. Only LEAVING the observed document
    // retires them — the same condition the authorization check enforces — so
    // drop the snapshot exactly then, and fail closed if the epoch is unreadable.
    if (session.compactV2Index !== null) {
      let stillObservedDocument = false;
      try {
        stillObservedDocument = session.compactV2Index.epoch.doc === compactV2EpochDoc(session);
      } catch {}
      if (!stillObservedDocument) invalidateCompactV2Snapshot(session);
    }
  }
  const native = nativeDialogObservation(session);
  if (native !== undefined) return { observation: native, outcome: {} };
  if (action.kind === "click" || action.kind === "js_click") {
    actionPageAfter = returnFromClosedPicker(session, actionPageAfter);
  }
  if (
    action.kind === "click" ||
    action.kind === "js_click" ||
    action.kind === "type" ||
    action.kind === "type_secret" ||
    action.kind === "select" ||
    action.kind === "press"
  ) {
    markCaptchaDocumentEngaged(
      session,
      typeof actionPageAfter?.url === "function" ? actionPageAfter.url() : undefined,
    );
  }
  // `detail:"none"` returns a minimal ack (the action ran; no perception emitted)
  // so multi-field fills don't each echo the page. The host must call
  // operate_observe before its next ref-targeted act (refs aren't refreshed here).
  const terminalOAuthCompletionUrl = browser.takeOAuthTerminalCompletionUrl();
  const actionObservationPage = actionPageAfter;
  const observeStarted = Date.now();
  const observation =
    terminalOAuthCompletionUrl !== null
      ? terminalOAuthCompletionObservation(session, terminalOAuthCompletionUrl)
      : detail === "none" && action.kind !== "oauth_login"
        ? compactV2PublicObservation(session, {
            stage: safeStageV2(
              actionObservationPage?.url() ?? browser.currentUrl(),
              session.lastElements,
            ),
            observed: "none",
            url: actionObservationPage?.url() ?? browser.currentUrl(),
          })
        : await observeSession(
            session,
            detail === "none" ? "compact" : detail,
            undefined,
            actionObservationPage,
            true,
            outputFormat,
            outputFormat === "compact" &&
              !(
                (action.kind === "type" || action.kind === "type_secret") &&
                action.submit === true
              ),
            compactMapEmitted,
            undefined,
            // E4: echo the acted control's current row (w=acted) in the delta
            // so a write is confirmable from its own result.
            compactV2Authorization?.row?.ref,
            timing === undefined ? undefined : (phase) => timing.enter(phase),
          );
  if (session.drive !== null) {
    const observeMs = Date.now() - observeStarted;
    session.drive.lastActProfile = {
      ...session.drive.lastActProfile,
      act_ms: Math.max(0, Date.now() - actStarted - settleMs - observeMs),
      settle_ms: settleMs,
      observe_ms: observeMs,
    };
  }
  const actionDocAfter = (() => {
    try {
      return browser.mainDocumentIdentity(actionObservationPage);
    } catch {
      return undefined;
    }
  })();
  const navigatedDuringSettle =
    docBeforeAction !== undefined &&
    actionDocAfter !== undefined &&
    docBeforeAction !== actionDocAfter;
  const observationWithNavigation = navigatedDuringSettle
    ? ({ ...observation, navigated: true } as typeof observation)
    : observation;
  return {
    ...(actionPageAfter === undefined ? {} : { operationPage: actionPageAfter }),
    observation:
      completedAction.kind === "select" && observationWithNavigation.format !== "browser-use-dom"
        ? { ...observationWithNavigation, selected_option: completedAction.text }
        : observationWithNavigation,
    outcome: {
      ...(completedAction.kind === "select" ? { selectedOption: completedAction.text } : {}),
    },
    combobox: actedCombobox,
  };
}

async function selectDriveOptionOrRefuse(
  scope: Page | Frame,
  selector: string,
  text: string,
): Promise<string> {
  const { outcome, committed } = await selectDriveOption(scope, selector, text);
  if (outcome === "ok") return committed;
  if (outcome === "missing") throw new CompactV2StaleRefError("stale_ref");
  throw new CompactV2ActionFailureError(outcome);
}

async function guardDriveOauthTarget(sessionId: string, target: string): Promise<DriveActResult> {
  const session = sessionForCall(sessionId);
  const identity = session?.drive?.identities?.get(target);
  const page = session?.browser.page ?? null;
  if (session === undefined || identity === undefined || page === null) {
    // No drive identity record: this target came from a fallback observation,
    // so it is the tools' to resolve, not the drive's to dispatch.
    return { kind: "unsupported" };
  }
  const scope = await resolveIdentityScope(page, target, identity);
  if (scope === null) return { kind: "stale", reason: "stale_ref" };
  if (await clickTargetOccluded(scope, identity.selector)) {
    return { kind: "stale", reason: "occluded" };
  }
  // Clean and still the control the drive observed: DISPATCH it. An OAuth
  // handoff is an ordinary action; refusing it here and falling through to the
  // tools path is what let a drive ref lose its target to the tools' index.
  return { kind: "ok", combobox: false };
}

export async function dispatchDriveAct(
  sessionId: string,
  action: ProvisionAction,
  deadline?: OAuthActionDeadline,
): Promise<DriveActResult> {
  // "unsupported" means the shared executor has no drive verb for this action
  // and the caller should fall back to the tools path. A DISPATCH failure is a
  // different thing — the act did not land on the control, which is stale.
  if (
    action.kind !== "click" &&
    action.kind !== "type" &&
    action.kind !== "type_secret" &&
    action.kind !== "select" &&
    action.kind !== "scroll" &&
    action.kind !== "oauth_login"
  ) {
    return { kind: "unsupported" };
  }
  if (action.kind === "oauth_login") deadline ??= oauthActionDeadline(action.provider);
  try {
    if (action.kind === "oauth_login") {
      const guard = await withinOAuthActionDeadline(
        guardDriveOauthTarget(sessionId, action.target),
        deadline!,
      );
      if (guard.kind !== "ok") return guard;
    } else if (
      action.kind !== "scroll" &&
      sessionForCall(sessionId)?.drive?.identities?.get(action.target) === undefined
    ) {
      return { kind: "unsupported" };
    }
    const result = await actInternally(
      sessionId,
      action,
      "none",
      undefined,
      undefined,
      deadline === undefined ? DRIVE_DISPATCH : { ...DRIVE_DISPATCH, oauthDeadline: deadline },
    );
    // An OAuth act can end on a wall (no live provider session, a 2FA hand-off)
    // WITHOUT dispatching: the executor returns that as an observation. The
    // drive must surface it — dropping it here would re-observe the unchanged
    // page and look like the action did nothing.
    return {
      kind: "ok",
      combobox: result.combobox === true,
      ...(result.observation.oauth === undefined ? {} : { oauth: result.observation.oauth }),
      ...(result.observation.needs_user === undefined
        ? {}
        : { needsUser: result.observation.needs_user }),
    };
  } catch (error) {
    if (
      error instanceof OAuthAwaitingHumanError &&
      deadline?.capAt !== undefined &&
      deadline.dispatchAttempted !== true
    ) {
      throw error;
    }
    const session = sessionForCall(sessionId);
    if (error instanceof OAuthAwaitingHumanError && session !== undefined) {
      return {
        kind: "ok",
        combobox: false,
        oauth: oauthAwaitingHumanObservation(session, error).oauth,
      };
    }
    if (error instanceof OAuthAccountChoiceRequiredError && session !== undefined) {
      return {
        kind: "ok",
        combobox: false,
        oauth: oauthAccountChoiceRequiredObservation(session, error).oauth,
      };
    }
    if (error instanceof CompactV2StaleRefError) return { kind: "stale", reason: "stale_ref" };
    if (error instanceof TargetStaleError) return { kind: "stale", reason: "stale" };
    const message = error instanceof Error ? error.message : String(error);
    // A tracked click that reached the element and only then failed did land —
    // telling the drive it never executed invites a second submit. The evidence
    // is a CLICK's own dispatch listener, so it says nothing about a type whose
    // focusing click landed before the keystrokes were written.
    const dispatchStatus =
      error instanceof CompactV2ActionFailureError
        ? error.dispatchStatus
        : clickDispatchStatusForError(error);
    if (action.kind === "click" && dispatchStatus === "dispatched") {
      return { kind: "ok", combobox: false };
    }
    // A select that could not take the value was refused by the CONTROL; the
    // drive must not blame the ref and retire it. A ref that went stale before
    // the select was ever attempted stays stale.
    if (action.kind === "select" && !/stale_ref|reobserve_required/i.test(message)) {
      return { kind: "stale", reason: message === "not_select" ? "not_select" : "option_missing" };
    }
    return {
      kind: "stale",
      reason: /occluded|intercepts pointer/i.test(message) ? "occluded" : "stale_ref",
    };
  }
}

export function compactV2SelectionFailureReason(error: unknown): string {
  return compactV2ActionFailureReason(error, "select");
}

function compactV2ActionFailureReason(error: unknown, kind: ProvisionAction["kind"]): string {
  if (error instanceof CompactV2ActionFailureError) return error.message;
  // Fix C: report the honest, observed outcome — never the removed
  // unverified-cause string ("the saved session may have expired"). A
  // pending `awaiting_human` normally returns as a non-throwing observation
  // (see act()/actInternally() below); this branch is a defensive fallback
  // for any caller of this reason-mapper that doesn't go through that path.
  if (error instanceof OAuthAwaitingHumanError) return "awaiting_human";
  if (error instanceof OAuthAccountChoiceRequiredError) return "awaiting_account_choice";
  if (error instanceof OAuthFailedError) return error.message;
  if (error instanceof CompactV2UnresolvedLabelError) return "target_unresolved";
  if (error instanceof ScreenshotClickError) return error.code;
  if (error instanceof CompactV2StaleRefError) return "stale_ref";
  if (error instanceof TargetStaleError) return "reobserve_required";
  if (error instanceof ProvisionTargetNotAllowedError) {
    // 2026-09-06 dogfood: a bare `target_not_allowed` gave the agent no host,
    // no allowlist, and no remedy — a recoverable step died as a dead end.
    // Preserve the refusal detail and stable leading token callers
    // match on and append that detail. Machine-readable-first: everything
    // before the first colon is unchanged.
    return `target_not_allowed: ${error.message}`;
  }
  // select failures route through Playwright's own error text, which embeds
  // selector/option strings that can be private page content — keep that
  // path a bare, scrubbed "selection_failed" (see the private-selection
  // tests in operate-session-flow.test.ts). Any other action kind gets the
  // same target_not_allowed treatment: a blocking failure on a legitimate
  // action must carry its reason, never collapse to an opaque dead end.
  if (kind === "select") return "selection_failed";
  return error instanceof Error && error.message.length > 0
    ? `action_failed: ${error.message}`
    : "action_failed";
}

const OPENED_TAB_GRACE_MS = 300;

const openedTabAdoptionTails = new WeakMap<BrowserController, Promise<void>>();

async function withOpenedTabAdoptionLease<T>(
  browser: BrowserController,
  run: () => Promise<T>,
): Promise<T> {
  const previous = openedTabAdoptionTails.get(browser) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((resolve) => {
    release = resolve;
  });
  openedTabAdoptionTails.set(
    browser,
    previous.then(
      () => turn,
      () => turn,
    ),
  );
  await previous.catch(() => undefined);
  try {
    return await run();
  } finally {
    release();
  }
}

async function adoptOpenedTab(
  session: Session,
  browser: BrowserController,
  graceMs: number,
): Promise<Page | undefined> {
  const url = await browser.adoptOpenedTab(graceMs).catch(() => null);
  if (url === null) return undefined;
  const page = browser.activePage();
  if (page !== null && oauthCompletionSourcePage(session) !== undefined) {
    rememberOAuthCompletionSourcePage(session, page);
  } else if (page !== null && session.compactV2Active) {
    rememberCompactV2SourcePage(session, page);
  }
  audit(session.id, "new_tab_adopted", { host: registrableHost(url) });
  return page ?? undefined;
}

async function adoptTabOpenedByClick(
  session: Session,
  browser: BrowserController,
  click: () => Promise<void>,
): Promise<Page | undefined> {
  browser.armOpenedTabAdoption();
  let adopted: Page | undefined;
  try {
    await click();
  } finally {
    adopted = await adoptOpenedTab(session, browser, OPENED_TAB_GRACE_MS);
  }
  return adopted;
}
