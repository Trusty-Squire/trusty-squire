// Setup-token store for the MCP install handshake.
//
// Lifecycle (single-tier auth):
//   1. CLI POSTs /v1/mcp/install/initiate (no auth) → server mints a
//      setup token (base64url 32 bytes), returns it to the CLI as
//      `setup_code` plus the browser confirm URL.
//   2. Browser hits /install?token=<>, PWA POSTs /v1/mcp/install/:code/
//      claim with the user's web session. Server creates an
//      AgentSession and stashes the raw bearer on the setup record.
//   3. The broker daemon polls GET /v1/mcp/install/:code/status. Once
//      `claimed`, the response carries the raw bearer exactly once;
//      subsequent polls report `delivered` without it.
//   4. The wizard's Finish POSTs /v1/mcp/install/:code/finish, which sets
//      `finished_at`; /status reports it as `finished`.
//
// 10-minute TTL; single-use claim. The model name is "PairingToken"
// for now — internal-only, can be renamed in a follow-up DB migration.

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";

const TOKEN_BYTES = 32;
const PAIR_TTL_MS = 10 * 60 * 1000;

export type PairingStatus = "pending" | "claimed" | "expired" | "delivered";

export interface InstallBranding {
  app_name: string | null;
  app_domain: string | null;
  app_icon: string | null;
}

export interface ConsumedHandoffToken {
  account_id: string;
  is_ceremony_finish: boolean;
  agent_identity: string | null;
  app_name: string | null;
  app_domain: string | null;
  app_icon: string | null;
}

export interface PairingTokenRecord {
  token: string;
  created_at: Date;
  expires_at: Date;
  status: PairingStatus;
  // Captured at /initiate so the pair page can show "Trusty Squire wants
  // to pair with [Claude Code on this machine]" before the user signs.
  // Optional — the CLI may not always know which agent it's running as.
  agent_identity: string | null;
  // Optional co-branding metadata provided by SDK apps at /initiate.
  app_name?: string | null;
  app_domain?: string | null;
  app_icon?: string | null;
  // Set when the PWA claims the token. The CLI's status poll surfaces
  // it ONCE (status flips to `delivered` after the first delivery).
  agent_session_raw_token: string | null;
  account_id: string | null;
  // Machine token declared by the CLI at /initiate. On /claim the
  // server binds it to the authenticating account so the bot's
  // inbox-OTP calls credit the right account.
  machine_token: string | null;
  // Browser-side install choices. These ride back to the CLI with the
  // one-time agent token so the local MCP config matches what the user
  // chose in the web wizard.
  registry_enabled: boolean | null;
  consent_operator_inbox_otp: boolean | null;
  // Google OAuth identity email verified in the browser session that claimed
  // this setup code, carried so profile recency advances the Google account
  // that actually authenticated rather than the Trusty Squire account email.
  google_email: string | null;
  // Set when the person presses Finish in the wizard: they are done with the
  // sign-in window, so the broker may close it.
  finished_at: Date | null;
  // Single-use 5-minute handoff token minted on finish so the user's real
  // browser can open /install/channels without a second Google sign-in.
  handoff_token?: string | null;
  handoff_expires_at?: Date | null;
  handoff_consumed_at?: Date | null;
  // SHA-256 hash of the short-lived, install-scoped broker capability minted at
  // /initiate so only the broker that initiated this install (never an ordinary
  // agent session) can retrieve handoff_url after Finish.
  handoff_capability_hash?: string | null;
  // Short ceremony redirect (`https://trustysquire.ai/c/<code>` -> broker
  // ShareGateway ticket URL). Same lifetime and finish state as this token.
  share_short_code?: string | null;
  share_upstream_url?: string | null;
}

