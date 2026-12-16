// MCP install handshake — the browser-confirm step that binds a local
// machine to an account.
//
//   POST /v1/mcp/install/initiate         CLI mints a setup_code,
//                                         browser confirm_url, and an
//                                         install-scoped handoff_capability.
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
//   POST /v1/mcp/install/:code/finish     PWA (owning web auth) records
//                                         Finish and atomically mints a
//                                         single-use handoff token.
//   POST /v1/mcp/install/:code/handoff    Broker daemon presents the
//                                         install's handoff_capability to
//                                         retrieve handoff_url after Finish.
//
// Initiate + status + state are unauthenticated by design (the CLI has no
// credentials yet). Claim and Finish require the owning web session, and
// Handoff requires the short-lived install-scoped broker capability (never
// an ordinary AgentSession).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { issueAgentSession } from "../auth/agent.js";
import { setSessionCookie } from "../auth/middleware.js";
import { issuePairingToken } from "../auth/pairing-token.js";
import { issueSession } from "../auth/session.js";
import type { ApiDeps } from "../services/deps.js";
import { validateUpstreamTicketUrl } from "./human-takeover.js";

const HANDOFF_TTL_MS = 5 * 60 * 1000;
const HANDOFF_TOKEN_BYTES = 32;
const SHARE_SHORT_CODE_LENGTH = 10;
const SHARE_SHORT_CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SHARE_SHORT_CODE_RE = /^[A-Za-z0-9]{6,32}$/;
// Cloudflare quick tunnels are always a single DNS label under `.trycloudflare.com`.
const TRYCLOUDFLARE_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
const TRUSTYSQUIRE_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*trustysquire\.ai$/;
export const HANDOFF_CAPABILITY_HEADER = "x-handoff-capability";
export const CURRENT_TOS_VERSION = "2026-12";

const MAX_APP_NAME_LENGTH = 40;
const CONTROL_CHAR_RE = /\p{Cc}/u;
const MAX_APP_DOMAIN_LENGTH = 253;
const APP_DOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const BLOCKED_APP_DOMAIN_TLDS = new Set([
  "alt",
  "arpa",
  "corp",
  "example",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "onion",
  "private",
  "test",
]);
export const MAX_APP_ICON_BYTES = 32_768;
const MAX_APP_ICON_BASE64_CHARS = Math.ceil(MAX_APP_ICON_BYTES / 3) * 4;
const APP_ICON_DATA_URI_RE = /^data:image\/(png|webp);base64,([A-Za-z0-9+/]+={0,2})$/;

export function validateInstallAppName(raw: string): string | null {
  if (CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_APP_NAME_LENGTH) return null;
  return trimmed;
}

export function validateInstallAppDomain(raw: string): string | null {
  if (raw.length === 0 || raw.length > MAX_APP_DOMAIN_LENGTH) return null;
  const normalized = raw.toLowerCase();
  if (!APP_DOMAIN_RE.test(normalized)) return null;
  const labels = normalized.split(".");
  const tld = labels[labels.length - 1];
  if (tld === undefined || !PUBLIC_TLD_RE.test(tld) || BLOCKED_APP_DOMAIN_TLDS.has(tld)) {
    return null;
  }
  if (labels[0] === "localhost") return null;
  return normalized;
}

export function validateInstallAppIcon(raw: string): string | null {
  const match = APP_ICON_DATA_URI_RE.exec(raw);
  if (match === null) return null;
  const subtype = match[1]!;
  const b64 = match[2]!;
  if (b64.length % 4 !== 0 || b64.length > MAX_APP_ICON_BASE64_CHARS) return null;
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_APP_ICON_BYTES) return null;
  if (bytes.toString("base64") !== b64) return null;
  if (subtype === "png") {
    if (
      bytes.length < 8 ||
      bytes[0] !== 0x89 ||
      bytes[1] !== 0x50 ||
      bytes[2] !== 0x4e ||
      bytes[3] !== 0x47 ||
      bytes[4] !== 0x0d ||
      bytes[5] !== 0x0a ||
      bytes[6] !== 0x1a ||
      bytes[7] !== 0x0a
    ) {
      return null;
    }
    return raw;
  }
  if (
    bytes.length < 12 ||
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x45 ||
    bytes[10] !== 0x42 ||
    bytes[11] !== 0x50
  ) {
    return null;
  }
  return raw;
}

function parseAllowedShareHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function matchesConfiguredShareHost(hostname: string, allowedHosts: readonly string[]): boolean {
  for (const rule of allowedHosts) {
    const normalized = rule.trim().toLowerCase();
    if (normalized.length === 0) continue;
    if (normalized.startsWith(".")) {
      // Suffix rule (e.g. ".example.com") matches subdomains only, never bare suffix.
      if (hostname.endsWith(normalized) && hostname.length > normalized.length) {
        return true;
      }
    } else if (hostname === normalized) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a broker ShareGateway URL before publishing it behind the public
 * `/c/:shortCode` redirect. Enforces `validateUpstreamTicketUrl` (HTTPS or
 * non-prod loopback, no credentials/query/fragment, strict `/s/<token>/` path)
 * AND restricts the target origin to trusted ShareGateway tunnel hosts:
 *   - single-label `*.trycloudflare.com` (standard HTTPS port)
 *   - `trustysquire.ai` / `*.trustysquire.ai` (standard HTTPS port)
 *   - operator-configured `SHARE_ALLOWED_HOSTS` (standard HTTPS port)
 *   - loopback (`127.0.0.1`, `localhost`, `[::1]`) in non-production only.
 */
export function validateCeremonyShareUrl(
  raw: unknown,
  options: {
    allowLoopbackHttp?: boolean;
    allowedShareHosts?: readonly string[];
  } = {},
): string | null {
  const allowLoopback = options.allowLoopbackHttp ?? process.env.NODE_ENV !== "production";
  const validated = validateUpstreamTicketUrl(raw, allowLoopback);
  if (validated === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(validated);
  } catch {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    allowLoopback &&
    (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]")
  ) {
    return validated;
  }
  if (parsed.protocol !== "https:" || parsed.port !== "") {
    return null;
  }
  if (TRYCLOUDFLARE_HOST_RE.test(hostname) || TRUSTYSQUIRE_HOST_RE.test(hostname)) {
    return validated;
  }
  const allowedHosts =
    options.allowedShareHosts ?? parseAllowedShareHosts(process.env.SHARE_ALLOWED_HOSTS);
  if (matchesConfiguredShareHost(hostname, allowedHosts)) {
    return validated;
  }
  return null;
}

function generateShareShortCode(length = SHARE_SHORT_CODE_LENGTH): string {
  // Rejection-sample bytes < 248 (62 * 4) so every base62 character is uniform.
  let out = "";
  while (out.length < length) {
    const buf = randomBytes(length * 2);
    for (const byte of buf) {
      if (byte >= 248) continue;
      out += SHARE_SHORT_CODE_ALPHABET[byte % 62]!;
      if (out.length === length) break;
    }
  }
  return out;
}

function hashHandoffCapability(capability: string): string {
  return createHash("sha256").update(capability, "utf8").digest("hex");
}

function verifyHandoffCapability(presented: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashHandoffCapability(presented), "utf8");
  const expected = Buffer.from(expectedHash, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const initiateBody = z
  .object({
    target: z
      .string()
      .min(1)
      .max(60)
      .refine((v) => !CONTROL_CHAR_RE.test(v), "target must not contain control characters")
      .optional(),
    agent_identity: z
      .string()
      .min(1)
      .max(60)
      .refine((v) => !CONTROL_CHAR_RE.test(v), "agent_identity must not contain control characters")
      .optional(),
    // The machine token issued seconds earlier via /v1/install — the
    // claim step binds it to the account so quota and rate-limits
    // accrue against that account.
    machine_token: z.string().min(8).max(128).optional(),
    app_name: z
      .string()
      .transform((val, ctx) => {
        const normalized = validateInstallAppName(val);
        if (normalized === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "app_name must be 1-40 printable characters",
          });
          return z.NEVER;
        }
        return normalized;
      })
      .optional(),
    app_domain: z
      .string()
      .transform((val, ctx) => {
        const normalized = validateInstallAppDomain(val);
        if (normalized === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "app_domain must be a public DNS hostname",
          });
          return z.NEVER;
        }
        return normalized;
      })
      .optional(),
    app_icon: z
      .string()
      .transform((val, ctx) => {
        const validated = validateInstallAppIcon(val);
        if (validated === null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "app_icon must be a PNG or WebP base64 data URI up to 32 KB",
          });
          return z.NEVER;
        }
        return validated;
      })
      .optional(),
  })
  .optional();

