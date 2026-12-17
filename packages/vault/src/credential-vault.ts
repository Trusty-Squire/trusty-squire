import { createHash } from "node:crypto";
import { isIP } from "node:net";
// CredentialVault — encrypted credential store, write-only sink, with
// multi-field credentials.
//
// An entry is unique per (account, service, label) and holds a MAP of
// named secret fields (AWS = {access_key_id, secret_access_key};
// a lone key = {value}). The ciphertext encrypts JSON.stringify(fields);
// field NAMES are stored plaintext (they aren't secret). `store` is
// create-only: storing a second entry with the same (service, label) is
// rejected with CredentialAlreadyExistsError so callers must choose a
// distinct label instead of silently overwriting an existing secret.
// Explicit web rotation uses `replaceFields`.
//
// The secret is NEVER returned to an agent. `use_credential` injects
// fields server-side via ${SECRET} / ${SECRET.<field>} and returns only
// the upstream response; the proxy hard-enforces the host allowlist.
// Reveal and secret-field edits remain human-only web paths. Non-secret
// metadata edits and deletes may also be called server-side after the API
// has verified an operation-bound Vouchflow mandate.

import { Buffer } from "node:buffer";
import { ulid } from "ulid";
import { getDomain } from "tldts";
import { aadForDek, aadForValue, decryptAesGcm, encryptAesGcm, generateKey } from "./encryption.js";
import type { KMSClient } from "./kms-client.js";
import { deriveAllowedHosts } from "./service-hosts.js";

