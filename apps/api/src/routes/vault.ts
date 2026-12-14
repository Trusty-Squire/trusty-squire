// Vault API — credential CRUD (write-only sink, multi-field).
//
//   GET    /v1/vault/credentials                → web+agent: metadata
//   POST   /v1/vault/credentials                → agent: create-only store
//   POST   /v1/vault/credentials/manual         → web: create-only store
//   POST   /v1/vault/credentials/:id/reveal     → retired (410 Gone; use /v1/vault/fetch-approvals)
//   PATCH  /v1/vault/credentials/:id            → web: replace fields
//   DELETE /v1/vault/credentials/:id            → web: soft delete
//   POST   /v1/vault/credentials/:id/fields     → web: add a field
//
// store is create-only per (account, service, label) — storing into an
// already-occupied slot returns 409 credential_already_exists so callers must
// choose a distinct label instead of silently overwriting. Explicit web
// rotation uses PATCH /v1/vault/credentials/:id. Credential metadata edits
// enter through the signed credential-mutation approval route. No route here
// returns a raw value: cookie-only `reveal` is retired (410 Gone). Every raw
// reveal (agent or web console) goes through routes/credential-fetch.ts and
// requires a passkey-signed Vouchflow approval per fetch.

import { Buffer } from "node:buffer";
import { z } from "zod";
import { ulid } from "ulid";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import {
  aadForDek,
  aadForValue,
  CredentialAlreadyExistsError,
  CredentialConcurrentModificationError,
  CredentialNotFoundError,
  CredentialSlotConflictError,
  encryptAesGcm,
  FieldExistsError,
  generateKey,
  RestoreConflictError,
  TOTP_FIELD_NAMES,
  deriveAllowedHosts,
  hasTotpField,
  isTotpFieldName,
  normalizeCredentialHosts,
  validateTotpSecret,
  VAULT_AUDIT_TYPES,
  type KMSClient,
  type VaultAuditEventInput,
  type VaultAuditType,
} from "@trusty-squire/vault";
import {
  isUsernamePasswordCredential,
  loginHostMatches,
  metadataStringArray,
  normaliseHost,
} from "./vault-access.js";
import type { ApiDeps } from "../services/deps.js";
import { resolveCredentialForAccount } from "../services/credential-resolution.js";
import { sendResolutionFailure } from "../services/approval-ceremony.js";
import type { EmailForwarder } from "../services/email-forwarder.js";
import { buildEmailForwarder } from "../services/webhook-forwarder.js";
import { clearSessionCookie } from "../auth/middleware.js";
import { withInMemoryCredentialLock } from "../services/in-memory-credential-lock.js";
import {
  applyCredentialMetadataChanges,
  credentialLabelSchema,
  editableMetadata,
  type CredentialMutationMetadata,
} from "../services/credential-metadata.js";
import type { CredentialEditTokenPayload } from "../services/credential-edit-token.js";
import { PrismaCredentialStore } from "../services/prisma-credential-store.js";
import { notifyVaultAuditAfterCommit } from "../services/vault-notify.js";

const AUDIT_TYPE_VALUES = Object.values(VAULT_AUDIT_TYPES) as [VaultAuditType, ...VaultAuditType[]];

// GET /v1/vault/audit query: keyset pagination + optional filters.
const auditQuery = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
  before: z.string().datetime().optional(),
  type: z.enum(AUDIT_TYPE_VALUES).optional(),
  reference: z.string().min(1).max(256).optional(),
});

// Brand domain for the vault UI's favicon, independent of the proxy
// allowlist. Existing credentials predate the allowed_hosts column (it
// backfilled to []), so we fall back to the canonical service→host map.
// Reduce to the registrable domain (last two labels) so the favicon
// resolves to the brand site — api.anthropic.com → anthropic.com,
// app.posthog.com → posthog.com — rather than an API/app subdomain that
// often serves no icon. (Doesn't handle multi-part TLDs like .co.uk, but
// none of the known services use one.)
function faviconDomain(service: string | null, allowedHosts: string[]): string | null {
  const host = allowedHosts[0] ?? (service !== null ? deriveAllowedHosts(service)[0] : undefined);
  if (host === undefined) return null;
  const parts = host.split(".");
  return parts.length <= 2 ? host : parts.slice(-2).join(".");
}

// A credential is either a single `value` or a named-field map. The bot
// + "paste a key" path send `value`; AWS-style creds send `fields`.
const storeBody = z
  .object({
    service: z.string().min(1).max(120),
    write_id: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9:_-]+$/)
      .optional(),
    label: credentialLabelSchema.optional(),
    value: z.string().min(1).max(8192).optional(),
    fields: z.record(z.string().min(1).max(8192)).optional(),
    env_var_suggestion: z.string().min(1).max(120).optional(),
    type: z.string().min(1).max(60).optional(),
    auth_strategy: z.enum(["api_key", "username_password"]).optional(),
    signin_url: z.string().url().max(2048).optional(),
    login_hosts: z.array(z.string().min(1).max(253)).max(20).optional(),
    require_vouchflow_for_2fa: z.boolean().optional(),
    // Hosts the capture observed (signup URL host, etc.) — unioned with the
    // service-name table so a new credential never lands with an empty
    // allowlist. Bare hosts or URLs; normalised server-side. The extra slot
    // holds the capture site's domain-wide entry.
    observed_hosts: z.array(z.string().min(1).max(256)).max(11).optional(),
    // How the provider expects the secret — drives the egress-grant proxy's
    // auto-injection. "bearer" (default) | "header:<name>" | "query:<param>".
    // Lets a non-bearer provider (ElevenLabs xi-api-key, query-param keys) work
    // with no per-service code — parseAuthShape reads it off metadata.
    auth_shape: z
      .string()
      .max(120)
      .regex(
        /^(bearer|header:.+|query:.+|basic|basic:.+)$/,
        "auth_shape must be bearer | header:<name> | query:<param> | basic[:<username>] — request-signing schemes (AWS SigV4, HMAC/webhook signatures) are not supported by egress grants",
      )
      .optional(),
  })
  .refine(
    (b) => b.value !== undefined || (b.fields !== undefined && Object.keys(b.fields).length > 0),
    {
      message: "one of value or fields is required",
    },
  );

