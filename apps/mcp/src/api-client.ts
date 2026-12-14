// The MCP server's HTTP client for apps/api + apps/registry.
//
// The shared, public surface lives in @trusty-squire/sdk (one client for the
// MCP and for apps). This subclass adds what only the local Squire broker may
// call: the payment-card relay, the single-use reveal delivery, browser fill,
// and registry/diagnostic endpoints. Tests inject a mock of this module.

import { randomUUID } from "node:crypto";
import {
  ApiCallError,
  ApiClient as SdkApiClient,
  type ApiClientConfig as SdkApiClientConfig,
  type CredentialFetchApproval as SdkCredentialFetchApproval,
} from "@trusty-squire/sdk";

export {
  ApiCallError,
  installInitiate,
  installPoll,
  type CardMutationApproval,
  type CreateRunResponse,
  type CredentialMutationApproval,
  type InstallInitiateResponse,
  type InstallStatusResponse,
  type ProvisionInput,
  type RunSummary,
  type VaultCredentialSummary,
} from "@trusty-squire/sdk";

export class MissingSessionError extends Error {
  constructor() {
    super(
      "No active Trusty Squire session. Run `npx @trusty-squire/mcp connect --target=<agent>` to set up this machine.",
    );
    this.name = "MissingSessionError";
  }
}

export function isPaymentApprovalTransportTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

const defaultRegistry = "https://registry.trustysquire.ai";

export function registryBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.ADAPTER_REGISTRY_URL ?? defaultRegistry;
}

export function playbookBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.TRUSTY_SQUIRE_REGISTRY_URL ?? registryBaseUrl(env);
}

// The URL override controls discovery only. A separate broker secret pins
// a write credential to one exact HTTPS origin and one local account.
function scopedPlaybookToken(base: string, accountId?: string): string | undefined {
  const raw = process.env.TRUSTY_SQUIRE_PLAYBOOK_AUTH;
  if (!accountId || !raw) return undefined;
  try {
    const url = new URL(base);
    if (url.protocol !== "https:" || url.origin !== base) return undefined;
    const auth = JSON.parse(raw);
    if (
      auth?.origin === base &&
      auth.accountId === accountId &&
      typeof auth.token === "string" &&
      /^tspb_[a-zA-Z0-9_-]{43}$/.test(auth.token)
    ) {
      return auth.token;
    }
  } catch {
    // Do not include parser errors containing secret material.
  }
  return undefined;
}

export interface PlaybookDraft {
  domain: string;
  verb: string;
  title: string;
  notes: string;
  code: string;
  allowed_origins: string[];
}

export interface Playbook extends PlaybookDraft {
  id: string;
  version: number;
  runs_succeeded: number;
  runs_failed: number;
  status: "active" | "superseded" | "demoted";
  consecutive_failures: number;
  signed_at: string;
  signed_by: string;
  signature: string;
}

export interface ApiClientConfig extends SdkApiClientConfig {
  registryBaseUrl: string;
  playbookBaseUrl?: string;
  playbookConsent?: () => Promise<boolean>;
  // Account identifier — sent as `x-account-id` to the registry,
  // which uses it for scoping (extract-failure snapshots, skill
  // uploads, etc.). Optional because dev/test MCPs may not yet have
  // a paired account; the registry falls back to "anonymous"
  // when this header is missing.
  accountId?: string;
  /** Local broker's paired machine token (`tsm_...`) used for takeover relay calls and verified playbook writes. */
  machineToken?: string;
}

// fetch_credential's approval record. `fields` is present ONLY on the single
// delivery that follows a passkey-signed approval; every other status carries
// no value at all.
export interface CredentialFetchApproval extends SdkCredentialFetchApproval {
  fields?: Record<string, string>;
  fetched_at?: string;
}

export interface DirectoryEntry {
  service: string;
  latest_version: string;
  display_name: string;
  category: string;
  homepage: string;
  description: string | null;
}

export interface UsageResponse {
  monthly?: { spent_cents: number; budget_cents: number; remaining_cents: number };
  daily?: { spent_cents: number; silent_max_cents: number };
  mandate_id?: string;
  decisions: { month_calls: number; month_input_tokens: number; month_output_tokens: number };
}

export interface PaymentApproval {
  id: string;
  status: "pending" | "approved" | "denied" | "expired";
  merchant: string;
  checkout_origin: string;
  amount_cents: number;
  currency: string;
  nonce: string;
  // null for a card-less JIT approval until the add-card ceremony binds one.
  card_ref: string | null;
  operator_pubkey: string;
  account_binding: string;
  jws: string | null;
  sealed_card: string | null;
  expires_at: string;
}