export interface PairingTokenStore {
  insert(record: PairingTokenRecord): Promise<void>;
  find(token: string): Promise<PairingTokenRecord | null>;
  claim(
    token: string,
    accountId: string,
    rawAgentToken: string,
    now: Date,
    preferences?: InstallPreferences,
  ): Promise<boolean>;
  // Marks the record as delivered after the CLI has fetched the raw
  // agent token exactly once. Returns the raw token; subsequent calls
  // return null.
  deliverAndMarkUsed(token: string, now: Date): Promise<string | null>;
  // Records Finish on a claimed or delivered record. Returns false when the
  // record is missing or has not been claimed.
  markFinished(token: string, now: Date): Promise<boolean>;
  // Atomically records Finish AND stores the single-use handoff token in one
  // write, enforcing install expiry (`now <= expires_at`) and account ownership.
  // Returns the stored handoff token (existing if already finished, null if
  // already consumed).
  finishAndIssueHandoff?(
    token: string,
    accountId: string,
    now: Date,
    handoffToken: string,
    handoffExpiresAt: Date,
  ): Promise<
    | { status: "ok"; account_id: string; handoff_token: string | null }
    | { status: "expired" }
    | { status: "not_claimed" }
    | { status: "forbidden" }
    | { status: "not_found" }
  >;
  // Issue (or return existing) single-use handoff token for a claimed/delivered
  // install so the user's real browser can open /install/channels.
  issueHandoffToken?(token: string, handoffToken: string, expiresAt: Date): Promise<string | null>;
  // Atomically consume a valid, unexpired, unused handoff token and return the
  // owning account id plus whether it originated from an initiated + claimed
  // install ceremony (vs a synthetic /handoff/phone QR row), or null if
  // invalid/expired/used.
  consumeHandoffToken?(
    handoffToken: string,
    now: Date,
  ): Promise<ConsumedHandoffToken | null>;
  // Register or refresh the broker's ShareGateway upstream ticket URL for this
  // ceremony. First registration stores `candidateShortCode`; subsequent updates
  // (e.g. tunnel recovery) preserve the existing `share_short_code` and replace
  // only `share_upstream_url`.
  setShareUrl?(
    token: string,
    upstreamUrl: string,
    candidateShortCode: string,
    now: Date,
  ): Promise<
    | { status: "ok"; short_code: string }
    | { status: "not_found" }
    | { status: "expired" }
    | { status: "finished" }
    | { status: "short_code_taken" }
  >;
  // Look up a pairing ceremony by its short share redirect code (`/c/:shortCode`).
  findByShareShortCode?(shortCode: string): Promise<PairingTokenRecord | null>;
}

export interface InstallPreferences {
  registry_enabled?: boolean;
  consent_operator_inbox_otp?: boolean;
  google_email?: string | null;
}

export function isCeremonyFinishHandoff(row: {
  status: string;
  finished_at?: Date | null;
  handoff_capability_hash?: string | null;
}): boolean {
  return (
    (row.status === "claimed" || row.status === "delivered") &&
    row.finished_at != null &&
    typeof row.handoff_capability_hash === "string" &&
    row.handoff_capability_hash.length > 0
  );
}

export function issuePairingToken(
  now: Date,
  agentIdentity: string | null = null,
  machineToken: string | null = null,
  handoffCapabilityHash: string | null = null,
  branding: Partial<InstallBranding> = {},
): PairingTokenRecord {
  return {
    token: Buffer.from(randomBytes(TOKEN_BYTES)).toString("base64url"),
    created_at: now,
    expires_at: new Date(now.getTime() + PAIR_TTL_MS),
    status: "pending",
    agent_identity: agentIdentity,
    app_name: branding.app_name ?? null,
    app_domain: branding.app_domain ?? null,
    app_icon: branding.app_icon ?? null,
    agent_session_raw_token: null,
    account_id: null,
    machine_token: machineToken,
    registry_enabled: null,
    consent_operator_inbox_otp: null,
    google_email: null,
    finished_at: null,
    handoff_token: null,
    handoff_expires_at: null,
    handoff_consumed_at: null,
    handoff_capability_hash: handoffCapabilityHash,
    share_short_code: null,
    share_upstream_url: null,
  };
}

export class InMemoryPairingTokenStore implements PairingTokenStore {
  private readonly rows = new Map<string, PairingTokenRecord>();

  async insert(record: PairingTokenRecord): Promise<void> {
    this.rows.set(record.token, { ...record });
  }

  async find(token: string): Promise<PairingTokenRecord | null> {
    const r = this.rows.get(token);
    return r === undefined ? null : { ...r };
  }

  async claim(
    token: string,
    accountId: string,
    rawAgentToken: string,
    now: Date,
    preferences: InstallPreferences = {},
  ): Promise<boolean> {
    const r = this.rows.get(token);
    if (r === undefined) return false;
    if (now > r.expires_at) {
      r.status = "expired";
      return false;
    }
    if (r.status !== "pending") return false;
    r.status = "claimed";
    r.account_id = accountId;
    r.agent_session_raw_token = rawAgentToken;
    r.registry_enabled = preferences.registry_enabled ?? null;
    r.consent_operator_inbox_otp = preferences.consent_operator_inbox_otp ?? null;
    r.google_email =
      typeof preferences.google_email === "string" && preferences.google_email.trim().length > 0
        ? preferences.google_email.trim()
        : null;
    return true;
  }

