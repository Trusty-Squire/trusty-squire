// egress.ts — Egress Grants v1a. A deployed machine holds a revocable
// grant token and calls a provider through Squire's injecting proxy; the raw
// vault credential never leaves the server. The grant proxy streams the
// upstream body through and forwards sanitised upstream headers so an SSE
// client sees the first event byte when upstream emits it, not after
// generation finishes.
//
//   POST   /v1/egress/grants        (agent)  mint a grant for a credential
//   GET    /v1/egress/grants        (agent)  list this account's grants
//   PATCH  /v1/egress/grants/:id    (agent)  edit an active grant
//   DELETE /v1/egress/grants/:id    (agent)  revoke a grant
//   ALL    /v1/egress/:grant/*      (grant token)  transparent injecting proxy
//
// The proxy reuses the SAME injection path as /v1/vault/use (vault.proxy →
// HttpProxyExecutor): SSRF pin, allowed_hosts enforcement, and ${SECRET}
// substitution all come for free. auth_shape (credential metadata) decides where
// the secret goes (bearer / header / query) so any provider works.

import { z } from "zod";
import type { Readable } from "node:stream";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  AllowlistViolationError,
  CredentialNotFoundError,
  VAULT_AUDIT_TYPES,
  type CredentialRecord,
  unattributedVaultAuditAttribution,
} from "@trusty-squire/vault";
import type { ApiDeps } from "../services/deps.js";
import { HttpProxyExecutor, ProxyError, type StreamedProxyResult } from "../services/http-proxy.js";
import {
  applyAuthShape,
  EgressGrantStoreUnavailableError,
  parseAuthShape,
  mintGrant,
  verifyEgressToken,
  grantStatus,
  type EgressGrant,
  type EgressGrantStore,
} from "../services/egress-grant.js";
import { isRetryablePrismaConnectionError } from "../services/prisma-egress-grant-store.js";
import {
  notifyVaultAuditAfterCommit,
  recordVaultAuditAfterPersist,
} from "../services/vault-notify.js";

const grantLabel = z.string().min(1).max(80);
const grantRate = z.number().int().min(1).max(100000);
const grantSpend = z.number().min(0);
const grantTtl = z.number().int().min(60).max(365 * 24 * 60 * 60);

const mintBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    label: grantLabel.optional(),
    rate_limit_per_hour: grantRate.optional(),
    spend_cap_usd: grantSpend.optional(),
    expires_in_seconds: grantTtl.optional(),
  })
  .refine((b) => b.reference !== undefined || b.service !== undefined, {
    message: "one of reference or service is required",
  });

