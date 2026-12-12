import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { AccountStore } from "../services/in-memory-account-store.js";
import type { EmailForwarder } from "../services/email-forwarder.js";
import { buildEmailForwarder } from "../services/webhook-forwarder.js";
import { notifyAccountUser, type TelegramSender } from "../services/user-notify.js";

export interface NotifyRouteDeps {
  accountStore: AccountStore;
  emailForwarder?: EmailForwarder;
  telegramSender?: TelegramSender;
  now?: () => Date;
}

// Five-minute dedupe — the bot's number-match detector fires once per
// challenge page render but the planner re-reads the page on each loop
// iteration; we don't want each re-read to spam another email.
const DEDUPE_WINDOW_MS = 5 * 60 * 1000;
const MAX_DEDUPE_ENTRIES = 1_000;
type DeliveryResult = {
  sent: boolean;
  delivery: {
    channel: "telegram" | "email" | null;
    status: "sent" | "failed";
    error?: string;
  };
};
const recentSends = new Map<string, { sentAt: number; result: DeliveryResult }>();
const inFlightSends = new Map<string, Promise<DeliveryResult>>();
let inFlightJoins = 0;

function pruneDedupe(nowMs: number): void {
  // Keep the map bounded — sweep anything past the window. Cheap
  // because nothing here is hot (one POST per signup at most).
  for (const [key, entry] of recentSends) {
    if (nowMs - entry.sentAt > DEDUPE_WINDOW_MS) recentSends.delete(key);
  }
  while (recentSends.size > MAX_DEDUPE_ENTRIES) {
    const oldest = recentSends.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    recentSends.delete(oldest);
  }
}

type PromptKind = "number_match" | "tap_confirm" | "unreadable" | "captcha";