export interface HeightenedAuthNotificationInput {
  service: string;
  attempt_id: string;
  challenge_revision: string;
  digit: string | null;
  /** `captcha`: a captcha Squire could not clear needs the owner to complete it. */
  prompt_kind?: "number_match" | "tap_confirm" | "unreadable" | "captcha";
  /** Live browser share link the owner opens to complete a `captcha` prompt. */
  share_url?: string;
  /** Broker-observed page origin for authenticated CAPTCHA takeover relay. */
  real_origin?: string;
  /** Broker-resolved browser profile identifier. */
  profile_id?: string;
  observed_at: string;
  expires_at: string | null;
  window_seconds: number;
}

export interface AccountBrowserProxyResponse {
  configured: boolean;
  display_server: string | null;
  has_credentials: boolean;
  proxy_url?: string | null;
}

export interface AccountPreferencesResponse {
  preferences: {
    registry_enabled: boolean;
    consent_operator_inbox_otp: boolean;
    revision: number;
  };
}

export function parseAccountPreferencesResponse(raw: unknown): AccountPreferencesResponse {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid account preferences response");
  }
  const prefs = (raw as { preferences?: unknown }).preferences;
  if (prefs === null || typeof prefs !== "object" || Array.isArray(prefs)) {
    throw new Error("Invalid account preferences response");
  }
  const record = prefs as Record<string, unknown>;
  if (
    typeof record.registry_enabled !== "boolean" ||
    typeof record.consent_operator_inbox_otp !== "boolean" ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0
  ) {
    throw new Error("Invalid account preferences response");
  }
  return {
    preferences: {
      registry_enabled: record.registry_enabled,
      consent_operator_inbox_otp: record.consent_operator_inbox_otp,
      revision: record.revision,
    },
  };
}

export interface HeightenedAuthNotificationResult {
  sent: boolean;
  deduped: boolean;
  attempt_id: string;
  challenge_revision: string;
  relay_url?: string;
  takeover_attempt_id?: string;
  delivery: {
    channel: "telegram" | "email" | null;
    status: "sent" | "failed";
    error?: string;
  };
}

export interface HumanTakeoverNotificationInput {
  prompt_kind: "human_takeover";
  /** Optional broker-generated URL-safe attempt ID known before dispatch so handback can revoke mid-flight. */
  attempt_id?: string;
  service: string;
  profile_id: string;
  session_id: string;
  registrable_origin: string;
  real_origin: string;
  upstream_ticket_url: string;
  expires_at: string;
  quoted_reason?: string;
  notify_channel?: "none" | "auto" | "telegram" | "email";
}

export interface HumanTakeoverNotificationResult {
  sent: boolean;
  deduped: boolean;
  attempt_id: string;
  relay_url: string;
  expires_at: string;
  delivery: {
    channel: "telegram" | "email" | null;
    status: "sent" | "failed";
    error?: string;
  };
}

export class ApiClient extends SdkApiClient {
  get accountId(): string | undefined {
    return this.mcpConfig.accountId;
  }

  async canPublishPlaybooks(): Promise<boolean> {
    try {
      if (this.mcpConfig.playbookConsent !== undefined) {
        return (await this.mcpConfig.playbookConsent()) === true;
      }
      const res = await this.getAccountPreferences({ timeoutMs: 3_000 });
      return res?.preferences?.registry_enabled === true;
    } catch {
      return false;
    }
  }

  private async playbookRequest<T>(path: string, body?: object): Promise<T> {
    const headers: Record<string, string> = {};
    const base = (this.mcpConfig.playbookBaseUrl ?? this.mcpConfig.registryBaseUrl).replace(
      /\/+$/,
      "",
    );
    if (body) {
      const token =
        base === defaultRegistry
          ? this.mcpConfig.machineToken
          : scopedPlaybookToken(base, this.mcpConfig.accountId);
      if (!token) throw new Error("No playbook write authorization for this registry and account.");
      headers["Content-Type"] = "application/json";
      headers.Authorization = "Bearer " + token;
    }
    const response = await this.fetchImpl(base + "/v2/playbooks" + path, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`Playbook registry request failed (HTTP ${response.status})`);
    return (await response.json()) as T;
  }