// Normalise an observed host: accept a bare host ("api.x.com") or a full
// URL ("https://api.x.com/keys?x=1") and return the lowercase hostname, or
// null if it can't be parsed into one. Strips scheme/path/port/credentials.
export function normalizeObservedHost(raw: string): string | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  try {
    return new URL(s.includes("://") ? s : `https://${s}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const TWO_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "co.in",
  "com.br",
  "co.za",
  "com.cn",
  "github.io",
  "web.app",
  "firebaseapp.com",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
]);

function validLoginHost(host: string): boolean {
  if (host.includes("..") || host.startsWith(".") || host.endsWith(".")) return false;
  if (host.includes("xn--") || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return false;
  const labels = host.split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => label.length > 0 && label.length <= 63) &&
    !TWO_LABEL_PUBLIC_SUFFIXES.has(host)
  );
}

export function isRegistrableDomain(suffix: string): boolean {
  return getDomain(suffix, { allowPrivateDomains: true }) !== null;
}

/**
 * Derive a normalized public-suffix-aware registrable origin key (`eTLD+1`,
 * respecting private PSL domains such as `github.io` / `vercel.app`, or
 * `host:port` for loopback / IP literals) from an origin or URL.
 */
export function deriveRegistrableOrigin(originOrUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(originOrUrl);
  } catch {
    return originOrUrl.trim().toLowerCase() || "unknown";
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || isIP(host) !== 0) {
    return parsed.port.length > 0 ? `${host}:${parsed.port}` : host;
  }
  const registrable = getDomain(host, { allowPrivateDomains: true });
  return registrable ?? (parsed.port.length > 0 ? `${host}:${parsed.port}` : host);
}

export function hostAllowedByCredential(
  targetHost: string,
  allowedHosts: readonly string[],
): boolean {
  const normalizedTarget = targetHost.trim().toLowerCase().replace(/\.$/, "");
  if (normalizedTarget.length === 0) return false;
  return allowedHosts.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, "");
    if (entry.length === 0) return false;
    if (entry === normalizedTarget) return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      return (
        isRegistrableDomain(suffix) &&
        (normalizedTarget === suffix || normalizedTarget.endsWith(`.${suffix}`))
      );
    }
    return false;
  });
}

export function normalizeCredentialHosts(
  rawHosts: readonly string[],
  kind: "allowed" | "login",
): string[] | null {
  const hosts: string[] = [];
  for (const raw of rawHosts) {
    const wildcard = raw.trim().startsWith("*.");
    const normalized = normalizeObservedHost(wildcard ? raw.trim().slice(2) : raw);
    if (
      normalized === null ||
      (kind === "login" && !validLoginHost(normalized)) ||
      (kind === "allowed" &&
        wildcard &&
        getDomain(normalized, { allowPrivateDomains: true }) === null)
    ) {
      if (kind === "login") return null;
      continue;
    }
    const host = wildcard ? `*.${normalized}` : normalized;
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

// The allowlist for a freshly-stored credential: hosts observed during the
// capture, unioned with the static service-name table, deduped in order.
// Observed hosts come first (they're the ground truth for THIS credential);
// the table augments. Result is empty only when neither yields a host.
export function mergeAllowedHosts(service: string, observed?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (h: string | null): void => {
    if (h !== null && !seen.has(h)) {
      seen.add(h);
      out.push(h);
    }
  };
  for (const host of normalizeCredentialHosts(observed ?? [], "allowed") ?? []) add(host);
  for (const h of deriveAllowedHosts(service)) add(h);
  return out;
}
import type {
  CredentialRecord,
  CredentialStore,
  CredentialType,
  VaultAuditEventInput,
  VaultAuditAttribution,
  VaultAuditListOptions,
  VaultAuditPayload,
  VaultAuditRecord,
  VaultProxyDailyTotal,
  VaultAuditStore,
  VaultAuditType,
  VaultRequester,
} from "./types.js";
import {
  CredentialConcurrentModificationError,
  CredentialSlotConflictError,
  VAULT_AUDIT_TYPES,
} from "./types.js";
import { isTotpFieldName } from "./totp-parse.js";

// The audit `purpose` every approval-gated agent reveal is recorded under.
// One constant so the API route, the vault, and the tests cannot drift.
export const VAULT_REVEAL_PURPOSE = "reveal";

export const DEFAULT_LABEL = "default";
export const MAX_CREDENTIAL_LABEL_LENGTH = 60;
export const CAPTURE_CREATION_DIGEST_KEY = "_capture_creation_digest";

function fallbackProxyAttribution(): {
  purpose: string;
  attribution: VaultAuditAttribution;
  grant_id?: string;
} {
  return {
    purpose: "use_credential",
    attribution: {
      task_id: null,
      agent_identity: null,
      invocation_id: null,
      purpose: "use_credential",
      caller_missing: true,
    },
  };
}

export function normalizeCredentialLabel(raw: string): string | null {
  const label = raw.trim();
  return label.length > 0 && label.length <= MAX_CREDENTIAL_LABEL_LENGTH ? label : null;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function stripCaptureCreationDigest(metadata: Record<string, unknown>): Record<string, unknown> {
  if (!(CAPTURE_CREATION_DIGEST_KEY in metadata)) return metadata;
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (key !== CAPTURE_CREATION_DIGEST_KEY) clean[key] = value;
  }
  return clean;
}

function captureCreationDigest(params: {
  account_id: string;
  service: string;
  label: string;
  type: CredentialType | null;
  env_var_suggestion: string | null;
  allowed_hosts: readonly string[];
  metadata: Record<string, unknown>;
}): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        account_id: params.account_id,
        service: params.service,
        label: params.label,
        type: params.type,
        env_var_suggestion: params.env_var_suggestion,
        allowed_hosts: [...params.allowed_hosts].sort(),
        metadata: stripCaptureCreationDigest(params.metadata),
      }),
    )
    .digest("hex");
}

export interface VaultStoreInput {
  /** Stable capture identity: create-only, never rotate an existing slot. */
  write_id?: string;
  account_id: string;
  subscription_id: string;
  service: string;
  label?: string;
  // The named secret fields. A lone API key is { value: "sk-…" }.
  fields: Record<string, string>;
  type?: CredentialType | null;
  env_var_suggestion?: string | null;
  metadata?: Record<string, unknown>;
  // Hosts observed during the capture that produced this credential (e.g.
  // the signup URL's host, the page the key was extracted from). Unioned
  // with the static service-name table so a successful capture never lands
  // with an EMPTY allowlist — which would make use_credential 403 every
  // call. Accepts bare hosts or full URLs; normalised + deduped.
  observed_hosts?: string[];
  audit_attribution?: VaultAuditAttribution;
}

export interface VaultEntry {
  reference: string;
  service: string;
  label: string;
  field_names: string[];
  allowed_hosts: string[];
  created_at: string;
  // Always false on create; retained in the response shape for compatibility.
  updated: boolean;
}

export interface DuplicateCredential {
  service: string;
  label: string;
  reference: string;
}

function secretValues(fields: Record<string, string>): Set<string> {
  const values = new Set<string>();
  const singleValue = Object.keys(fields).length === 1 && fields.value !== undefined;
  for (const [name, value] of Object.entries(fields)) {
    if (value.length < 8) continue;
    if (singleValue && name === "value") {
      values.add(value);
      continue;
    }
    const field = name
      .replace(/([a-z\d])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .replace(/[^a-z\d]+/g, "_")
      .replace(/^_|_$/g, "");
    // A key's identifier, URL, or public half can repeat without sharing
    // the secret. Specific secret names such as client_secret still qualify.
    if (/(?:^|_)(?:id|name|url|uri|host|hostname|hint|type)$/.test(field)) continue;
    if (field.startsWith("public_key") || field.startsWith("publickey")) continue;
    if (/(?:^|_)(?:password|passphrase|secret|token|key|otp|totp|seed)(?:_|$)/.test(field)) {
      values.add(value);
    }
  }
  return values;
}

export interface RotateResult {
  rotated_at: string;
}

// Envelope health probe result. `healthy` means the full
// KMS→KEK→DEK→ciphertext chain decrypted cleanly — it does NOT mean the
// upstream service still accepts the key (that needs a per-service live
// call, out of this layer's scope). `field_count` is the number of
// fields recovered; no value is ever exposed.
export interface VaultHealthResult {
  reference: string;
  healthy: boolean;
  field_count?: number;
  algorithm?: string;
  error?: string;
}

// GDPR export shape — non-secret metadata + the full audit trail. No
// ciphertext, no secret values, ever.
export interface VaultCredentialExport {
  id: string;
  reference: string;
  service: string | null;
  label: string;
  type: string | null;
  env_var_suggestion: string | null;
  field_names: string[];
  allowed_hosts: string[];
  retrieval_count: number;
  last_retrieved_at: Date | null;
  rotated_at: Date | null;
  created_at: Date;
  deleted_at: Date | null;
}
export interface VaultAccountExport {
  account_id: string;
  credentials: VaultCredentialExport[];
  audit_events: VaultAuditRecord[];
  proxy_daily_totals: VaultProxyDailyTotal[];
}

export interface DeviceAssertion {
  signature: string;
  signed_at: string;
  signing_device_id: string;
}

export interface ProxyHttpTemplate {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  // Query params injected server-side (the sanctioned channel for
  // query-string-auth APIs — a ${SECRET} is allowed in a value here but
  // not in `url`). Passed through to the executor; host check uses `url`.
  query?: Record<string, string>;
}
// What actually left a streaming proxy, so a truncated transfer is not
// indistinguishable from a completed one. The two ways a body can stop short
// are recorded apart because only one of them is a fault: `error` is the
// upstream breaking or a ceiling tripping, `clientClosed` is the caller hanging
// up — routine, since aborting a generation is how an SDK cancels.
export interface ProxyBodyOutcome {
  bytes: number;
  error?: string;
  errorClass?: string;
  clientClosed?: boolean;
}

export function proxyErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return "unknown";
  return "code" in error && typeof error.code === "string" ? error.code : error.name;
}

export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  // A STREAMING executor leaves `body` empty and settles this once the last
  // body byte has left the proxy. Audit persistence uses the final byte count
  // and outcome without holding up the response.
  bodyComplete?: Promise<ProxyBodyOutcome>;
}
// The executor receives the decrypted field MAP and does the
// ${SECRET.<field>} substitution + network dispatch (API layer).
export type ProxyExecutor = (input: {
  accountId: string;
  http: ProxyHttpTemplate;
  fields: Record<string, string>;
}) => Promise<ProxyResponse>;

export interface VaultClient {
  store(input: VaultStoreInput): Promise<VaultEntry>;
  retrieve(
    reference: string,
    purpose: string,
    deviceAssertion: DeviceAssertion,
  ): Promise<Record<string, string>>;
  retrieveForRuntime(reference: string, purpose: string): Promise<Record<string, string>>;
  retrieveForAgentBrowserFill(
    reference: string,
    accountId: string,
    purpose?: string,
    attribution?: VaultAuditAttribution,
  ): Promise<Record<string, string>>;
  delete(
    reference: string,
    accountId: string,
    requester?: VaultRequester,
    attribution?: VaultAuditAttribution,
  ): Promise<void>;
}

const ASSERTION_MAX_AGE_MS = 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX = 100;

export class VaultRateLimitError extends Error {
  constructor(accountId: string) {
    super(`vault retrieval rate limit exceeded for account ${accountId}`);
    this.name = "VaultRateLimitError";
  }
}
export class StaleAssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleAssertionError";
  }
}
export class CredentialNotFoundError extends Error {
  constructor(reference: string) {
    super(`credential not found or deleted: ${reference}`);
    this.name = "CredentialNotFoundError";
  }
}
// The approval-gated reveal decrypted the credential but the field set the
// human signed for is no longer present (a rotation renamed it, an edit
// removed it). Nothing is disclosed: a signed approval names an exact field
// set, and widening or hollowing it out is not what the human agreed to.
// API maps to 409. Carries only field NAMES, never values.
export class CredentialFieldsChangedError extends Error {
  constructor(public readonly fieldNames: string[]) {
    super(`credential field set changed since approval: ${fieldNames.join(", ")}`);
    this.name = "CredentialFieldsChangedError";
  }
}
// addField refused: the entry already has a field with this name. Adding
// is additive — changing an existing field's value is the rotate path.
// API maps to 409.
export class FieldExistsError extends Error {
  constructor(public readonly field: string) {
    super(`field already exists: ${field}`);
    this.name = "FieldExistsError";
  }
}
// Store refused: an active credential already occupies this (account, service,
// label) slot. Creating a credential never silently overwrites an existing one;
// callers must choose a distinct label (e.g. "sandbox" or "prod") or use the
// explicit rotate flow on the existing entry. API maps to 409.
export class CredentialAlreadyExistsError extends Error {
  constructor(
    public readonly service: string,
    public readonly label: string,
    message?: string,
  ) {
    super(
      message ??
        `a credential for "${service}" with label "${label}" already exists; choose a distinct label`,
    );
    this.name = "CredentialAlreadyExistsError";
  }
}
// Restore refused: an active credential already occupies this entry's
// (service, label) slot, so undeleting would create a duplicate active
// twin and break the one-active-per-(account,service,label) invariant.
// API maps to 409. The user must delete/rotate the live one first.
export class RestoreConflictError extends Error {
  constructor(
    public readonly reference: string,
    public readonly service: string,
    public readonly label: string,
  ) {
    super(
      `cannot restore ${reference}: an active credential for ${service}/${label} already exists`,
    );
    this.name = "RestoreConflictError";
  }
}
// use_credential asked to call a host not on the entry's allowlist —
// hard-rejected before decrypt/dispatch. API maps to 403.
export class AllowlistViolationError extends Error {
  constructor(
    public readonly reference: string,
    public readonly host: string | null,
  ) {
    super(`host ${host ?? "(unparseable)"} is not on the credential's allowed_hosts`);
    this.name = "AllowlistViolationError";
  }
}

