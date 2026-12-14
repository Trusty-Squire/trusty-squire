import { Buffer } from "node:buffer";
import { ulid } from "ulid";
import type { KMSClient } from "@trusty-squire/vault";

export const EDIT_TOKEN_TTL_MS = 10 * 60 * 1000;
const TOKEN_PREFIX = "cet1.";
const TOKEN_VERSION = 1;
const TOKEN_PURPOSE = "vault.credential_edit";

export interface CredentialEditTokenPayload {
  tokenId: string;
  approvalId: string;
  accountId: string;
  credentialId: string;
  reference: string;
  signingDeviceId: string | null;
  exp: number;
}

interface SealedEditTokenEnvelope extends CredentialEditTokenPayload {
  v: number;
  purpose: string;
}

export type EditTokenVerifyResult =
  | { ok: true; payload: CredentialEditTokenPayload }
  | { ok: false; error: "edit_token_invalid" | "edit_token_consumed" };

/**
 * KMS-sealed single-credential edit session tokens minted on web
 * fetch-approval claim and verified/consumed on unified PATCH commits.
 *
 * Uses AES-256-GCM via LocalKMS so tokens cannot be forged across restarts
 * without adding a database table, paired with TTL-bounded in-memory
 * consumption and in-flight reservation so validation errors (400/409)
 * leave the token valid for immediate retry while successful commits or
 * concurrent races cannot replay it.
 */
export class CredentialEditTokenService {
  private readonly consumed = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly approvalSigners = new Map<
    string,
    { signingDeviceId: string | null; exp: number }
  >();

  constructor(
    private readonly kms: KMSClient,
    private readonly now: () => Date = () => new Date(),
  ) {}

  rememberApprovalSigner(
    approvalId: string,
    signingDeviceId: string | null,
    expiresAt: Date,
  ): void {
    this.prune(this.now().getTime());
    this.approvalSigners.set(approvalId, {
      signingDeviceId,
      exp: expiresAt.getTime(),
    });
  }

  takeApprovalSigner(
    approvalId: string,
  ): { found: true; signingDeviceId: string | null } | { found: false } {
    const nowMs = this.now().getTime();
    this.prune(nowMs);
    const entry = this.approvalSigners.get(approvalId);
    if (entry === undefined || entry.exp <= nowMs) {
      this.approvalSigners.delete(approvalId);
      return { found: false };
    }
    this.approvalSigners.delete(approvalId);
    return { found: true, signingDeviceId: entry.signingDeviceId };
  }

  async mint(input: {
    approvalId: string;
    accountId: string;
    credentialId: string;
    reference: string;
    signingDeviceId: string | null;
    ttlMs?: number;
  }): Promise<string> {
    const nowMs = this.now().getTime();
    this.prune(nowMs);
    const envelope: SealedEditTokenEnvelope = {
      v: TOKEN_VERSION,
      purpose: TOKEN_PURPOSE,
      tokenId: ulid(),
      approvalId: input.approvalId,
      accountId: input.accountId,
      credentialId: input.credentialId,
      reference: input.reference,
      signingDeviceId: input.signingDeviceId,
      exp: nowMs + (input.ttlMs ?? EDIT_TOKEN_TTL_MS),
    };
    const sealed = await this.kms.encrypt(Buffer.from(JSON.stringify(envelope), "utf8"));
    return `${TOKEN_PREFIX}${sealed.toString("base64url")}`;
  }

  async verify(
    token: string,
    expected: { accountId: string; credentialId: string; reference?: string },
  ): Promise<EditTokenVerifyResult> {
    const nowMs = this.now().getTime();
    this.prune(nowMs);
    if (!token.startsWith(TOKEN_PREFIX)) {
      return { ok: false, error: "edit_token_invalid" };
    }
    const encoded = token.slice(TOKEN_PREFIX.length);
    if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
      return { ok: false, error: "edit_token_invalid" };
    }
    let plaintext: Buffer;
    try {
      plaintext = await this.kms.decrypt(Buffer.from(encoded, "base64url"));
    } catch {
      return { ok: false, error: "edit_token_invalid" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8"));
    } catch {
      return { ok: false, error: "edit_token_invalid" };
    }

    const payload = parseEnvelope(parsed);
    if (payload === null) {
      return { ok: false, error: "edit_token_invalid" };
    }
    if (
      payload.accountId !== expected.accountId ||
      payload.credentialId !== expected.credentialId ||
      (expected.reference !== undefined && payload.reference !== expected.reference)
    ) {
      return { ok: false, error: "edit_token_invalid" };
    }
    if (payload.exp <= nowMs) {
      return { ok: false, error: "edit_token_invalid" };
    }
    if (this.consumed.has(payload.tokenId) || this.inFlight.has(payload.tokenId)) {
      return { ok: false, error: "edit_token_consumed" };
    }
    return { ok: true, payload };
  }

  beginCommit(tokenId: string): boolean {
    this.prune(this.now().getTime());
    if (this.consumed.has(tokenId) || this.inFlight.has(tokenId)) {
      return false;
    }
    this.inFlight.add(tokenId);
    return true;
  }

  commitSuccess(tokenId: string, exp: number): void {
    this.inFlight.delete(tokenId);
    this.consumed.set(tokenId, exp);
    this.prune(this.now().getTime());
  }

  abortCommit(tokenId: string): void {
    this.inFlight.delete(tokenId);
  }

  private prune(nowMs: number): void {
    for (const [id, exp] of this.consumed) {
      if (exp <= nowMs) this.consumed.delete(id);
    }
    for (const [id, entry] of this.approvalSigners) {
      if (entry.exp <= nowMs) this.approvalSigners.delete(id);
    }
  }
}

function parseEnvelope(raw: unknown): CredentialEditTokenPayload | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== TOKEN_VERSION || obj.purpose !== TOKEN_PURPOSE) return null;
  if (
    typeof obj.tokenId !== "string" ||
    obj.tokenId.length === 0 ||
    typeof obj.approvalId !== "string" ||
    obj.approvalId.length === 0 ||
    typeof obj.accountId !== "string" ||
    obj.accountId.length === 0 ||
    typeof obj.credentialId !== "string" ||
    obj.credentialId.length === 0 ||
    typeof obj.reference !== "string" ||
    obj.reference.length === 0 ||
    !(obj.signingDeviceId === null || typeof obj.signingDeviceId === "string") ||
    typeof obj.exp !== "number" ||
    !Number.isFinite(obj.exp)
  ) {
    return null;
  }
  return {
    tokenId: obj.tokenId,
    approvalId: obj.approvalId,
    accountId: obj.accountId,
    credentialId: obj.credentialId,
    reference: obj.reference,
    signingDeviceId: obj.signingDeviceId,
    exp: obj.exp,
  };
}
