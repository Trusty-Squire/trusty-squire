// Authenticated human-takeover relay routes.
//
//   GET  /t/:attemptId                 Owner web-session-authenticated preview
//                                      page showing broker-verified origin,
//                                      quoted untrusted agent reason, and a
//                                      CSRF-protected "Open live browser" form.
//   POST /t/:attemptId/open            Single-use CSRF-protected redemption
//                                      that redirects (303) to the broker's
//                                      upstream single-use viewer ticket URL.
//   PATCH /v1/takeovers/:attemptId/upstream  Broker-authenticated upstream URL
//                                      update on tunnel restart (bound to the
//                                      originating broker token + session_id).
//   POST  /v1/takeovers/:attemptId/revoke    Broker-authenticated revoke on
//                                      handback or session close (bound to the
//                                      originating broker token + session_id).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { HumanTakeoverStore } from "../services/human-takeover-store.js";
import type { MachineTokenStore } from "../services/machine-tokens.js";
import { extractMachineToken } from "./install.js";

export const TAKEOVER_MAX_TTL_MS = 30 * 60 * 1000;
export const TAKEOVER_DEFAULT_TTL_MS = 10 * 60 * 1000;
const CSRF_COOKIE_NAME = "ts_takeover_csrf";
const ATTEMPT_ID_RE = /^[A-Za-z0-9_-]{12,64}$/;
const SHARE_PATH_RE = /^\/s\/[A-Za-z0-9_-]{16,128}\/$/;

export function isValidAttemptId(value: string): boolean {
  return ATTEMPT_ID_RE.test(value);
}

export function hashBrokerToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export type BrokerAuthResult =
  | {
      readonly ok: true;
      readonly accountId: string;
      readonly brokerTokenHash: string;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403;
      readonly error: string;
    };

/**
 * Authenticate a broker-only takeover mutation/registration using the local
 * broker's paired `machine_token` (`X-Machine-Token: tsm_...`). Rejects
 * agent-session-only requests (403 `broker_auth_required`) so a prompt-injected
 * or rogue agent holding only `mcp_session_...` cannot register phished origins
 * or swap upstream viewer tickets.
 */
export async function authenticateBrokerForTakeover(
  req: FastifyRequest,
  machineTokenStore: MachineTokenStore | undefined,
): Promise<BrokerAuthResult> {
  if (machineTokenStore === undefined) {
    return { ok: false, status: 403, error: "broker_auth_required" };
  }
  const token = extractMachineToken(req);
  if (token === null) {
    // Distinguish agent-only callers (403) from completely unauthenticated calls (401).
    return req.auth?.kind === "agent"
      ? { ok: false, status: 403, error: "broker_auth_required" }
      : { ok: false, status: 401, error: "broker_auth_required" };
  }
  const row = await machineTokenStore.find(token);
  if (row === null || row.paired_account_id === null) {
    return { ok: false, status: 403, error: "invalid_broker_token" };
  }
  if (req.auth?.kind === "agent" && req.auth.account_id !== row.paired_account_id) {
    return { ok: false, status: 403, error: "broker_account_mismatch" };
  }
  return {
    ok: true,
    accountId: row.paired_account_id,
    brokerTokenHash: hashBrokerToken(row.token),
  };
}

function extractBrokerSessionId(req: FastifyRequest, body: Record<string, unknown> | null): string | null {
  const fromBody =
    body !== null && typeof body.session_id === "string" ? body.session_id.trim() : "";
  const rawHeader = req.headers["x-broker-session-id"];
  const fromHeader = typeof rawHeader === "string" ? rawHeader.trim() : "";
  const chosen = fromBody.length > 0 ? fromBody : fromHeader;
  if (chosen.length === 0 || chosen.length > 128) return null;
  return chosen;
}

/**
 * Validate a broker-minted upstream live-share ticket URL.
 * Rejects non-HTTPS (except loopback in non-production), credentials, query
 * strings, fragments, and non-`/s/<token>/` paths.
 */
