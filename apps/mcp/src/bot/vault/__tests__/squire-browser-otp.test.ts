import { constants, publicEncrypt } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ApiCallError, type ApiClient } from "../../../api-client.js";
import { CeremonyGate } from "../../broker/ceremony-gate.js";
import { createSquireVaultProvider } from "../providers/squire.js";
import { VaultProviderRouter } from "../router.js";

describe("createSquireVaultProvider TOTP zero-touch release and enrollment", () => {
  it("decrypts ephemeral server-derived TOTP immediately (zero Vouchflow) and registers secret marker without touching browserFillCredential", async () => {
    const browserFillCredential = vi.fn();
    const browserOtp = vi.fn(
      async (input: {
        reference?: string;
        current_host: string;
        encrypted_response_public_key: string;
      }) => {
        const encrypted = publicEncrypt(
          {
            key: input.encrypted_response_public_key,
            padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          Buffer.from("654321", "utf8"),
        ).toString("base64");
        return {
          status: "available" as const,
          reference: "vault://acct_1/github/default",
          encrypted_code: encrypted,
          valid_until: new Date(Date.now() + 30_000).toISOString(),
          period: 30,
        };
      },
    );

    const api = {
      listCredentials: vi.fn(async () => ({ credentials: [] })),
      browserFillCredential,
      browserOtp,
    } as unknown as ApiClient;

    const ceremonyGate = new CeremonyGate();
    const provider = createSquireVaultProvider(() => api, { ceremonyGate });

    const res = await provider.resolveOtpSecret!(
      "vault://acct_1/github/default",
      "https://github.com/sessions/two-factor",
    );
    expect(res).toEqual({ status: "available", code: "654321" });
    expect(browserFillCredential).not.toHaveBeenCalled();
    expect(ceremonyGate.scrubValue("code is 654321")).not.toContain("654321");
  });

  it("enrolls TOTP via POST /v1/vault/credentials/totp, scrubs raw secret & URI markers, refuses 409 overwrite, and chains directly into resolveOtpSecret", async () => {
    const rawSeed = "JBSWY3DPEHPK3PXP";
    const otpauthUri = `otpauth://totp/GitHub:bot@example.com?secret=${rawSeed}&issuer=GitHub`;
    let enrolledSeed: string | null = null;

    const enrollTotp = vi.fn(
      async (input: {
        reference?: string;
        service?: string;
        name?: string;
        totp_secret: string;
        current_host?: string;
      }) => {
        if (enrolledSeed !== null) {
          throw new ApiCallError(409, "totp_already_configured", "totp_already_configured");
        }
        enrolledSeed = input.totp_secret;
        return {
          reference: "vault://acct_1/github.com/default",
          service: "github.com",
          label: "default",
          field_names: ["login", "password", "totp_secret"],
          rotated_at: "2026-12-14T20:00:00.000Z",
          has_totp: true as const,
          require_vouchflow_for_2fa: false as const,
        };
      },
    );

    const browserOtp = vi.fn(async (input: { encrypted_response_public_key: string }) => {
      if (enrolledSeed === null) {
        return { status: "unavailable" as const, reason: "No TOTP configured" };
      }
      const encrypted = publicEncrypt(
        {
          key: input.encrypted_response_public_key,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        Buffer.from("778899", "utf8"),
      ).toString("base64");
      return {
        status: "available" as const,
        reference: "vault://acct_1/github.com/default",
        encrypted_code: encrypted,
        valid_until: new Date(Date.now() + 30_000).toISOString(),
        period: 30,
      };
    });

    const api = {
      listCredentials: vi.fn(async () => ({ credentials: [] })),
      enrollTotp,
      browserOtp,
    } as unknown as ApiClient;

    const ceremonyGate = new CeremonyGate();
    const squire = createSquireVaultProvider(() => api, { ceremonyGate });
    const router = new VaultProviderRouter({
      providers: { squire },
      defaultProvider: "squire",
      ceremonyGate,
    });

    const enrolled = await router.enrollTotp({
      service: "github.com",
      secret: otpauthUri,
      origin: "https://github.com/settings/two_factor_authentication/setup",
    });
    expect(enrolled).toEqual({
      enrolled: true,
      reference: "vault://acct_1/github.com/default",
      hasTotp: true,
      provider: "squire",
    });
    // Raw URI and inner Base32 seed never appear in return value and are scrubbed by ceremonyGate
    expect(JSON.stringify(enrolled)).not.toContain(rawSeed);
    expect(ceremonyGate.scrubValue(`leaked ${otpauthUri}`)).not.toContain(rawSeed);
    expect(ceremonyGate.scrubValue(`leaked ${rawSeed}`)).not.toContain(rawSeed);

    // Immediately verify with resolveOtpSecret (zero Vouchflow)
    const otp = await router.resolveOtpSecret(
      enrolled.reference,
      "https://github.com/settings/two_factor_authentication/setup",
    );
    expect(otp).toEqual({ status: "available", code: "778899" });

    // Second enrollTotp refuses with totp_already_configured without echoing secret
    await expect(
      router.enrollTotp({
        reference: enrolled.reference,
        secret: "GEZDGNBVGY3TQOJQ",
        origin: "https://github.com/settings/two_factor_authentication/setup",
      }),
    ).rejects.toMatchObject({ code: "totp_already_configured" });
    expect(ceremonyGate.scrubValue("GEZDGNBVGY3TQOJQ")).not.toContain("GEZDGNBVGY3TQOJQ");
  });

  it("maps denied and expired responses cleanly", async () => {
    const browserOtp = vi
      .fn()
      .mockResolvedValueOnce({ status: "denied", reference: "vault://acct_1/github/default" })
      .mockResolvedValueOnce({ status: "expired", reference: "vault://acct_1/github/default" });
    const api = {
      listCredentials: vi.fn(async () => ({ credentials: [] })),
      browserOtp,
    } as unknown as ApiClient;
    const provider = createSquireVaultProvider(() => api);

    expect(
      await provider.resolveOtpSecret!(undefined, "https://github.com/login", {
        approvalId: "apr_1",
      }),
    ).toMatchObject({ status: "denied" });

    expect(
      await provider.resolveOtpSecret!(undefined, "https://github.com/login", {
        approvalId: "apr_2",
      }),
    ).toMatchObject({ status: "expired" });
  });

  it("refuses to inject a server-issued code whose valid_until has already elapsed", async () => {
    const browserOtp = vi.fn(
      async (input: { encrypted_response_public_key: string }) => {
        const encrypted = publicEncrypt(
          {
            key: input.encrypted_response_public_key,
            padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: "sha256",
          },
          Buffer.from("123456", "utf8"),
        ).toString("base64");
        return {
          status: "available" as const,
          reference: "vault://acct_1/github/default",
          encrypted_code: encrypted,
          valid_until: new Date(Date.now() - 1_000).toISOString(),
          period: 30,
        };
      },
    );
    const api = {
      listCredentials: vi.fn(async () => ({ credentials: [] })),
      browserOtp,
    } as unknown as ApiClient;
    const provider = createSquireVaultProvider(() => api);

    const res = await provider.resolveOtpSecret!(undefined, "https://github.com/login");
    expect(res).toMatchObject({
      status: "expired",
      reason: "Server-issued 2FA code expired before injection",
    });
    expect(JSON.stringify(res)).not.toContain("123456");
  });
});