const patchBody = z
  .object({
    label: grantLabel.nullish(),
    rate_limit_per_hour: grantRate.nullish(),
    spend_cap_usd: grantSpend.nullish(),
    expires_in_seconds: grantTtl.nullish(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: "at least one editable field is required",
  });

const listQuery = z.object({ active_only: z.enum(["true", "false"]).optional() });

function expiryFromTtl(now: number, seconds: number | null): string | null {
  return seconds === null ? null : new Date(now + seconds * 1000).toISOString();
}

function grantSettings(grant: EgressGrant) {
  return {
    grant_id: grant.id,
    label: grant.label,
    rate_limit_per_hour: grant.rate_limit_per_hour > 0 ? grant.rate_limit_per_hour : null,
    spend_cap_usd: grant.spend_cap_usd,
    expires_at: grant.expires_at,
  };
}

function summarizeGrant(grant: EgressGrant, now: number) {
  return {
    ...grantSettings(grant),
    credential_ref: grant.credential_ref,
    created_at: grant.created_at,
    revoked_at: grant.revoked_at,
    status: grantStatus(grant, now),
  };
}

// Minimal per-grant rolling-hour rate limiter (in-memory). Limits are OPT-IN:
// a grant minted without a rate carries perHour <= 0, which means UNLIMITED and
// the limiter never blocks it. Revocation and expiry apply to all grants.
// Rate limit counters are local to each process.
class GrantRateLimiter {
  private readonly hits = new Map<string, number[]>();
  check(
    grantId: string,
    perHour: number,
    now: number,
  ): { allowed: true } | { allowed: false; resetAt: number } {
    if (perHour <= 0) return { allowed: true }; // unlimited — no rate cap requested
    const cutoff = now - 3_600_000;
    const arr = (this.hits.get(grantId) ?? []).filter((t) => t > cutoff);
    if (arr.length >= perHour) {
      this.hits.set(grantId, arr);
      return { allowed: false, resetAt: arr[0]! + 3_600_000 };
    }
    arr.push(now);
    this.hits.set(grantId, arr);
    return { allowed: true };
  }
}

function proxyErrorStatus(code: ProxyError["code"]): number {
  switch (code) {
    case "secret_in_url":
    case "secret_in_method":
    case "secret_in_header_key":
    case "secret_unsafe_chars":
    case "header_too_large":
    case "invalid_url":
      return 400;
    case "not_https":
    case "blocked_address":
      return 403;
    case "timeout":
      return 504;
    case "request_too_large":
      return 413;
    default:
      return 502;
  }
}

// A 503 from the egress proxy is ALWAYS an infra blip (DB connection pressure on
// the per-request grant/credential lookup — see #227/#231), never an upstream
// model error. Two things make that actionable for consumers:
//   - Retry-After: tells a client to back off PAST the outage window instead of
//     exhausting a fixed transient-retry budget inside it (which silently burned
//     the expensive escalation rungs in the Castellan dogfood, #231).
//   - scope:"proxy": lets a consumer distinguish a pure-proxy outage from an
//     upstream model 503 (which is proxied through with the model's own body),
//     so it can treat this as NON-rung-consuming.
const EGRESS_RETRY_AFTER_SECONDS = (() => {
  const raw = Number(process.env.EGRESS_503_RETRY_AFTER_SECONDS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 30;
})();

// Fastify's default bodyLimit (1MiB) is sized for typical API JSON bodies, not
// a workload's LLM chat payload — a long conversation history or large tool
// output can run to tens of MiB and was being rejected with a 413 before ever
// reaching the proxy. Raised here, not server-wide, since every other route on
// this API (mint/list/revoke, webhooks, vault) has no legitimate need for a
// body this large.
const EGRESS_PROXY_BODY_LIMIT_BYTES = 256 * 1024 * 1024; // 256MB

function sendEgressStoreUnavailable(reply: FastifyReply): void {
  reply.header("Retry-After", String(EGRESS_RETRY_AFTER_SECONDS));
  reply.code(503).send({
    error: "egress_temporarily_unavailable",
    retryable: true,
    scope: "proxy",
    retry_after_seconds: EGRESS_RETRY_AFTER_SECONDS,
    message:
      "Squire egress proxy is briefly unavailable (database connection pressure). " +
      "This is an infra outage, NOT an upstream model error — back off for the " +
      "indicated delay before retrying; do not consume escalation/retry budget on it.",
  });
}

export const registerEgressRoutes: FastifyPluginAsync<{
  deps: ApiDeps;
  egressGrantStore: EgressGrantStore;
  requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  // EGRESS_DISABLED global kill switch (checklist #10). When engaged, BOTH the
  // mint route and the transparent proxy 503 — killing existing grants too is
  // deliberate (that's what a panic switch is for). Build-time flag, threaded
  // from server.ts like billingEnabled.
  egressDisabled: boolean;
  proxyExecutor?: HttpProxyExecutor;
  now?: () => Date;
}> = async (fastify, opts) => {
  // Egress is a WORKLOAD proxy (LLM SDKs, deployed apps), not the agent's
  // snappy one-shot use_credential call — so it needs patient timeouts (a non-
  // streaming completion's time-to-first-byte is tens of seconds, not 5s). The
  // body is passed through rather than buffered, so it carries no size cap:
  // truncating a long generation mid-body is worse than forwarding it.
  const executor =
    opts.proxyExecutor ??
    new HttpProxyExecutor({
      headersTimeoutMs: 120_000, // time-to-first-byte for slow completions
      bodyTimeoutMs: 120_000,
    });
  const limiter = new GrantRateLimiter();
  // Per-credential resolution cache (#227/#231).
  const credCache = new Map<string, { cred: CredentialRecord; expiresAt: number }>();
  // A TTL cache alone does not absorb a concurrent cold/expired-cache burst:
  // every request observes the same miss before the first DB read completes.
  // Share that one in-flight lookup so the burst cannot stampede Prisma.
  const pendingCredReads = new Map<string, Promise<CredentialRecord | null>>();
  const CRED_CACHE_TTL_MS = (() => {
    const raw = Number(process.env.EGRESS_CRED_CACHE_TTL_MS);
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 15_000;
  })();
  const now = opts.now ?? opts.deps.now ?? (() => new Date());
  const UNLIMITED_RATE = 0;

  const resolveCredential = async (reference: string): Promise<CredentialRecord | null> => {
    const cached = credCache.get(reference);
    if (cached !== undefined && cached.expiresAt > now().getTime()) return cached.cred;

    const pending = pendingCredReads.get(reference);
    if (pending !== undefined) return pending;

    const read = opts.deps.credentialStore.findActive(reference).then((cred) => {
      if (cred === null) {
        credCache.delete(reference);
      } else {
        credCache.set(reference, {
          cred,
          expiresAt: now().getTime() + CRED_CACHE_TTL_MS,
        });
      }
      return cred;
    });
    pendingCredReads.set(reference, read);
    try {
      return await read;
    } finally {
      if (pendingCredReads.get(reference) === read) pendingCredReads.delete(reference);
    }
  };

  // ── Mint (agent) ──────────────────────────────────────────────
  fastify.post("/v1/egress/grants", { preHandler: opts.requireAgent }, async (req, reply) => {
    if (opts.egressDisabled) {
      reply.code(503).send({ error: "egress_disabled" });
      return;
    }
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    const parsed = mintBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const owned = await opts.deps.credentialStore.listByAccount(auth.account_id);
    let selected: CredentialRecord | undefined;
    if (parsed.data.reference !== undefined) {
      selected = owned.find((c) => c.reference === parsed.data.reference);
    } else {
      const matches = owned.filter(
        (c) =>
          typeof c.metadata.service === "string" &&
          c.metadata.service.toLowerCase() === parsed.data.service!.toLowerCase(),
      );
      if (matches.length > 1) {
        reply
          .code(409)
          .send({ error: "ambiguous_service", candidates: matches.map((c) => c.reference) });
        return;
      }
      selected = matches[0];
    }
    if (selected === undefined) {
      reply.code(404).send({ error: "credential_not_found" });
      return;
    }
    if (selected.allowed_hosts.length === 0) {
      reply.code(409).send({
        error: "credential_unavailable",
        reason: "empty_allowed_hosts",
        reference: selected.reference,
        hint: "Re-store the credential with observed_hosts or edit allowed_hosts in the vault before minting an egress grant.",
      });
      return;
    }
    const mintedAt = now();
    const { grant, token } = mintGrant({
      account_id: auth.account_id,
      credential_ref: selected.reference,
      ...(parsed.data.label !== undefined ? { label: parsed.data.label } : {}),
      rate_limit_per_hour: parsed.data.rate_limit_per_hour ?? UNLIMITED_RATE,
      spend_cap_usd: parsed.data.spend_cap_usd ?? null,
      expires_at: expiryFromTtl(mintedAt.getTime(), parsed.data.expires_in_seconds ?? null),
      now: mintedAt.toISOString(),
    });
    const auditEvent = {
      account_id: auth.account_id,
      type: VAULT_AUDIT_TYPES.grantMinted,
      payload: {
        reference: selected.reference,
        requester: "agent",
        grant_id: grant.id,
        label: selected.label,
        ...(typeof selected.metadata.service === "string"
          ? { service: selected.metadata.service }
          : {}),
      },
    } as const;
    if (opts.egressGrantStore.createWithAudit !== undefined) {
      await opts.egressGrantStore.createWithAudit(grant, auditEvent);
      notifyVaultAuditAfterCommit(opts.deps.vaultAuditStore, auditEvent);
    } else {
      await opts.egressGrantStore.create(grant);
      await recordVaultAuditAfterPersist(opts.deps.vaultAuditStore, auditEvent, req.log);
    }
    // Fly terminates TLS at the edge and forwards HTTP internally, so
    // req.protocol reads "http". Advertising that as base_url makes a backend
    // follow the http→https redirect, and the Authorization header is dropped on
    // the protocol hop → a spurious 401 on the FIRST call to the grant. Honor the
    // edge's x-forwarded-proto (the real public scheme); fall back to req.protocol
    // for local dev where it isn't set.
    const fwdProto = req.headers["x-forwarded-proto"];
    const proto =
      typeof fwdProto === "string" && fwdProto.length > 0
        ? fwdProto.split(",")[0]!.trim()
        : req.protocol;
    const base = `${proto}://${req.headers.host ?? "egress.trustysquire.ai"}/v1/egress/${grant.id}`;
    reply.code(201).send({
      ...grantSettings(grant),
      status: "active",
      base_url: base,
      token, // returned ONCE — only the hash is stored
      hint: "Backend-only token. Point the SDK's base URL at base_url; it injects the real key server-side.",
    });
  });

  // ── List (agent) ──────────────────────────────────────────────
  fastify.get("/v1/egress/grants", { preHandler: opts.requireAgent }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const grants = await opts.egressGrantStore.listByAccount(auth.account_id);
    const listedAt = now().getTime();
    const summaries = grants.map((grant) => summarizeGrant(grant, listedAt));
    reply.send({
      grants:
        parsed.data.active_only === "true"
          ? summaries.filter((grant) => grant.status === "active")
          : summaries,
    });
  });

  // ── Edit (agent) ──────────────────────────────────────────────
  fastify.patch<{ Params: { id: string } }>(
    "/v1/egress/grants/:id",
    { preHandler: opts.requireAgent },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "agent") return;
      const parsed = patchBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const { label, rate_limit_per_hour, spend_cap_usd, expires_in_seconds } = parsed.data;
      const editedAt = now().getTime();
      try {
        const result = await opts.egressGrantStore.update(
          req.params.id,
          auth.account_id,
          {
            ...(label !== undefined ? { label } : {}),
            ...(rate_limit_per_hour !== undefined
              ? { rate_limit_per_hour: rate_limit_per_hour ?? UNLIMITED_RATE }
              : {}),
            ...(spend_cap_usd !== undefined ? { spend_cap_usd } : {}),
            ...(expires_in_seconds !== undefined
              ? { expires_at: expiryFromTtl(editedAt, expires_in_seconds) }
              : {}),
          },
          editedAt,
        );
        if (result.status !== "active") {
          reply.code(result.status === "not_found" ? 404 : 409).send({
            error: `grant_${result.status}`,
          });
          return;
        }
        reply.send(summarizeGrant(result.grant, editedAt));
      } catch (err) {
        if (
          err instanceof EgressGrantStoreUnavailableError ||
          isRetryablePrismaConnectionError(err)
        ) {
          sendEgressStoreUnavailable(reply);
          return;
        }
        throw err;
      }
    },
  );

  // ── Revoke (agent) ────────────────────────────────────────────
  fastify.delete<{ Params: { id: string } }>(
    "/v1/egress/grants/:id",
    { preHandler: opts.requireAgent },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "agent") return;
      const existing = await opts.egressGrantStore.getById(req.params.id);
      if (existing === null || existing.account_id !== auth.account_id) {
        reply.code(404).send({ error: "grant_not_found" });
        return;
      }
      const credential = await opts.deps.credentialStore
        .findActive(existing.credential_ref)
        .catch(() => null);
      const auditEvent = {
        account_id: auth.account_id,
        type: VAULT_AUDIT_TYPES.grantRevoked,
        payload: {
          reference: existing.credential_ref,
          requester: "agent",
          grant_id: req.params.id,
          ...(credential !== null ? { label: credential.label } : {}),
          ...(typeof credential?.metadata.service === "string"
            ? { service: credential.metadata.service }
            : {}),
        },
      } as const;
      const revokedAt = now().toISOString();
      const usesAtomicAudit = opts.egressGrantStore.revokeWithAudit !== undefined;
      const changed = usesAtomicAudit
        ? await opts.egressGrantStore.revokeWithAudit!(
            req.params.id,
            auth.account_id,
            revokedAt,
            auditEvent,
          )
        : await opts.egressGrantStore.revoke(req.params.id, auth.account_id, revokedAt);
      if (changed) {
        if (usesAtomicAudit) {
          notifyVaultAuditAfterCommit(opts.deps.vaultAuditStore, auditEvent);
        } else {
          await recordVaultAuditAfterPersist(opts.deps.vaultAuditStore, auditEvent, req.log);
        }
      }
      reply.send({ revoked: true, grant_id: req.params.id });
    },
  );

  // ── Transparent egress proxy (grant token) ────────────────────
  await fastify.register(async (proxy) => {
    // The global JSON parser retains rawBody and parses JSON for webhooks and
    // regular API routes. Only transparent egress treats every body as opaque
    // bytes, including multipart boundaries and binary audio uploads.
    proxy.removeContentTypeParser(["application/json", "text/plain"]);
    proxy.addContentTypeParser(["application/json", "text/plain", "*"], (_req, stream, done) => {
      done(null, stream);
    });
    proxy.all<{ Params: { grant: string; "*": string } }>(
      "/v1/egress/:grant/*",
      { bodyLimit: EGRESS_PROXY_BODY_LIMIT_BYTES },
      async (req, reply) => {
        // Stream parsers bypass Fastify's buffered bodyLimit check. Reject a
        // declared oversize body now; the byte meter catches chunked uploads.
        if (Number(req.headers["content-length"]) > EGRESS_PROXY_BODY_LIMIT_BYTES) {
          reply.code(413).send({ error: "request_too_large" });
          return;
        }
        // EGRESS_DISABLED kills the proxy for EXISTING grants too — the panic
        // switch must stop live workloads, not just new mints.
        if (opts.egressDisabled) {
          reply.code(503).send({ error: "egress_disabled" });
          return;
        }
        const authz = req.headers.authorization ?? "";
        const token = /^Bearer\s+(.+)$/i.exec(authz)?.[1]?.trim() ?? "";
        let grant;
        try {
          grant = await opts.egressGrantStore.getById(req.params.grant, { fresh: true });
        } catch (err) {
          if (
            err instanceof EgressGrantStoreUnavailableError ||
            isRetryablePrismaConnectionError(err)
          ) {
            sendEgressStoreUnavailable(reply);
            return;
          }
          throw err;
        }
        if (grant === null || !verifyEgressToken(token, grant.token_hash)) {
          reply.code(401).send({ error: "invalid_egress_token" });
          return;
        }
        const requestNow = now().getTime();
        const status = grantStatus(grant, requestNow);
        if (status !== "active") {
          reply.code(403).send({ error: `grant_${status}` });
          return;
        }
        const rate = limiter.check(grant.id, grant.rate_limit_per_hour, requestNow);
        if (!rate.allowed) {
          const retryAfterSeconds = Math.max(1, Math.ceil((rate.resetAt - requestNow) / 1000));
          reply.header("Retry-After", String(retryAfterSeconds));
          reply.code(429).send({
            error: "rate_limited",
            scope: "grant",
            limit_per_hour: grant.rate_limit_per_hour,
            window_seconds: 3600,
            retry_after_seconds: retryAfterSeconds,
            reset_at: new Date(rate.resetAt).toISOString(),
          });
          return;
        }

        // Resolve the credential (account-scoped to the grant) for its upstream
        // host + auth_shape. The secret itself is injected by vault.proxy. Served
        // from the short-TTL cache when warm so a streaming burst doesn't hammer
        // the connection pool (#227/#231).
        let cred: CredentialRecord | null;
        try {
          cred = await resolveCredential(grant.credential_ref);
        } catch (err) {
          if (isRetryablePrismaConnectionError(err)) {
            sendEgressStoreUnavailable(reply);
            return;
          }
          throw err;
        }
        if (cred !== null && cred.account_id !== grant.account_id) {
          cred = null;
        }
        if (cred === null) {
          reply.code(404).send({ error: "credential_unavailable" });
          return;
        }
        const path = req.params["*"] ?? "";

        // App's inbound headers (minus hop-by-hop) → auth injected per shape with a
        // ${SECRET} placeholder the executor substitutes. URL carries no query
        // (host check runs clean); query goes via http.query (incl. ${SECRET} for
        // query-auth providers).
        const inboundHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          const key = k.toLowerCase();
          if (["host", "content-length", "connection", "authorization"].includes(key)) continue;
          if (typeof v === "string") inboundHeaders[key] = v;
        }
        const inboundQuery: Record<string, string> = {};
        const qIdx = req.url.indexOf("?");
        if (qIdx >= 0)
          for (const [k, v] of new URLSearchParams(req.url.slice(qIdx + 1))) inboundQuery[k] = v;

        const requestBodyStream = req.body as Readable | undefined;

        // If the app already placed a ${SECRET} marker in a header/query value it is
        // telling us exactly where the key goes — honor that and do NOT also stamp
        // the stored auth_shape on top. A bearer-default shape would otherwise
        // collide with, e.g., an `xi-api-key: ${SECRET}` placement, and the
        // upstream rejects the extra Authorization header. The inbound
        // `authorization` (the grant token) is already stripped above, so nothing
        // leaks; the executor substitutes ${SECRET} wherever the app put it.
        // auth_shape stays the fallback for dumb SDKs that can't place a marker.
        //
        // The BODY is deliberately excluded from this check (and from
        // substitution entirely — see bodyVerbatim below). Unlike a header/query
        // value the app sets to signal intent, the body is opaque application
        // payload the app didn't author to talk to Squire — e.g. an LLM chat
        // completion whose conversation can legitimately contain the literal
        // text "${SECRET}" or "${SECRET.<field>}" (this repo's own docs, tool
        // descriptions, and this very file quote that syntax). Treating that as
        // a placement signal either skipped auth injection entirely (401s
        // upstream) or spliced the real credential into the third-party
        // provider's prompt body (a leak) — the bug this fix closes.
        const clientPlacedSecret =
          Object.values(inboundHeaders).some((v) => v.includes("${SECRET}")) ||
          Object.values(inboundQuery).some((v) => v.includes("${SECRET}"));
        try {
          // Stream is captured outside the vault response so the vault type
          // (string body) stays unchanged; executeStream returns as soon as
          // upstream headers arrive.
          let bodyStream: StreamedProxyResult["body"] | undefined;
          const response = await opts.deps.vault.proxyResolvedCredential(
            cred,
            grant.account_id,
            (current) => {
              const host = current.allowed_hosts[0];
              if (host === undefined) throw new CredentialNotFoundError(current.reference);
              const shape = parseAuthShape(
                typeof current.metadata.auth_shape === "string"
                  ? current.metadata.auth_shape
                  : undefined,
              );
              const injected = clientPlacedSecret
                ? { headers: inboundHeaders, query: inboundQuery }
                : applyAuthShape(shape, "${SECRET}", inboundHeaders, inboundQuery);
              return {
                method: req.method,
                url: `https://${host}/${path}`,
                headers: injected.headers,
                ...(Object.keys(injected.query).length > 0 ? { query: injected.query } : {}),
              };
            },
            // The vault checks host and injects credentials using only the
            // template's URL, headers and query. The opaque body stays in this
            // closure and bypasses both vault templates and secret substitution.
            async (input) => {
              const streamed = await executor.executeStream({
                ...input,
                bodyVerbatim: true,
                ...(requestBodyStream !== undefined
                  ? {
                      bodyStream: requestBodyStream,
                      maxRequestBytes: EGRESS_PROXY_BODY_LIMIT_BYTES,
                    }
                  : {}),
              });
              bodyStream = streamed.body;
              return {
                status: streamed.status,
                headers: streamed.headers,
                body: "",
                truncated: streamed.truncated,
                // The audit row lands now with an empty body; this settles when
                // the last byte leaves, and the vault amends the row.
                bodyComplete: streamed.bodyComplete,
              };
            },
            {
              purpose: "egress_proxy",
              grant_id: grant.id,
              attribution: unattributedVaultAuditAttribution("egress_proxy"),
            },
          );
          for (const [key, value] of Object.entries(response.headers)) {
            reply.header(key, value);
          }
          return reply.code(response.status).send(bodyStream);
        } catch (err) {
          if (isRetryablePrismaConnectionError(err)) {
            sendEgressStoreUnavailable(reply);
            return;
          }
          if (err instanceof AllowlistViolationError) {
            reply.code(403).send({ error: "host_not_allowed", host: err.host });
            return;
          }
          if (err instanceof CredentialNotFoundError) {
            reply.code(404).send({ error: "credential_not_found" });
            return;
          }
          if (err instanceof ProxyError) {
            reply.code(proxyErrorStatus(err.code)).send({ error: err.code });
            return;
          }
          throw err;
        }
      },
    );
  });
};