export function validateUpstreamTicketUrl(
  raw: unknown,
  allowLoopbackHttp: boolean = process.env.NODE_ENV !== "production",
): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (!SHARE_PATH_RE.test(parsed.pathname)) return null;
  if (parsed.protocol === "https:") {
    return parsed.toString();
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
  ) {
    return parsed.toString();
  }
  return null;
}

export function validateRealOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  return parsed.origin;
}

export function validateRegistrableOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed.length > 253) return null;
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(trimmed)) return null;
  return trimmed;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function renderTakeoverConfirmationHtml(params: {
  attemptId: string;
  realOrigin: string;
  service: string;
  quotedReason: string | null;
  csrfToken: string;
  expiresAtIso: string;
}): string {
  const originEsc = escapeHtml(params.realOrigin);
  const serviceEsc = escapeHtml(params.service);
  const actionEsc = `/t/${encodeURIComponent(params.attemptId)}/open`;
  const csrfEsc = escapeHtml(params.csrfToken);
  const expiresEsc = escapeHtml(params.expiresAtIso);
  const reasonBlock =
    params.quotedReason !== null && params.quotedReason.length > 0
      ? `<div class="note"><div class="label">Agent note (untrusted — verify site above)</div><blockquote>&ldquo;${escapeHtml(params.quotedReason)}&rdquo;</blockquote></div>`
      : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Confirm live browser handoff — Trusty Squire</title>
<style>
  body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7f8fa; color: #111827; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 20px; }
  main { max-width: 460px; width: 100%; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; box-shadow: 0 2px 12px rgba(0,0,0,.04); }
  h1 { margin: 0 0 8px; font-size: 19px; }
  .sub { margin: 0 0 18px; color: #4b5563; font-size: 14px; }
  .box { background: #f3f4f6; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 14px; margin-bottom: 14px; }
  .label { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #6b7280; font-weight: 600; margin-bottom: 4px; }
  .origin { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; font-weight: 700; color: #111827; word-break: break-all; }
  .note { background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; }
  blockquote { margin: 0; font-size: 14px; color: #374151; }
  button { width: 100%; padding: 12px 16px; border: 0; border-radius: 8px; background: #111827; color: #fff; font: 600 15px/1.2 inherit; cursor: pointer; }
  button:hover { background: #1f2937; }
  .meta { margin-top: 12px; font-size: 12px; color: #6b7280; }
</style>
</head>
<body>
<main>
  <h1>Take over live browser</h1>
  <p class="sub">An agent running under your Trusty Squire account requested your help on <strong>${serviceEsc}</strong>. Confirm the site below before opening the single-use browser session.</p>
  <div class="box">
    <div class="label">Verified browser origin</div>
    <div class="origin">${originEsc}</div>
  </div>
  ${reasonBlock}
  <form method="POST" action="${actionEsc}">
    <input type="hidden" name="csrf_token" value="${csrfEsc}" />
    <button type="submit">Open live browser</button>
  </form>
  <p class="meta">Single-use link · expires ${expiresEsc}</p>
</main>
</body>
</html>`;
}

function renderStatusHtml(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} — Trusty Squire</title>
<style>
  body { margin: 0; font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #f7f8fa; color: #111827; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 20px; }
  main { max-width: 440px; width: 100%; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 18px; }
  p { margin: 0; color: #4b5563; font-size: 14px; }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></main></body>
</html>`;
}

function prefersHtml(req: FastifyRequest): boolean {
  const accept = req.headers.accept ?? "";
  return accept.includes("text/html");
}

function applyRelaySecurityHeaders(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("Referrer-Policy", "no-referrer");
  reply.header("X-Frame-Options", "DENY");
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  );
}

export async function registerHumanTakeoverRoutes(
  fastify: FastifyInstance,
  opts: {
    humanTakeoverStore: HumanTakeoverStore;
    machineTokenStore: MachineTokenStore;
    webBaseUrl: string;
    now?: () => Date;
  },
): Promise<void> {
  const now = (): Date => opts.now?.() ?? new Date();
  const webBaseUrl = opts.webBaseUrl.replace(/\/$/, "");

  // Scoped parser for the confirmation `<form method="POST">` submission.
  fastify.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body: string, done) => {
      const params = new URLSearchParams(body);
      const out: Record<string, string> = {};
      for (const [k, v] of params.entries()) {
        out[k] = v;
      }
      done(null, out);
    },
  );

  fastify.get<{ Params: { attemptId: string } }>("/t/:attemptId", async (req, reply) => {
    applyRelaySecurityHeaders(reply);
    const { attemptId } = req.params;
    if (!isValidAttemptId(attemptId)) {
      reply.code(404).send({ error: "not_found" });
      return;
    }

    // Require owner web session BEFORE touching or disclosing anything about
    // the attempt. Unauthenticated link previews and scanners stop right here.
    if (req.auth?.kind !== "web") {
      if (req.method === "GET" && prefersHtml(req)) {
        const next = encodeURIComponent(`/t/${attemptId}`);
        return reply.code(302).redirect(`${webBaseUrl}/login?next=${next}`);
      }
      reply.code(401).send({ error: "web_session_required" });
      return;
    }

    const attempt = await opts.humanTakeoverStore.findById(attemptId);
    if (attempt === null) {
      if (prefersHtml(req)) {
        reply
          .code(404)
          .type("text/html; charset=utf-8")
          .send(renderStatusHtml("Link not found", "This live browser handoff link does not exist."));
        return;
      }
      reply.code(404).send({ error: "not_found" });
      return;
    }

    if (attempt.account_id !== req.auth.account_id) {
      if (prefersHtml(req)) {
        reply
          .code(403)
          .type("text/html; charset=utf-8")
          .send(
            renderStatusHtml(
              "Access denied",
              "This live browser handoff belongs to a different Trusty Squire account.",
            ),
          );
        return;
      }
      reply.code(403).send({ error: "forbidden" });
      return;
    }

    const current = now();
    if (
      attempt.revoked_at !== null ||
      attempt.redeemed_at !== null ||
      attempt.expires_at.getTime() <= current.getTime()
    ) {
      if (prefersHtml(req)) {
        reply
          .code(410)
          .type("text/html; charset=utf-8")
          .send(
            renderStatusHtml(
              "Link expired or already used",
              "This single-use browser handoff link is no longer active.",
            ),
          );
        return;
      }
      reply.code(410).send({ error: "takeover_unavailable" });
      return;
    }

    const csrfToken = randomBytes(24).toString("base64url");
    reply.setCookie(CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "strict",
      path: `/t/${attemptId}`,
      maxAge: 300,
    });

    const html = renderTakeoverConfirmationHtml({
      attemptId: attempt.id,
      realOrigin: attempt.real_origin,
      service: attempt.service,
      quotedReason: attempt.quoted_reason,
      csrfToken,
      expiresAtIso: attempt.expires_at.toISOString(),
    });
    reply.code(200).type("text/html; charset=utf-8").send(html);
  });

  fastify.post<{ Params: { attemptId: string } }>("/t/:attemptId/open", async (req, reply) => {
    applyRelaySecurityHeaders(reply);
    const { attemptId } = req.params;
    if (!isValidAttemptId(attemptId)) {
      reply.code(404).send({ error: "not_found" });
      return;
    }

    if (req.auth?.kind !== "web") {
      reply.code(401).send({ error: "web_session_required" });
      return;
    }

    const cookieCsrf = req.cookies?.[CSRF_COOKIE_NAME];
    const body =
      req.body !== null && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : {};
    const bodyCsrf = typeof body.csrf_token === "string" ? body.csrf_token : undefined;
    if (
      typeof cookieCsrf !== "string" ||
      cookieCsrf.length === 0 ||
      bodyCsrf === undefined ||
      bodyCsrf.length === 0 ||
      !constantTimeEquals(cookieCsrf, bodyCsrf)
    ) {
      reply.code(403).send({ error: "invalid_csrf_token" });
      return;
    }

    reply.clearCookie(CSRF_COOKIE_NAME, { path: `/t/${attemptId}` });

    const redeemed = await opts.humanTakeoverStore.redeemOnce({
      id: attemptId,
      accountId: req.auth.account_id,
      now: now(),
    });
    if (redeemed === null) {
      if (prefersHtml(req)) {
        reply
          .code(410)
          .type("text/html; charset=utf-8")
          .send(
            renderStatusHtml(
              "Link expired or already used",
              "This single-use browser handoff link can no longer be opened.",
            ),
          );
        return;
      }
      reply.code(410).send({ error: "takeover_unavailable" });
      return;
    }

    return reply.code(303).redirect(redeemed.upstream_ticket_url);
  });

  fastify.patch<{ Params: { attemptId: string } }>(
    "/v1/takeovers/:attemptId/upstream",
    async (req, reply) => {
      const brokerAuth = await authenticateBrokerForTakeover(req, opts.machineTokenStore);
      if (!brokerAuth.ok) {
        reply.code(brokerAuth.status).send({ error: brokerAuth.error });
        return;
      }
      const { attemptId } = req.params;
      if (!isValidAttemptId(attemptId)) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      const body =
        req.body !== null && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : null;
      if (body === null) {
        reply.code(400).send({ error: "invalid_body" });
        return;
      }
      const sessionId = extractBrokerSessionId(req, body);
      if (sessionId === null) {
        reply.code(400).send({ error: "missing_session_id" });
        return;
      }
      const upstreamTicketUrl = validateUpstreamTicketUrl(body.upstream_ticket_url);
      if (upstreamTicketUrl === null) {
        reply.code(400).send({ error: "invalid_upstream_ticket_url" });
        return;
      }
      const current = now();
      let expiresAt: Date | undefined;
      if (body.expires_at !== undefined) {
        if (typeof body.expires_at !== "string" || !Number.isFinite(Date.parse(body.expires_at))) {
          reply.code(400).send({ error: "invalid_expires_at" });
          return;
        }
        const parsed = new Date(body.expires_at);
        if (
          parsed.getTime() <= current.getTime() ||
          parsed.getTime() - current.getTime() > TAKEOVER_MAX_TTL_MS
        ) {
          reply.code(400).send({ error: "invalid_expires_at" });
          return;
        }
        expiresAt = parsed;
      }

      const updated = await opts.humanTakeoverStore.updateUpstreamUrl({
        id: attemptId,
        accountId: brokerAuth.accountId,
        brokerTokenHash: brokerAuth.brokerTokenHash,
        sessionId,
        upstreamTicketUrl,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        now: current,
      });
      if (!updated) {
        reply.code(404).send({ error: "takeover_unavailable" });
        return;
      }
      reply.code(200).send({ ok: true, attempt_id: attemptId });
    },
  );

  fastify.post<{ Params: { attemptId: string } }>(
    "/v1/takeovers/:attemptId/revoke",
    async (req, reply) => {
      const brokerAuth = await authenticateBrokerForTakeover(req, opts.machineTokenStore);
      if (!brokerAuth.ok) {
        reply.code(brokerAuth.status).send({ error: brokerAuth.error });
        return;
      }
      const { attemptId } = req.params;
      if (!isValidAttemptId(attemptId)) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      const body =
        req.body !== null && typeof req.body === "object"
          ? (req.body as Record<string, unknown>)
          : null;
      const sessionId = extractBrokerSessionId(req, body);
      if (sessionId === null) {
        reply.code(400).send({ error: "missing_session_id" });
        return;
      }
      const revoked = await opts.humanTakeoverStore.revoke({
        id: attemptId,
        accountId: brokerAuth.accountId,
        brokerTokenHash: brokerAuth.brokerTokenHash,
        sessionId,
        now: now(),
      });
      reply.code(200).send({ ok: true, revoked, attempt_id: attemptId });
    },
  );
}
