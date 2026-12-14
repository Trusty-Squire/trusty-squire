import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { deriveRegistrableOrigin } from "@trusty-squire/vault";
import type { AccountStore } from "../services/in-memory-account-store.js";
import type { EmailForwarder } from "../services/email-forwarder.js";
import type { HumanTakeoverStore } from "../services/human-takeover-store.js";
import type { MachineTokenStore } from "../services/machine-tokens.js";
import { buildEmailForwarder } from "../services/webhook-forwarder.js";
import { notifyAccountUser, type TelegramSender } from "../services/user-notify.js";
import {
  authenticateBrokerForTakeover,
  isValidAttemptId,
  mintTelegramTakeoverCapability,
  TAKEOVER_DEFAULT_TTL_MS,
  TAKEOVER_MAX_TTL_MS,
  validateRealOrigin,
  validateUpstreamTicketUrl,
} from "./human-takeover.js";

export interface NotifyRouteDeps {
  accountStore: AccountStore;
  machineTokenStore?: MachineTokenStore;
  humanTakeoverStore?: HumanTakeoverStore;
  relayBaseUrl?: string;
  takeoverCapabilitySecret?: string;
  emailForwarder?: EmailForwarder;
  telegramSender?: TelegramSender;
  now?: () => Date;
}

const TAKEOVER_BURST_WINDOW_MS = 15 * 60 * 1000;
const TAKEOVER_BURST_CAP = 10;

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
    async (req, reply) => {
      const body = req.body;
      if (body === null || typeof body !== "object") {
        // Still require authentication before disclosing validation errors to unauthenticated callers.
        if (req.auth?.kind !== "agent") {
          const brokerCheck = await authenticateBrokerForTakeover(req, opts.deps.machineTokenStore);
          if (!brokerCheck.ok) {
            reply.code(401).send({ error: "agent_session_required" });
            return;
          }
        }
        reply.code(400).send({ error: "invalid_body" });
        return;
      }
      const b = body as Record<string, unknown>;

      // Determine whether this request is a broker-authenticated takeover
      // (human_takeover or link-bearing captcha) vs. an ordinary agent alert.
      const isTakeoverRegistration =
        b.prompt_kind === "human_takeover" ||
        (b.prompt_kind === "captcha" && b.share_url !== undefined && b.share_url !== null);

      let accountId: string;
      let brokerTokenHash: string | null = null;
      if (isTakeoverRegistration) {
        const brokerAuth = await authenticateBrokerForTakeover(req, opts.deps.machineTokenStore);
        if (!brokerAuth.ok) {
          reply.code(brokerAuth.status).send({ error: brokerAuth.error });
          return;
        }
        accountId = brokerAuth.accountId;
        brokerTokenHash = brokerAuth.brokerTokenHash;
      } else {
        if (req.auth?.kind !== "agent") {
          await opts.requireAgent(req, reply);
          if (reply.sent) return;
        }
        accountId = req.auth!.account_id;
      }

      const account = await opts.deps.accountStore.findAccountById(accountId);
      if (account === null) {
        reply.code(401).send({ error: "agent_session_required" });
        return;
      }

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

      if (b.prompt_kind === "human_takeover") {
        if (opts.deps.humanTakeoverStore === undefined) {
          reply.code(503).send({ error: "takeover_store_unavailable" });
          return;
        }
        const realOrigin = validateRealOrigin(b.real_origin);
        const upstreamTicketUrl = validateUpstreamTicketUrl(b.upstream_ticket_url);
        const profileId =
          typeof b.profile_id === "string" && b.profile_id.trim().length > 0 && b.profile_id.length <= 128
            ? b.profile_id.trim()
            : null;
        const sessionId =
          typeof b.session_id === "string" && b.session_id.trim().length > 0 && b.session_id.length <= 128
            ? b.session_id.trim()
            : null;
        if (
          realOrigin === null ||
          upstreamTicketUrl === null ||
          profileId === null ||
          sessionId === null ||
          brokerTokenHash === null
        ) {
          reply.code(400).send({ error: "invalid_takeover_payload" });
          return;
        }
        // Always derive registrable_origin server-side from the broker-reported
        // real_origin using the Public Suffix List (never trust an arbitrary
        // caller-supplied registrable_origin string).
        const registrableOrigin = deriveRegistrableOrigin(realOrigin);
        const rawReason = typeof b.quoted_reason === "string" ? b.quoted_reason.trim() : "";
        const quotedReason =
          rawReason.length > 0 ? rawReason.replace(/\s+/g, " ").slice(0, 240) : null;
        const current = now();
        let expiresAt = new Date(current.getTime() + TAKEOVER_DEFAULT_TTL_MS);
        if (b.expires_at !== undefined && b.expires_at !== null) {
          if (typeof b.expires_at !== "string" || !Number.isFinite(Date.parse(b.expires_at))) {
            reply.code(400).send({ error: "invalid_expires_at" });
            return;
          }
          const parsed = new Date(b.expires_at);
          if (
            parsed.getTime() <= current.getTime() ||
            parsed.getTime() - current.getTime() > TAKEOVER_MAX_TTL_MS
          ) {
            reply.code(400).send({ error: "invalid_expires_at" });
            return;
          }
          expiresAt = parsed;
        }
        const relayBase = (opts.deps.relayBaseUrl ?? "https://trustysquire.ai").replace(/\/$/, "");
        const notifyChannel =
          b.notify_channel === "none" ||
          b.notify_channel === "telegram" ||
          b.notify_channel === "email" ||
          b.notify_channel === "auto"
            ? b.notify_channel
            : "auto";

        let attemptId: string;
        if (b.attempt_id !== undefined && b.attempt_id !== null) {
          if (typeof b.attempt_id !== "string" || !isValidAttemptId(b.attempt_id)) {
            reply.code(400).send({ error: "invalid_attempt_id" });
            return;
          }
          attemptId = b.attempt_id;
        } else {
          attemptId = randomBytes(16).toString("base64url");
        }
        const reservation = await opts.deps.humanTakeoverStore.reserveOrCoalesce({
          id: attemptId,
          accountId: account.id,
          brokerTokenHash,
          profileId,
          sessionId,
          registrableOrigin,
          realOrigin,
          service,
          quotedReason,
          upstreamTicketUrl,
          expiresAt,
          now: current,
          dedupeWindowMs: DEDUPE_WINDOW_MS,
          burstWindowMs: TAKEOVER_BURST_WINDOW_MS,
          burstCap: TAKEOVER_BURST_CAP,
        });

        if (reservation.kind === "revoked") {
          reply.code(410).send({ error: "takeover_revoked", attempt_id: attemptId });
          return;
        }
        if (reservation.kind === "conflict") {
          reply.code(409).send({ error: "attempt_id_conflict" });
          return;
        }
        if (reservation.kind === "rate_limited") {
          reply.code(429).send({ error: "takeover_rate_limited" });
          return;
        }
        if (reservation.kind === "coalesced") {
          reply.code(200).send({
            sent: false,
            deduped: true,
            attempt_id: reservation.attempt.id,
            relay_url: `${relayBase}/t/${reservation.attempt.id}`,
            expires_at: reservation.attempt.expires_at.toISOString(),
            delivery: { channel: null, status: "sent" },
          });
          return;
        }

        const relayUrl = `${relayBase}/t/${reservation.attempt.id}`;

        if (notifyChannel === "none") {
          reply.code(200).send({
            sent: false,
            deduped: false,
            attempt_id: reservation.attempt.id,
            relay_url: relayUrl,
            expires_at: expiresAt.toISOString(),
            delivery: { channel: null, status: "sent" },
          });
          return;
        }

        const reasonLine =
          quotedReason !== null
            ? `\nAgent note (untrusted): "${quotedReason}"`
            : "";
        const capabilitySecret =
          opts.deps.takeoverCapabilitySecret !== undefined &&
          opts.deps.takeoverCapabilitySecret.length > 0
            ? opts.deps.takeoverCapabilitySecret
            : undefined;
        const telegramUrl =
          capabilitySecret !== undefined
            ? `${relayUrl}?k=${encodeURIComponent(
                mintTelegramTakeoverCapability(
                  capabilitySecret,
                  reservation.attempt.id,
                  account.id,
                ),
              )}`
            : relayUrl;
        const telegramText = [
          `Trusty Squire: sign-in help needed on ${service}`,
          `Verified site: ${realOrigin}${reasonLine}`,
          ``,
          capabilitySecret !== undefined
            ? `Open single-use browser handoff:`
            : `Open single-use handoff (requires your Trusty Squire sign-in):`,
          telegramUrl,
          ``,
          `Expires: ${expiresAt.toISOString()}`,
        ].join("\n");
        const emailText = [
          `Trusty Squire: sign-in help needed on ${service}`,
          `Verified site: ${realOrigin}${reasonLine}`,
          ``,
          `Open single-use handoff (requires your Trusty Squire sign-in):`,
          relayUrl,
          ``,
          `Expires: ${expiresAt.toISOString()}`,
        ].join("\n");
        const subject = `Trusty Squire: browser sign-in needed for ${service}`;

        const accountForNotify =
          notifyChannel === "email"
            ? { email: account.email, telegram_chat_id: null }
            : notifyChannel === "telegram"
              ? { email: "", telegram_chat_id: account.telegram_chat_id }
              : account;
        const outcome = await notifyAccountUser(
          {
            account: accountForNotify,
            telegramText,
            emailSubject: subject,
            emailText,
          },
          {
            ...(notifyChannel !== "telegram" ? { emailForwarder: forwarder } : {}),
            ...(telegramSender !== undefined ? { telegramSender } : {}),
          },
        );
        if (!outcome.sent) {
          reply.code(503).send({
            sent: false,
            deduped: false,
            attempt_id: reservation.attempt.id,
            relay_url: relayUrl,
            expires_at: expiresAt.toISOString(),
            delivery: {
              channel: outcome.channel,
              status: "failed",
              error: outcome.error ?? "send_failed",
            },
            error: outcome.error ?? "send_failed",
          });
          return;
        }
        reply.code(200).send({
          sent: true,
          deduped: false,
          attempt_id: reservation.attempt.id,
          relay_url: relayUrl,
          expires_at: expiresAt.toISOString(),
          delivery: { channel: outcome.channel, status: "sent" },
        });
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
      let relayedCaptchaUrl: string | null = null;
      let relayedTakeoverAttemptId: string | null = null;
      if (promptKind === "captcha" && shareUrl !== null) {
        const validatedTicket = validateUpstreamTicketUrl(b.share_url);
        if (validatedTicket === null) {
          reply.code(400).send({ error: "invalid_share_url" });
          return;
        }
        if (opts.deps.humanTakeoverStore === undefined) {
          reply.code(503).send({ error: "takeover_store_unavailable" });
          return;
        }
        if (brokerTokenHash === null) {
          reply.code(403).send({ error: "broker_auth_required" });
          return;
        }
        const current = now();
        const parsedRealOrigin =
          validateRealOrigin(b.real_origin) ??
          validateRealOrigin(`https://${service}`) ??
          "https://captcha.invalid";
        const registrableOrigin = deriveRegistrableOrigin(parsedRealOrigin);
        const parsedExpMs = expiresAt !== null ? Date.parse(expiresAt) : Number.NaN;
        const attemptExpiresAt =
          Number.isFinite(parsedExpMs) &&
          parsedExpMs > current.getTime() &&
          parsedExpMs - current.getTime() <= TAKEOVER_MAX_TTL_MS
            ? new Date(parsedExpMs)
            : new Date(current.getTime() + Math.min(windowSeconds * 1000, TAKEOVER_MAX_TTL_MS));
        const profileId =
          typeof b.profile_id === "string" && b.profile_id.trim().length > 0 && b.profile_id.length <= 128
            ? b.profile_id.trim()
            : `captcha:${challengeRevision}`;
        const relayBase = (opts.deps.relayBaseUrl ?? "https://trustysquire.ai").replace(/\/$/, "");
        const candidateId = randomBytes(16).toString("base64url");
        const reservation = await opts.deps.humanTakeoverStore.reserveOrCoalesce({
          id: candidateId,
          accountId: account.id,
          brokerTokenHash,
          profileId,
          sessionId: attemptId,
          registrableOrigin,
          realOrigin: parsedRealOrigin,
          service,
          quotedReason: "Human check (captcha) required",
          upstreamTicketUrl: validatedTicket,
          expiresAt: attemptExpiresAt,
          now: current,
          dedupeWindowMs: DEDUPE_WINDOW_MS,
          burstWindowMs: TAKEOVER_BURST_WINDOW_MS,
          burstCap: TAKEOVER_BURST_CAP,
        });
        if (reservation.kind === "revoked") {
          reply.code(410).send({ error: "takeover_revoked", attempt_id: attemptId });
          return;
        }
        if (reservation.kind === "conflict") {
          reply.code(409).send({ error: "attempt_id_conflict" });
          return;
        }
        if (reservation.kind === "rate_limited") {
          reply.code(429).send({ error: "takeover_rate_limited" });
          return;
        }
        relayedTakeoverAttemptId = reservation.attempt.id;
        relayedCaptchaUrl = `${relayBase}/t/${reservation.attempt.id}`;
      }

      const send =
        existingSend ??
        (async (): Promise<DeliveryResult> => {
          const { subject, text: emailText } = buildEmail({
            digit,
            promptKind,
            service,
            windowSeconds,
            attemptId,
            challengeRevision,
            observedAt,
            expiresAt,
            // Never emit raw viewer tickets in notifications: link-bearing
            // CAPTCHA prompts always deliver ONLY the authenticated relay URL.
            shareUrl: promptKind === "captcha" ? relayedCaptchaUrl : null,
          });
          const capabilitySecret =
            opts.deps.takeoverCapabilitySecret !== undefined &&
            opts.deps.takeoverCapabilitySecret.length > 0
              ? opts.deps.takeoverCapabilitySecret
              : undefined;
          const telegramShareUrl =
            promptKind === "captcha" &&
            relayedCaptchaUrl !== null &&
            relayedTakeoverAttemptId !== null &&
            capabilitySecret !== undefined
              ? `${relayedCaptchaUrl}?k=${encodeURIComponent(
                  mintTelegramTakeoverCapability(
                    capabilitySecret,
                    relayedTakeoverAttemptId,
                    account.id,
                  ),
                )}`
              : promptKind === "captcha"
                ? relayedCaptchaUrl
                : null;
          const telegramText =
            telegramShareUrl !== null && telegramShareUrl !== relayedCaptchaUrl
              ? buildEmail({
                  digit,
                  promptKind,
                  service,
                  windowSeconds,
                  attemptId,
                  challengeRevision,
                  observedAt,
                  expiresAt,
                  shareUrl: telegramShareUrl,
                }).text
              : emailText;
          const outcome = await notifyAccountUser(
            {
              account,
              telegramText,
              emailSubject: subject,
              emailText,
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
        ...(relayedCaptchaUrl !== null ? { relay_url: relayedCaptchaUrl } : {}),
        ...(relayedTakeoverAttemptId !== null ? { takeover_attempt_id: relayedTakeoverAttemptId } : {}),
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