const claimBody = z
  .object({
    agent_identity: z.string().min(1).max(60).optional(),
    agent_version: z.string().min(1).max(60).optional(),
    expected_revision: z.number().int().min(0).optional(),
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

const preferencesBody = z
  .object({
    expected_revision: z.number().int().min(0),
    registry_enabled: z.boolean().optional(),
    consent_operator_inbox_otp: z.boolean().optional(),
  })
  .strict();

const shareUrlBody = z
  .object({
    upstream_url: z.string().min(1).max(512),
  })
  .strict();

function installPreferences(
  record: {
    registry_enabled: boolean | null;
    consent_operator_inbox_otp: boolean | null;
  },
  revision = 0,
) {
  return {
    registry_enabled: record.registry_enabled === true,
    consent_operator_inbox_otp: record.consent_operator_inbox_otp !== false,
    revision,
  };
}

export const registerMcpInstallRoute: FastifyPluginAsync<{
  deps: ApiDeps;
  requireWeb: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAgent?: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAny?: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  resolveAuth?: (req: FastifyRequest) => Promise<void>;
  installBaseUrl?: string;
  allowedShareHosts?: readonly string[];
  generateShareShortCode?: () => string;
}> = async (fastify, opts) => {
  const installBaseUrl = opts.installBaseUrl ?? "https://trustysquire.ai/install";
  const nextShareShortCode = opts.generateShareShortCode ?? (() => generateShareShortCode());
  const validateShareUrl = (raw: unknown): string | null =>
    validateCeremonyShareUrl(raw, {
      ...(opts.allowedShareHosts !== undefined
        ? { allowedShareHosts: opts.allowedShareHosts }
        : {}),
    });
  let shortUrlOrigin: string;
  try {
    shortUrlOrigin = new URL(installBaseUrl).origin;
  } catch {
    shortUrlOrigin = "https://trustysquire.ai";
  }
  const channelsHandoffUrl = (handoffToken: string): string =>
    `${installBaseUrl}/channels?handoff=${encodeURIComponent(handoffToken)}`;
  const activeHandoffUrl = (
    record: {
      expires_at: Date;
      finished_at: Date | null;
      handoff_token?: string | null;
      handoff_expires_at?: Date | null;
      handoff_consumed_at?: Date | null;
    },
    now: Date,
  ): string | undefined => {
    if (now > record.expires_at) return undefined;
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
    const handoffCapability = randomBytes(HANDOFF_TOKEN_BYTES).toString("base64url");
    const record = issuePairingToken(
      now,
      agentIdentity,
      machineToken,
      hashHandoffCapability(handoffCapability),
      {
        app_name: parsed.data?.app_name ?? null,
        app_domain: parsed.data?.app_domain ?? null,
        app_icon: parsed.data?.app_icon ?? null,
      },
    );
    await opts.deps.pairingTokenStore.insert(record);
    return reply.code(201).send({
      setup_code: record.token,
      confirm_url: `${installBaseUrl}?token=${encodeURIComponent(record.token)}`,
      expires_at: record.expires_at.toISOString(),
      handoff_capability: handoffCapability,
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
      // Resolve Google OAuth identity metadata before consuming the single-use
      // install token so a transient lookup failure never burns the token.
      let googleEmail =
        typeof record.google_email === "string" && record.google_email.trim().length > 0
          ? record.google_email.trim()
          : undefined;
      if (googleEmail === undefined && record.account_id !== null) {
        const identities = await opts.deps.oauthIdentityStore.listByAccount(record.account_id);
        const googleEmails = [
          ...new Set(
            identities
              .filter((identity) => identity.provider === "google")
              .map((identity) => identity.email.trim())
              .filter((email) => email.length > 0),
          ),
        ];
        if (googleEmails.length === 1) {
          googleEmail = googleEmails[0];
        }
      }
      const account =
        record.account_id !== null
          ? await opts.deps.accountStore.findAccountById(record.account_id)
          : null;
      // Read both preference values and revision from the SAME account snapshot
      // so an opt-out occurring between /claim and /status can never be paired
      // with a stale opt-in value labeled with the newer revision.
      const snapshotPrefs =
        account !== null
          ? installPreferences(
              {
                registry_enabled: account.consent_registry_enabled ?? record.registry_enabled,
                consent_operator_inbox_otp:
                  account.consent_inbox_otp ?? record.consent_operator_inbox_otp,
              },
              account.preferences_revision ?? 0,
            )
          : installPreferences(record, 0);
      // First poll after claim — deliver the raw token (exactly once).
      const raw = await opts.deps.pairingTokenStore.deliverAndMarkUsed(req.params.code, now);
      if (raw === null) {
        reply.code(410).send({ status: "expired" });
        return;
      }
      return reply.code(200).send({
        status: "claimed",
        agent_session_token: raw,
        account_id: record.account_id,
        ...(googleEmail !== undefined ? { google_email: googleEmail } : {}),
        install_preferences: snapshotPrefs,
        finished: record.finished_at !== null,
      });
    }
    // The token already went out; the poller still needs to learn when the
    // person presses Finish. Handoff URLs are never exposed on this
    // unauthenticated setup-code endpoint.
    if (record.status === "delivered") {
      return reply.code(200).send({
        status: "delivered",
        account_id: record.account_id,
        finished: record.finished_at !== null,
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
    const branding = {
      agent_identity: record.agent_identity,
      app_name: record.app_name ?? null,
      app_domain: record.app_domain ?? null,
      app_icon: record.app_icon ?? null,
    };
    if (record.status === "pending") {
      return reply.code(200).send({
        status: "pending",
        ...branding,
      });
    }
    // claimed or delivered — install is confirmed from the browser's POV.
    // Include branding fields so post-OAuth return keeps co-branding intact.
    return reply.code(200).send({
      status: record.status,
      ...branding,
    });
  });

  // Finish arrives from the install page itself, same-origin, authenticated by
  // the owning web session. Finish and the handoff token are published
  // atomically while the install window is live; unauthenticated callers,
  // ordinary agent sessions, and non-owning accounts are rejected.
  fastify.post<{ Params: { code: string } }>(
    "/v1/mcp/install/:code/finish",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const now = opts.deps.now?.() ?? new Date();
      const candidate = randomBytes(HANDOFF_TOKEN_BYTES).toString("base64url");
      const handoffExpiresAt = new Date(now.getTime() + HANDOFF_TTL_MS);

      let issuedHandoffToken: string | null = null;
      if (opts.deps.pairingTokenStore.finishAndIssueHandoff !== undefined) {
        const result = await opts.deps.pairingTokenStore.finishAndIssueHandoff(
          req.params.code,
          auth.account_id,
          now,
          candidate,
          handoffExpiresAt,
        );
        if (result.status === "not_found") {
          reply.code(404).send({ error: "not_found" });
          return;
        }
        if (result.status === "expired") {
          reply.code(410).send({ error: "install_expired" });
          return;
        }
        if (result.status === "not_claimed") {
          reply.code(409).send({ error: "not_claimed" });
          return;
        }
        if (result.status === "forbidden") {
          reply.code(403).send({ error: "forbidden" });
          return;
        }
        issuedHandoffToken = result.handoff_token;
      } else {
        const record = await opts.deps.pairingTokenStore.find(req.params.code);
        if (record === null) {
          reply.code(404).send({ error: "not_found" });
          return;
        }
        if (now > record.expires_at) {
          reply.code(410).send({ error: "install_expired" });
          return;
        }
        if (
          (record.status !== "claimed" && record.status !== "delivered") ||
          record.account_id === null
        ) {
          reply.code(409).send({ error: "not_claimed" });
          return;
        }
        if (record.account_id !== auth.account_id) {
          reply.code(403).send({ error: "forbidden" });
          return;
        }
        if (!(await opts.deps.pairingTokenStore.markFinished(req.params.code, now))) {
          reply.code(409).send({ error: "not_claimed" });
          return;
        }
      }

      const handoffUrl =
        issuedHandoffToken !== null ? channelsHandoffUrl(issuedHandoffToken) : undefined;
      return reply.code(200).send({
        ok: true,
        ...(handoffUrl !== undefined ? { handoff_url: handoffUrl } : {}),
      });
    },
  );

  // Handoff retrieval for the trusted broker hosting this install inside its
  // own bot Chrome tab. Requires BOTH:
  //   1. The owning human web session cookie (requireWeb + account match) —
  //      which only exists in the browser where the owner actually signed in,
  //      so an arbitrary unauthenticated /initiate caller (or an ordinary
  //      AgentSession) can never mint a human web session after Finish.
  //   2. The install-scoped handoff_capability minted at /initiate and held
  //      only in broker memory — preventing cross-site or unrelated tab calls.
  fastify.post<{ Params: { code: string } }>(
    "/v1/mcp/install/:code/handoff",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const rawCap = req.headers[HANDOFF_CAPABILITY_HEADER];
      const presented = typeof rawCap === "string" ? rawCap.trim() : "";
      if (presented.length === 0) {
        reply.code(403).send({ error: "handoff_capability_required" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const record = await opts.deps.pairingTokenStore.find(req.params.code);
      if (record === null) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      if (record.account_id !== auth.account_id) {
        reply.code(403).send({ error: "forbidden" });
        return;
      }
      if (
        record.handoff_capability_hash == null ||
        !verifyHandoffCapability(presented, record.handoff_capability_hash)
      ) {
        reply.code(403).send({ error: "invalid_handoff_capability" });
        return;
      }
      if (now > record.expires_at) {
        reply.code(410).send({ error: "install_expired" });
        return;
      }
      if (record.finished_at === null) {
        reply.code(409).send({ error: "not_finished" });
        return;
      }
      const handoffUrl = activeHandoffUrl(record, now);
      if (handoffUrl === undefined) {
        reply.code(410).send({ error: "handoff_expired" });
        return;
      }
      return reply.code(200).send({ handoff_url: handoffUrl });
    },
  );

  // Register (or refresh on tunnel recovery) the broker's ShareGateway ticket
  // URL under a short single-line redirect (`https://trustysquire.ai/c/<code>`).
  // Authenticated strictly by the install-scoped handoff_capability minted at
  // /initiate, and restricted to validated `/s/<token>/` ShareGateway URLs.
  fastify.post<{ Params: { code: string } }>(
    "/v1/mcp/install/:code/share-url",
    async (req, reply) => {
      const rawCap = req.headers[HANDOFF_CAPABILITY_HEADER];
      const presented = typeof rawCap === "string" ? rawCap.trim() : "";
      if (presented.length === 0) {
        reply.code(401).send({ error: "handoff_capability_required" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const record = await opts.deps.pairingTokenStore.find(req.params.code);
      if (record === null) {
        reply.code(404).send({ error: "not_found" });
        return;
      }
      if (
        record.handoff_capability_hash == null ||
        !verifyHandoffCapability(presented, record.handoff_capability_hash)
      ) {
        reply.code(403).send({ error: "invalid_handoff_capability" });
        return;
      }
      if (now > record.expires_at) {
        reply.code(410).send({ error: "install_expired" });
        return;
      }
      if (record.finished_at !== null) {
        reply.code(410).send({ error: "install_finished" });
        return;
      }
      const parsed = shareUrlBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_upstream_url" });
        return;
      }
      const upstreamUrl = validateShareUrl(parsed.data.upstream_url);
      if (upstreamUrl === null) {
        reply.code(400).send({ error: "invalid_upstream_url" });
        return;
      }
      if (opts.deps.pairingTokenStore.setShareUrl === undefined) {
        reply.code(501).send({ error: "share_url_unsupported" });
        return;
      }
      const MAX_SHORT_CODE_ATTEMPTS = 5;
      for (let attempt = 0; attempt < MAX_SHORT_CODE_ATTEMPTS; attempt += 1) {
        const candidate = nextShareShortCode();
        const result = await opts.deps.pairingTokenStore.setShareUrl(
          req.params.code,
          upstreamUrl,
          candidate,
          now,
        );
        if (result.status === "ok") {
          return reply.code(200).send({
            short_code: result.short_code,
            short_url: `${shortUrlOrigin}/c/${result.short_code}`,
          });
        }
        if (result.status === "short_code_taken") continue;
        if (result.status === "not_found") {
          reply.code(404).send({ error: "not_found" });
          return;
        }
        reply.code(410).send({
          error: result.status === "finished" ? "install_finished" : "install_expired",
        });
        return;
      }
      reply.code(503).send({ error: "short_code_allocation_failed" });
    },
  );

  // Reject HEAD on `/c/:shortCode` without redirecting so link previewers and
  // prefetchers cannot follow or burn the upstream ShareGateway ticket.
  fastify.head<{ Params: { shortCode: string } }>("/c/:shortCode", async (_req, reply) => {
    reply
      .code(405)
      .header("Allow", "GET")
      .header("Cache-Control", "no-store")
      .header("Referrer-Policy", "no-referrer")
      .send();
  });

  // Short ceremony redirect: resolves `/c/:shortCode` to the live broker
  // ShareGateway ticket URL while the pairing ceremony is still active.
  fastify.get<{ Params: { shortCode: string } }>(
    "/c/:shortCode",
    { exposeHeadRoute: false },
    async (req, reply) => {
      reply.header("Cache-Control", "no-store");
      reply.header("Referrer-Policy", "no-referrer");
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("X-Frame-Options", "DENY");

      const { shortCode } = req.params;
      if (
        !SHARE_SHORT_CODE_RE.test(shortCode) ||
        opts.deps.pairingTokenStore.findByShareShortCode === undefined
      ) {
        reply.code(410).send({ error: "share_link_expired" });
        return;
      }
      const now = opts.deps.now?.() ?? new Date();
      const record = await opts.deps.pairingTokenStore.findByShareShortCode(shortCode);
      if (
        record === null ||
        record.share_upstream_url == null ||
        now > record.expires_at ||
        record.finished_at !== null
      ) {
        reply.code(410).send({ error: "share_link_expired" });
        return;
      }
      const target = validateShareUrl(record.share_upstream_url);
      if (target === null) {
        reply.code(410).send({ error: "share_link_expired" });
        return;
      }
      return reply.code(303).redirect(target);
    },
  );

  // Read or atomically update mutable install preferences (registry
  // contribution and inbox OTP) with optimistic concurrency (`expected_revision`).
  // Enabling either permission requires owner web-session authorization; an
  // ordinary agent bearer may only attenuate (opt out / set false).
  const prefGuard = opts.requireAny ?? opts.requireWeb;
  fastify.get(
    "/v1/mcp/install/preferences",
    { preHandler: prefGuard },
    async (req, reply) => {
      const auth = req.auth!;
      const account = await opts.deps.accountStore.findAccountById(auth.account_id);
      if (account === null) {
        reply.code(404).send({ error: "account_not_found" });
        return;
      }
      reply.header("Cache-Control", "no-store");
      return reply.code(200).send({
        preferences: {
          registry_enabled: account.consent_registry_enabled === true,
          consent_operator_inbox_otp: account.consent_inbox_otp !== false,
          revision: account.preferences_revision ?? 0,
        },
      });
    },
  );

  fastify.put(
    "/v1/mcp/install/preferences",
    { preHandler: prefGuard },
    async (req, reply) => {
      const auth = req.auth!;
      const parsed = preferencesBody.safeParse(req.body ?? {});
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      if (
        auth.kind === "agent" &&
        (parsed.data.registry_enabled === true ||
          parsed.data.consent_operator_inbox_otp === true)
      ) {
        reply.code(403).send({ error: "owner_authorization_required" });
        return;
      }
      if (opts.deps.accountStore.updatePreferences === undefined) {
        return reply.code(200).send({
          ok: true,
          revision: parsed.data.expected_revision,
          preferences: {
            registry_enabled: parsed.data.registry_enabled === true,
            consent_operator_inbox_otp: parsed.data.consent_operator_inbox_otp !== false,
            revision: parsed.data.expected_revision,
          },
        });
      }
      const result = await opts.deps.accountStore.updatePreferences(
        auth.account_id,
        {
          ...(parsed.data.registry_enabled !== undefined
            ? { consent_registry_enabled: parsed.data.registry_enabled }
            : {}),
          ...(parsed.data.consent_operator_inbox_otp !== undefined
            ? { consent_inbox_otp: parsed.data.consent_operator_inbox_otp }
            : {}),
        },
        parsed.data.expected_revision,
      );
      if (!result.ok) {
        reply.code(409).send({
          error: "revision_conflict",
          preferences: result.current,
        });
        return;
      }
      return reply.code(200).send({
        ok: true,
        revision: result.preferences.revision,
        preferences: result.preferences,
      });
    },
  );

  // Single-use 5-minute onboarding handoff exchange. Allows the user's real
  // browser (via noVNC outer-page transition or local OS browser auto-open) to
  // land directly on /install/channels (or /vault when already enrolled)
  // without a second Google sign-in.
  // Security invariant: ceremony-finish handoffs (from an initiated, claimed,
  // and finished install ceremony) always mint a web session for the owning
  // account. Desktop-to-phone QR handoffs (/handoff/phone) ONLY mint a web
  // session when the account currently has zero enrolled Vouchflow devices;
  // accounts with an existing device must sign in normally.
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
    const branding = {
      agent_identity: consumed.agent_identity ?? null,
      app_name: consumed.app_name ?? null,
      app_domain: consumed.app_domain ?? null,
      app_icon: consumed.app_icon ?? null,
    };
    const devices = await opts.deps.vouchflowDeviceStore.listTokensByAccount(account.id);
    if (!consumed.is_ceremony_finish && devices.length > 0) {
      return reply.code(200).send({
        ok: false,
        requires_login: true,
        email: account.email,
        ...branding,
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
      vouchflow_enrolled: devices.length > 0,
      ...branding,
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

      // Validate and persist terms/consent acceptance BEFORE marking the
      // pairing token claimed so the broker never observes a successful claim
      // before consent is durably recorded, and legacy claims never fabricate
      // acceptance that did not happen. Omitted preference fields are left
      // untouched, and consent writes use the same atomic preferences_revision
      // guard as PUT /v1/mcp/install/preferences. If a concurrent opt-out or
      // preference change wins while the claim is in progress, retry with the
      // latest revision and leave the newer preferences untouched so onboarding
      // completes cleanly instead of stalling.
      const existingAccount = await opts.deps.accountStore.findAccountById(auth.account_id);
      const initialExpectedRevision =
        parsed.data?.expected_revision ?? (existingAccount?.preferences_revision ?? 0);
      const explicitRegistry = parsed.data?.registry_enabled;
      const explicitInboxOtp = parsed.data?.consent_operator_inbox_otp;
      const hasExplicitTos = parsed.data?.tos_version !== undefined;
      let persistedPrefs:
        | { registry_enabled: boolean; consent_operator_inbox_otp: boolean; revision: number }
        | undefined;
      const MAX_CONSENT_CAS_ATTEMPTS = 5;
      if (hasExplicitTos) {
        if (parsed.data?.tos_version !== CURRENT_TOS_VERSION) {
          reply.code(400).send({ error: "invalid_tos_version" });
          return;
        }
        if (parsed.data?.consent_captcha_solver !== true) {
          reply.code(400).send({ error: "terms_acceptance_required" });
          return;
        }
        if (
          existingAccount !== null &&
          opts.deps.accountStore.recordOnboardingConsent !== undefined
        ) {
          let attemptRevision = initialExpectedRevision;
          let includeExplicitPrefs = true;
          let lastConflict:
            | { registry_enabled: boolean; consent_operator_inbox_otp: boolean; revision: number }
            | undefined;
          for (let attempt = 0; attempt < MAX_CONSENT_CAS_ATTEMPTS; attempt += 1) {
            const consentResult = await opts.deps.accountStore.recordOnboardingConsent(
              auth.account_id,
              {
                tos_accepted_at: now,
                tos_version: CURRENT_TOS_VERSION,
                consent_captcha_solver: true,
                ...(includeExplicitPrefs && explicitInboxOtp !== undefined
                  ? { consent_inbox_otp: explicitInboxOtp }
                  : {}),
                ...(includeExplicitPrefs && explicitRegistry !== undefined
                  ? { consent_registry_enabled: explicitRegistry }
                  : {}),
              },
              attemptRevision,
            );
            if (consentResult.ok) {
              persistedPrefs = consentResult.preferences;
              break;
            }
            // A concurrent preference update won at consentResult.current.revision:
            // retry ToS persistence against that revision without overwriting the
            // newer preferences.
            lastConflict = consentResult.current;
            attemptRevision = consentResult.current.revision;
            includeExplicitPrefs = false;
          }
          if (persistedPrefs === undefined) {
            reply.code(409).send({
              error: "revision_conflict",
              ...(lastConflict !== undefined ? { preferences: lastConflict } : {}),
            });
            return;
          }
        }
      } else if (existingAccount !== null) {
        // Legacy claim (no tos_version in payload): require previously
        // recorded acceptance for the current terms and preserve prior choices
        // without fabricating new terms or captcha consent.
        if (
          existingAccount.tos_accepted_at === undefined ||
          existingAccount.tos_accepted_at === null ||
          existingAccount.tos_version !== CURRENT_TOS_VERSION
        ) {
          reply.code(400).send({ error: "terms_acceptance_required" });
          return;
        }
        if (
          (explicitInboxOtp !== undefined || explicitRegistry !== undefined) &&
          opts.deps.accountStore.recordOnboardingConsent !== undefined
        ) {
          const consentResult = await opts.deps.accountStore.recordOnboardingConsent(
            auth.account_id,
            {
              tos_accepted_at: existingAccount.tos_accepted_at,
              tos_version: existingAccount.tos_version,
              consent_captcha_solver: existingAccount.consent_captcha_solver ?? false,
              ...(explicitInboxOtp !== undefined ? { consent_inbox_otp: explicitInboxOtp } : {}),
              ...(explicitRegistry !== undefined
                ? { consent_registry_enabled: explicitRegistry }
                : {}),
            },
            initialExpectedRevision,
          );
          // On a revision conflict here, ToS is already recorded and a newer
          // preference change already won — keep the newer preferences instead
          // of overwriting them or blocking the claim.
          persistedPrefs = consentResult.ok ? consentResult.preferences : consentResult.current;
        }
      }

      const effectiveInboxOtp =
        persistedPrefs !== undefined
          ? persistedPrefs.consent_operator_inbox_otp
          : explicitInboxOtp !== undefined
            ? explicitInboxOtp
            : (existingAccount?.consent_inbox_otp ?? true);
      // Preserve any previously recorded registry preference when omitted;
      // keep contribution OFF (null -> false) when no choice exists.
      const effectiveRegistryEnabled: boolean | null =
        persistedPrefs !== undefined
          ? persistedPrefs.registry_enabled
          : explicitRegistry !== undefined
            ? explicitRegistry
            : (existingAccount?.consent_registry_enabled ?? null);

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
          ...(effectiveRegistryEnabled !== null
            ? { registry_enabled: effectiveRegistryEnabled }
            : {}),
          consent_operator_inbox_otp: effectiveInboxOtp,
          ...(auth.google_email !== undefined ? { google_email: auth.google_email } : {}),
        },
      );
      if (!claimed) {
        reply.code(409).send({ error: "claim_failed" });
        return;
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