const patchBody = z
  .object({
    value: z.string().min(1).max(8192).optional(),
    fields: z.record(z.string().min(1).max(8192)).optional(),
    label: credentialLabelSchema.optional(),
    allowed_hosts: z.array(z.string().min(1).max(256)).max(50).optional(),
    login_hosts: z.array(z.string().min(1).max(253)).max(20).optional(),
    require_vouchflow_for_2fa: z.boolean().optional(),
    edit_token: z.string().min(1).max(4096).optional(),
  })
  .strict()
  .refine((b) => b.fields === undefined || Object.keys(b.fields).length > 0, {
    message: "fields must include at least one entry",
  })
  .refine(
    (b) =>
      b.value !== undefined ||
      (b.fields !== undefined && Object.keys(b.fields).length > 0) ||
      b.label !== undefined ||
      b.allowed_hosts !== undefined ||
      b.login_hosts !== undefined ||
      b.require_vouchflow_for_2fa !== undefined,
    {
      message:
        "at least one of value, fields, label, allowed_hosts, login_hosts, or require_vouchflow_for_2fa is required",
    },
  );

// Add ONE field to an existing entry. Additive only — a name collision
// is rejected (changing a value is the rotate/PATCH path).
const addFieldBody = z.object({
  name: z.string().min(1).max(120),
  value: z.string().min(1).max(8192),
});

const putTotpBody = z
  .object({
    totp_secret: z.string().min(1).max(2048),
    require_vouchflow_for_2fa: z.boolean().optional(),
  })
  .strict();

const enrollTotpBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(60).optional(),
    totp_secret: z.string().min(1).max(2048),
    current_host: z.string().min(1).max(2048).optional(),
  })
  .strict();

// Destructive-action guard — an explicit confirm so a stray request can't
// delete an account.
const confirmDeleteBody = z.object({ confirm: z.literal(true) });

const DAY_MS = 24 * 60 * 60 * 1000;
// A credential is "stale" — due for rotation — once this many days have
// passed since it was last changed (rotated_at, or created_at if never
// rotated). Surfaced in the list so the web can nudge a rotation; not
// enforced. Env-overridable.
const ROTATION_STALE_DAYS = Number.parseInt(process.env.VAULT_ROTATION_STALE_DAYS ?? "90", 10);

// Rotation-age signal for a credential, for the web's "rotate me" nudge.
function rotationAge(
  rotatedAt: Date | null,
  createdAt: Date,
  now: Date,
): { last_changed_at: string; age_days: number; stale: boolean } {
  const lastChanged = rotatedAt ?? createdAt;
  const ageDays = Math.floor((now.getTime() - lastChanged.getTime()) / DAY_MS);
  return {
    last_changed_at: lastChanged.toISOString(),
    age_days: ageDays,
    stale: ageDays >= ROTATION_STALE_DAYS,
  };
}

function fieldsFrom(b: {
  value?: string | undefined;
  fields?: Record<string, string> | undefined;
}): Record<string, string> {
  if (b.fields !== undefined && Object.keys(b.fields).length > 0) return b.fields;
  return { value: b.value! };
}

function hasOwnProtoKey(rawBody: unknown): boolean {
  if (rawBody === null || typeof rawBody !== "object" || Array.isArray(rawBody)) return false;
  const rawFields = (rawBody as Record<string, unknown>).fields;
  if (rawFields === null || typeof rawFields !== "object" || Array.isArray(rawFields)) return false;
  return Object.prototype.hasOwnProperty.call(rawFields, "__proto__");
}

function normalizeEditFields(
  b: {
    value?: string | undefined;
    fields?: Record<string, string> | undefined;
  },
  existingFieldNames: ReadonlySet<string>,
): { ok: true; fields: Record<string, string>; fieldNames: string[] } | { ok: false; error: string } {
  if (b.fields === undefined) {
    const out = Object.create(null) as Record<string, string>;
    out.value = b.value!;
    return { ok: true, fields: out, fieldNames: ["value"] };
  }
  // Null-prototype map prevents prototype-property collisions while checking
  // keys; reject "__proto__" explicitly so it is never silently dropped on
  // decrypt (coerceFieldMap) or Zod parsing. Untouched pre-existing field
  // names are preserved verbatim (including surrounding whitespace or >120
  // chars); newly added or renamed fields are trimmed and length-bounded.
  const normalized = Object.create(null) as Record<string, string>;
  const fieldNames: string[] = [];
  for (const [rawName, val] of Object.entries(b.fields)) {
    const preservedExisting = existingFieldNames.has(rawName);
    const name = preservedExisting ? rawName : rawName.trim();
    if (name === "__proto__") {
      return { ok: false, error: "invalid_field_name" };
    }
    if (!preservedExisting && (name.length === 0 || name.length > 120)) {
      return { ok: false, error: "invalid_field_name" };
    }
    if (Object.prototype.hasOwnProperty.call(normalized, name)) {
      return { ok: false, error: "duplicate_field_name" };
    }
    if (isTotpFieldName(name)) {
      const validated = validateTotpSecret(val);
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }
      normalized[name] = validated.normalized;
    } else {
      normalized[name] = val;
    }
    fieldNames.push(name);
  }
  if (fieldNames.length === 0) {
    return { ok: false, error: "fields_required" };
  }
  return { ok: true, fields: normalized, fieldNames };
}

async function encryptCredentialFields(
  kms: KMSClient,
  reference: string,
  accountId: string,
  fields: Record<string, string>,
): Promise<{ ciphertext: Buffer; encrypted_dek: Buffer; account_kek_blob: Buffer }> {
  const aadValue = aadForValue(reference, accountId);
  const aadDek = aadForDek(reference, accountId);
  const kek = generateKey();
  const dek = generateKey();
  const plaintext = Buffer.from(JSON.stringify(fields), "utf8");
  try {
    const ciphertext = encryptAesGcm(dek, plaintext, aadValue);
    const encryptedDek = encryptAesGcm(kek, dek, aadDek);
    const accountKekBlob = await kms.encrypt(kek);
    return { ciphertext, encrypted_dek: encryptedDek, account_kek_blob: accountKekBlob };
  } finally {
    kek.fill(0);
    dek.fill(0);
    plaintext.fill(0);
  }
}

function sameMetadata(
  left: CredentialMutationMetadata,
  right: CredentialMutationMetadata,
): boolean {
  return (
    left.label === right.label &&
    left.auth_strategy === right.auth_strategy &&
    left.require_vouchflow_for_2fa === right.require_vouchflow_for_2fa &&
    left.allowed_hosts.length === right.allowed_hosts.length &&
    left.allowed_hosts.every((value, index) => value === right.allowed_hosts[index]) &&
    left.login_hosts.length === right.login_hosts.length &&
    left.login_hosts.every((value, index) => value === right.login_hosts[index])
  );
}