  async lookupPlaybooks(domain: string, verb?: string) {
    const query = new URLSearchParams({ domain });
    if (verb) query.set("verb", verb);
    const data = await this.playbookRequest<{ playbooks: Playbook[] }>("?" + query);
    if (!Array.isArray(data.playbooks)) throw new Error("Invalid registry response");
    return data.playbooks.map((entry) => ({ ...entry, runId: randomUUID() }));
  }

  publishPlaybook(input: PlaybookDraft) {
    return this.playbookRequest<{ playbook: Playbook }>("", input);
  }

  reportPlaybookOutcome(id: string, runId: string, outcome: "ok" | "failed", reason?: string) {
    return this.playbookRequest<{
      status: string;
      runs_succeeded: number;
      runs_failed: number;
      consecutive_failures: number;
    }>("/" + encodeURIComponent(id) + "/outcome", { outcome, reason, run_id: runId });
  }

  constructor(private readonly mcpConfig: ApiClientConfig) {
    super(mcpConfig);
  }

  // ── Payments: the broker's card relay (never part of the SDK) ──

  async createPaymentApproval(input: {
    merchant: string;
    checkout_origin: string;
    amount_cents: number;
    currency: string;
    // Absent = card-less JIT approval; the card is bound later via
    // POST /v1/pay/approvals/:id/bind-card. JSON.stringify drops the key when
    // it is undefined, so the server sees no card_ref.
    card_ref?: string;
    operator_pubkey: string;
    item: string;
    reason: string;
  }): Promise<{
    id: string;
    nonce: string;
    agent: string;
    account_binding: string;
    expires_at: string;
  }> {
    return this.post("/v1/pay/approvals", input);
  }

  async getPaymentApproval(
    id: string,
    candidateRead: boolean | "immediate" | "peek" | "wait-peek" | "wait-decision-peek" = false,
    waitMs?: number,
    transportTimeoutMs?: number,
    cancellation?: AbortSignal,
  ): Promise<PaymentApproval> {
    const query =
      candidateRead === true
        ? "?wait_for_submission=1"
        : candidateRead === "immediate"
          ? "?read_submission=1"
          : candidateRead === "peek"
            ? "?peek_submission=1"
            : candidateRead === "wait-peek"
              ? "?wait_for_submission=1&peek_submission=1"
              : candidateRead === "wait-decision-peek"
                ? "?wait_for_decision=1&peek_submission=1"
                : "";
    const boundedWait =
      waitMs === undefined
        ? ""
        : `${query.length === 0 ? "?" : "&"}wait_ms=${Math.max(0, Math.floor(waitMs))}`;
    const timeout =
      transportTimeoutMs === undefined
        ? undefined
        : AbortSignal.timeout(Math.max(1, Math.floor(transportTimeoutMs)));
    const signal =
      timeout && cancellation
        ? AbortSignal.any([timeout, cancellation])
        : (timeout ?? cancellation);
    return this.get(`/v1/pay/approvals/${encodeURIComponent(id)}${query}${boundedWait}`, signal);
  }

  async confirmPaymentApproval(
    id: string,
    submission: { jws: string; sealed_card: string },
  ): Promise<{ status: "verified" | "approved" }> {
    // Send exactly the schema fields: callers pass wider candidate objects
    // (extra card_ref), and the server validates this body strictly — an
    // excess key leaking into the wire body 400'd every confirm (Aug 2026).
    return this.post(`/v1/pay/approvals/${encodeURIComponent(id)}/confirm`, {
      jws: submission.jws,
      sealed_card: submission.sealed_card,
    });
  }

  async getPaymentConfig(): Promise<{ vouchflow_audience?: string }> {
    return this.get("/v1/pay/config");
  }