export interface CredentialVaultDeps {
  store: CredentialStore;
  audit: VaultAuditStore;
  kms: KMSClient;
  now?: () => Date;
  // Workload proxy traffic should not turn a successful upstream response into
  // a 500 because a post-response retrieval counter/audit write hit a transient
  // DB connection failure. Storage/reveal/rotate/delete audit semantics stay
  // strict; this option applies only to proxy() audit side effects.
  // best_effort overlaps the post-response counter and audit writes but still
  // awaits both; strict (the default) keeps counter-before-audit ordering.
  proxyAuditFailureMode?: "strict" | "best_effort";
}

export class CredentialVault implements VaultClient {
  constructor(private readonly deps: CredentialVaultDeps) {}

  // The existing account-scoped list already contains the encrypted envelopes.
  // Compare their decrypted field values here, without a retrieval audit or a
  // stored fingerprint. This is an advisory read; an unreadable candidate is
  // skipped so it cannot prevent a successful store.
  async findDuplicates(
    accountId: string,
    fields: Record<string, string>,
    excludeReference: string,
  ): Promise<DuplicateCredential[]> {
    const values = secretValues(fields);
    if (values.size === 0) return [];
    const records = await this.deps.store.listByAccount(accountId);
    const matches: DuplicateCredential[] = [];
    for (const record of records) {
      if (record.reference === excludeReference) continue;
      try {
        const candidate = await this.decryptFields(record);
        if (![...secretValues(candidate)].some((value) => values.has(value))) continue;
        matches.push({
          service: typeof record.metadata.service === "string" ? record.metadata.service : "",
          label: record.label,
          reference: record.reference,
        });
      } catch {
        // Corrupt/unavailable candidates do not affect the stored entry.
      }
    }
    return matches;
  }

  // Create-only per (account, service, label). Storing into an already-occupied
  // slot throws CredentialAlreadyExistsError instead of silently overwriting
  // the existing secret. Callers holding multiple keys for one service must
  // pass a distinct label (e.g. "sandbox" vs "prod").
  async store(input: VaultStoreInput): Promise<VaultEntry> {
    const label = normalizeCredentialLabel(input.label ?? DEFAULT_LABEL);
    if (label === null) throw new Error("credential label must be 1-60 characters");
    const fieldNames = Object.keys(input.fields);
    if (fieldNames.length === 0) {
      throw new Error("store requires at least one field");
    }
    if (input.write_id !== undefined) return await this.storeCapture(input, label);
    const now = this.now();
    const existing = await this.deps.store.findActiveByServiceLabel(
      input.account_id,
      input.service,
      label,
    );

    if (existing !== null) {
      throw new CredentialAlreadyExistsError(input.service, label);
    }

    const reference = `vault://${input.account_id}/${input.subscription_id}/${ulid()}`;
    const env = await this.encryptFields(reference, input.account_id, input.fields);
    const allowedHosts = mergeAllowedHosts(input.service, input.observed_hosts);
    const record: CredentialRecord = {
      id: ulid(),
      reference,
      account_id: input.account_id,
      subscription_id: input.subscription_id,
      label,
      type: input.type ?? null,
      env_var_suggestion: input.env_var_suggestion ?? null,
      field_names: fieldNames,
      allowed_hosts: allowedHosts,
      ciphertext: env.ciphertext,
      encrypted_dek: env.encrypted_dek,
      account_kek_blob: env.account_kek_blob,
      algorithm: "AES-256-GCM",
      metadata: { ...(input.metadata ?? {}), service: input.service },
      rotated_at: null,
      retrieval_count: 0,
      last_retrieved_at: null,
      deleted_at: null,
      created_at: now,
    };
    try {
      await this.deps.store.insert(record);
    } catch (error) {
      if (error instanceof CredentialSlotConflictError) {
        throw new CredentialAlreadyExistsError(input.service, label);
      }
      throw error;
    }
    await this.recordAudit(input.account_id, VAULT_AUDIT_TYPES.stored, {
      reference,
      requester: "system",
      ...(input.audit_attribution !== undefined
        ? { attribution: input.audit_attribution, purpose: input.audit_attribution.purpose }
        : {}),
      service: input.service,
      label,
      ...(input.type !== undefined && input.type !== null ? { credential_type: input.type } : {}),
    });
    return {
      reference,
      service: input.service,
      label,
      field_names: fieldNames,
      allowed_hosts: allowedHosts,
      created_at: now.toISOString(),
      updated: false,
    };
  }

