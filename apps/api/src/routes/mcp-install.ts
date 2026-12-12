// MCP install handshake — the browser-confirm step that binds a local
// machine to an account.
//
//   POST /v1/mcp/install/initiate         CLI mints a setup_code +
//                                         browser confirm_url.
//   GET  /v1/mcp/install/:code/status     Broker daemon polls; once
//                                         `claimed`, delivers the raw
//                                         bearer token exactly once, then
//                                         reports `delivered`. Both carry
//                                         `finished`.
//   GET  /v1/mcp/install/:code/state      Browser polls; status only —
//                                         never delivers the token.
//   POST /v1/mcp/install/:code/claim      PWA (web auth) marks the
//                                         setup_code claimed, creates
//                                         an AgentSession, returns ok.
//   POST /v1/mcp/install/:code/finish     PWA records the person's Finish
//                                         press, so the broker daemon can
//                                         close the sign-in window.
//
// Initiate + status + state + finish are unauthenticated by design (the CLI
// has no credentials yet, and Finish only says the window may close). The
// TTL + single-use semantics bound the attack surface.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { setSessionCookie } from "../auth/middleware.js";
import { issuePairingToken } from "../auth/pairing-token.js";
import { issueSession } from "../auth/session.js";
import type { ApiDeps } from "../services/deps.js";

const HANDOFF_TTL_MS = 5 * 60 * 1000;
const HANDOFF_TOKEN_BYTES = 32;

const initiateBody = z
  .object({
    target: z.string().min(1).max(60).optional(),
    agent_identity: z.string().min(1).max(60).optional(),
    // The machine token issued seconds earlier via /v1/install — the
    // claim step binds it to the account so quota and rate-limits
    // accrue against that account.
    machine_token: z.string().min(8).max(128).optional(),
  })
  .optional();

const claimBody = z
  .object({
    agent_identity: z.string().min(1).max(60).optional(),
    agent_version: z.string().min(1).max(60).optional(),
    registry_enabled: z.boolean().optional(),
    consent_operator_inbox_otp: z.boolean().optional(),
    consent_captcha_solver: z.boolean().optional(),
    tos_version: z.string().min(1).max(40).optional(),
  })
  .optional();

const handoffExchangeBody = z
  .object({
    token: z.string().min(16).max(256),
  })
  .strict();

function installPreferences(record: {
  registry_enabled: boolean | null;
  consent_operator_inbox_otp: boolean | null;
}) {
  return {
    registry_enabled: record.registry_enabled === true,
    consent_operator_inbox_otp: record.consent_operator_inbox_otp !== false,
  };
}

