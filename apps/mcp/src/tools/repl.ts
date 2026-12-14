import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  normalizeAllowedCookieOrigins,
  type BrokerCallReceipt,
  type NeedsOwnerActionStatus,
} from "../bot/broker/protocol.js";
import type { ReplTurnDispatchSummary } from "../bot/repl/protocol.js";
import type { OperatorRpcTransport } from "../bot/broker/forwarder.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import type { BrokerNotifier } from "../bot/broker/transport.js";
import { normalizeProfileSelection } from "../bot/profile-path.js";
import { validateNamedProfileSlug } from "../bot/profile.js";
import {
  createWireReplWorkerHost,
  type ReplWorkerHost,
  type WireReplWorkerHostOptions,
} from "../bot/repl/worker-host.js";
import { ALWAYS_LOAD_META } from "./always-load.js";
import type { Tool } from "./index.js";

export const replInputSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe("Owned browser session ID to reuse across turns."),
    url: z
      .string()
      .url()
      .optional()
      .describe(
        "URL to open a new browser session at when sessionId is omitted, or to navigate an existing sessionId to.",
      ),
    profile: z
      .string()
      .max(256)
      .optional()
      .describe(
        "Optional named durable profile slug (`personal`, `work`, etc.) resolved under ~/.trusty-squire/profiles/<slug>. Mutually exclusive with ephemeral: true.",
      ),
    ephemeral: z
      .boolean()
      .optional()
      .describe(
        "When true, open a disposable isolated BrowserContext (clean cookies/storage, reaped on close or idle TTL). Mutually exclusive with profile.",
      ),
    allowedCookieOrigins: z
      .array(z.string().min(1))
      .max(64)
      .optional()
      .describe(
        "Optional origin allowlist for outbound Cookie headers on this session's target family (strips Cookie headers outside these origins while keeping the shared Chrome profile).",
      ),
    code: z
      .string()
      .min(1)
      .max(200 * 1024)
      .describe(
        "Async JavaScript body executed inside the unprivileged REPL worker with `browser`, `page`, and `vault` globals.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(120_000)
      .optional()
      .describe("Optional wall-time cap in milliseconds for this REPL turn."),
    close: z
      .boolean()
      .optional()
      .describe("When true, close the REPL worker and browser session after this turn."),
  })
  .strict();

export type ReplToolInput = z.infer<typeof replInputSchema>;

export interface ReplToolResult {
  readonly ok: boolean;
  readonly profile: string;
  readonly status?: "needs_owner_action";
  readonly needsOwnerAction?: NeedsOwnerActionStatus;
  readonly captchaVisionChallenge?: Record<string, unknown>;
  readonly sessionId?: string;
  readonly value?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
  readonly output: string;
  readonly outputTruncated: boolean;
  readonly receipts: readonly BrokerCallReceipt[];
  readonly dispatchSummary?: ReplTurnDispatchSummary;
  readonly workerRespawned?: boolean;
  readonly closed: boolean;
  readonly sessionExpired?: boolean;
  readonly closeError?: { readonly code: string; readonly message: string };
}

export type ReplCapableForwarder = Partial<OperatorRpcTransport>;

export interface ReplExecutionContext {
  readonly profile?: ReplProfile;
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly notifyUser?: BrokerNotifier;
}