/** A live-share link the broker started; only absolute http(s) URLs are relayed. */
function parseShareUrl(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 2000) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function buildEmail(opts: {
  digit: string | null;
  promptKind: PromptKind;
  service: string;
  windowSeconds: number;
  attemptId: string;
  challengeRevision: string;
  observedAt: string;
  expiresAt: string | null;
  shareUrl: string | null;
}): { subject: string; text: string } {
  const minutes = Math.max(1, Math.round(opts.windowSeconds / 60));
  if (opts.promptKind === "captcha") {
    return {
      subject: `Trusty Squire: complete a human check for ${opts.service}`,
      text: [
        `The ${opts.service} sign-up is waiting on a human check (captcha) that Trusty Squire couldn't clear.`,
        ``,
        opts.shareUrl !== null
          ? `Open this link and complete the check in the shared browser: ${opts.shareUrl}`
          : `Open the browser session running the sign-up and complete the check there.`,
        `The sign-up continues in the same session once the check passes.`,
        ``,
        `You have about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        `Observed: ${opts.observedAt}`,
        `Expires: ${opts.expiresAt ?? "unknown; use only while the check remains visible"}`,
        `Attempt: ${opts.attemptId} / ${opts.challengeRevision}`,
        ``,
        `— Trusty Squire`,
      ].join("\n"),
    };
  }
  if (opts.digit !== null) {
    return {
      subject: `Trusty Squire: tap ${opts.digit} on your phone for ${opts.service}`,
      text: [
        `Google is asking you to tap a number on your phone to complete the ${opts.service} signup.`,
        ``,
        `Tap: ${opts.digit}`,
        ``,
        `You have about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        ``,
        `Open the Google app on your phone (or any device signed into your Google account) and tap ${opts.digit}.`,
        `This applies only while the matching prompt is still visible.`,
        `Observed: ${opts.observedAt}`,
        `Expires: ${opts.expiresAt ?? "unknown; use only while the prompt remains visible"}`,
        `Attempt: ${opts.attemptId} / ${opts.challengeRevision}`,
        ``,
        `— Trusty Squire`,
      ].join("\n"),
    };
  }
  if (opts.promptKind === "tap_confirm") {
    return {
      subject: `Trusty Squire: tap to confirm it's you on Google (${opts.service})`,
      text: [
        `Google is asking you to confirm it's you on your phone to complete the ${opts.service} sign-in.`,
        ``,
        `Open the Google prompt on your phone (or any device signed into your Google account) and tap Yes to confirm it's you.`,
        ``,
        `You have about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
        `This applies only while the matching prompt is still visible.`,
        `Observed: ${opts.observedAt}`,
        `Expires: ${opts.expiresAt ?? "unknown; use only while the prompt remains visible"}`,
        `Attempt: ${opts.attemptId} / ${opts.challengeRevision}`,
        ``,
        `— Trusty Squire`,
      ].join("\n"),
    };
  }
  return {
    subject: `Trusty Squire: Google challenge — number unreadable (${opts.service})`,
    text: [
      `Google threw a challenge while completing the ${opts.service} signup, but the bot couldn't read the number to tap.`,
      ``,
      `You have about ${minutes} minute${minutes === 1 ? "" : "s"}.`,
      ``,
      `Open the Google app on your phone — tap Yes or the matching number to confirm it's you.`,
      `This applies only while the matching prompt is still visible.`,
      `Observed: ${opts.observedAt}`,
      `Expires: ${opts.expiresAt ?? "unknown; use only while the prompt remains visible"}`,
      `Attempt: ${opts.attemptId} / ${opts.challengeRevision}`,
      ``,
      `— Trusty Squire`,
    ].join("\n"),
  };
}

export async function registerNotifyRoute(
  fastify: FastifyInstance,
  opts: {
    deps: NotifyRouteDeps;
    requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  },
): Promise<void> {
  const now = (): Date => opts.deps.now?.() ?? new Date();
  const forwarder = buildEmailForwarder(opts.deps.emailForwarder);
  const telegramSender = opts.deps.telegramSender;

  fastify.post(
    "/v1/notify/heightened-auth",
    { preHandler: opts.requireAgent },
    async (req, reply) => {
      const account = await opts.deps.accountStore.findAccountById(req.auth!.account_id);
      if (account === null) {
        reply.code(401).send({ error: "agent_session_required" });
        return;
      }

      const body = req.body;
      if (body === null || typeof body !== "object") {
        reply.code(400).send({ error: "invalid_body" });
        return;
      }
      const b = body as Record<string, unknown>;

      const service =
        typeof b.service === "string" &&
        b.service.length > 0 &&
        b.service.length <= 120 &&
        /^[\p{L}\p{N} ._()+&'/-]+$/u.test(b.service)
          ? b.service
          : null;
      if (service === null) {
        reply.code(400).send({ error: "missing_service" });
        return;
      }

      // digit is optional — null means either tap-to-confirm ("verify it's you")
      // or an unreadable number-match challenge.
      const rawDigit = b.digit;
      const digit = typeof rawDigit === "string" && /^\d{1,3}$/.test(rawDigit) ? rawDigit : null;
      const promptKind: PromptKind =
        digit !== null
          ? "number_match"
          : b.prompt_kind === "captcha"
            ? "captcha"
            : b.prompt_kind === "tap_confirm" || b.challenge_kind === "verification"
              ? "tap_confirm"
              : "unreadable";
      const shareUrl = parseShareUrl(b.share_url);
      if (shareUrl === undefined) {
        reply.code(400).send({ error: "invalid_share_url" });
        return;
      }

      const rawWindow = b.window_seconds;
      const windowSeconds =
        typeof rawWindow === "number" && rawWindow > 0 && rawWindow < 3600
          ? Math.floor(rawWindow)
          : 120;

      const boundedId = (value: unknown): string | null =>
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= 160 &&
        /^[A-Za-z0-9_.:-]+$/.test(value)
          ? value
          : null;
      const attemptId = boundedId(b.attempt_id);
      const challengeRevision = boundedId(b.challenge_revision);
      const observedAt =
        typeof b.observed_at === "string" &&
        b.observed_at.length <= 40 &&
        Number.isFinite(Date.parse(b.observed_at))
          ? new Date(b.observed_at).toISOString()
          : null;
      const expiresAt =
        b.expires_at === null || b.expires_at === undefined
          ? null
          : typeof b.expires_at === "string" &&
              b.expires_at.length <= 40 &&
              Number.isFinite(Date.parse(b.expires_at))
            ? new Date(b.expires_at).toISOString()
            : undefined;
      if (
        attemptId === null ||
        challengeRevision === null ||
        observedAt === null ||
        expiresAt === undefined
      ) {
        reply.code(400).send({ error: "invalid_challenge_identity" });
        return;
      }

      const nowMs = now().getTime();
      pruneDedupe(nowMs);
      // Captcha alerts dedupe per share link: a replacement link (the earlier
      // share was closed) is delivered once, repeats of a link are deduped,
      // and an alert without a link is deduped once any alert was delivered.
      const captchaLink =
        promptKind === "captcha" ? (shareUrl !== null ? `link:${shareUrl}` : "linkless") : null;
      const keyFor = (link: string | null): string =>
        JSON.stringify(
          link === null
            ? [account.id, attemptId, challengeRevision]
            : [account.id, attemptId, challengeRevision, link],
        );
      const dedupeKey = keyFor(captchaLink);
      const anyCaptchaKey = keyFor("any");
      const freshSend = (key: string) => {
        const entry = recentSends.get(key);
        return entry !== undefined && nowMs - entry.sentAt < DEDUPE_WINDOW_MS ? entry : undefined;
      };
      const prior =
        freshSend(dedupeKey) ?? (captchaLink === "linkless" ? freshSend(anyCaptchaKey) : undefined);
      if (prior !== undefined) {
        reply.code(200).send({
          ...prior.result,
          sent: false,
          deduped: true,
          attempt_id: attemptId,
          challenge_revision: challengeRevision,
        });
        return;
      }

      const existingSend = inFlightSends.get(dedupeKey);
      const isConcurrentRetry = existingSend !== undefined;
      if (isConcurrentRetry) inFlightJoins += 1;
      if (existingSend === undefined && inFlightSends.size >= MAX_DEDUPE_ENTRIES) {
        reply.code(503).send({
          sent: false,
          deduped: false,
          attempt_id: attemptId,
          challenge_revision: challengeRevision,
          delivery: { channel: null, status: "failed", error: "notification_capacity" },
          error: "notification_capacity",
        });
        return;
      }
      const send =
        existingSend ??
        (async (): Promise<DeliveryResult> => {
          const { subject, text } = buildEmail({
            digit,
            promptKind,
            service,
            windowSeconds,
            attemptId,
            challengeRevision,
            observedAt,
            expiresAt,
            shareUrl: promptKind === "captcha" ? shareUrl : null,
          });
          const outcome = await notifyAccountUser(
            {
              account,
              telegramText: text,
              emailSubject: subject,
              emailText: text,
            },
            {
              emailForwarder: forwarder,
              ...(telegramSender !== undefined ? { telegramSender } : {}),
            },
          );
          if (outcome.sent) {
            return {
              sent: true,
              delivery: { channel: outcome.channel, status: "sent" },
            };
          }
          return {
            sent: false,
            delivery: {
              channel: outcome.channel,
              status: "failed",
              error: outcome.error ?? "send_failed",
            },
          };
        })();
      if (existingSend === undefined) inFlightSends.set(dedupeKey, send);
      const result = await send.finally(() => {
        if (inFlightSends.get(dedupeKey) === send) inFlightSends.delete(dedupeKey);
      });

      if (!result.sent) {
        reply.code(503).send({
          ...result,
          deduped: isConcurrentRetry,
          attempt_id: attemptId,
          challenge_revision: challengeRevision,
          error: result.delivery.error ?? "send_failed",
        });
        return;
      }

      recentSends.set(dedupeKey, { sentAt: nowMs, result });
      if (captchaLink !== null) recentSends.set(anyCaptchaKey, { sentAt: nowMs, result });
      pruneDedupe(nowMs);
      reply.code(200).send({
        ...result,
        deduped: isConcurrentRetry,
        attempt_id: attemptId,
        challenge_revision: challengeRevision,
      });
    },
  );
}

// Test-only — clears the in-memory dedupe map so tests don't bleed
// state between runs. Not exported in the package barrel.
export function _resetNotifyDedupeForTests(): void {
  recentSends.clear();
  inFlightSends.clear();
  inFlightJoins = 0;
}

export function _notifyInFlightJoinsForTests(): number {
  return inFlightJoins;
}