export const registerMcpInstallRoute: FastifyPluginAsync<{
  deps: ApiDeps;
  requireWeb: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  installBaseUrl?: string;
}> = async (fastify, opts) => {
  const installBaseUrl = opts.installBaseUrl ?? "https://trustysquire.ai/install";
  const channelsHandoffUrl = (handoffToken: string): string =>
    `${installBaseUrl}/channels?handoff=${encodeURIComponent(handoffToken)}`;
  const activeHandoffUrl = (
    record: {
      finished_at: Date | null;
      handoff_token?: string | null;
      handoff_expires_at?: Date | null;
      handoff_consumed_at?: Date | null;
    },
    now: Date,
  ): string | undefined => {
    if (record.finished_at === null) return undefined;
    if (record.handoff_token == null || record.handoff_consumed_at != null) return undefined;
    if (record.handoff_expires_at != null && now > record.handoff_expires_at) return undefined;
    return channelsHandoffUrl(record.handoff_token);
  };

  fastify.post("/v1/mcp/install/initiate", async (req, reply) => {
    // Body is optional; if invalid we surface 400 rather than silently
    // accepting — keeps the contract honest for the CLI.
    const parsed = initiateBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const now = opts.deps.now?.() ?? new Date();
    // `agent_identity` is the canonical field; `target` is a legacy alias
    // the early CLI sent. Either works.
    const agentIdentity = parsed.data?.agent_identity ?? parsed.data?.target ?? null;
    const machineToken = parsed.data?.machine_token ?? null;
    const record = issuePairingToken(now, agentIdentity, machineToken);
    await opts.deps.pairingTokenStore.insert(record);
    return reply.code(201).send({
      setup_code: record.token,
      confirm_url: `${installBaseUrl}?token=${encodeURIComponent(record.token)}`,
      expires_at: record.expires_at.toISOString(),
    });
  });

  fastify.get<{ Params: { code: string } }>("/v1/mcp/install/:code/status", async (req, reply) => {
    const now = opts.deps.now?.() ?? new Date();
    const record = await opts.deps.pairingTokenStore.find(req.params.code);
    if (record === null) {
      reply.code(404).send({ error: "not_found" });
      return;
    }
    if (now > record.expires_at && record.status !== "delivered") {
      reply.code(410).send({ status: "expired" });
      return;
    }
    if (record.status === "pending") {
      return reply.code(200).send({
        status: "pending",
        agent_identity: record.agent_identity,
      });
    }
    if (record.status === "claimed") {
      // First poll after claim — deliver the raw token (exactly once).
      const raw = await opts.deps.pairingTokenStore.deliverAndMarkUsed(req.params.code, now);
      if (raw === null) {
        reply.code(410).send({ status: "expired" });
        return;
      }
      const handoffUrl = activeHandoffUrl(record, now);
      return reply.code(200).send({
        status: "claimed",
        agent_session_token: raw,
        account_id: record.account_id,
        install_preferences: installPreferences(record),
        finished: record.finished_at !== null,
        ...(handoffUrl !== undefined ? { handoff_url: handoffUrl } : {}),
      });
    }
    // The token already went out; the poller still needs to learn when the
    // person presses Finish.
    if (record.status === "delivered") {
      const handoffUrl = activeHandoffUrl(record, now);
      return reply.code(200).send({
        status: "delivered",
        account_id: record.account_id,
        finished: record.finished_at !== null,
        ...(handoffUrl !== undefined ? { handoff_url: handoffUrl } : {}),
      });
    }
    reply.code(410).send({ status: "expired" });
  });

  // Browser-side status check — used by the /install web page. Unlike
  // /status, this NEVER delivers the one-time agent token: that
  // delivery is reserved exclusively for the CLI's /status poll, so a
  // page load can't consume the token out from under the CLI.
  fastify.get<{ Params: { code: string } }>("/v1/mcp/install/:code/state", async (req, reply) => {
    const now = opts.deps.now?.() ?? new Date();
    const record = await opts.deps.pairingTokenStore.find(req.params.code);
    if (record === null) {
      reply.code(404).send({ error: "not_found" });
      return;
    }
    if (now > record.expires_at && record.status !== "delivered") {
      return reply.code(200).send({ status: "expired" });
    }
    if (record.status === "pending") {
      return reply.code(200).send({
        status: "pending",
        agent_identity: record.agent_identity,
      });
    }
    // claimed or delivered — install is confirmed from the browser's POV.
    return reply.code(200).send({ status: record.status });
  });

  // Finish arrives from the install page itself, same-origin, so no browser
  // permission prompt stands between the press and the record.
  fastify.post<{ Params: { code: string } }>("/v1/mcp/install/:code/finish", async (req, reply) => {
    const now = opts.deps.now?.() ?? new Date();
    const record = await opts.deps.pairingTokenStore.find(req.params.code);
    if (record === null) {
      reply.code(404).send({ error: "not_found" });
      return;
    }
    if (!(await opts.deps.pairingTokenStore.markFinished(req.params.code, now))) {
      reply.code(409).send({ error: "not_claimed" });
      return;
    }
    let handoffUrl: string | undefined;
    if (opts.deps.pairingTokenStore.issueHandoffToken !== undefined) {
      const candidate = randomBytes(HANDOFF_TOKEN_BYTES).toString("base64url");
      const issued = await opts.deps.pairingTokenStore.issueHandoffToken(
        req.params.code,
        candidate,
        new Date(now.getTime() + HANDOFF_TTL_MS),
      );
      if (issued !== null) {
        handoffUrl = channelsHandoffUrl(issued);
      }
    }
    return reply.code(200).send({
      ok: true,
      ...(handoffUrl !== undefined ? { handoff_url: handoffUrl } : {}),
    });
  });

  // Single-use 5-minute onboarding handoff exchange. Allows the user's real
  // browser (via noVNC outer-page transition or local OS browser auto-open) to
  // land directly on /install/channels without a second Google sign-in.
  // Security invariant: ONLY mints a web session when the account currently has
  // zero enrolled Vouchflow devices; accounts with an existing device must sign
  // in normally before managing devices or channels.
  fastify.post("/v1/mcp/install/handoff/exchange", async (req, reply) => {
    const parsed = handoffExchangeBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    if (opts.deps.pairingTokenStore.consumeHandoffToken === undefined) {
      reply.code(410).send({ error: "handoff_expired" });
      return;
    }
    const now = opts.deps.now?.() ?? new Date();
    const consumed = await opts.deps.pairingTokenStore.consumeHandoffToken(parsed.data.token, now);
    if (consumed === null) {
      reply.code(410).send({ error: "handoff_expired" });
      return;
    }
    const account = await opts.deps.accountStore.findAccountById(consumed.account_id);
    if (account === null) {
      reply.code(410).send({ error: "handoff_expired" });
      return;
    }
    const devices = await opts.deps.vouchflowDeviceStore.listTokensByAccount(account.id);
    if (devices.length > 0) {
      return reply.code(200).send({
        ok: false,
        requires_login: true,
        email: account.email,
      });
    }
    const session = issueSession({
      account_id: account.id,
      ip: req.ip ?? null,
      user_agent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null,
      now,
    });
    await opts.deps.sessionStore.insert(session.record);
    setSessionCookie(reply, session.jwt, opts.deps.sessionSecret);
    return reply.code(200).send({
      ok: true,
      requires_login: false,
      account_id: account.id,
      email: account.email,
      telegram_connected: account.telegram_chat_id !== null,
      vouchflow_enrolled: false,
    });
  });

  // Mint a single-use 5-minute QR handoff link from an already-signed-in
  // desktop browser so the user can enroll Face ID on their phone without
  // re-entering Google credentials (strictly limited to 0-device accounts).
  fastify.post(
    "/v1/mcp/install/handoff/phone",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const devices = await opts.deps.vouchflowDeviceStore.listTokensByAccount(auth.account_id);
      if (devices.length > 0) {
        return reply.code(200).send({
          url: `${installBaseUrl}/channels`,
          requires_login: true,
        });
      }
      const now = opts.deps.now?.() ?? new Date();
      const record = issuePairingToken(now, null, null);
      const handoffToken = randomBytes(HANDOFF_TOKEN_BYTES).toString("base64url");
      record.status = "delivered";
      record.account_id = auth.account_id;
      record.finished_at = now;
      record.handoff_token = handoffToken;
      record.handoff_expires_at = new Date(now.getTime() + HANDOFF_TTL_MS);
      await opts.deps.pairingTokenStore.insert(record);
      return reply.code(201).send({
        url: `${channelsHandoffUrl(handoffToken)}&mobile=1`,
        expires_at: record.handoff_expires_at.toISOString(),
        requires_login: false,
      });
    },
  );

  fastify.post<{ Params: { code: string } }>(
    "/v1/mcp/install/:code/claim",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const parsed = claimBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }

      const now = opts.deps.now?.() ?? new Date();
      const record = await opts.deps.pairingTokenStore.find(req.params.code);
      if (record === null) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      if (record.status !== "pending" || now > record.expires_at) {
        reply.code(409).send({ error: "not_pending" });
        return;
      }

      // Mint an AgentSession bound to the authenticated account. Prefer
      // the agent_identity from the claim body (PWA echo), fall back to
      // whatever the CLI declared at initiate.
      const { raw_token, record: agentRecord } = issueAgentSession({
        account_id: auth.account_id,
        agent_identity: parsed.data?.agent_identity ?? record.agent_identity ?? null,
        agent_version: parsed.data?.agent_version ?? null,
        now,
      });
      await opts.deps.agentSessionStore.insert(agentRecord);

      const claimed = await opts.deps.pairingTokenStore.claim(
        req.params.code,
        auth.account_id,
        raw_token,
        now,
        {
          registry_enabled: parsed.data?.registry_enabled === true,
          consent_operator_inbox_otp: parsed.data?.consent_operator_inbox_otp !== false,
        },
      );
      if (!claimed) {
        reply.code(409).send({ error: "claim_failed" });
        return;
      }

      if (opts.deps.accountStore.recordOnboardingConsent !== undefined) {
        await opts.deps.accountStore.recordOnboardingConsent(auth.account_id, {
          tos_accepted_at: now,
          tos_version: parsed.data?.tos_version ?? "2026-12",
          consent_inbox_otp: parsed.data?.consent_operator_inbox_otp !== false,
          consent_captcha_solver: parsed.data?.consent_captcha_solver !== false,
        });
      }

      // Bind the machine_token declared at /initiate to this account.
      // Subsequent quota + rate-limit checks are per-account, so the
      // bot's inbox-OTP calls (which authenticate with the
      // machine_token) credit the right account.
      if (record.machine_token !== null) {
        try {
          await opts.deps.machineTokenStore.markPaired(record.machine_token, auth.account_id);
        } catch (err) {
          // Non-fatal: claim already succeeded. Log and continue. Never log any
          // slice of the token — a prefix is still a partial credential; the err
          // + message are enough to correlate.
          fastify.log.warn({ err }, "machine_token bind failed");
        }
      }

      return reply.code(200).send({
        ok: true,
        agent_session_id: agentRecord.id,
        account_id: auth.account_id,
      });
    },
  );
};