  /** Fetch the account's default browser proxy URL from GET /v1/account/proxy. */
  async getBrowserProxy(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<AccountBrowserProxyResponse> {
    const timeoutMs = options?.timeoutMs ?? 3_000;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Browser proxy lookup timed out"));
    }, timeoutMs);
    const onCallerAbort = (): void => {
      controller.abort(options?.signal?.reason ?? new Error("Browser proxy lookup aborted"));
    };
    if (options?.signal !== undefined) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        onCallerAbort();
      } else {
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    try {
      const res = await this.fetchImpl(`${this.config.apiBaseUrl}/v1/account/proxy`, {
        method: "GET",
        headers: this.headers(),
        signal: controller.signal,
      });
      return (await this.handleResponse(
        res,
        "GET",
        "/v1/account/proxy",
      )) as AccountBrowserProxyResponse;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  /** Fetch live account preferences from GET /v1/mcp/install/preferences. */
  async getAccountPreferences(options?: {
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<AccountPreferencesResponse> {
    const timeoutMs = options?.timeoutMs ?? 3_000;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Account preferences lookup timed out"));
    }, timeoutMs);
    const onCallerAbort = (): void => {
      controller.abort(
        options?.signal?.reason ?? new Error("Account preferences lookup aborted"),
      );
    };
    if (options?.signal !== undefined) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        onCallerAbort();
      } else {
        options.signal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }
    try {
      const res = await this.fetchImpl(`${this.config.apiBaseUrl}/v1/mcp/install/preferences`, {
        method: "GET",
        headers: this.headers(),
        signal: controller.signal,
      });
      const raw: unknown = await this.handleResponse(
        res,
        "GET",
        "/v1/mcp/install/preferences",
      );
      return parseAccountPreferencesResponse(raw);
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onCallerAbort);
    }
  }

  async notifyThreeDs(
    approvalId: string,
    mode: "detected_challenge" | "possible_out_of_band",
  ): Promise<{ sent: boolean }> {
    return this.post(`/v1/pay/approvals/${encodeURIComponent(approvalId)}/notify-3ds`, { mode });
  }

  async notifyHeightenedAuth(
    input: HeightenedAuthNotificationInput,
    signal?: AbortSignal,
  ): Promise<HeightenedAuthNotificationResult> {
    const url = `${this.mcpConfig.apiBaseUrl}/v1/notify/heightened-auth`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.brokerHeaders(input.attempt_id),
      body: JSON.stringify(input),
      ...(signal !== undefined ? { signal } : {}),
    });
    return (await this.handleResponse(
      res,
      "POST",
      "/v1/notify/heightened-auth",
    )) as HeightenedAuthNotificationResult;
  }

  async notifyHumanTakeover(
    input: HumanTakeoverNotificationInput,
    signal?: AbortSignal,
  ): Promise<HumanTakeoverNotificationResult> {
    const url = `${this.mcpConfig.apiBaseUrl}/v1/notify/heightened-auth`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.brokerHeaders(input.session_id),
      body: JSON.stringify(input),
      ...(signal !== undefined ? { signal } : {}),
    });
    return (await this.handleResponse(
      res,
      "POST",
      "/v1/notify/heightened-auth",
    )) as HumanTakeoverNotificationResult;
  }

  async updateTakeoverUpstream(
    attemptId: string,
    sessionId: string,
    upstreamTicketUrl: string,
    expiresAt?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const url = `${this.mcpConfig.apiBaseUrl}/v1/takeovers/${encodeURIComponent(attemptId)}/upstream`;
    const res = await this.fetchImpl(url, {
      method: "PATCH",
      headers: this.brokerHeaders(sessionId),
      body: JSON.stringify({
        session_id: sessionId,
        upstream_ticket_url: upstreamTicketUrl,
        ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
      }),
      ...(signal !== undefined ? { signal } : {}),
    });
    await this.handleResponse(res, "PATCH", `/v1/takeovers/${attemptId}/upstream`);
  }

  async revokeTakeover(
    attemptId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly revoked: boolean }> {
    const url = `${this.mcpConfig.apiBaseUrl}/v1/takeovers/${encodeURIComponent(attemptId)}/revoke`;
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: this.brokerHeaders(sessionId),
      body: JSON.stringify({ session_id: sessionId }),
      ...(signal !== undefined ? { signal } : {}),
    });
    const data = (await this.handleResponse(
      res,
      "POST",
      `/v1/takeovers/${attemptId}/revoke`,
    )) as { revoked?: unknown } | undefined;
    return { revoked: data?.revoked === true };
  }

  async auditPayment(input: {
    merchant: string;
    amount_cents: number;
    currency: string;
    last4: string;
    status: string;
    mandate_id?: string;
    // The vault card reference the charge attempt was bound to — never the
    // raw PAN. Optional: only the caller-placed-charge-attempt audit event
    // (operate_act's place-order guard) currently supplies it.
    card_ref?: string;
    approval_id?: string;
  }): Promise<{ id: string }> {
    return this.post("/v1/vault/payments/audit", {
      merchant: input.merchant,
      amountCents: input.amount_cents,
      currency: input.currency,
      last4: input.last4,
      status: input.status,
      ...(input.mandate_id !== undefined ? { mandateId: input.mandate_id } : {}),
      ...(input.card_ref !== undefined ? { cardRef: input.card_ref } : {}),
      ...(input.approval_id !== undefined ? { approvalId: input.approval_id } : {}),
    });
  }

  // ── fetch_credential delivery: the single-use reveal (never part of the SDK) ──

  async createExternalCredentialFetchApproval(input: {
    external_provider: "1password" | "bitwarden";
    external_account?: string;
    reference: string;
    field?: string;
    reason?: string;
  }): Promise<CredentialFetchApproval> {
    return this.post("/v1/vault/fetch-approvals", input);
  }

  async getCredentialFetchApproval(id: string): Promise<CredentialFetchApproval> {
    return this.get(`/v1/vault/fetch-approvals/${encodeURIComponent(id)}`);
  }

  // Platform Jev — POST /v1/decide. Returns the upstream HTTP status and body
  // verbatim (including 503/529/422) so askJev's retry path can read them the
  // same way it reads a vault-proxied TypeSafe response.
  async decide(
    state: string,
    questions: Record<string, unknown>,
  ): Promise<{ status: number; body: string }> {
    const res = await this.fetchImpl(`${this.config.apiBaseUrl}/v1/decide`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ state, questions }),
    });
    return { status: res.status, body: await res.text() };
  }

  async browserFillCredential(input: {
    reference?: string;
    service?: string;
    current_host: string;
    fields: string[];
    encrypted_response_public_key: string;
  }): Promise<{ reference: string; encrypted_fields: Record<string, string> }> {
    return this.post("/v1/vault/browser-fill", input);
  }

  async browserOtp(input: {
    reference?: string;
    service?: string;
    name?: string;
    current_host: string;
    encrypted_response_public_key: string;
    approval_id?: string;
    reason?: string;
  }): Promise<
    | {
        status: "available";
        reference: string;
        encrypted_code: string;
        valid_until: string;
        period: number;
      }
    | {
        status: "approval_pending";
        reference: string;
        approval_id: string;
        approval_url: string;
        expires_at: string;
      }
    | {
        status: "denied" | "expired";
        reference: string;
        approval_id?: string;
        reason?: string;
      }
    | {
        status: "unavailable";
        reference?: string;
        reason?: string;
      }
    | {
        status: "ambiguous";
        candidate_count?: number;
        reason?: string;
      }
  > {
    return this.post("/v1/vault/browser-otp", input);
  }

  async enrollTotp(input: {
    reference?: string;
    service?: string;
    name?: string;
    totp_secret: string;
    current_host?: string;
  }): Promise<{
    reference: string;
    service: string | null;
    label: string;
    field_names: string[];
    rotated_at: string;
    has_totp: true;
    require_vouchflow_for_2fa: false;
  }> {
    return this.post("/v1/vault/credentials/totp", input);
  }

  // ── Subscriptions ─────────────────────────────────────────

  async listSubscriptions(): Promise<{ subscriptions: unknown[] }> {
    return this.get<{ subscriptions: unknown[] }>("/v1/subscriptions");
  }

  async cancelSubscription(id: string): Promise<unknown> {
    const res = await this.fetchImpl(
      `${this.config.apiBaseUrl}/v1/subscriptions/${encodeURIComponent(id)}`,
      { method: "DELETE", headers: this.headers() },
    );
    return this.handleResponse(res, "DELETE", `/v1/subscriptions/${id}`);
  }

  // ── Usage ─────────────────────────────────────────────────

  async getUsage(): Promise<UsageResponse> {
    return this.get<UsageResponse>("/v1/usage");
  }

  // ── Service directory ─────────────────────────────────────

  async listServices(category?: string): Promise<{ adapters: DirectoryEntry[] }> {
    const url =
      category !== undefined
        ? `${this.mcpConfig.registryBaseUrl}/adapters?category=${encodeURIComponent(category)}`
        : `${this.mcpConfig.registryBaseUrl}/adapters`;
    const res = await this.fetchImpl(url, { method: "GET" });
    return (await this.handleResponse(res, "GET", url)) as { adapters: DirectoryEntry[] };
  }

  // ── Vault fetch proxy with opt-in response echo redaction ──

  async fetchWithVaultProxy(
    input: Parameters<SdkApiClient["useCredential"]>[0] & {
      policy?: {
        routes?: ReadonlyArray<{
          host: string;
          paths?: readonly string[];
          path_prefixes?: readonly string[];
          methods?: readonly string[];
        }>;
        route_layers?: ReadonlyArray<
          ReadonlyArray<{
            host: string;
            paths?: readonly string[];
            path_prefixes?: readonly string[];
            methods?: readonly string[];
          }>
        >;
        allowed_host_layers?: ReadonlyArray<readonly string[]>;
        allowed_methods?: readonly string[];
        max_redirects?: number;
        cross_origin_redirect_policy?: "refuse" | "strip_auth";
        max_response_bytes?: number;
        timeout_ms?: number;
        strict_address_blocking?: boolean;
      };
    },
  ): Promise<Awaited<ReturnType<SdkApiClient["useCredential"]>>> {
    return this.post("/v1/vault/use", { ...input, redact_echoes: true });
  }

  // ── Internal HTTP helpers ─────────────────────────────────

  protected override headers(): Record<string, string> {
    const h = super.headers();
    // The registry scopes its reads to `x-account-id`. Main API
    // ignores unknown headers, so it's safe to always send.
    if (this.mcpConfig.accountId !== undefined) {
      h["x-account-id"] = this.mcpConfig.accountId;
    }
    return h;
  }

  private brokerHeaders(sessionId?: string): Record<string, string> {
    const h = this.headers();
    if (this.mcpConfig.machineToken !== undefined && this.mcpConfig.machineToken.length > 0) {
      h["x-machine-token"] = this.mcpConfig.machineToken;
    }
    if (sessionId !== undefined && sessionId.length > 0) {
      h["x-broker-session-id"] = sessionId;
    }
    return h;
  }
}