  private async storeCapture(input: VaultStoreInput, label: string): Promise<VaultEntry> {
    if (input.write_id === undefined || !/^[a-zA-Z0-9:_-]{1,128}$/.test(input.write_id))
      throw new Error("invalid vault write identity");
    const digest = createHash("sha256")
      .update(JSON.stringify([input.account_id, input.write_id]))
      .digest("hex");
    const reference = `vault://${input.account_id}/capture/${digest}`;
    const expectedType = input.type ?? null;
    const expectedEnvVar = input.env_var_suggestion ?? null;
    const expectedAllowedHosts = mergeAllowedHosts(input.service, input.observed_hosts);
    const expectedMetadata = stripCaptureCreationDigest({
      ...(input.metadata ?? {}),
      service: input.service,
    });
    const expectedCreationDigest = captureCreationDigest({
      account_id: input.account_id,
      service: input.service,
      label,
      type: expectedType,
      env_var_suggestion: expectedEnvVar,
      allowed_hosts: expectedAllowedHosts,
      metadata: expectedMetadata,
    });
    const existing = await this.deps.store.findActive(reference);
    const receipt = async (record: CredentialRecord): Promise<VaultEntry> => {
      if (record.account_id !== input.account_id) {
        throw new Error("vault write identity conflicts with account/service/label");
      }
      const storedCreationDigest = record.metadata[CAPTURE_CREATION_DIGEST_KEY];
      if (typeof storedCreationDigest === "string") {
        if (storedCreationDigest !== expectedCreationDigest) {
          throw new Error("vault write identity conflicts with credential metadata");
        }
      } else {
        // Preexisting capture rows created before _capture_creation_digest was
        // persisted do not retain immutable creation hosts or metadata. Preserve
        // the legacy identity and field checks so later host edits cannot break
        // an exact retry.
        if (record.metadata.service !== input.service || record.label !== label) {
          throw new Error("vault write identity conflicts with account/service/label");
        }
      }
      const fields = await this.decryptFields(record);
      const keys = Object.keys(input.fields).sort();
      if (
        keys.length !== Object.keys(fields).length ||
        keys.some((key) => fields[key] !== input.fields[key])
      )
        throw new Error("vault write identity conflicts with credential fields");
      await this.deps.audit.record({
        idempotency_key: createHash("sha256")
          .update(`capture-audit:${reference}`)
          .digest("base64url")
          .slice(0, 26),
        account_id: input.account_id,
        type: VAULT_AUDIT_TYPES.stored,
        payload: {
          reference,
          requester: "system",
          service: input.service,
          label,
          ...(input.audit_attribution
            ? { attribution: input.audit_attribution, purpose: input.audit_attribution.purpose }
            : {}),
        },
      });
      return {
        reference,
        service: typeof record.metadata.service === "string" ? record.metadata.service : input.service,
        label: record.label,
        field_names: record.field_names,
        allowed_hosts: record.allowed_hosts,
        created_at: record.created_at.toISOString(),
        updated: false,
      };
    };
    if (existing !== null) return await receipt(existing);
    const slotOwner = await this.deps.store.findActiveByServiceLabel(
      input.account_id,
      input.service,
      label,
    );
    if (slotOwner !== null) {
      if (slotOwner.reference === reference) return await receipt(slotOwner);
      throw new CredentialAlreadyExistsError(
        input.service,
        label,
        "capture refuses to rotate an existing credential; choose a fresh label",
      );
    }
    const now = this.now();
    const encrypted = await this.encryptFields(reference, input.account_id, input.fields);
    const record: CredentialRecord = {
      id: ulid(),
      reference,
      account_id: input.account_id,
      subscription_id: input.subscription_id,
      label,
      type: expectedType,
      env_var_suggestion: expectedEnvVar,
      field_names: Object.keys(input.fields),
      allowed_hosts: expectedAllowedHosts,
      ...encrypted,
      algorithm: "AES-256-GCM",
      metadata: {
        ...expectedMetadata,
        [CAPTURE_CREATION_DIGEST_KEY]: expectedCreationDigest,
      },
      rotated_at: null,
      retrieval_count: 0,
      last_retrieved_at: null,
      deleted_at: null,
      created_at: now,
    };
    try {
      await this.deps.store.insert(record);
    } catch (error) {
      const winner = await this.deps.store.findActive(reference);
      if (winner !== null) return await receipt(winner);
      if (error instanceof CredentialSlotConflictError) {
        throw new CredentialAlreadyExistsError(
          input.service,
          label,
          "capture refuses to rotate an existing credential; choose a fresh label",
        );
      }
      throw error;
    }
    return await receipt(record);
  }