  async deliverAndMarkUsed(token: string, now: Date): Promise<string | null> {
    const r = this.rows.get(token);
    if (r === undefined) return null;
    if (now > r.expires_at) {
      r.status = "expired";
      return null;
    }
    if (r.status !== "claimed" || r.agent_session_raw_token === null) return null;
    const raw = r.agent_session_raw_token;
    r.status = "delivered";
    r.agent_session_raw_token = null;
    return raw;
  }

  async markFinished(token: string, now: Date): Promise<boolean> {
    const r = this.rows.get(token);
    if (r === undefined || (r.status !== "claimed" && r.status !== "delivered")) return false;
    if (now > r.expires_at) return false;
    r.finished_at ??= now;
    return true;
  }

  async finishAndIssueHandoff(
    token: string,
    accountId: string,
    now: Date,
    handoffToken: string,
    handoffExpiresAt: Date,
  ): Promise<
    | { status: "ok"; account_id: string; handoff_token: string | null }
    | { status: "expired" }
    | { status: "not_claimed" }
    | { status: "forbidden" }
    | { status: "not_found" }
  > {
    const r = this.rows.get(token);
    if (r === undefined) return { status: "not_found" };
    if (now > r.expires_at) {
      if (r.status !== "delivered") r.status = "expired";
      return { status: "expired" };
    }
    if ((r.status !== "claimed" && r.status !== "delivered") || r.account_id === null) {
      return { status: "not_claimed" };
    }
    if (r.account_id !== accountId) {
      return { status: "forbidden" };
    }
    if (r.finished_at === null) {
      r.finished_at = now;
      r.handoff_token = handoffToken;
      r.handoff_expires_at = handoffExpiresAt;
      r.handoff_consumed_at = null;
    }
    const activeToken =
      r.handoff_token != null &&
      r.handoff_consumed_at == null &&
      r.handoff_expires_at != null &&
      now <= r.handoff_expires_at
        ? r.handoff_token
        : null;
    return { status: "ok", account_id: r.account_id, handoff_token: activeToken };
  }

  async issueHandoffToken(
    token: string,
    handoffToken: string,
    expiresAt: Date,
  ): Promise<string | null> {
    const r = this.rows.get(token);
    if (r === undefined || (r.status !== "claimed" && r.status !== "delivered")) return null;
    if (r.handoff_token !== undefined && r.handoff_token !== null) {
      return r.handoff_token;
    }
    r.handoff_token = handoffToken;
    r.handoff_expires_at = expiresAt;
    r.handoff_consumed_at = null;
    return handoffToken;
  }

  async consumeHandoffToken(
    handoffToken: string,
    now: Date,
  ): Promise<ConsumedHandoffToken | null> {
    for (const r of this.rows.values()) {
      if (r.handoff_token !== handoffToken) continue;
      if (r.account_id === null) return null;
      if (r.handoff_consumed_at !== null && r.handoff_consumed_at !== undefined) return null;
      if (r.handoff_expires_at === null || r.handoff_expires_at === undefined || now > r.handoff_expires_at) {
        return null;
      }
      r.handoff_consumed_at = now;
      return {
        account_id: r.account_id,
        is_ceremony_finish: isCeremonyFinishHandoff(r),
        agent_identity: r.agent_identity ?? null,
        app_name: r.app_name ?? null,
        app_domain: r.app_domain ?? null,
        app_icon: r.app_icon ?? null,
      };
    }
    return null;
  }

  async setShareUrl(
    token: string,
    upstreamUrl: string,
    candidateShortCode: string,
    now: Date,
  ): Promise<
    | { status: "ok"; short_code: string }
    | { status: "not_found" }
    | { status: "expired" }
    | { status: "finished" }
    | { status: "short_code_taken" }
  > {
    const r = this.rows.get(token);
    if (r === undefined) return { status: "not_found" };
    if (now > r.expires_at) return { status: "expired" };
    if (r.finished_at !== null) return { status: "finished" };
    if (r.share_short_code != null && r.share_short_code.length > 0) {
      r.share_upstream_url = upstreamUrl;
      return { status: "ok", short_code: r.share_short_code };
    }
    for (const other of this.rows.values()) {
      if (other.token !== token && other.share_short_code === candidateShortCode) {
        return { status: "short_code_taken" };
      }
    }
    r.share_short_code = candidateShortCode;
    r.share_upstream_url = upstreamUrl;
    return { status: "ok", short_code: candidateShortCode };
  }

  async findByShareShortCode(shortCode: string): Promise<PairingTokenRecord | null> {
    for (const r of this.rows.values()) {
      if (r.share_short_code === shortCode) {
        return { ...r };
      }
    }
    return null;
  }
}