function metadataAfterEdit(
  current: Record<string, unknown>,
  after: CredentialMutationMetadata,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  delete next.auth_strategy;
  delete next.login_hosts;
  delete next.require_vouchflow_for_2fa;
  next.login_hosts = after.login_hosts;
  if (after.auth_strategy !== null) {
    next.auth_strategy = after.auth_strategy;
  }
  if (after.require_vouchflow_for_2fa !== undefined) {
    next.require_vouchflow_for_2fa = after.require_vouchflow_for_2fa;
  }
  return next;
}

function normaliseLoginHosts(rawHosts: string[] | undefined): string[] | undefined | null {
  if (rawHosts === undefined) return undefined;
  return normalizeCredentialHosts(rawHosts, "login");
}

class StaleAuthSessionError extends Error {
  constructor() {
    super("unauthorized");
  }
}

async function isAuthStillActive(
  deps: ApiDeps,
  auth: NonNullable<FastifyRequest["auth"]>,
): Promise<boolean> {
  const now = deps.now?.() ?? new Date();
  const account = await deps.accountStore.findAccountById(auth.account_id);
  if (account === null) return false;
  if (auth.kind === "web") {
    const active = await deps.sessionStore.findActive(auth.jwt_id, now);
    return active !== null && active.account_id === auth.account_id;
  }
  const sessions = await deps.agentSessionStore.listByAccount(auth.account_id);
  return sessions.some(
    (s) => s.id === auth.agent_session_id && s.revoked_at === null && s.expires_at > now,
  );
}

async function withLockedActiveAuth<T>(
  deps: ApiDeps,
  auth: NonNullable<FastifyRequest["auth"]>,
  fn: () => Promise<T>,
): Promise<T> {
  return await withInMemoryCredentialLock(deps.credentialStore, auth.account_id, async () => {
    if (!(await isAuthStillActive(deps, auth))) {
      throw new StaleAuthSessionError();
    }
    return await fn();
  });
}