// ── Machine-token issuance ─────────────────────────────────
// The MCP install CLI calls /v1/install to mint a machine_token for
// the bot's operator inbox-OTP use. The machine_token is not the
// user's auth — it's a bot-internal credential — and it gets bound to
// the user's account immediately after via the install-claim flow.

export interface MachineInstallResponse {
  machine_token: string;
  message?: string;
}

// Shape of the optional asn block we send on install. Matches the
// `AsnInfo` returned by the bundled bot (`src/bot/asn.ts`) but flattened
// to the wire fields the API actually persists.
export interface InstallAsnPayload {
  ip: string;
  asn: string | null;
  org: string | null;
  country: string | null;
  class: "residential" | "datacenter" | "unknown";
}

export async function issueMachineToken(
  apiBaseUrl: string,
  fetchImpl: typeof fetch = fetch,
  asn?: InstallAsnPayload,
  timeoutMs = 30000,
): Promise<MachineInstallResponse> {
  // Bound the request. With no timeout, a cold-starting API (Fly auto-stop) or a
  // stalled mobile connection hung `connect` indefinitely at "Issuing machine
  // token" — 30s is generous enough for a cold start but fails LOUDLY (retryable)
  // instead of hanging forever.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const init: RequestInit = { method: "POST", signal: controller.signal };
  if (asn !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify({ asn });
  }
  try {
    const res = await fetchImpl(`${apiBaseUrl}/v1/install`, init);
    if (!res.ok) throw new ApiCallError(res.status, "install_failed", "machine install failed");
    return (await res.json()) as MachineInstallResponse;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new ApiCallError(
        0,
        "install_timeout",
        `machine install timed out after ${timeoutMs}ms — the API may be waking up; re-run connect`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Register (or refresh on tunnel recovery) a ceremony's ShareGateway ticket URL
 * under a short redirect (`https://trustysquire.ai/c/<code>`). Best-effort:
 * older APIs (404), transient errors, or timeouts return `null` so `connect`
 * falls back cleanly to the direct ShareGateway URL.
 */
export async function registerInstallShareUrl(
  apiBaseUrl: string,
  setupCode: string,
  handoffCapability: string,
  upstreamUrl: string,
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  timeoutMs = 5_000,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  try {
    const base = apiBaseUrl.replace(/\/+$/, "");
    const res = await fetchImpl(
      `${base}/v1/mcp/install/${encodeURIComponent(setupCode)}/share-url`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-handoff-capability": handoffCapability,
        },
        body: JSON.stringify({ upstream_url: upstreamUrl }),
        signal: controller.signal,
      },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.short_url !== "string" || body.short_url.trim().length === 0) return null;
    try {
      const parsed = new URL(body.short_url.trim());
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
      return parsed.toString();
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