  // Web-only: replace an existing entry's fields, by reference,
  // account-scoped (the field editor / single-value rotate).
  async replaceFields(
    reference: string,
    accountId: string,
    fields: Record<string, string>,
    attribution?: VaultAuditAttribution,
  ): Promise<RotateResult> {
    const existing = await this.deps.store.findActive(reference);
    if (existing === null || existing.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    if (Object.keys(fields).length === 0) {
      throw new Error("at least one field is required");
    }
    const now = this.now();
    const env = await this.encryptFields(reference, accountId, fields);
    await this.deps.store.replaceSecret(reference, {
      ...env,
      field_names: Object.keys(fields),
      rotatedAt: now,
    });
    await this.recordAudit(accountId, VAULT_AUDIT_TYPES.rotated, {
      reference,
      requester: "user",
      ...(attribution !== undefined ? { attribution, purpose: attribution.purpose } : {}),
    });
    return { rotated_at: now.toISOString() };
  }

  // Web-only: add a single field to an existing entry WITHOUT the caller
  // supplying the existing field values (the vault is write-only across
  // the API boundary, so the UI can't round-trip them). We decrypt the
  // current blob server-side, merge the new field, and re-encrypt. A
  // collision on `name` is rejected — adding is additive; changing an
  // existing field's value is the rotate/replaceFields path.
  async addField(
    reference: string,
    accountId: string,
    name: string,
    value: string,
    attribution?: VaultAuditAttribution,
  ): Promise<{ field_names: string[] }> {
    const fieldName = name.trim();
    if (fieldName.length === 0) {
      throw new Error("field name must not be empty");
    }
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    const current = await this.decryptFields(record);
    if (Object.prototype.hasOwnProperty.call(current, fieldName)) {
      throw new FieldExistsError(fieldName);
    }
    const merged = { ...current, [fieldName]: value };
    const fieldNames = Object.keys(merged);
    const now = this.now();
    const env = await this.encryptFields(reference, accountId, merged);
    await this.deps.store.replaceSecret(reference, {
      ...env,
      field_names: fieldNames,
      rotatedAt: now,
    });
    await this.recordAudit(accountId, VAULT_AUDIT_TYPES.fieldAdded, {
      reference,
      requester: "user",
      label: record.label,
      ...(attribution !== undefined ? { attribution, purpose: attribution.purpose } : {}),
    });
    return { field_names: fieldNames };
  }

  // Add or overwrite one field (such as `totp_secret`) without requiring the
  // caller to re-supply existing fields like `login`/`password`.
  // Uses optimistic compare-and-swap so a concurrent password rotation is
  // preserved rather than overwritten, and commits optional metadata updates
  // in the same atomic write. When `createOnly` is true, refuses to overwrite
  // an existing field (or any TOTP field alias when writing a TOTP field) by
  // throwing `FieldExistsError`.
  async setField(
    reference: string,
    accountId: string,
    name: string,
    value: string,
    optionsOrAttribution?:
      | VaultAuditAttribution
      | {
          attribution?: VaultAuditAttribution;
          createOnly?: boolean;
          requester?: "user" | "agent";
          /**
           * Validated against the live `CredentialRecord` read on EVERY CAS attempt.
           * When supplied, `record.metadata` is also included in the CAS precondition
           * so a concurrent metadata mutation forces a conflict + re-validation.
           */
          assertRecord?: (record: CredentialRecord) => void;
          updateMetadata?: (
            currentMetadata: Record<string, unknown>,
            context: { hadTotpBefore: boolean; fieldNames: string[] },
          ) => Record<string, unknown> | undefined;
        },
  ): Promise<{ field_names: string[]; rotated_at: string; metadata: Record<string, unknown> }> {
    const fieldName = name.trim();
    if (fieldName.length === 0) {
      throw new Error("field name must not be empty");
    }
    const opts =
      optionsOrAttribution !== undefined && "purpose" in optionsOrAttribution
        ? { attribution: optionsOrAttribution }
        : (optionsOrAttribution ?? {});
    const createOnly = opts.createOnly === true;
    const requester = opts.requester ?? "user";
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const record = await this.deps.store.findActive(reference);
      if (record === null || record.account_id !== accountId) {
        throw new CredentialNotFoundError(reference);
      }
      opts.assertRecord?.(record);
      const current = await this.decryptFields(record);
      const hadTotpBefore =
        record.field_names.some((f) => isTotpFieldName(f)) ||
        Object.keys(current).some((f) => isTotpFieldName(f));
      if (createOnly) {
        if (isTotpFieldName(fieldName) ? hadTotpBefore : Object.prototype.hasOwnProperty.call(current, fieldName)) {
          throw new FieldExistsError(fieldName);
        }
      }
      // When storing canonical `totp_secret`, clear any legacy TOTP aliases so
      // only one seed exists on the credential.
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(current)) {
        if (isTotpFieldName(fieldName) && isTotpFieldName(k) && k !== fieldName) {
          continue;
        }
        next[k] = v;
      }
      next[fieldName] = value;
      const fieldNames = Object.keys(next);
      const nextMetadata = opts.updateMetadata?.(record.metadata, {
        hadTotpBefore,
        fieldNames,
      });
      const now = this.now();
      const env = await this.encryptFields(reference, accountId, next);
      if (typeof this.deps.store.replaceSecretIfUnchanged === "function") {
        const status = await this.deps.store.replaceSecretIfUnchanged(
          reference,
          {
            ciphertext: record.ciphertext,
            ...(nextMetadata !== undefined || opts.assertRecord !== undefined
              ? { metadata: record.metadata }
              : {}),
          },
          {
            ...env,
            field_names: fieldNames,
            rotatedAt: now,
            ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
          },
        );
        if (status === "conflict") continue;
      } else {
        await this.deps.store.replaceSecret(reference, {
          ...env,
          field_names: fieldNames,
          rotatedAt: now,
        });
      }
      await this.recordAudit(
        accountId,
        isTotpFieldName(fieldName) ? VAULT_AUDIT_TYPES.totpUpdated : VAULT_AUDIT_TYPES.rotated,
        {
          reference,
          requester,
          label: record.label,
          ...(opts.attribution !== undefined
            ? { attribution: opts.attribution, purpose: opts.attribution.purpose }
            : {}),
        },
      );
      return {
        field_names: fieldNames,
        rotated_at: now.toISOString(),
        metadata: nextMetadata ?? record.metadata,
      };
    }
    throw new CredentialConcurrentModificationError(reference);
  }

  // Web-only: remove one or more named fields (e.g. TOTP seed) while keeping
  // all remaining fields intact. Uses compare-and-swap to preserve concurrent
  // password rotations and refuses if removal would leave zero fields.
  async removeFields(
    reference: string,
    accountId: string,
    names: readonly string[],
    attribution?: VaultAuditAttribution,
  ): Promise<{ field_names: string[]; removed: boolean; rotated_at: string | null }> {
    const removeSet = new Set(names.map((n) => n.trim().toLowerCase()).filter(Boolean));
    if (removeSet.size === 0) {
      throw new Error("at least one field name is required");
    }
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const record = await this.deps.store.findActive(reference);
      if (record === null || record.account_id !== accountId) {
        throw new CredentialNotFoundError(reference);
      }
      const current = await this.decryptFields(record);
      const remaining: Record<string, string> = {};
      let removedAny = false;
      for (const [k, v] of Object.entries(current)) {
        if (removeSet.has(k.toLowerCase())) {
          removedAny = true;
        } else {
          remaining[k] = v;
        }
      }
      if (!removedAny) {
        return { field_names: Object.keys(current), removed: false, rotated_at: null };
      }
      const fieldNames = Object.keys(remaining);
      if (fieldNames.length === 0) {
        throw new Error("cannot remove all fields from credential");
      }
      const now = this.now();
      const env = await this.encryptFields(reference, accountId, remaining);
      if (typeof this.deps.store.replaceSecretIfUnchanged === "function") {
        const status = await this.deps.store.replaceSecretIfUnchanged(
          reference,
          { ciphertext: record.ciphertext },
          {
            ...env,
            field_names: fieldNames,
            rotatedAt: now,
          },
        );
        if (status === "conflict") continue;
      } else {
        await this.deps.store.replaceSecret(reference, {
          ...env,
          field_names: fieldNames,
          rotatedAt: now,
        });
      }
      const allTotp = [...removeSet].every((n) => isTotpFieldName(n));
      await this.recordAudit(
        accountId,
        allTotp ? VAULT_AUDIT_TYPES.totpRemoved : VAULT_AUDIT_TYPES.rotated,
        {
          reference,
          requester: "user",
          label: record.label,
          ...(attribution !== undefined ? { attribution, purpose: attribution.purpose } : {}),
        },
      );
      return { field_names: fieldNames, removed: true, rotated_at: now.toISOString() };
    }
    throw new CredentialConcurrentModificationError(reference);
  }

  async retrieve(
    reference: string,
    purpose: string,
    deviceAssertion: DeviceAssertion,
  ): Promise<Record<string, string>> {
    return this.retrieveInternal({
      reference,
      purpose,
      requester: requesterFromPurpose(purpose, "user"),
      signingDeviceId: deviceAssertion.signing_device_id,
      assertion: deviceAssertion,
    });
  }

  async retrieveForRuntime(reference: string, purpose: string): Promise<Record<string, string>> {
    return this.retrieveInternal({
      reference,
      purpose,
      requester: "system",
      signingDeviceId: null,
      assertion: null,
    });
  }

  async retrieveForAgentBrowserFill(
    reference: string,
    accountId: string,
    purpose = "agent:browser_login_fill",
    attribution?: VaultAuditAttribution,
  ): Promise<Record<string, string>> {
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    return this.retrieveInternal({
      reference,
      purpose,
      requester: "agent",
      signingDeviceId: null,
      assertion: null,
      ...(attribution !== undefined ? { attribution } : {}),
    });
  }

  // Web-only reveal: account-scoped, returns the field map. Audited.
  // Counts against the same per-account retrieval rate limit as the
  // agent/runtime paths — a reveal IS a retrieval, so the human path
  // can't be used to sidestep the 100/hr ceiling.
  async reveal(
    reference: string,
    accountId: string,
    attribution?: VaultAuditAttribution,
  ): Promise<Record<string, string>> {
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    const purpose = attribution?.purpose ?? "user:vault_reveal";
    await this.enforceRetrievalRateLimit(accountId, {
      reference,
      purpose,
      requester: "user",
      ...(attribution !== undefined ? { attribution } : {}),
    });
    const fields = await this.decryptFields(record);
    await this.deps.store.markRetrieved(reference, this.now());
    await this.recordAudit(accountId, VAULT_AUDIT_TYPES.retrieved, {
      reference,
      purpose,
      requester: "user",
      ...(attribution !== undefined ? { attribution } : {}),
      outcome: "success",
    });
    return fields;
  }

  // Approval-gated AGENT reveal — the only path that hands a raw credential
  // value back to an agent. The caller must already have verified a
  // passkey-signed fetch approval bound to this exact (account, credential);
  // this method performs no authorization of its own beyond account scoping,
  // which is why nothing but the fetch-approval route may call it. Counted
  // against the plaintext-retrieval ceiling enforced by retrieveInternal.
  //
  // `approvedFieldNames` is the EXACT field set the human signed for, and the
  // filtering happens here rather than in the caller so the audit row states
  // what was actually disclosed: a caller-side filter would let the vault log
  // `success` for a disclosure that ended up empty. Every outcome this method
  // can produce — the credential vanished between approval and claim, its
  // field set moved, or the fields went out — writes exactly one purpose
  // `reveal` row carrying the approval id and never a value.
  async revealForApprovedFetch(
    reference: string,
    accountId: string,
    approvalId: string,
    approvedFieldNames: readonly string[],
    approverAccountId: string,
    attribution: VaultAuditAttribution,
  ): Promise<Record<string, string>> {
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      // The approval is already spent by the time we get here, so this cannot
      // be left unaudited: retrieveInternal's own missing-credential branch
      // never runs for an account mismatch, and a 404 with no ledger row would
      // make "every fetch outcome is audited" false.
      await this.recordAudit(accountId, VAULT_AUDIT_TYPES.retrieved, {
        reference,
        purpose: VAULT_REVEAL_PURPOSE,
        requester: "agent",
        attribution,
        outcome: "missing_credential",
        approval_id: approvalId,
        approver_account_id: approverAccountId,
      });
      throw new CredentialNotFoundError(reference);
    }
    return this.retrieveInternal({
      reference,
      purpose: VAULT_REVEAL_PURPOSE,
      requester: "agent",
      signingDeviceId: null,
      assertion: null,
      approvalId,
      approverAccountId,
      discloseFields: approvedFieldNames,
      attribution,
    });
  }

  async delete(
    reference: string,
    accountId: string,
    requester: VaultRequester = "user",
    attribution?: VaultAuditAttribution,
  ): Promise<void> {
    const existing = await this.deps.store.findActive(reference);
    if (existing === null || existing.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    await this.deps.store.softDelete(reference, this.now());
    await this.recordAudit(accountId, VAULT_AUDIT_TYPES.deleted, {
      reference,
      requester,
      ...(typeof existing.metadata.service === "string"
        ? { service: existing.metadata.service }
        : {}),
      label: existing.label,
      ...(attribution !== undefined ? { attribution, purpose: attribution.purpose } : {}),
    });
  }

  // Web-only integrity check: confirm the credential's encrypted
  // envelope still decrypts under the current KMS keyring + DEK chain,
  // WITHOUT returning the secret or calling upstream. Catches silent rot
  // — a credential orphaned by a botched master-key rotation, or a row
  // whose envelope no longer authenticates. Does not mark a retrieval or
  // count toward the rate limit: it's an integrity probe, not a use.
  async checkHealth(reference: string, accountId: string): Promise<VaultHealthResult> {
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    try {
      const fields = await this.decryptFields(record);
      return {
        reference,
        healthy: true,
        field_count: Object.keys(fields).length,
        algorithm: record.algorithm,
      };
    } catch (err) {
      return {
        reference,
        healthy: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Undelete: bring a soft-deleted credential back to active, account-
  // scoped + audited. Idempotent if it's already active. Refuses (409)
  // if restoring would collide with a live (service,label) twin — the
  // one-active-per-slot invariant the upsert path relies on.
  async restore(
    reference: string,
    accountId: string,
    attribution?: VaultAuditAttribution,
  ): Promise<void> {
    const rec = await this.deps.store.findByReferenceIncludingDeleted(reference);
    if (rec === null || rec.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    if (rec.deleted_at === null) return; // already active — no-op
    const service = typeof rec.metadata.service === "string" ? rec.metadata.service : "";
    try {
      await this.deps.store.restore(reference);
    } catch (error) {
      if (error instanceof CredentialSlotConflictError) {
        throw new RestoreConflictError(reference, service, rec.label);
      }
      throw error;
    }
    await this.recordAudit(accountId, VAULT_AUDIT_TYPES.restored, {
      reference,
      requester: "user",
      ...(attribution !== undefined ? { attribution, purpose: attribution.purpose } : {}),
    });
  }

  // use_credential: decrypt fields, hand them + the request to the
  // injected executor (which substitutes ${SECRET.<field>}), return only
  // the upstream response. Host hard-checked against allowed_hosts first.
  // This code path deliberately does not call retrieveInternal: the secret
  // stays inside the API executor, so server-side egress is not subject to
  // the plaintext-retrieval ceiling. The proxy audit below remains required.
  async proxy(
    reference: string,
    accountId: string,
    http: ProxyHttpTemplate,
    executor: ProxyExecutor,
    audit: {
      purpose: string;
      attribution: VaultAuditAttribution;
      grant_id?: string;
    } = fallbackProxyAttribution(),
  ): Promise<ProxyResponse> {
    const record = await this.deps.store.findActive(reference);
    if (record === null || record.account_id !== accountId) {
      throw new CredentialNotFoundError(reference);
    }
    return this.proxyRecord(record, accountId, http, executor, audit);
  }

  async proxyResolvedCredential(
    record: CredentialRecord,
    accountId: string,
    http: ProxyHttpTemplate | ((current: CredentialRecord) => ProxyHttpTemplate),
    executor: ProxyExecutor,
    audit: {
      purpose: string;
      attribution: VaultAuditAttribution;
      grant_id?: string;
    } = fallbackProxyAttribution(),
  ): Promise<ProxyResponse> {
    const current = await this.deps.store.findActive(record.reference);
    if (current === null || current.account_id !== accountId) {
      throw new CredentialNotFoundError(record.reference);
    }
    return this.proxyRecord(
      current,
      accountId,
      typeof http === "function" ? http(current) : http,
      executor,
      audit,
    );
  }

  private async proxyRecord(
    record: CredentialRecord,
    accountId: string,
    http: ProxyHttpTemplate,
    executor: ProxyExecutor,
    audit: { purpose: string; attribution: VaultAuditAttribution; grant_id?: string },
  ): Promise<ProxyResponse> {
    const reference = record.reference;
    const targetHost = safeHost(http.url);
    // Only an explicit *.domain entry includes the apex and its subdomains.
    // A bare host remains exact, including on credentials stored before this form existed.
    if (
      targetHost === null ||
      !record.allowed_hosts.some(
        (entry) =>
          entry === targetHost ||
          (entry.startsWith("*.") &&
            getDomain(entry.slice(2), { allowPrivateDomains: true }) !== null &&
            (targetHost === entry.slice(2) || targetHost.endsWith(`.${entry.slice(2)}`))),
      )
    ) {
      await this.recordProxyAudit(accountId, VAULT_AUDIT_TYPES.proxyRejected, {
        reference,
        requester: "agent",
        ...audit,
        ...(targetHost !== null ? { target_host: targetHost } : {}),
      });
      throw new AllowlistViolationError(reference, targetHost);
    }
    const fields = await this.decryptFields(record);
    const startedAt = this.now().getTime();
    try {
      const response = await executor({ accountId, http, fields });
      const receivedAt = this.now();
      const payload = {
        reference,
        requester: "agent" as const,
        ...audit,
        target_host: targetHost,
        response_status: response.status,
        response_size: Buffer.byteLength(response.body, "utf8"),
        upstream_duration_ms: receivedAt.getTime() - startedAt,
      };
      const markRetrieved = () =>
        this.runProxyAuditSideEffect(() => this.deps.store.markRetrieved(reference, this.now()));
      const recordExecuted = () =>
        this.recordProxyAudit(accountId, VAULT_AUDIT_TYPES.proxyExecuted, payload, receivedAt);
      if (response.bodyComplete !== undefined) {
        await markRetrieved();
        this.recordProxyAuditWhenBodyEnds(
          accountId,
          payload,
          receivedAt,
          startedAt,
          response.bodyComplete,
        );
      } else if (this.deps.proxyAuditFailureMode === "best_effort") {
        await Promise.all([markRetrieved(), recordExecuted()]);
      } else {
        await markRetrieved();
        await recordExecuted();
      }
      return response;
    } catch (err) {
      await this.recordProxyAudit(accountId, VAULT_AUDIT_TYPES.proxyExecuted, {
        reference,
        requester: "agent",
        ...audit,
        target_host: targetHost,
        upstream_duration_ms: this.now().getTime() - startedAt,
        proxy_error: err instanceof Error ? err.message : String(err),
        proxy_error_class: proxyErrorClass(err),
      });
      throw err;
    }
  }

  // Web-only: the account's audit trail (who-touched-my-keys timeline).
  // Read-through to the audit store; payloads never carry secret values.
  async listAudit(accountId: string, opts?: VaultAuditListOptions): Promise<VaultAuditRecord[]> {
    return this.deps.audit.list(accountId, opts);
  }

  async listProxyDailyTotals(
    accountId: string,
    opts?: { before?: Date; reference?: string; limit?: number },
  ) {
    return this.deps.audit.listProxyDailyTotals?.(accountId, opts) ?? [];
  }

  // GDPR data export: the complete metadata + audit trail the vault holds
  // for an account. NEVER includes secret values or the encrypted
  // envelope — only the non-secret metadata (field NAMES, hosts, counts,
  // timestamps) plus the full audit history.
  async exportAccount(accountId: string): Promise<VaultAccountExport> {
    const credentials = await this.deps.store.listByAccountIncludingDeleted(accountId);
    const [audit, proxyDailyTotals] = await Promise.all([
      this.deps.audit.exportAll(accountId),
      this.deps.audit.exportProxyDailyTotals?.(accountId) ?? Promise.resolve([]),
    ]);
    return {
      account_id: accountId,
      credentials: credentials.map((c) => ({
        id: c.id,
        reference: c.reference,
        service: typeof c.metadata.service === "string" ? c.metadata.service : null,
        label: c.label,
        type: c.type,
        env_var_suggestion: c.env_var_suggestion,
        field_names: c.field_names,
        allowed_hosts: c.allowed_hosts,
        retrieval_count: c.retrieval_count,
        last_retrieved_at: c.last_retrieved_at,
        rotated_at: c.rotated_at,
        created_at: c.created_at,
        deleted_at: c.deleted_at,
      })),
      audit_events: audit,
      proxy_daily_totals: proxyDailyTotals,
    };
  }

  // Irreversible account offboarding (GDPR erasure): hard-purge every
  // credential row AND the entire audit trail for the account. Nothing
  // is recoverable after this — the soft-delete + retention path is the
  // forgiving one; this is the right-to-be-forgotten hard one.
  async purgeAccount(
    accountId: string,
  ): Promise<{ credentials_purged: number; audit_purged: number }> {
    const credentials_purged = await this.deps.store.purgeAccount(accountId);
    const audit_purged = await this.deps.audit.purgeAccount(accountId);
    return { credentials_purged, audit_purged };
  }

  // ── private ──────────────────────────────────────────────────

  private async encryptFields(
    reference: string,
    accountId: string,
    fields: Record<string, string>,
  ): Promise<{ ciphertext: Buffer; encrypted_dek: Buffer; account_kek_blob: Buffer }> {
    const aadValue = aadForValue(reference, accountId);
    const aadDek = aadForDek(reference, accountId);
    const kek = generateKey();
    const dek = generateKey();
    const plaintext = Buffer.from(JSON.stringify(fields), "utf8");
    const ciphertext = encryptAesGcm(dek, plaintext, aadValue);
    const encryptedDek = encryptAesGcm(kek, dek, aadDek);
    const accountKekBlob = await this.deps.kms.encrypt(kek);
    kek.fill(0);
    dek.fill(0);
    plaintext.fill(0);
    return { ciphertext, encrypted_dek: encryptedDek, account_kek_blob: accountKekBlob };
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private async decryptFields(record: CredentialRecord): Promise<Record<string, string>> {
    const aadValue = aadForValue(record.reference, record.account_id);
    const aadDek = aadForDek(record.reference, record.account_id);
    const kek = await this.deps.kms.decrypt(record.account_kek_blob);
    const dek = decryptAesGcm(kek, record.encrypted_dek, aadDek);
    const plaintextBuf = decryptAesGcm(dek, record.ciphertext, aadValue);
    const text = plaintextBuf.toString("utf8");
    kek.fill(0);
    dek.fill(0);
    plaintextBuf.fill(0);
    return coerceFieldMap(text);
  }

  private async retrieveInternal(args: {
    reference: string;
    purpose: string;
    requester: VaultRequester;
    signingDeviceId: string | null;
    assertion: DeviceAssertion | null;
    // Set only by the approval-gated reveal, so an auditor reading a
    // purpose=reveal row can find the exact approval that authorized it.
    approvalId?: string;
    // The account whose passkey released the value. Carried on EVERY outcome
    // the reveal can reach, not just the route's `approved` row: a ledger where
    // only the decision names the approver cannot answer "who released this
    // secret?" from the delivery row itself.
    approverAccountId?: string;
    // Set only by the approval-gated reveal: disclose exactly these fields and
    // audit the outcome of THAT, not of the raw decrypt.
    discloseFields?: readonly string[];
    attribution?: VaultAuditAttribution;
  }): Promise<Record<string, string>> {
    const { reference, purpose, requester, signingDeviceId, assertion } = args;
    const approval = {
      ...(args.approvalId === undefined ? {} : { approval_id: args.approvalId }),
      ...(args.approverAccountId === undefined
        ? {}
        : { approver_account_id: args.approverAccountId }),
    };
    const record = await this.deps.store.findActive(reference);
    const accountId = record?.account_id ?? "";

    if (record !== null) {
      await this.enforceRetrievalRateLimit(accountId, {
        reference,
        purpose,
        requester,
        ...(args.attribution !== undefined ? { attribution: args.attribution } : {}),
        signing_device_id: signingDeviceId,
        ...approval,
      });
    }
    if (assertion !== null) {
      const ageMs = this.now().getTime() - Date.parse(assertion.signed_at);
      if (Number.isNaN(ageMs) || ageMs > ASSERTION_MAX_AGE_MS || ageMs < 0) {
        await this.recordAudit(accountId, VAULT_AUDIT_TYPES.retrieved, {
          reference,
          purpose,
          requester,
          ...(args.attribution !== undefined ? { attribution: args.attribution } : {}),
          signing_device_id: signingDeviceId,
          outcome: "stale_assertion",
          ...approval,
        });
        throw new StaleAssertionError(
          `device assertion stale or invalid (age=${Number.isNaN(ageMs) ? "NaN" : ageMs}ms)`,
        );
      }
    }
    if (record === null) {
      await this.recordAudit(accountId, VAULT_AUDIT_TYPES.retrieved, {
        reference,
        purpose,
        requester,
        ...(args.attribution !== undefined ? { attribution: args.attribution } : {}),
        signing_device_id: signingDeviceId,
        outcome: "missing_credential",
        ...approval,
      });
      throw new CredentialNotFoundError(reference);
    }

    const decrypted = await this.decryptFields(record);
    const fields =
      args.discloseFields === undefined
        ? decrypted
        : Object.fromEntries(
            Object.entries(decrypted).filter(([name]) => args.discloseFields!.includes(name)),
          );
    await this.deps.store.markRetrieved(reference, this.now());
    if (args.discloseFields !== undefined && Object.keys(fields).length === 0) {
      await this.recordAudit(record.account_id, VAULT_AUDIT_TYPES.retrieved, {
        reference,
        purpose,
        requester,
        ...(args.attribution !== undefined ? { attribution: args.attribution } : {}),
        signing_device_id: signingDeviceId,
        outcome: "field_set_changed",
        ...approval,
      });
      throw new CredentialFieldsChangedError(Object.keys(decrypted));
    }
    await this.recordAudit(record.account_id, VAULT_AUDIT_TYPES.retrieved, {
      reference,
      purpose,
      requester,
      ...(args.attribution !== undefined ? { attribution: args.attribution } : {}),
      signing_device_id: signingDeviceId,
      outcome: "success",
      ...approval,
    });
    return fields;
  }

  // Per-account plaintext-retrieval rate limit, shared by every path that
  // returns decrypted fields (agent retrieve, runtime retrieve, browser fill,
  // and web/approved reveal). Counts `retrieved` audit rows in the trailing
  // window; on breach it records a rate_limited event and throws. In-API proxy
  // egress is intentionally separate because its executor never returns the
  // secret to the caller.
  private async enforceRetrievalRateLimit(
    accountId: string,
    auditOnLimit: Pick<
      VaultAuditPayload,
      "reference" | "purpose" | "requester" | "signing_device_id" | "approval_id" | "attribution"
    >,
  ): Promise<void> {
    const since = new Date(this.now().getTime() - RATE_LIMIT_WINDOW_MS);
    const count = await this.deps.audit.countRecentRetrievals(accountId, since);
    if (count >= RATE_LIMIT_MAX) {
      await this.recordAudit(accountId, VAULT_AUDIT_TYPES.retrieved, {
        ...auditOnLimit,
        outcome: "rate_limited",
      });
      throw new VaultRateLimitError(accountId);
    }
  }

  private async recordAudit(
    accountId: string,
    type: VaultAuditType,
    payload: VaultAuditEventInput["payload"],
  ): Promise<void> {
    await this.deps.audit.record({ account_id: accountId, type, payload });
  }

  private async recordProxyAudit(
    accountId: string,
    type: VaultAuditType,
    payload: VaultAuditEventInput["payload"],
    at = this.now(),
  ): Promise<void> {
    await this.runProxyAuditSideEffect(() =>
      this.deps.audit.record({ account_id: accountId, type, payload, emitted_at: at }),
    );
  }

  private recordProxyAuditWhenBodyEnds(
    accountId: string,
    payload: VaultAuditPayload,
    at: Date,
    startedAt: number,
    bodyComplete: Promise<ProxyBodyOutcome>,
  ): void {
    const record = (patch: Partial<VaultAuditPayload>) =>
      this.recordProxyAudit(
        accountId,
        VAULT_AUDIT_TYPES.proxyExecuted,
        { ...payload, upstream_duration_ms: this.now().getTime() - startedAt, ...patch },
        at,
      );
    void bodyComplete
      .then(
        (outcome) =>
          record({
            response_size: outcome.bytes,
            ...(outcome.error !== undefined ? { proxy_error: outcome.error } : {}),
            ...(outcome.errorClass !== undefined ? { proxy_error_class: outcome.errorClass } : {}),
            ...(outcome.clientClosed === true ? { client_closed: true } : {}),
          }),
        (err: unknown) =>
          record({
            proxy_error: err instanceof Error ? err.message : String(err),
            proxy_error_class: proxyErrorClass(err),
          }),
      )
      .catch(() => undefined);
  }

  private async runProxyAuditSideEffect(fn: () => Promise<void>): Promise<void> {
    if (this.deps.proxyAuditFailureMode !== "best_effort") {
      await fn();
      return;
    }
    try {
      await fn();
    } catch {
      // Proxy audit/retrieval counters are important telemetry, but under
      // workload egress traffic they must not poison an otherwise successful
      // upstream response. The API process logs request failures at the route
      // layer; this package intentionally stays logger-free.
    }
  }
}

// Decrypted-plaintext → field map, tolerant of the pre-v2 format.
//
// v2 stores ciphertext as JSON.stringify(fields). Credentials written
// before v2 (the single-value era) hold the RAW secret string, which is
// not a JSON object — running JSON.parse on it throws and 500s reveal +
// use_credential. Coerce any non-object plaintext to a single { value }
// field so legacy credentials keep working. A valid v2 payload is always
// a JSON object with at least one string field, so it round-trips
// unchanged; only legacy raw values take the fallback.
export function coerceFieldMap(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { value: text }; // legacy raw secret — not JSON
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { value: text }; // legacy raw secret that parsed as a JSON scalar/array
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  // An object with no string fields isn't a usable field map — treat the
  // whole plaintext as a raw value rather than reveal nothing.
  return Object.keys(out).length > 0 ? out : { value: text };
}

function requesterFromPurpose(purpose: string, fallback: VaultRequester): VaultRequester {
  if (purpose.startsWith("agent:")) return "agent";
  if (purpose.startsWith("user:")) return "user";
  if (purpose.startsWith("system:")) return "system";
  return fallback;
}

function safeHost(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}