export const registerVaultRoute: FastifyPluginAsync<{
  deps: ApiDeps;
  requireWeb: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAny: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  emailForwarder?: EmailForwarder;
}> = async (fastify, opts) => {
  // Defaults to an env-configured forwarder (no-op when RESEND_API_KEY is
  // unset); tests inject a stub. Powers the "new key added" notification.
  const forwarder = buildEmailForwarder(opts.emailForwarder);
  // ── list (web + agent): metadata only, no secret values ──────
  fastify.get("/v1/vault/credentials", { preHandler: opts.requireAny }, async (req, reply) => {
    const auth = req.auth!;
    const now = opts.deps.now?.() ?? new Date();
    const creds = await opts.deps.credentialStore.listByAccount(auth.account_id);
    return reply.code(200).send({
      credentials: creds.map((c) => {
        const service = typeof c.metadata.service === "string" ? c.metadata.service : null;
        return {
          id: c.id,
          reference: c.reference,
          service,
          label: c.label,
          field_names: c.field_names,
          key_name: c.env_var_suggestion,
          type: c.type,
          allowed_hosts: c.allowed_hosts,
          auth_strategy:
            typeof c.metadata.auth_strategy === "string" ? c.metadata.auth_strategy : null,
          signin_url: typeof c.metadata.signin_url === "string" ? c.metadata.signin_url : null,
          login_hosts: Array.isArray(c.metadata.login_hosts)
            ? c.metadata.login_hosts.filter((h): h is string => typeof h === "string")
            : [],
          has_totp: hasTotpField(c.field_names),
          require_vouchflow_for_2fa: false,
          favicon_domain: faviconDomain(service, c.allowed_hosts),
          created_at: c.created_at.toISOString(),
          rotated_at: c.rotated_at?.toISOString() ?? null,
          last_retrieved_at: c.last_retrieved_at?.toISOString() ?? null,
          retrieval_count: c.retrieval_count,
          // Rotation-age nudge: age since last change + a stale flag.
          ...rotationAge(c.rotated_at, c.created_at, now),
        };
      }),
    });
  });

  // ── audit timeline: who-touched-my-vault ──────────────────────
  // The full account trail, newest first and keyset-paginated. The filter
  // enum derives from VAULT_AUDIT_TYPES so credential, card, payment, and
  // grant lifecycle additions are queryable without updating a second list.
  // Payloads contain references, requesters, outcomes, proxy forensics, and
  // display-only lifecycle metadata — never a key value, PAN, or CVV.
  // Both web users and the account's agent may read it: each is already
  // account-bound, and the trail exposes less than the operations they can
  // perform.
  fastify.get("/v1/vault/audit", { preHandler: opts.requireAny }, async (req, reply) => {
    const auth = req.auth!;
    const parsed = auditQuery.safeParse(req.query);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const q = parsed.data;
    const events = await opts.deps.vault.listAudit(auth.account_id, {
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.before !== undefined ? { before: new Date(q.before) } : {}),
      ...(q.type !== undefined ? { type: q.type } : {}),
      ...(q.reference !== undefined ? { reference: q.reference } : {}),
    });
    const last = events.at(-1);
    // The trail changes on every vault use; never let a browser or proxy
    // serve a stale copy.
    reply.header("cache-control", "no-store, private");
    return reply.code(200).send({
      events: events.map((e) => ({
        id: e.id,
        type: e.type,
        emitted_at: e.emitted_at.toISOString(),
        // Whole payload is non-secret by construction: references,
        // requesters, outcomes, proxy forensics, and lifecycle display
        // metadata — never a key value, PAN, or CVV.
        ...e.payload,
      })),
      // Keyset cursor for the next page; null when this page wasn't full.
      next_before:
        events.length === (q.limit ?? 50) && last !== undefined
          ? last.emitted_at.toISOString()
          : null,
    });
  });

  fastify.get("/v1/vault/audit/daily", { preHandler: opts.requireAny }, async (req, reply) => {
    const parsed = auditQuery
      .omit({ type: true })
      .extend({ limit: z.coerce.number().int().min(1).max(2000).optional() })
      .safeParse(req.query);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const q = parsed.data;
    const totals = await opts.deps.vault.listProxyDailyTotals(req.auth!.account_id, {
      ...(q.before !== undefined ? { before: new Date(q.before) } : {}),
      ...(q.reference !== undefined ? { reference: q.reference } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
    });
    return reply
      .code(200)
      .header("cache-control", "no-store, private")
      .send({
        totals,
        next_before: totals.length === (q.limit ?? 200) ? (totals.at(-1)?.last_at ?? null) : null,
      });
  });

  // ── reveal (retired): live Vouchflow fetch-approval required ──
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/reveal",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      if (req.auth?.kind !== "web") return;
      return reply.code(410).send({
        error: "reveal_requires_vouchflow_approval",
        use: "/v1/vault/fetch-approvals",
      });
    },
  );

  // ── store (agent): create-only ───────────────────────────────
  fastify.post("/v1/vault/credentials", { preHandler: opts.requireAgent }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    // Bot stores happen with no human watching, so a fresh key gets the
    // legacy "key added" email. Telegram lifecycle notifications ride the
    // audit event for both paths.
    return storeCreate(opts, auth.account_id, req, reply, "squire", forwarder, true);
  });

  // ── store (web manual paste): create-only ────────────────────
  fastify.post(
    "/v1/vault/credentials/manual",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      // Manual stores skip the unattended-create email. The shared audit
      // decorator still sends the linked account's Telegram lifecycle alert.
      return storeCreate(opts, auth.account_id, req, reply, "manual", forwarder, false);
    },
  );

  // ── replace fields and/or metadata (web): unified edit / rotate ──
  fastify.patch<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      if (hasOwnProtoKey(req.body)) {
        reply.code(400).send({ error: "invalid_field_name" });
        return;
      }
      const parsed = patchBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }

      const data = parsed.data;
      const hasFieldsInput = data.value !== undefined || data.fields !== undefined;
      const hasMetadataInput =
        data.label !== undefined ||
        data.allowed_hosts !== undefined ||
        data.login_hosts !== undefined ||
        data.require_vouchflow_for_2fa !== undefined;

      // Backward-compatible legacy field-only PATCH (no metadata, no edit_token):
      // preserve exact pre-existing field names without trimming or 120-char rejection.
      if (!hasMetadataInput && data.edit_token === undefined) {
        try {
          const result = await withLockedActiveAuth(opts.deps, auth, () =>
            opts.deps.vault.replaceFields(target.reference, auth.account_id, fieldsFrom(data)),
          );
          return reply.code(200).send(result);
        } catch (err) {
          if (err instanceof StaleAuthSessionError) {
            reply.code(401).send({ error: "unauthorized" });
            return;
          }
          if (err instanceof CredentialNotFoundError) {
            reply.code(404).send({ error: "credential_not_found" });
            return;
          }
          throw err;
        }
      }

      // Any metadata modification on PATCH must be backed by a valid, unconsumed
      // KMS-sealed edit_token minted from a live Vouchflow fetch approval for
      // this exact (account, credential).
      if (hasMetadataInput && data.edit_token === undefined) {
        reply.code(403).send({ error: "edit_token_required" });
        return;
      }

      const verified = await opts.deps.credentialEditTokens.verify(data.edit_token!, {
        accountId: auth.account_id,
        credentialId: target.id,
        reference: target.reference,
      });
      if (!verified.ok) {
        reply.code(verified.error === "edit_token_consumed" ? 409 : 401).send({
          error: verified.error,
        });
        return;
      }
      const editTokenPayload: CredentialEditTokenPayload = verified.payload;

      // Validate fields BEFORE writing anything so validation errors never
      // partially mutate the credential or consume the edit_token.
      let normalizedFields: Record<string, string> | null = null;
      let normalizedFieldNames: string[] | null = null;
      if (hasFieldsInput) {
        const checked = normalizeEditFields(data, new Set(target.field_names));
        if (!checked.ok) {
          reply.code(400).send({ error: checked.error });
          return;
        }
        normalizedFields = checked.fields;
        normalizedFieldNames = checked.fieldNames;
      }

      // Validate metadata (host normalization + label uniqueness) BEFORE writing.
      const beforeMeta = editableMetadata(target);
      let nextMeta: CredentialMutationMetadata = beforeMeta;
      let metadataChanged = false;
      if (hasMetadataInput) {
        if (data.allowed_hosts !== undefined) {
          for (const rawHost of data.allowed_hosts) {
            const normalizedOne = normalizeCredentialHosts([rawHost], "allowed");
            if (normalizedOne === null || normalizedOne.length === 0) {
              reply.code(400).send({ error: "invalid_allowed_host" });
              return;
            }
          }
        }
        const applied = applyCredentialMetadataChanges(beforeMeta, {
          ...(data.label !== undefined ? { label: data.label } : {}),
          ...(data.allowed_hosts !== undefined
            ? { allowed_hosts: { mode: "replace", hosts: data.allowed_hosts } }
            : {}),
          ...(data.login_hosts !== undefined
            ? { login_hosts: { mode: "replace", hosts: data.login_hosts } }
            : {}),
          ...(data.require_vouchflow_for_2fa !== undefined
            ? { require_vouchflow_for_2fa: data.require_vouchflow_for_2fa }
            : {}),
        });
        if ("error" in applied) {
          reply.code(400).send({ error: applied.error });
          return;
        }
        nextMeta = applied;
        metadataChanged = !sameMetadata(beforeMeta, nextMeta);

        if (
          metadataChanged &&
          nextMeta.label !== target.label &&
          typeof target.metadata.service === "string"
        ) {
          const collision = await opts.deps.credentialStore.findActiveByServiceLabel(
            auth.account_id,
            target.metadata.service,
            nextMeta.label,
          );
          if (collision !== null && collision.id !== target.id) {
            reply.code(409).send({ error: "credential_name_conflict" });
            return;
          }
        }
      }

      if (!opts.deps.credentialEditTokens.beginCommit(editTokenPayload.tokenId)) {
        reply.code(409).send({ error: "edit_token_consumed" });
        return;
      }

      const now = opts.deps.now?.() ?? new Date();
      const service = typeof target.metadata.service === "string" ? target.metadata.service : null;

      // No-op commit (nothing changed): consume token and return current state.
      if (normalizedFields === null && !metadataChanged) {
        opts.deps.credentialEditTokens.commitSuccess(editTokenPayload.tokenId, editTokenPayload.exp);
        return reply.code(200).send({
          id: target.id,
          reference: target.reference,
          label: nextMeta.label,
          allowed_hosts: nextMeta.allowed_hosts,
          login_hosts: nextMeta.login_hosts,
          field_names: target.field_names,
          has_totp: hasTotpField(target.field_names),
        });
      }

      // Encrypt the replacement secret envelope BEFORE touching storage so KMS
      // errors abort cleanly without mutating the credential.
      let secretUpdate:
        | {
            ciphertext: Buffer;
            encrypted_dek: Buffer;
            account_kek_blob: Buffer;
            field_names: string[];
            rotatedAt: Date;
          }
        | undefined;
      try {
        if (normalizedFields !== null && normalizedFieldNames !== null) {
          const envelope = await encryptCredentialFields(
            opts.deps.kms,
            target.reference,
            auth.account_id,
            normalizedFields,
          );
          secretUpdate = {
            ...envelope,
            field_names: normalizedFieldNames,
            rotatedAt: now,
          };
        }
      } catch (err) {
        opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
        throw err;
      }

      const nextMetadataObject = metadataChanged
        ? metadataAfterEdit(target.metadata, nextMeta)
        : undefined;
      const auditEvent: VaultAuditEventInput = {
        account_id: auth.account_id,
        type:
          secretUpdate !== undefined
            ? VAULT_AUDIT_TYPES.rotated
            : VAULT_AUDIT_TYPES.metadataEdited,
        payload: {
          reference: target.reference,
          requester: "user",
          purpose: "credential_edit",
          attribution: {
            task_id: null,
            agent_identity: null,
            invocation_id: editTokenPayload.approvalId,
            purpose: "credential_edit",
          },
          ...(service !== null ? { service } : {}),
          label: nextMeta.label,
          approval_id: editTokenPayload.approvalId,
          ...(editTokenPayload.signingDeviceId !== null
            ? { signing_device_id: editTokenPayload.signingDeviceId }
            : {}),
        },
      };

      // Commit fields, metadata, and the attributed Activity event atomically:
      // Prisma uses one DB transaction; the in-memory path serializes the
      // precondition check, Activity write, and staged credential mutations per
      // account so failed or rejected Saves never leave partial state or orphan
      // Activity entries.
      let metadataWritten = false;
      let secretWritten = false;
      try {
        if (opts.deps.credentialStore instanceof PrismaCredentialStore) {
          const committed = await opts.deps.credentialStore.commitCredentialEdit({
            reference: target.reference,
            accountId: auth.account_id,
            expected: {
              label: target.label,
              allowed_hosts: target.allowed_hosts,
              metadata: target.metadata,
            },
            ...(metadataChanged && nextMetadataObject !== undefined
              ? {
                  metadata: {
                    label: nextMeta.label,
                    allowed_hosts: nextMeta.allowed_hosts,
                    metadata: nextMetadataObject,
                  },
                }
              : {}),
            ...(secretUpdate !== undefined ? { secret: secretUpdate } : {}),
            auditEvent,
            now,
          });
          if (committed === "conflict") {
            opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
            reply.code(409).send({ error: "credential_name_conflict" });
            return;
          }
          if (committed === "changed") {
            opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
            reply.code(409).send({ error: "credential_metadata_changed" });
            return;
          }
          notifyVaultAuditAfterCommit(opts.deps.vaultAuditStore, auditEvent);
        } else {
          const committed = await withLockedActiveAuth(opts.deps, auth, async () => {
            const current = await opts.deps.credentialStore.findActive(target.reference);
            if (current === null) {
              throw new CredentialNotFoundError(target.reference);
            }
            const metadataMatches =
              current.label === target.label &&
              current.allowed_hosts.length === target.allowed_hosts.length &&
              current.allowed_hosts.every((host, index) => host === target.allowed_hosts[index]) &&
              JSON.stringify(current.metadata) === JSON.stringify(target.metadata);
            if (!metadataMatches) return "changed" as const;

            if (
              metadataChanged &&
              nextMeta.label !== target.label &&
              typeof target.metadata.service === "string"
            ) {
              const collision = await opts.deps.credentialStore.findActiveByServiceLabel(
                auth.account_id,
                target.metadata.service,
                nextMeta.label,
              );
              if (collision !== null && collision.id !== target.id) {
                return "conflict" as const;
              }
            }

            // Record Activity only after preconditions hold under the per-account
            // lock, then apply staged metadata and secret updates before releasing
            // the lock so credential changes and Activity commit together.
            await opts.deps.vaultAuditStore.record(auditEvent);

            try {
              if (metadataChanged && nextMetadataObject !== undefined) {
                const updated = await opts.deps.credentialStore.updateMetadata(
                  target.reference,
                  {
                    label: target.label,
                    allowed_hosts: target.allowed_hosts,
                    metadata: target.metadata,
                  },
                  {
                    label: nextMeta.label,
                    allowed_hosts: nextMeta.allowed_hosts,
                    metadata: nextMetadataObject,
                  },
                );
                if (updated !== "updated") return updated;
                metadataWritten = true;
              }

              if (secretUpdate !== undefined) {
                await opts.deps.credentialStore.replaceSecret(target.reference, secretUpdate);
                secretWritten = true;
              }
              return "updated" as const;
            } catch (writeErr) {
              if (metadataWritten && nextMetadataObject !== undefined) {
                await opts.deps.credentialStore
                  .updateMetadata(
                    target.reference,
                    {
                      label: nextMeta.label,
                      allowed_hosts: nextMeta.allowed_hosts,
                      metadata: nextMetadataObject,
                    },
                    {
                      label: target.label,
                      allowed_hosts: target.allowed_hosts,
                      metadata: target.metadata,
                    },
                  )
                  .catch(() => undefined);
                metadataWritten = false;
              }
              throw writeErr;
            }
          });

          if (committed === "conflict") {
            opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
            reply.code(409).send({ error: "credential_name_conflict" });
            return;
          }
          if (committed === "changed") {
            opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
            reply.code(409).send({ error: "credential_metadata_changed" });
            return;
          }
        }

        opts.deps.credentialEditTokens.commitSuccess(editTokenPayload.tokenId, editTokenPayload.exp);

        const resultFieldNames =
          secretUpdate !== undefined ? secretUpdate.field_names : target.field_names;
        return reply.code(200).send({
          ...(secretUpdate !== undefined ? { rotated_at: secretUpdate.rotatedAt.toISOString() } : {}),
          id: target.id,
          reference: target.reference,
          label: nextMeta.label,
          allowed_hosts: nextMeta.allowed_hosts,
          login_hosts: nextMeta.login_hosts,
          field_names: resultFieldNames,
          has_totp: hasTotpField(resultFieldNames),
        });
      } catch (err) {
        if (secretWritten && secretUpdate !== undefined) {
          // Only roll back the secret envelope if this failed Save's envelope
          // is still the active version; a concurrent Save that already
          // returned 200 wrote its own fresh envelope and must not be erased.
          const current = await opts.deps.credentialStore
            .findActive(target.reference)
            .catch(() => null);
          const stillCurrent =
            current !== null &&
            current.ciphertext.equals(secretUpdate.ciphertext) &&
            current.encrypted_dek.equals(secretUpdate.encrypted_dek) &&
            current.account_kek_blob.equals(secretUpdate.account_kek_blob);
          if (stillCurrent) {
            // Restore exact original envelope (including null rotated_at when never rotated).
            await opts.deps.credentialStore
              .replaceSecret(target.reference, {
                ciphertext: target.ciphertext,
                encrypted_dek: target.encrypted_dek,
                account_kek_blob: target.account_kek_blob,
                field_names: target.field_names,
                rotatedAt: target.rotated_at as unknown as Date,
              })
              .catch(() => undefined);
          }
        }
        if (metadataWritten && nextMetadataObject !== undefined) {
          await opts.deps.credentialStore
            .updateMetadata(
              target.reference,
              {
                label: nextMeta.label,
                allowed_hosts: nextMeta.allowed_hosts,
                metadata: nextMetadataObject,
              },
              {
                label: target.label,
                allowed_hosts: target.allowed_hosts,
                metadata: target.metadata,
              },
            )
            .catch(() => undefined);
        }
        opts.deps.credentialEditTokens.abortCommit(editTokenPayload.tokenId);
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        throw err;
      }
    },
  );

  // ── delete (web only) ────────────────────────────────────────
  fastify.delete<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      try {
        await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.delete(target.reference, auth.account_id),
        );
        return reply.code(204).send();
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        throw err;
      }
    },
  );

  // ── GDPR export (web only): everything we hold ───────────────
  // The complete, machine-readable record of the account's vault: every
  // credential's non-secret metadata (active + deleted), opaque E2E card
  // blobs, and the full vault + payment audit trails. Served as a download.
  fastify.get("/v1/vault/export", { preHandler: opts.requireWeb }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "web") return;
    const data = await opts.deps.vault.exportAccount(auth.account_id);
    const e2eCredentials = await opts.deps.e2eCredentialStore.exportAll(auth.account_id);
    const paymentAuditEvents = await opts.deps.paymentAuditStore.exportAll(auth.account_id);
    return reply
      .code(200)
      .header("content-disposition", 'attachment; filename="trusty-squire-vault-export.json"')
      .send({
        exported_at: new Date().toISOString(),
        ...data,
        e2e_credentials: e2eCredentials.map((credential) => ({
          id: credential.id,
          label: credential.label,
          blob: credential.blob,
          brand: credential.brand,
          last4: credential.last4,
          created_at: credential.createdAt.toISOString(),
        })),
        payment_audit_events: paymentAuditEvents.map((event) => ({
          id: event.id,
          merchant: event.merchant,
          amount_cents: event.amountCents,
          currency: event.currency,
          last4: event.last4,
          status: event.status,
          mandate_id: event.mandateId,
          created_at: event.createdAt.toISOString(),
        })),
      });
  });

  // ── account deletion (web only): GDPR hard delete ────────────
  // Right-to-be-forgotten: irreversibly delete the whole account.
  //   1. purge every credential row + the entire vault audit trail
  //   2. delete machine tokens paired to the account
  //   3. delete the account identity — cascades OAuth identities,
  //      devices, mandate, and web/agent sessions (FK onDelete: Cascade)
  //   4. clear the session cookie so the caller is signed out
  // Leaves nothing. Requires explicit confirm.
  fastify.delete("/v1/vault/account", { preHandler: opts.requireWeb }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "web") return;
    const parsed = confirmDeleteBody.safeParse(req.body);
    if (!parsed.success || parsed.data.confirm !== true) {
      reply.code(400).send({
        error: "confirmation_required",
        message: "pass { confirm: true } to permanently delete your account",
      });
      return;
    }
    let purged;
    let machine_tokens_deleted;
    try {
      const deleted = await withLockedActiveAuth(opts.deps, auth, async () => {
        const purgedResult = await opts.deps.vault.purgeAccount(auth.account_id);
        const machineTokensDeleted = await opts.deps.machineTokenStore.deleteByAccount(
          auth.account_id,
        );
        // Revoke active web and agent sessions explicitly so the kill is
        // immediate in any store; deleting the account row then cascade-removes
        // all remaining sessions (FK onDelete: Cascade) in Postgres.
        await opts.deps.sessionStore.revoke(auth.jwt_id, "account_deleted");
        const agentSessions = await opts.deps.agentSessionStore.listByAccount(auth.account_id);
        for (const session of agentSessions) {
          if (session.revoked_at === null) {
            await opts.deps.agentSessionStore.revoke(session.id, "account_deleted");
          }
        }
        await opts.deps.accountStore.deleteAccount(auth.account_id);
        return { purged: purgedResult, machine_tokens_deleted: machineTokensDeleted };
      });
      purged = deleted.purged;
      machine_tokens_deleted = deleted.machine_tokens_deleted;
    } catch (err) {
      if (err instanceof StaleAuthSessionError) {
        reply.code(401).send({ error: "unauthorized" });
        return;
      }
      throw err;
    }
    clearSessionCookie(reply);
    return reply.code(200).send({ ...purged, machine_tokens_deleted, account_deleted: true });
  });

  // ── health (web only): envelope integrity probe ─────────────
  // Confirms the credential still decrypts under the current KMS keyring
  // (catches rot from a botched master-key rotation). No secret returned,
  // no upstream call, no retrieval counted.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/health",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      const result = await opts.deps.vault.checkHealth(target.reference, auth.account_id);
      // 200 with healthy:false — the probe ran successfully and found the
      // envelope unhealthy; that's a valid result, not a request error.
      return reply
        .code(200)
        .send({ id: target.id, ...result, checked_at: new Date().toISOString() });
    },
  );

  // ── restore (web only): undelete a soft-deleted credential ───
  // Soft-deletes are recoverable until a GDPR purge. Resurrects the row
  // unless a live (service,label) twin now occupies the slot (409).
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/restore",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const target = await opts.deps.credentialStore.findByIdForAccountIncludingDeleted(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      try {
        await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.restore(target.reference, auth.account_id),
        );
        return reply.code(200).send({ id: target.id, restored: true });
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof RestoreConflictError) {
          reply.code(409).send({ error: "restore_conflict", message: err.message });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        throw err;
      }
    },
  );

  // ── add a field to an entry (web) ────────────────────────────
  // Additive: the server decrypts the existing blob, merges the new
  // field, and re-encrypts (the UI can't supply existing values — the
  // vault is write-only across this boundary). Name collision → 409.
  fastify.post<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/fields",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const parsed = addFieldBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      try {
        const result = await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.addField(
            target.reference,
            auth.account_id,
            parsed.data.name,
            parsed.data.value,
          ),
        );
        return reply.code(200).send(result);
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof FieldExistsError) {
          reply.code(409).send({ error: "field_exists", field: err.field });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        throw err;
      }
    },
  );

  // ── enroll authenticator TOTP key on an existing login (agent, additive-only) ──
  // Lets agents enroll Trusty Squire's built-in 2FA during signup or 2FA setup
  // without human handoff. Strictly additive: succeeds via atomic CAS only when
  // the login does not already have a TOTP seed (`409 totp_already_configured`
  // otherwise, preserving VISION.md custody against silent seed replacement).
  fastify.post(
    "/v1/vault/credentials/totp",
    { preHandler: opts.requireAgent },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "agent") return;
      const parsed = enrollTotpBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const data = parsed.data;
      const validated = validateTotpSecret(data.totp_secret);
      if (!validated.ok) {
        reply.code(400).send({ error: validated.error });
        return;
      }
      let currentHost: string | null = null;
      if (data.current_host !== undefined) {
        currentHost = normaliseHost(data.current_host);
        if (currentHost === null) {
          reply.code(400).send({ error: "invalid_current_host" });
          return;
        }
      }

      const hasExplicitSelector =
        data.reference !== undefined || data.service !== undefined || data.name !== undefined;
      let target;
      if (hasExplicitSelector) {
        const resolution = await resolveCredentialForAccount(
          opts.deps.credentialStore,
          auth.account_id,
          {
            ...(data.reference !== undefined ? { reference: data.reference } : {}),
            ...(data.service !== undefined ? { service: data.service } : {}),
            ...(data.name !== undefined ? { name: data.name } : {}),
          },
        );
        if (sendResolutionFailure(resolution, reply)) return;
        if (resolution.kind !== "found") return;
        target = resolution.credential;
      } else if (currentHost !== null) {
        const all = await opts.deps.credentialStore.listByAccount(auth.account_id);
        const candidates = all.filter((cred) => {
          if (!isUsernamePasswordCredential(cred)) return false;
          const loginHosts = metadataStringArray(cred.metadata.login_hosts);
          return loginHosts.some((pattern) => loginHostMatches(pattern, currentHost!));
        });
        if (candidates.length === 0) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        if (candidates.length > 1) {
          sendResolutionFailure({ kind: "ambiguous", candidates }, reply);
          return;
        }
        target = candidates[0]!;
      } else {
        reply.code(400).send({
          error: "invalid_request",
          message: "specify reference, service, name, or current_host",
        });
        return;
      }

      // Validate credential type and `login_hosts` inside the CAS loop against
      // the exact row being written (with `metadata` pinned in the CAS predicate)
      // so a concurrent metadata edit removing the host cannot race past the check.
      class EnrollPolicyError extends Error {
        constructor(
          readonly statusCode: 400 | 403,
          readonly body: Record<string, unknown>,
        ) {
          super(String(body.error ?? "enroll_policy_rejected"));
        }
      }

      try {
        const result = await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.setField(
            target.reference,
            auth.account_id,
            "totp_secret",
            validated.normalized,
            {
              createOnly: true,
              requester: "agent",
              assertRecord: (liveRecord) => {
                if (!isUsernamePasswordCredential(liveRecord)) {
                  throw new EnrollPolicyError(400, { error: "unsupported_credential_type" });
                }
                if (currentHost !== null) {
                  const loginHosts = metadataStringArray(liveRecord.metadata.login_hosts);
                  if (!loginHosts.some((pattern) => loginHostMatches(pattern, currentHost!))) {
                    throw new EnrollPolicyError(403, {
                      error: "login_host_not_allowed",
                      host: currentHost,
                    });
                  }
                }
              },
              updateMetadata: (currentMetadata) => {
                if (currentMetadata.require_vouchflow_for_2fa !== true) return undefined;
                return { ...currentMetadata, require_vouchflow_for_2fa: false };
              },
            },
          ),
        );
        const service =
          typeof result.metadata.service === "string" ? result.metadata.service : null;
        return reply.code(200).send({
          reference: target.reference,
          service,
          label: target.label,
          field_names: result.field_names,
          rotated_at: result.rotated_at,
          has_totp: true,
          require_vouchflow_for_2fa: false,
        });
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof EnrollPolicyError) {
          reply.code(err.statusCode).send(err.body);
          return;
        }
        if (err instanceof FieldExistsError) {
          reply.code(409).send({ error: "totp_already_configured", reference: target.reference });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        if (err instanceof CredentialConcurrentModificationError) {
          reply.code(409).send({ error: "credential_modified_concurrently" });
          return;
        }
        throw err;
      }
    },
  );

  // ── set / replace authenticator TOTP key on an existing login (web) ──
  // Preserves login + password without requiring the user to re-type them.
  // Website login 2FA is always zero-touch (never gated behind Vouchflow).
  fastify.put<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/totp",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const parsed = putTotpBody.safeParse(req.body);
      if (!parsed.success) {
        reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
        return;
      }
      const validated = validateTotpSecret(parsed.data.totp_secret);
      if (!validated.ok) {
        reply.code(400).send({ error: validated.error });
        return;
      }
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      if (!isUsernamePasswordCredential(target)) {
        reply.code(400).send({ error: "unsupported_credential_type" });
        return;
      }
      try {
        // Commit the TOTP secret in one compare-and-swap write so a concurrent
        // password rotation is preserved. Normalize any legacy Vouchflow 2FA
        // flag to false.
        const result = await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.setField(
            target.reference,
            auth.account_id,
            "totp_secret",
            validated.normalized,
            {
              updateMetadata: (currentMetadata) => {
                if (currentMetadata.require_vouchflow_for_2fa !== true) return undefined;
                return { ...currentMetadata, require_vouchflow_for_2fa: false };
              },
            },
          ),
        );
        return reply.code(200).send({
          field_names: result.field_names,
          rotated_at: result.rotated_at,
          has_totp: true,
          require_vouchflow_for_2fa: false,
        });
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        if (err instanceof CredentialConcurrentModificationError) {
          reply.code(409).send({ error: "credential_modified_concurrently" });
          return;
        }
        throw err;
      }
    },
  );

  // ── remove authenticator TOTP key from an existing login (web) ──
  fastify.delete<{ Params: { id: string } }>(
    "/v1/vault/credentials/:id/totp",
    { preHandler: opts.requireWeb },
    async (req, reply) => {
      const auth = req.auth!;
      if (auth.kind !== "web") return;
      const target = await opts.deps.credentialStore.findByIdForAccount(
        req.params.id,
        auth.account_id,
      );
      if (target === null) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      if (!isUsernamePasswordCredential(target)) {
        reply.code(400).send({ error: "unsupported_credential_type" });
        return;
      }
      try {
        const result = await withLockedActiveAuth(opts.deps, auth, () =>
          opts.deps.vault.removeFields(target.reference, auth.account_id, TOTP_FIELD_NAMES),
        );
        return reply.code(200).send({
          field_names: result.field_names,
          removed: result.removed,
          has_totp: hasTotpField(result.field_names),
        });
      } catch (err) {
        if (err instanceof StaleAuthSessionError) {
          reply.code(401).send({ error: "unauthorized" });
          return;
        }
        if (err instanceof CredentialNotFoundError) {
          reply.code(404).send({ error: "credential_not_found" });
          return;
        }
        if (err instanceof CredentialConcurrentModificationError) {
          reply.code(409).send({ error: "credential_modified_concurrently" });
          return;
        }
        if (err instanceof Error && err.message.includes("cannot remove all fields")) {
          reply.code(400).send({ error: "cannot_remove_last_field" });
          return;
        }
        throw err;
      }
    },
  );
};