const DESCRIPTION = `Execute an async JavaScript snippet inside Trusty Squire's OS-confined, unprivileged REPL worker over the versioned broker RPC channel.

The worker exposes only \`browser\`, \`page\`, and \`vault\` globals (plus bounded \`console\` and timers) with zero direct filesystem, network, env, or secret access:
- \`browser\`: \`pages()\`, \`currentPage()\`, \`newPage({ url? })\`, \`closePage(pageId)\`, \`newContext({ ephemeral?, url? })\`, \`identities()\`
- \`page\`: \`handle()\`, \`navigate(url)\`, \`observe()\`, \`frames()\`, \`click(target)\`, \`type(target, text)\`, \`fillIdentity(target, field, { value?, account?, select? })\`, \`select(target, option?)\`, \`press(key)\`, \`scroll(dir)\`, \`screenshot()\`, \`evaluate(expr)\`, \`frame(ref).evaluate(expr)\`, \`share({ pageId?, reason? })\`, \`stopShare({ pageId? })\`, \`dialogs()\`, \`answerDialog(action, { dialogId?, promptText? })\` (action: "accept" | "dismiss")
- \`vault\`: \`list(filter?)\`, \`cards()\`, \`login(params)\`, \`otp(params)\`, \`enrollTotp(params)\`, \`pay(params)\`, \`capture(params)\`, \`captureFromPage({ contextId, pageId, docGen, expectedOrigin, target, strategy?, name, label?, kind?, fieldName?, authShape?, operationId })\`, \`fetch(params)\`, \`grant(params)\`, \`revoke(params)\`, \`reveal(params)\`

\`page.observe()\` returns \`contextId\`, \`pageId\`, \`docGen\`, \`origin\`, \`url\`, and \`title\` alongside the elements (restricted observes, i.e. \`restricted: true\`, \`preRevealFence\`, or an armed fence, return \`url\` as the origin only and omit \`title\`), so pass them straight to \`vault.captureFromPage\` (\`expectedOrigin\` = \`origin\`, \`target\` = \`{ kind: "ref", ref }\` using an element \`ref\` from that observe). \`label\` tells apart several keys stored under one \`name\`; \`authShape\` is \`bearer\`, \`header:<name>\`, or \`query:<param>\` (not for \`kind: "login"\`).

For signup identity fields, call \`page.fillIdentity(target, field)\` with field \`first_name\`, \`last_name\`, \`full_name\`, \`birthday\`, or \`country\` instead of typing or asking the user: the broker types the value from the signed-in Google account's profile (legal name, else display name; country only from an explicit home address; \`select: true\` for dropdowns) and returns \`{ status: "filled", field, source }\` or \`{ status: "needs_value", field, reason }\`, never the value. A \`value\` you pass wins over the profile. On \`needs_value\`, ask the user for that field; never invent identity values.

A page \`target\` is an element from \`page.observe()\`, its \`ref\` string, \`{ kind: "ref", ref }\`, or \`{ kind: "selector", selector }\`.

Same-origin \`page.evaluate()\` is permitted; cross-origin \`frame.evaluate()\` is hard-refused. Secrets stay inside the privileged broker; payments and sensitive credential actions require approval and durable WAL journaling. Pass \`url\` (plus optional \`profile\` for an isolated durable profile or \`ephemeral: true\` for a disposable context) to start a browser session, \`sessionId\` to continue one, or omit all to run sessionless vault calls. Pass \`close: true\` when done. Returns bounded output and structured \`receipts\`.

When a result carries \`captchaVisionChallenge\`, its image is attached: answer it in the next turn by clicking the matching \`tiles[i].target\` (or typing into \`textInput.target\`), then clicking \`verify.target\`.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The owner action a broker `open` reported for a session it still returned
 * live (e.g. a captcha hand-off found on landing), or undefined.
 */
function landingOwnerAction(
  observation: unknown,
  receiptId: string,
): NeedsOwnerActionStatus | undefined {
  if (!isRecord(observation)) return undefined;
  const direct = isRecord(observation.needsOwnerAction) ? observation.needsOwnerAction : undefined;
  const needsUser = isRecord(observation.needs_user) ? observation.needs_user : undefined;
  if (observation.status !== "needs_owner_action" && direct === undefined) return undefined;
  const reason =
    (typeof direct?.reason === "string" && direct.reason.length > 0 ? direct.reason : undefined) ??
    (typeof needsUser?.reason === "string" && needsUser.reason.length > 0
      ? needsUser.reason
      : undefined) ??
    "owner_action_required";
  const shareUrl =
    (typeof direct?.shareUrl === "string" && direct.shareUrl.length > 0
      ? direct.shareUrl
      : undefined) ??
    (typeof needsUser?.share_url === "string" && needsUser.share_url.length > 0
      ? needsUser.share_url
      : undefined);
  const kind =
    (typeof direct?.kind === "string" && direct.kind.length > 0 ? direct.kind : undefined) ??
    (typeof needsUser?.kind === "string" && needsUser.kind.length > 0 ? needsUser.kind : undefined);
  const detail =
    (typeof direct?.detail === "string" && direct.detail.length > 0 ? direct.detail : undefined) ??
    (typeof needsUser?.detail === "string" && needsUser.detail.length > 0
      ? needsUser.detail
      : undefined);
  const frameHost =
    (typeof direct?.frameHost === "string" && direct.frameHost.length > 0
      ? direct.frameHost
      : undefined) ??
    (typeof needsUser?.frame_host === "string" && needsUser.frame_host.length > 0
      ? needsUser.frame_host
      : undefined);
  return {
    status: "needs_owner_action",
    reason,
    ...(kind !== undefined ? { kind } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(frameHost !== undefined ? { frameHost } : {}),
    ...(shareUrl !== undefined ? { shareUrl } : {}),
    receiptId,
  };
}

function extractNeedsOwnerAction(
  value: unknown,
  receipts: readonly BrokerCallReceipt[],
  prior?: NeedsOwnerActionStatus,
  linklessOnly = false,
): NeedsOwnerActionStatus | undefined {
  // Share-backed and linkless owner actions are tracked apart. A newer
  // share-backed action (e.g. a captcha hand-off link) replaces an older one,
  // including one carried in from before the turn; a later linkless action
  // (e.g. vault_locked) never hides a live share URL. A successful
  // page.stopShare clears the share-backed ones before it.
  // With `linklessOnly`, only the linkless candidate is returned: the
  // fallback used when the share-backed one's link turns out to be dead.
  let shareBacked: NeedsOwnerActionStatus | undefined =
    !linklessOnly && prior?.shareUrl !== undefined ? prior : undefined;
  let linkless: NeedsOwnerActionStatus | undefined;
  const carriedLinkless = prior?.shareUrl === undefined ? prior : undefined;
  let sawShareLifecycleReceipt = false;
  for (const r of receipts) {
    if (r.status === "needs_owner_action") {
      if (r.method === "page.share") sawShareLifecycleReceipt = true;
      const action: NeedsOwnerActionStatus = {
        status: "needs_owner_action",
        reason: r.reason ?? r.message ?? "owner_action_required",
        ...(r.kind !== undefined ? { kind: r.kind } : {}),
        ...(r.detail !== undefined ? { detail: r.detail } : {}),
        ...(r.frameHost !== undefined ? { frameHost: r.frameHost } : {}),
        ...(r.shareUrl !== undefined ? { shareUrl: r.shareUrl } : {}),
        receiptId: r.callId,
      };
      if (action.shareUrl !== undefined) {
        if (!linklessOnly) shareBacked = action;
      } else linkless = action;
    } else if (r.method === "page.stopShare" && r.status === "ok") {
      sawShareLifecycleReceipt = true;
      shareBacked = undefined;
    }
  }
  if (shareBacked !== undefined) return shareBacked;
  if (linkless !== undefined) return linkless;
  if (
    !sawShareLifecycleReceipt &&
    isRecord(value) &&
    value.status === "needs_owner_action" &&
    !(linklessOnly && typeof value.shareUrl === "string")
  ) {
    return {
      status: "needs_owner_action",
      reason: typeof value.reason === "string" ? value.reason : "owner_action_required",
      ...(typeof value.kind === "string" && value.kind.length > 0 ? { kind: value.kind } : {}),
      ...(typeof value.detail === "string" && value.detail.length > 0 ? { detail: value.detail } : {}),
      ...(typeof value.frameHost === "string" && value.frameHost.length > 0
        ? { frameHost: value.frameHost }
        : {}),
      ...(typeof value.shareUrl === "string" ? { shareUrl: value.shareUrl } : {}),
      receiptId:
        typeof value.receiptId === "string"
          ? value.receiptId
          : (receipts[receipts.length - 1]?.callId ?? "repl_turn"),
    };
  }
  return carriedLinkless;
}

/**
 * Per-MCP-connection controller owning persistent OS-confined `ReplWorkerHost`
 * instances keyed by broker `sessionId`. Host creation is serialized per
 * session so overlapping turns never spawn duplicate worker processes.
 */
interface ReplProfile {
  readonly name: string;
  readonly accountProfile: string;
  readonly sessionId?: string;
}

export class ReplToolRuntime {
  private readonly profiles = new Map<string, ReplProfile>();
  private readonly hostPromises = new Map<string, Promise<ReplWorkerHost>>();
  // The latest unanswered captcha challenge per session, from open or a navigate/click this turn.
  private readonly captchaChallenges = new Map<string, Record<string, unknown>>();
  private readonly closingSessions = new Set<string>();
  private closed = false;

  constructor(
    private readonly transport: ReplCapableForwarder,
    private readonly hostOptions?: WireReplWorkerHostOptions,
    private readonly defaultProfile = "default",
  ) {}

  profileFor(args: ReplToolInput): ReplProfile {
    const requested = normalizeProfileSelection(args.profile);
    const continuesSession =
      args.url === undefined && requested === undefined && args.ephemeral !== true;
    const sessionId =
      args.sessionId ??
      (continuesSession ? (this.transport.defaultSessionId?.() ?? "") : undefined);
    if (sessionId !== undefined) {
      return {
        ...(this.profiles.get(sessionId) ?? {
          name: this.defaultProfile,
          accountProfile: this.defaultProfile,
        }),
        sessionId,
      };
    }
    if (args.ephemeral === true) {
      return { name: "ephemeral", accountProfile: this.defaultProfile };
    }
    const name = requested ?? this.defaultProfile;
    return { name, accountProfile: name };
  }

  private assertNotClosing(sessionId: string): void {
    if (this.closingSessions.has(sessionId)) {
      throw new BrokerRefusal(
        "session_closing",
        sessionId.length > 0
          ? `Session ${sessionId} is currently closing`
          : "REPL worker is currently closing",
      );
    }
  }

  private async getOrCreateHost(sessionId: string, signal?: AbortSignal): Promise<ReplWorkerHost> {
    this.assertNotClosing(sessionId);
    const existing = this.hostPromises.get(sessionId);
    if (existing !== undefined) return await existing;
    if (this.transport.createRpcClient === undefined) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl",
      );
    }
    const createRpcClient = this.transport.createRpcClient.bind(this.transport);
    const pending = (async () => {
      const rpcClient = await createRpcClient(signal);
      const host = createWireReplWorkerHost(rpcClient, sessionId, {
        ...this.hostOptions,
        onRpcResult: (method, result) => {
          if (method !== "page.navigate" && method !== "page.click") return;
          if (isRecord(result) && isRecord(result.captchaVisionChallenge)) {
            this.captchaChallenges.set(sessionId, result.captchaVisionChallenge);
          } else this.captchaChallenges.delete(sessionId);
        },
      });
      if (this.closed || this.closingSessions.has(sessionId)) {
        await host.close().catch(() => undefined);
        throw new BrokerRefusal(
          this.closed ? "broker_lost" : "session_closing",
          this.closed ? "REPL runtime is closed" : `Session ${sessionId} is currently closing`,
        );
      }
      return host;
    })();
    this.hostPromises.set(sessionId, pending);
    try {
      return await pending;
    } catch (err) {
      if (this.hostPromises.get(sessionId) === pending) {
        this.hostPromises.delete(sessionId);
      }
      throw err;
    }
  }

  async execute(args: ReplToolInput, ctx: ReplExecutionContext = {}): Promise<ReplToolResult> {
    if (this.closed) {
      throw new BrokerRefusal("broker_lost", "REPL runtime is closed");
    }
    if (args.profile !== undefined && args.ephemeral === true) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Cannot combine named durable profile with ephemeral: true",
      );
    }
    const requestedProfile = normalizeProfileSelection(args.profile);
    if (requestedProfile !== undefined && requestedProfile !== "default") {
      validateNamedProfileSlug(requestedProfile);
    }
    let normalizedAllowedCookieOrigins: string[] | undefined;
    if (args.allowedCookieOrigins !== undefined) {
      try {
        normalizedAllowedCookieOrigins = normalizeAllowedCookieOrigins(args.allowedCookieOrigins);
      } catch (err) {
        throw new BrokerRefusal(
          "invalid_arguments",
          err instanceof Error ? err.message : "Invalid allowedCookieOrigins",
        );
      }
    }
    const requestId = ctx.requestId ?? randomUUID();

    // 1. Negotiate `rpcV1` capability BEFORE opening a session or spawning a worker.
    if (this.transport.assertRpcV1 === undefined || this.transport.createRpcClient === undefined) {
      throw new BrokerRefusal(
        "broker_upgrade_required",
        "Connected broker does not support rpcV1; upgrade and restart the broker service to use repl",
      );
    }
    await this.transport.assertRpcV1(ctx.signal);

    // 2. Resolve or open broker session. Receipts and owner actions produced
    //    before the turn (navigation to `url`, open landing) are carried into
    //    the turn result so a captcha hand-off is never dropped.
    const profile = ctx.profile ?? this.profileFor(args);
    let sessionId = profile.sessionId ?? "";
    const preTurnReceipts: BrokerCallReceipt[] = [];
    let openOwnerAction: NeedsOwnerActionStatus | undefined;
    let openChallenge: Record<string, unknown> | undefined;
    if (args.sessionId !== undefined) {
      this.assertNotClosing(args.sessionId);
      if (this.transport.hasSession !== undefined && !this.transport.hasSession(args.sessionId)) {
        throw new BrokerRefusal("stale_lease", "Session is not owned by this MCP connection");
      }
      sessionId = args.sessionId;
      if (args.url !== undefined && this.transport.rpc !== undefined) {
        const navReply = await this.transport.rpc(
          { sessionId, method: "page.navigate", params: { url: args.url } },
          `${requestId}:nav`,
          ctx.signal,
        );
        if (!navReply.ok) {
          throw new BrokerRefusal(
            navReply.error?.code ?? "navigation_failed",
            navReply.error?.message ?? `Failed to navigate session ${sessionId} to ${args.url}`,
          );
        }
        preTurnReceipts.push(navReply.receipt);
      }
    } else if (args.url !== undefined || args.profile !== undefined || args.ephemeral === true) {
      if (this.transport.openReplSession === undefined) {
        throw new BrokerRefusal(
          "broker_upgrade_required",
          "Connected broker transport cannot open REPL sessions",
        );
      }
      const openOpts = {
        ...(requestedProfile !== undefined ? { profile: requestedProfile } : {}),
        ...(args.ephemeral === true ? { ephemeral: true } : {}),
        ...(normalizedAllowedCookieOrigins !== undefined
          ? { allowedCookieOrigins: normalizedAllowedCookieOrigins }
          : {}),
        ...(process.env.TRUSTY_SQUIRE_BACKGROUND_CHROME === "0" ? {} : { background: true }),
      };
      const opened = await this.transport.openReplSession(
        args.url ?? "about:blank",
        `${requestId}:open`,
        ctx.signal,
        ctx.notifyUser,
        openOpts,
      );
      if (opened.sessionId === undefined) {
        const needsUser = isRecord(opened.observation.needs_user)
          ? opened.observation.needs_user
          : undefined;
        const code =
          (typeof needsUser?.wall === "string" && needsUser.wall.length > 0
            ? needsUser.wall
            : undefined) ??
          (typeof needsUser?.code === "string" && needsUser.code.length > 0
            ? needsUser.code
            : undefined) ??
          "needs_owner_action";
        const reason =
          (typeof needsUser?.reason === "string" && needsUser.reason.length > 0
            ? needsUser.reason
            : undefined) ??
          (typeof needsUser?.message === "string" && needsUser.message.length > 0
            ? needsUser.message
            : undefined) ??
          (typeof needsUser?.wall === "string" && needsUser.wall.length > 0
            ? needsUser.wall
            : undefined) ??
          "Browser session requires human attention before REPL execution";
        const shareUrl =
          (typeof needsUser?.shareUrl === "string" && needsUser.shareUrl.length > 0
            ? needsUser.shareUrl
            : undefined) ??
          (typeof needsUser?.share_url === "string" && needsUser.share_url.length > 0
            ? needsUser.share_url
            : undefined);
        const needsOwnerAction: NeedsOwnerActionStatus = {
          status: "needs_owner_action",
          reason,
          ...(shareUrl !== undefined ? { shareUrl } : {}),
          receiptId: `${requestId}:open`,
        };
        return {
          ok: false,
          profile: profile.name,
          status: "needs_owner_action",
          needsOwnerAction,
          value: opened.observation,
          error: {
            code,
            message: reason,
          },
          output: "",
          outputTruncated: false,
          receipts: [],
          closed: false,
        };
      }
      sessionId = opened.sessionId;
      this.profiles.set(sessionId, profile);
      openOwnerAction = landingOwnerAction(opened.observation, `${requestId}:open`);
      if (isRecord(opened.observation) && isRecord(opened.observation.captchaVisionChallenge)) {
        openChallenge = opened.observation.captchaVisionChallenge;
      }
    }

    if (openChallenge !== undefined) this.captchaChallenges.set(sessionId, openChallenge);
    else this.captchaChallenges.delete(sessionId);

    // 3. Run the turn in the OS-confined REPL worker over broker wire `rpc`.
    this.assertNotClosing(sessionId);
    const host = await this.getOrCreateHost(sessionId, ctx.signal);
    const onAbort = (): void => {
      host.killWorker("SIGKILL");
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    let turn;
    try {
      if (ctx.signal?.aborted) {
        throw ctx.signal.reason ?? new BrokerRefusal("cancelled", "REPL turn cancelled");
      }
      turn = await host.eval(
        args.code,
        args.timeoutMs !== undefined
          ? {
              wallTimeoutMs: args.timeoutMs,
              cpuTimeoutMs: Math.min(args.timeoutMs, host.limits.turnCpuTimeoutMs),
            }
          : undefined,
      );
    } finally {
      ctx.signal?.removeEventListener("abort", onAbort);
    }

    // 4. Compute owner-action status BEFORE optional `close: true` teardown so
    //    a live share-backed escalation (e.g. CAPTCHA handoff) is never revoked
    //    milliseconds after notifying the owner.
    let closed = false;
    let sessionExpired = false;
    let closeError: { readonly code: string; readonly message: string } | undefined;
    const receipts = [...preTurnReceipts, ...turn.receipts];
    let needsOwnerAction = extractNeedsOwnerAction(turn.value, receipts, openOwnerAction);
    // Linkless owner action (e.g. vault_locked) still pending if the reported
    // share link turns out to be dead.
    const linklessFallback = extractNeedsOwnerAction(turn.value, receipts, openOwnerAction, true);
    if (
      needsOwnerAction !== undefined &&
      needsOwnerAction.shareUrl !== undefined &&
      sessionId.length > 0 &&
      this.transport.rpc !== undefined
    ) {
      try {
        const statusReply = await this.transport.rpc(
          { sessionId, method: "page.shareStatus", params: {} },
          `${requestId}:share-status`,
          ctx.signal,
        );
        // A share that ended, or was replaced by one with a different link,
        // leaves the reported link dead.
        if (
          statusReply.ok &&
          isRecord(statusReply.result) &&
          (statusReply.result.active === false ||
            (typeof statusReply.result.shareUrl === "string" &&
              statusReply.result.shareUrl !== needsOwnerAction.shareUrl))
        ) {
          needsOwnerAction = linklessFallback;
        } else if (!statusReply.ok && statusReply.error?.code === "stale_lease") {
          needsOwnerAction = undefined;
          sessionExpired = true;
          closed = true;
        }
      } catch (err) {
        if (err instanceof BrokerRefusal && err.code === "stale_lease") {
          needsOwnerAction = undefined;
          sessionExpired = true;
          closed = true;
        }
      }
      if (sessionExpired) {
        this.hostPromises.delete(sessionId);
        await host.close().catch(() => undefined);
      }
    }

    // 5. Optional teardown when caller passed `close: true`, skipped if a live
    //    share-backed owner handoff is active on this session. Keep both the
    //    closing marker and host entry in place until worker + broker teardown
    //    settle so an overlapping turn cannot spawn another worker during close.
    const preserveLiveShareHandoff =
      needsOwnerAction !== undefined && needsOwnerAction.shareUrl !== undefined;
    if (args.close === true && !closed && !preserveLiveShareHandoff) {
      this.closingSessions.add(sessionId);
      try {
        await host.close().catch(() => undefined);
        if (sessionId.length === 0) {
          closed = true;
        } else if (this.transport.closeReplSession === undefined) {
          closed = false;
          closeError = {
            code: "close_unsupported",
            message: "Connected broker transport cannot close browser sessions",
          };
        } else {
          try {
            const closeReply = await this.transport.closeReplSession(
              sessionId,
              `${requestId}:close`,
              undefined,
              ctx.notifyUser,
            );
            const confirmedClosed =
              closeReply === true || (isRecord(closeReply) && closeReply.closed === true);
            closed = confirmedClosed;
            if (!confirmedClosed) {
              closeError = {
                code: "session_close_incomplete",
                message: `Broker did not confirm closure of session ${sessionId}`,
              };
            }
          } catch (err) {
            closed = false;
            closeError = {
              code: err instanceof BrokerRefusal ? err.code : "session_close_failed",
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }
      } finally {
        this.hostPromises.delete(sessionId);
        this.closingSessions.delete(sessionId);
      }
    }
    if (closed || sessionExpired) this.profiles.delete(sessionId);
    const captchaVisionChallenge =
      needsOwnerAction === undefined ? this.captchaChallenges.get(sessionId) : undefined;
    this.captchaChallenges.delete(sessionId);
    return {
      ok: turn.ok,
      profile: profile.name,
      ...(needsOwnerAction !== undefined
        ? { status: "needs_owner_action" as const, needsOwnerAction }
        : {}),
      ...(captchaVisionChallenge !== undefined ? { captchaVisionChallenge } : {}),
      ...(sessionId.length > 0 ? { sessionId } : {}),
      ...(turn.ok && turn.value !== undefined ? { value: turn.value } : {}),
      ...(turn.error !== undefined ? { error: turn.error } : {}),
      output: turn.output,
      outputTruncated: turn.outputTruncated,
      receipts,
      ...(turn.dispatchSummary !== undefined ? { dispatchSummary: turn.dispatchSummary } : {}),
      ...(turn.workerRespawned === true ? { workerRespawned: true } : {}),
      closed,
      ...(sessionExpired ? { sessionExpired: true } : {}),
      ...(closeError !== undefined ? { closeError } : {}),
    };
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    this.profiles.clear();
    const pendingEntries = [...this.hostPromises.values()];
    this.hostPromises.clear();
    await Promise.allSettled(
      pendingEntries.map(async (hostPromise) => {
        const host = await hostPromise.catch(() => null);
        await host?.close();
      }),
    );
  }
}

export const replTool: Tool<ReplToolInput> = {
  name: "repl",
  description: DESCRIPTION,
  inputSchema: replInputSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  meta: ALWAYS_LOAD_META,
  async handler(_args, _api, _context) {
    throw new BrokerRefusal(
      "broker_required",
      "The repl tool must execute through the MCP server broker runtime",
    );
  },
};
