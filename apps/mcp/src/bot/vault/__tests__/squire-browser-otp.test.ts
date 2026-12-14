import { constants, publicEncrypt } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../api-client.js";
import { createSquireVaultProvider } from "../providers/squire.js";

describe("createSquireVaultProvider.resolveOtpSecret (server-derived browser-otp)", () => {
  it("returns approval_pending on Vouchflow-gated 2FA and decrypts live code on resume without ever touching browserFillCredential", async () => {
    const browserFillCredential = vi.fn();
    const browserOtp = vi.fn(
      async (input: {
        reference?: string;
        current_host: string;
        encrypted_response_public_key: string;
        approval_id?: string;
        reason?: string;
      }) => {
        if (!input.approval_id) {
          return {
            status: "approval_pending" as const,
            reference: "vault://acct_1/github/default",
            approval_id: "apr_otp_1",
            approval_url: "https://trustysquire.ai/vault/otp/apr_otp_1",
            expires_at: "2026-12-14T20:00:00.000Z",
          };
        }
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

    const provider = createSquireVaultProvider(() => api);

    const pending = await provider.resolveOtpSecret!(
      "vault://acct_1/github/default",
      "https://github.com/sessions/two-factor",
      { reason: "Sign in to GitHub" },
    );
    expect(pending).toEqual({
      status: "approval_pending",
      approvalId: "apr_otp_1",
      approvalUrl: "https://trustysquire.ai/vault/otp/apr_otp_1",
      expiresAt: "2026-12-14T20:00:00.000Z",
      reason: "2FA code requires Vouchflow passkey approval before filling",
    });

    const resumed = await provider.resolveOtpSecret!(
      "vault://acct_1/github/default",
      "https://github.com/sessions/two-factor",
      { approvalId: "apr_otp_1" },
    );
    expect(resumed).toEqual({ status: "available", code: "654321" });
    expect(browserFillCredential).not.toHaveBeenCalled();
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
