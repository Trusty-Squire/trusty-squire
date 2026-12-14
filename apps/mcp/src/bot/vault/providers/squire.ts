import {
  constants,
  createHash,
  createHmac,
  generateKeyPairSync,
  privateDecrypt,
  randomUUID,
} from "node:crypto";
import { ApiCallError, type ApiClient } from "../../../api-client.js";
import type { CeremonyGate } from "../../broker/ceremony-gate.js";
import { captureHostHints } from "../capture-hosts.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import { brokerNotifier } from "../../broker/transport.js";
import {
  executeCardReleaseApproval,
  type PendingApprovalWait,
  type ReleasedCardApproval,
} from "../../card-release-approval.js";
import type { CheckoutCard } from "../../checkout.js";
import type { VaultCardSecret } from "../../repl/broker-bridge.js";
import {
  LocalVaultFetchPolicy,
  type VaultFetchPolicyConfig,
} from "../fetch-policy.js";
import type { VaultProvider } from "../types.js";

const LOGIN_IDENTIFIER_FIELD_PRIORITY = [
  "login",
  "username",
  "email",
  "user",
  "identifier",
] as const;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(input: string): Buffer | null {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  if (cleaned.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx < 0) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return out.length > 0 ? Buffer.from(out) : null;
}

/** Generate an RFC 6238 TOTP code from a Base32 secret or `otpauth://totp/...` URI. */
export function generateTotpCode(secretOrUri: string, nowMs = Date.now()): string | null {
  let rawSecret = secretOrUri.trim();
  let digits = 6;
  let period = 30;
  let algorithm: "sha1" | "sha256" | "sha512" = "sha1";

  if (rawSecret.toLowerCase().startsWith("otpauth://")) {
    try {
      const parsed = new URL(rawSecret);
      const s = parsed.searchParams.get("secret");
      if (!s) return null;
      rawSecret = s;
      const d = Number.parseInt(parsed.searchParams.get("digits") ?? "6", 10);
      if (d >= 4 && d <= 10) digits = d;
      const p = Number.parseInt(parsed.searchParams.get("period") ?? "30", 10);
      if (p >= 5 && p <= 300) period = p;
      const alg = (parsed.searchParams.get("algorithm") ?? "SHA1").toLowerCase();
      if (alg === "sha256" || alg === "sha512" || alg === "sha1") {
        algorithm = alg;
      }
    } catch {
      return null;
    }
  }

  const key = decodeBase32(rawSecret);
  if (key === null) return null;
  const counter = Math.floor(nowMs / 1000 / period);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac(algorithm, key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function selectLoginBrowserFillFields(fieldNames?: readonly string[]): string[] {
  if (fieldNames === undefined || fieldNames.length === 0) {
    return ["login", "password"];
  }
  const available = new Set(fieldNames);
  const selected: string[] = [];
  const identifier = LOGIN_IDENTIFIER_FIELD_PRIORITY.find((name) => available.has(name));
  if (identifier !== undefined) {
    selected.push(identifier);
  }
  if (available.has("password")) {
    selected.push("password");
  }
  if (selected.length > 0) {
    return selected;
  }
  return ["login", "password"];
}

// Kept safely under the 15s default REPL turn wall timeout so a resumed
// `vault.grant` returns `approval_pending` cleanly (keeping the session alive)
// instead of hitting `turn_timeout` while a human is still approving on their phone.
const DEFAULT_REPL_APPROVAL_POLL_BUDGET_MS = 10_000;

export type CardReleaseOverrides = Parameters<typeof executeCardReleaseApproval>[3];

export interface SquireVaultProviderOptions {
  readonly getAccountId?: () => string | null;
  readonly getCurrentUrl?: () => string;
  readonly cardReleaseOverrides?: Partial<CardReleaseOverrides>;
  readonly fetchPolicy?: LocalVaultFetchPolicy;
  readonly fetchPolicyConfig?: VaultFetchPolicyConfig;
  readonly ceremonyGate?: CeremonyGate;
}

/**
 * Squire Cloud `VaultProvider` wrapping the existing `ApiClient` cloud vault path.
 * Preserves 100% of existing `vault.*` semantics while enforcing the unified
 * `LocalVaultFetchPolicy` on cloud `vault.fetch()` calls.
 */
export function createSquireVaultProvider(
  getApi: () => ApiClient | null,
  options: SquireVaultProviderOptions = {},
): VaultProvider & { cleanup(): void } {
  const fetchPolicy =
    options.fetchPolicy ??
    new LocalVaultFetchPolicy({
      ...(options.ceremonyGate !== undefined ? { ceremonyGate: options.ceremonyGate } : {}),
      ...(options.fetchPolicyConfig !== undefined
        ? { defaultPolicy: options.fetchPolicyConfig }
        : {}),
    });

  const pendingPaymentWaits = new Map<string, PendingApprovalWait>();
  const releasedCards = new Map<
    string,
    {
      cardId: string;
      checkout: ReleasedCardApproval["checkout"];
      mandateId?: string;
      secret: VaultCardSecret;
      expiresAt: number;
    }
  >();

  const assertExplicitAccountMatches = (
    requestedAccount: string | undefined,
    credentialRef?: string,
  ): void => {
    if (requestedAccount === undefined) return;
    const trimmed = requestedAccount.trim();
    if (trimmed.length === 0) {
      throw new BrokerRefusal("invalid_arguments", "Invalid Squire account selector");
    }
    const activeAccountId = options.getAccountId?.() ?? null;
    if (activeAccountId === null) {
      throw new BrokerRefusal(
        "auth_required",
        `Trusty Squire account session is required to access account "${trimmed}"`,
      );
    }
    if (activeAccountId !== trimmed) {
      throw new BrokerRefusal(
        "account_mismatch",
        `Requested Squire account "${trimmed}" does not match active session account`,
      );
    }
    if (credentialRef !== undefined && credentialRef.toLowerCase().startsWith("vault://")) {
      const refAccount = credentialRef.slice("vault://".length).split("/")[0];
      if (refAccount !== undefined && refAccount.length > 0 && refAccount !== trimmed) {
        throw new BrokerRefusal(
          "account_mismatch",
          `Credential reference account "${refAccount}" does not match requested account "${trimmed}"`,
        );
      }
    }
  };

  const resolveCredentialSelector = async (
    api: ApiClient,
    credentialId: string,
  ): Promise<{
    reference?: string;
    service?: string;
    allowedHosts?: readonly string[];
    fieldNames?: readonly string[];
  }> => {
    if (credentialId.startsWith("vault://")) {
      const listed = await api.listCredentials().catch(() => null);
      const matched = listed?.credentials.find((c) => c.reference === credentialId);
      return {
        reference: credentialId,
        ...(matched !== undefined
          ? { allowedHosts: matched.allowed_hosts, fieldNames: matched.field_names }
          : {}),
      };
    }
    const listed = await api.listCredentials().catch(() => null);
    if (listed !== null) {
      const needle = credentialId.toLowerCase();
      const matched = listed.credentials.find(
        (c) =>
          c.reference === credentialId ||
          c.id === credentialId ||
          c.label.toLowerCase() === needle ||
          (c.service !== null && c.service.toLowerCase() === needle),
      );
      if (matched !== undefined) {
        return {
          reference: matched.reference,
          allowedHosts: matched.allowed_hosts,
          fieldNames: matched.field_names,
        };
      }
    }
    return { service: credentialId };
  };

  return {
    id: "squire",
    status: async () => {
      const api = getApi();
      return api !== null
        ? { available: true, unlocked: true }
        : { available: false, unlocked: false, reason: "Trusty Squire account session is not connected" };
    },
    cleanup: () => {
      pendingPaymentWaits.clear();
      releasedCards.clear();
    },
    list: async (filter) => {
      assertExplicitAccountMatches(filter?.account);
      const api = getApi();
      if (api === null) return [];
      const res = await api.listCredentials().catch(() => ({ credentials: [] }));
      return res.credentials
        .filter((c) => {
          const svc = (c.service ?? c.label ?? "").toLowerCase();
          if (filter?.service !== undefined && !svc.includes(filter.service.toLowerCase())) {
            return false;
          }
          if (filter?.origin !== undefined) {
            const needle = filter.origin.toLowerCase();
            const hosts = [...c.login_hosts, ...(c.signin_url ? [c.signin_url] : [])];
            if (!hosts.some((h) => h.toLowerCase().includes(needle))) return false;
          }
          return true;
        })
        .map((c) => ({
          id: c.id ?? c.reference,
          provider: "squire" as const,
          service: c.service ?? c.label,
          kind: c.type === "login" || c.auth_strategy === "username_password" ? "login" : "api_key",
          origins: [...c.login_hosts, ...(c.signin_url ? [c.signin_url] : [])],
        }));
    },
    cards: async () => {
      const api = getApi();
      if (api === null) return [];
      const cards = await api.listPaymentCards().catch(() => []);
      return cards.map((card) => ({
        cardId: card.id,
        brand: card.brand ?? "card",
        last4: card.last4 ?? "",
        expMonth: "",
        expYear: "",
        ...(card.label.length > 0 ? { label: card.label } : {}),
      }));
    },
    resolveLoginSecret: async (credentialId, topOrigin, resolveOptions) => {
      assertExplicitAccountMatches(resolveOptions?.account, credentialId);
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.login",
        );
      }
      const selector = await resolveCredentialSelector(api, credentialId);
      const requestedFields = selectLoginBrowserFillFields(selector.fieldNames);
      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });
      const requestBrowserFill = async (fields: string[]) =>
        await api.browserFillCredential({
          ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
          ...(selector.service !== undefined ? { service: selector.service } : {}),
          current_host: topOrigin,
          fields,
          encrypted_response_public_key: publicKey,
        });
      try {
        let response: { reference: string; encrypted_fields: Record<string, string> };
        try {
          response = await requestBrowserFill(requestedFields);
        } catch (firstErr) {
          // Only fall back when field_names was unavailable from listCredentials()
          // and the server reported missing_fields for the guessed identifier name.
          if (
            selector.fieldNames !== undefined ||
            !(firstErr instanceof ApiCallError) ||
            firstErr.code !== "missing_fields"
          ) {
            throw firstErr;
          }
          let recovered: { reference: string; encrypted_fields: Record<string, string> } | null =
            null;
          for (const fallbackId of ["username", "email", "user", "identifier"]) {
            try {
              recovered = await requestBrowserFill([fallbackId, "password"]);
              break;
            } catch (retryErr) {
              if (!(retryErr instanceof ApiCallError) || retryErr.code !== "missing_fields") {
                throw retryErr;
              }
            }
          }
          if (recovered === null) throw firstErr;
          response = recovered;
        }
        const decrypted: Record<string, string> = {};
        for (const [field, encrypted] of Object.entries(response.encrypted_fields)) {
          decrypted[field] = privateDecrypt(
            {
              key: privateKey,
              padding: constants.RSA_PKCS1_OAEP_PADDING,
              oaepHash: "sha256",
            },
            Buffer.from(encrypted, "base64"),
          ).toString("utf8");
        }
        const password = decrypted.password;
        if (typeof password !== "string" || password.length === 0) {
          return null;
        }
        options.ceremonyGate?.registerSecretMarker(password);
        const username =
          decrypted.login ??
          decrypted.username ??
          decrypted.email ??
          decrypted.user ??
          decrypted.identifier ??
          "";
        return { username, password };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_login_failed", err.message);
        }
        throw err;
      }
    },
    resolveOtpSecret: async (sourceId, topOrigin, resolveOptions) => {
      assertExplicitAccountMatches(resolveOptions?.account, sourceId);
      const api = getApi();
      if (api === null) {
        return {
          status: "unavailable" as const,
          reason: "Trusty Squire account session is not connected",
        };
      }
      let targetUrl: URL | null = null;
      try {
        const u = new URL(topOrigin);
        if (u.protocol === "http:" || u.protocol === "https:") {
          targetUrl = u;
        }
      } catch {
        targetUrl = null;
      }
      if (targetUrl === null) {
        return {
          status: "unavailable" as const,
          reason: `Invalid OTP target origin: ${topOrigin}`,
        };
      }

      const selector: { reference?: string; service?: string } = {};
      if (sourceId !== undefined && sourceId.trim().length > 0) {
        const needle = sourceId.trim();
        if (needle.startsWith("vault://")) {
          selector.reference = needle;
        } else {
          const resolved = await resolveCredentialSelector(api, needle);
          if (resolved.reference !== undefined) {
            selector.reference = resolved.reference;
          } else if (resolved.service !== undefined) {
            selector.service = resolved.service;
          }
        }
      }

      const { publicKey, privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      let response: Awaited<ReturnType<ApiClient["browserOtp"]>>;
      try {
        response = await api.browserOtp({
          ...selector,
          current_host: topOrigin,
          encrypted_response_public_key: publicKey,
          ...(resolveOptions?.approvalId !== undefined
            ? { approval_id: resolveOptions.approvalId }
            : {}),
          ...(resolveOptions?.reason !== undefined ? { reason: resolveOptions.reason } : {}),
        });
      } catch (err) {
        if (err instanceof ApiCallError) {
          if (err.status === 404 || err.code === "credential_not_found") {
            return {
              status: "unavailable" as const,
              reason: err.message || "No OTP source configured for origin",
            };
          }
          if (err.code === "approval_already_consumed") {
            return {
              status: "expired" as const,
              reason: "2FA approval has already been used",
            };
          }
          throw new BrokerRefusal(err.code || "vault_otp_failed", err.message);
        }
        throw err;
      }

      if (response.status === "approval_pending") {
        return {
          status: "approval_pending" as const,
          approvalId: response.approval_id,
          approvalUrl: response.approval_url,
          expiresAt: response.expires_at,
          reason: "2FA code requires Vouchflow passkey approval before filling",
        };
      }
      if (response.status === "denied") {
        return {
          status: "denied" as const,
          reason: response.reason ?? "User denied 2FA code release",
        };
      }
      if (response.status === "expired") {
        return {
          status: "expired" as const,
          reason: response.reason ?? "2FA approval expired",
        };
      }
      if (response.status === "ambiguous") {
        return {
          status: "ambiguous" as const,
          ...(response.candidate_count !== undefined
            ? { candidateCount: response.candidate_count }
            : {}),
          ...(response.reason !== undefined ? { reason: response.reason } : {}),
        };
      }
      if (response.status !== "available") {
        return {
          status: "unavailable" as const,
          reason: response.reason ?? `No OTP source configured for ${topOrigin}`,
        };
      }

      if (typeof response.valid_until === "string" && response.valid_until.trim().length > 0) {
        const validUntilMs = Date.parse(response.valid_until);
        if (Number.isFinite(validUntilMs) && validUntilMs <= Date.now()) {
          return {
            status: "expired" as const,
            reason: "Server-issued 2FA code expired before injection",
          };
        }
      }

      const code = privateDecrypt(
        {
          key: privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        Buffer.from(response.encrypted_code, "base64"),
      )
        .toString("utf8")
        .trim();

      if (code.length === 0) {
        return {
          status: "unavailable" as const,
          reason: "Server returned an empty OTP code",
        };
      }
      options.ceremonyGate?.registerSecretMarker(code);
      return { status: "available" as const, code };
    },
    enrollTotp: async (params) => {
      assertExplicitAccountMatches(params.account, params.reference ?? params.sourceId);
      const rawSecret = params.secret;
      const trimmedSecret = rawSecret.trim();
      if (trimmedSecret.length > 0) {
        options.ceremonyGate?.registerSecretMarker(rawSecret);
        if (trimmedSecret !== rawSecret) {
          options.ceremonyGate?.registerSecretMarker(trimmedSecret);
        }
        if (trimmedSecret.toLowerCase().startsWith("otpauth://")) {
          try {
            const parsedUri = new URL(trimmedSecret);
            const seedParam = parsedUri.searchParams.get("secret")?.trim();
            if (seedParam && seedParam.length > 0) {
              options.ceremonyGate?.registerSecretMarker(seedParam);
            }
          } catch {
            // Malformed URI; server validation rejects it without echoing the raw secret.
          }
        }
      }
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.enrollTotp",
        );
      }
      if (trimmedSecret.length === 0) {
        throw new BrokerRefusal("invalid_totp_secret", "TOTP secret must not be empty");
      }

      const selector: { reference?: string; service?: string; name?: string } = {};
      if (params.reference !== undefined && params.reference.trim().length > 0) {
        selector.reference = params.reference.trim();
      } else if (params.sourceId !== undefined && params.sourceId.trim().length > 0) {
        const needle = params.sourceId.trim();
        if (needle.startsWith("vault://")) {
          selector.reference = needle;
        } else {
          const resolved = await resolveCredentialSelector(api, needle);
          if (resolved.reference !== undefined) {
            selector.reference = resolved.reference;
          } else if (resolved.service !== undefined) {
            selector.service = resolved.service;
          }
        }
      } else if (params.service !== undefined && params.service.trim().length > 0) {
        selector.service = params.service.trim();
      }
      if (params.name !== undefined && params.name.trim().length > 0) {
        selector.name = params.name.trim();
      }

      try {
        const res = await api.enrollTotp({
          ...selector,
          totp_secret: trimmedSecret,
          ...(params.origin !== undefined && params.origin.trim().length > 0
            ? { current_host: params.origin.trim() }
            : {}),
        });
        return {
          enrolled: true as const,
          reference: res.reference,
          hasTotp: true as const,
          provider: "squire" as const,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          if (err.status === 409 && err.code === "totp_already_configured") {
            throw new BrokerRefusal(
              "totp_already_configured",
              "Credential already has a TOTP authenticator configured; replacing an existing seed requires human approval in the vault console",
            );
          }
          throw new BrokerRefusal(err.code || "vault_enroll_totp_failed", err.message);
        }
        throw err;
      }
    },
    requestApproval: async (request) => {
      assertExplicitAccountMatches(request.account);
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.grant",
        );
      }
      if (request.kind !== "payment") {
        throw new BrokerRefusal(
          "approval_kind_not_supported",
          `Default broker vault provider only supports payment passkey approvals (got ${request.kind})`,
        );
      }
      const detail = request.detail ?? {};
      const resumeFrom = pendingPaymentWaits.get(request.approvalId);
      if (request.explicitApprovalId === true && resumeFrom === undefined) {
        throw new BrokerRefusal(
          "approval_not_found",
          `No pending payment approval ${request.approvalId} is active in this session`,
        );
      }
      const merchant =
        typeof detail.merchant === "string" && detail.merchant.trim().length > 0
          ? detail.merchant.trim()
          : resumeFrom !== undefined
            ? resumeFrom.checkout.merchant
            : new URL(request.topOrigin).hostname;
      const rawAmount =
        typeof detail.amountCents === "number"
          ? detail.amountCents
          : typeof detail.amount_cents === "number"
            ? detail.amount_cents
            : resumeFrom?.checkout.amount_cents;
      const currency =
        typeof detail.currency === "string" && /^[A-Za-z]{3}$/.test(detail.currency)
          ? detail.currency.toUpperCase()
          : resumeFrom?.checkout.currency;
      const cardRef =
        typeof detail.cardId === "string" && detail.cardId.trim().length > 0
          ? detail.cardId.trim()
          : typeof detail.card_ref === "string" && detail.card_ref.trim().length > 0
            ? detail.card_ref.trim()
            : (resumeFrom?.cardRef ?? resumeFrom?.boundCardRef ?? undefined);
      const item =
        typeof detail.item === "string" && detail.item.trim().length > 0
          ? detail.item.trim()
          : resumeFrom?.item;
      const reason =
        typeof detail.reason === "string" && detail.reason.trim().length > 0
          ? detail.reason.trim()
          : resumeFrom?.reason;
      if (
        rawAmount === undefined ||
        !Number.isInteger(rawAmount) ||
        rawAmount < 0 ||
        currency === undefined ||
        cardRef === undefined ||
        item === undefined ||
        reason === undefined
      ) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "Payment vault.grant requires detail: { merchant, amountCents, currency, cardId, item, reason }",
        );
      }
      const notifyUser = brokerNotifier();
      let releasedCard: CheckoutCard | null = null;
      let filledApproval: ReleasedCardApproval | null = null;
      const pollBudgetMs =
        typeof detail.pollBudgetMs === "number" && detail.pollBudgetMs >= 0
          ? detail.pollBudgetMs
          : DEFAULT_REPL_APPROVAL_POLL_BUDGET_MS;

      let releaseResult: Record<string, unknown>;
      try {
        releaseResult = await executeCardReleaseApproval(
          {
            merchant,
            amount_cents: rawAmount,
            currency,
            card_ref: cardRef,
            item,
            reason,
          },
          api,
          {
            injectCardFields: async (card) => {
              releasedCard = { ...card, billing: { ...card.billing } };
            },
            currentUrl: () => options.getCurrentUrl?.() ?? request.topOrigin,
          },
          {
            ...(options.cardReleaseOverrides ?? {}),
            ...(request.signal !== undefined ? { signal: request.signal } : {}),
            ...(resumeFrom !== undefined
              ? { resumeFrom, requiredApprovalId: resumeFrom.approval_id }
              : {}),
            pollBudgetMs,
            surfaceApprovalUrl: async (url) => {
              await notifyUser?.(`Approve this purchase on your phone: ${url}`, {
                approval_url: url,
              });
            },
            onApprovalPending: (state) => {
              pendingPaymentWaits.set(state.approval_id, state);
            },
            onApprovalTerminal: () => {
              if (resumeFrom !== undefined) {
                pendingPaymentWaits.delete(resumeFrom.approval_id);
              }
            },
            onCardFilled: (pending) => {
              filledApproval = pending;
            },
          },
        );
      } catch (err) {
        if (err instanceof BrokerRefusal) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("purchase terms do not match")) {
          throw new BrokerRefusal("checkout_terms_mismatch", msg);
        }
        throw err;
      }

      if (releasedCard === null || filledApproval === null) {
        const status =
          typeof releaseResult.status === "string" ? releaseResult.status : "approval_denied";
        const approvalUrl =
          typeof releaseResult.approval_url === "string" ? releaseResult.approval_url : undefined;
        const pendingId =
          typeof releaseResult.approval_id === "string" ? releaseResult.approval_id : undefined;
        const expiresAt =
          typeof releaseResult.expires_at === "string" ? releaseResult.expires_at : undefined;
        const isPending = status === "approval_pending";
        const message =
          isPending && approvalUrl !== undefined
            ? `Payment approval pending (${pendingId ?? request.approvalId}): ${approvalUrl}`
            : `Payment approval did not complete (${status})`;
        return {
          approved: false,
          ...(isPending ? { pending: true } : {}),
          ...(pendingId !== undefined ? { approvalId: pendingId } : {}),
          ...(approvalUrl !== undefined ? { approvalUrl } : {}),
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          code: status,
          message,
        };
      }

      const card = releasedCard as CheckoutCard;
      const approved = filledApproval as ReleasedCardApproval;
      pendingPaymentWaits.delete(approved.approval_id);
      releasedCards.set(approved.approval_id, {
        cardId: approved.card_ref,
        checkout: { ...approved.checkout },
        ...(approved.mandate_id !== undefined ? { mandateId: approved.mandate_id } : {}),
        secret: {
          pan: card.pan,
          cvv: card.cvv,
          expMonth: card.exp_month,
          expYear: card.exp_year,
          holder: card.name,
        },
        expiresAt: approved.deadline ?? Date.now() + 5 * 60_000,
      });
      return {
        approved: true,
        approvalId: approved.approval_id,
        approvalUrl: approved.approval_url,
        checkoutTerms: {
          merchant: approved.checkout.merchant,
          origin: approved.checkout.checkout_origin,
          amountCents: approved.checkout.amount_cents,
          currency: approved.checkout.currency,
          cardId: approved.card_ref,
          ...(approved.mandate_id !== undefined ? { mandateId: approved.mandate_id } : {}),
        },
      };
    },
    resolveCardSecret: async (cardId, approvalId) => {
      const entry = releasedCards.get(approvalId);
      if (entry === undefined) return null;
      if (Date.now() >= entry.expiresAt) {
        releasedCards.delete(approvalId);
        return null;
      }
      if (entry.cardId !== cardId) {
        releasedCards.delete(approvalId);
        return null;
      }
      // Single-use delivery: remove from broker memory once handed to the ceremony fill.
      releasedCards.delete(approvalId);
      return entry.secret;
    },
    reconcileCapture: async (operationId, opts) => {
      assertExplicitAccountMatches(opts?.account);
      const api = getApi();
      if (api === null) return null;
      const accountId = opts?.account?.trim() || options.getAccountId?.() || null;
      if (accountId === null) return null;
      const writeId = /^[a-zA-Z0-9:_-]{1,128}$/.test(operationId)
        ? operationId
        : `op_${createHash("sha256").update(operationId).digest("hex").slice(0, 48)}`;
      const digest = createHash("sha256")
        .update(JSON.stringify([accountId, writeId]))
        .digest("hex");
      const expectedReference = `vault://${accountId}/capture/${digest}`;
      try {
        const { credentials } = await api.listCredentials();
        const found = credentials.find((c) => c.reference === expectedReference);
        if (found !== undefined) {
          return { entryId: found.reference, stored: true as const, provider: "squire" as const };
        }
        return null;
      } catch {
        return null;
      }
    },
    capture: async (params) => {
      assertExplicitAccountMatches(params.account);
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.capture",
        );
      }
      if (params.fields === undefined || Object.keys(params.fields).length === 0) {
        throw new BrokerRefusal(
          "invalid_arguments",
          "vault.capture requires non-empty fields to persist in the vault",
        );
      }
      let originHost: string;
      try {
        originHost = new URL(params.origin).hostname;
      } catch {
        throw new BrokerRefusal("invalid_arguments", `Invalid capture origin: ${params.origin}`);
      }
      const hints = captureHostHints(params.origin, params.kind, params.apiHosts);
      const writeId =
        params.operationId !== undefined
          ? /^[a-zA-Z0-9:_-]{1,128}$/.test(params.operationId)
            ? params.operationId
            : `op_${createHash("sha256").update(params.operationId).digest("hex").slice(0, 48)}`
          : params.createOnly === true
            ? `cap_${randomUUID()}`
            : undefined;
      try {
        const res = await api.storeCredential({
          ...(writeId !== undefined ? { write_id: writeId } : {}),
          service: params.name,
          ...(params.label !== undefined ? { label: params.label } : {}),
          fields: params.fields,
          type: params.kind,
          ...(params.authShape !== undefined && params.kind !== "login"
            ? { auth_shape: params.authShape }
            : {}),
          ...(params.kind === "login"
            ? {
                auth_strategy: "username_password" as const,
                signin_url: params.origin,
                login_hosts: [originHost],
              }
            : {
                ...(params.kind === "api_key" ? { auth_strategy: "api_key" as const } : {}),
                observed_hosts: [...new Set([originHost.toLowerCase(), ...(hints.apiHosts ?? [])])],
              }),
        });
        return {
          entryId: res.reference,
          ...(res.allowed_hosts ? { allowedHosts: res.allowed_hosts } : {}),
          stored: true,
          provider: "squire" as const,
          ...(params.createOnly === true || params.operationId !== undefined
            ? { created: res.updated !== true }
            : {}),
          ...(params.label !== undefined ? { label: res.label ?? params.label } : {}),
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          if (
            err.status === 409 ||
            err.code === "credential_already_exists" ||
            /refuses to rotate|already exists|slot conflict/i.test(err.message)
          ) {
            throw new BrokerRefusal("credential_already_exists", err.message);
          }
          throw new BrokerRefusal(err.code || "vault_capture_failed", err.message);
        }
        throw err;
      }
    },
    fetch: async (params) => {
      assertExplicitAccountMatches(params.account, params.credentialId);
      const api = getApi();
      if (api === null) {
        // Still validate URL syntax/HTTPS/SSRF before reporting auth_required for consistent refusal order.
        await fetchPolicy.validateRequest(
          { url: params.url, ...(params.method !== undefined ? { method: params.method } : {}) },
          options.fetchPolicyConfig,
          { mode: "cloud" },
        );
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.fetch",
        );
      }
      const selector = await resolveCredentialSelector(api, params.credentialId);
      const policyLayers: VaultFetchPolicyConfig[] = [
        ...(options.fetchPolicyConfig !== undefined ? [options.fetchPolicyConfig] : []),
        ...(selector.allowedHosts !== undefined ? [{ allowedHosts: selector.allowedHosts }] : []),
      ];
      try {
        return await fetchPolicy.executeCloudFetch({
          url: params.url,
          ...(params.method !== undefined ? { method: params.method } : {}),
          ...(params.headers !== undefined ? { headers: params.headers } : {}),
          ...(params.body !== undefined ? { body: params.body } : {}),
          policy: policyLayers,
          ...(params.signal !== undefined ? { signal: params.signal } : {}),
          dispatchCloudHop: async (hop) => {
            const useInput = {
              ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
              ...(selector.service !== undefined ? { service: selector.service } : {}),
              http: {
                method: hop.method,
                url: hop.url,
                ...(hop.headers !== undefined ? { headers: hop.headers } : {}),
                ...(hop.body !== undefined ? { body: hop.body } : {}),
              },
            };
            const res =
              typeof api.fetchWithVaultProxy === "function"
                ? await api.fetchWithVaultProxy({ ...useInput, policy: hop.wirePolicy })
                : await api.useCredential(useInput);
            return {
              status: res.response.status,
              headers: res.response.headers,
              body: res.response.body,
              truncated: res.response.truncated,
            };
          },
        });
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_fetch_failed", err.message);
        }
        throw err;
      }
    },
    reveal: async (params) => {
      assertExplicitAccountMatches(params.account, params.ref);
      const api = getApi();
      if (api === null) {
        throw new BrokerRefusal(
          "auth_required",
          "Trusty Squire account session is required for vault.reveal",
        );
      }
      try {
        if (params.approvalId === undefined) {
          const selector = await resolveCredentialSelector(api, params.ref);
          const started = await api.createCredentialFetchApproval({
            ...(selector.reference !== undefined ? { reference: selector.reference } : {}),
            ...(selector.service !== undefined ? { service: selector.service } : {}),
            ...(params.field !== undefined ? { field: params.field } : {}),
            reason: params.reason,
          });
          return {
            status: "approval_pending",
            approvalId: started.approval_id,
            approvalUrl: started.approval_url,
            ...(typeof started.expires_at === "string" ? { expiresAt: started.expires_at } : {}),
          };
        }
        const approval = await api.getCredentialFetchApproval(params.approvalId);
        if (approval.status === "pending") {
          return {
            status: "approval_pending",
            approvalId: approval.approval_id,
            approvalUrl: approval.approval_url,
            ...(typeof approval.expires_at === "string" ? { expiresAt: approval.expires_at } : {}),
          };
        }
        if (approval.status === "consumed" && approval.fields !== undefined) {
          if (params.field !== undefined) {
            const selected = approval.fields[params.field];
            if (typeof selected !== "string") {
              throw new BrokerRefusal(
                "field_not_found",
                `Credential does not contain field "${params.field}"`,
              );
            }
            return { status: "revealed", value: selected };
          }
          const entries = Object.values(approval.fields);
          if (entries.length === 1) {
            return { status: "revealed", value: entries[0]! };
          }
          throw new BrokerRefusal(
            "invalid_arguments",
            "vault.reveal requires `field` when a credential has multiple fields",
          );
        }
        return {
          status: "denied",
          code: `approval_${approval.status}`,
          message: `Reveal approval ${approval.approval_id} is ${approval.status}`,
        };
      } catch (err) {
        if (err instanceof ApiCallError) {
          throw new BrokerRefusal(err.code || "vault_reveal_failed", err.message);
        }
        throw err;
      }
    },
  };
}