async function storeCreate(
  opts: { deps: ApiDeps },
  accountId: string,
  req: FastifyRequest,
  reply: FastifyReply,
  source: string,
  forwarder: EmailForwarder,
  notifyOnCreate: boolean,
): Promise<void> {
  const parsed = storeBody.safeParse(req.body);
  if (!parsed.success) {
    reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    return;
  }
  const data = parsed.data;
  const loginHosts = normaliseLoginHosts(data.login_hosts);
  if (loginHosts === null) {
    reply.code(400).send({ error: "invalid_login_hosts" });
    return;
  }
  const authStrategy =
    data.auth_strategy ?? (data.type === "username_password" ? "username_password" : undefined);
  if (
    (data.type === "username_password" || authStrategy === "username_password") &&
    (loginHosts === undefined || loginHosts.length === 0)
  ) {
    reply.code(400).send({ error: "login_hosts_required" });
    return;
  }
  const rawFields = fieldsFrom(data);
  const normalizedFields: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawFields)) {
    if (isTotpFieldName(k)) {
      const validated = validateTotpSecret(v);
      if (!validated.ok) {
        reply.code(400).send({ error: validated.error, field: k });
        return;
      }
      normalizedFields[k] = validated.normalized;
    } else {
      normalizedFields[k] = v;
    }
  }
  let entry;
  try {
    entry = await withLockedActiveAuth(opts.deps, req.auth!, () =>
      opts.deps.vault.store({
        account_id: accountId,
        subscription_id: ulid(),
        service: data.service,
        ...(data.write_id !== undefined ? { write_id: data.write_id } : {}),
        ...(data.label !== undefined ? { label: data.label } : {}),
        fields: normalizedFields,
        ...(data.type !== undefined ? { type: data.type } : {}),
        ...(data.env_var_suggestion !== undefined
          ? { env_var_suggestion: data.env_var_suggestion }
          : {}),
        ...(data.observed_hosts !== undefined ? { observed_hosts: data.observed_hosts } : {}),
        metadata: {
          source,
          ...(data.auth_shape !== undefined ? { auth_shape: data.auth_shape } : {}),
          ...(authStrategy !== undefined ? { auth_strategy: authStrategy } : {}),
          ...(data.signin_url !== undefined ? { signin_url: data.signin_url } : {}),
          ...(loginHosts !== undefined ? { login_hosts: loginHosts } : {}),
        },
      }),
    );
  } catch (err) {
    if (err instanceof StaleAuthSessionError) {
      reply.code(401).send({ error: "unauthorized" });
      return;
    }
    if (err instanceof CredentialAlreadyExistsError) {
      reply.code(409).send({
        error: "credential_already_exists",
        message: err.message,
        service: err.service,
        label: err.label,
      });
      return;
    }
    if (err instanceof CredentialSlotConflictError) {
      const label = data.label ?? "default";
      reply.code(409).send({
        error: "credential_already_exists",
        message: `a credential for "${data.service}" with label "${label}" already exists; choose a distinct label`,
        service: data.service,
        label,
      });
      return;
    }
    throw err;
  }
  // Send the legacy email when a key lands unattended. Only on a fresh
  // create, and never fatal to the store. Telegram lifecycle alerts are
  // separate and already follow the audit write.
  if (notifyOnCreate && !entry.updated && data.write_id === undefined) {
    await notifyNewKey(opts.deps, forwarder, accountId, entry.service, entry.label);
  }
  // Duplicate detection is advisory. A list/KMS failure must not turn a
  // completed write into an error or change the create contract.
  const duplicateOf = await opts.deps.vault
    .findDuplicates(accountId, fieldsFrom(data), entry.reference)
    .catch(() => []);
  reply.code(201).send({
    reference: entry.reference,
    service: entry.service,
    label: entry.label,
    field_names: entry.field_names,
    type: data.type ?? "api_key",
    auth_strategy: authStrategy ?? null,
    signin_url: data.signin_url ?? null,
    login_hosts: loginHosts ?? [],
    allowed_hosts: entry.allowed_hosts,
    has_totp: hasTotpField(entry.field_names),
    require_vouchflow_for_2fa: false,
    created_at: entry.created_at,
    updated: entry.updated,
    ...(duplicateOf.length > 0
      ? {
          duplicate_of: duplicateOf,
          hint: "An identical value already exists; to give an app or agent access, call grant_app_access or use_credential on the existing credential instead of copying it, because copies do not follow rotations.",
        }
      : {}),
  });
}

// Best-effort "a new key was added to your vault" email. Resolves the
// account's address, sends via the forwarder, and SWALLOWS every failure
// (no account, no email, mailer down) — a notification must never break
// the store that triggered it.
async function notifyNewKey(
  deps: ApiDeps,
  forwarder: EmailForwarder,
  accountId: string,
  service: string,
  label: string,
): Promise<void> {
  try {
    const account = await deps.accountStore.findAccountById(accountId);
    if (account === null || account.email.length === 0) return;
    const labelSuffix = label && label !== "default" ? ` (${label})` : "";
    await forwarder.sendDirect({
      to: account.email,
      subject: `Trusty Squire: new ${service} key added to your vault`,
      text: [
        `A new ${service}${labelSuffix} credential was just added to your Trusty Squire vault.`,
        ``,
        `If this was you (or your agent provisioning ${service}), no action is needed.`,
        `If you didn't expect this, open your vault to review or revoke it — and use`,
        `"revoke all" if anything looks wrong.`,
        ``,
        `— Trusty Squire`,
      ].join("\n"),
    });
  } catch {
    // Intentionally swallowed — see the doc comment.
  }
}
