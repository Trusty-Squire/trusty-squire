import { describe, expect, it } from "vitest";
import {
  CredentialVault,
  InMemoryCredentialStore,
  InMemoryVaultAuditStore,
  LocalKMS,
  TOTP_FIELD_NAMES,
  VAULT_AUDIT_TYPES,
  generateTotp,
  generateTotpCode,
  hasTotpField,
  isTotpFieldName,
  validateTotpSecret,
} from "../index.js";

// RFC 6238 Appendix B test secrets (Base32-encoded ASCII "12345678901234567890" etc.)
const RFC_SHA1_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // 20 bytes
const RFC_SHA256_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA"; // 32 bytes

describe("RFC 6238 TOTP parser & generator", () => {
  it("matches RFC 6238 Appendix B test vectors for SHA1 and SHA256", () => {
    // T = 59s -> SHA1 8-digit = 94287082, SHA256 8-digit = 46119246
    const sha1Uri = `otpauth://totp/Example:alice@example.com?secret=${RFC_SHA1_SECRET}&digits=8&period=30&algorithm=SHA1`;
    const sha256Uri = `otpauth://totp/Example:alice@example.com?secret=${RFC_SHA256_SECRET}&digits=8&period=30&algorithm=SHA256`;

    const r1 = generateTotp(sha1Uri, 59_000);
    expect(r1?.code).toBe("94287082");
    expect(r1?.period).toBe(30);
    expect(r1?.validUntil.getTime()).toBe(60_000);

    const r2 = generateTotp(sha256Uri, 59_000);
    expect(r2?.code).toBe("46119246");
    expect(generateTotpCode(sha1Uri, 1_111_111_109_000)).toBe("07081804");
  });

  it("accepts valid unpadded and RFC 4648 padded Base32 seeds with spaces, hyphens, and lowercase", () => {
    const res = validateTotpSecret("jbsw-y3dp ehpk 3pxp");
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.normalized).toBe("JBSWY3DPEHPK3PXP");
      expect(res.config.digits).toBe(6);
      expect(res.config.period).toBe(30);
      expect(res.config.algorithm).toBe("sha1");
    }

    // 20 Base32 chars (4 mod 8) + 4 '=' = 24 chars, trailing bits zero ('A' = 0)
    const padded = validateTotpSecret("gezd-gnbv gy3t qojq geza====");
    expect(padded.ok).toBe(true);
    if (padded.ok) {
      expect(padded.normalized).toBe("GEZDGNBVGY3TQOJQGEZA");
    }
  });

  it("extracts issuer and accountName from otpauth://totp URIs", () => {
    const res = validateTotpSecret(
      "otpauth://totp/GitHub:alice%40example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub",
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config.issuer).toBe("GitHub");
      expect(res.config.accountName).toBe("alice@example.com");
      expect(res.normalized).toContain("otpauth://totp/");
    }
  });

  it("rejects hotp URIs, malformed percent-encoding, illegal Base32 lengths/padding/trailing bits, and unknown algorithms", () => {
    expect(validateTotpSecret("otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP&counter=1")).toEqual({
      ok: false,
      error: "unsupported_otp_type",
    });
    // Malformed percent-encoding in URI label must return invalid_totp_secret (never throw URIError)
    expect(
      validateTotpSecret("otpauth://totp/GitHub%ZZ:alice?secret=JBSWY3DPEHPK3PXP"),
    ).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("not-a-valid-seed-0189")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("JBSWY3DP")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    // Illegal Base32 unpadded lengths (1, 3, 6 mod 8)
    expect(validateTotpSecret("JBSWY3DPEHPK3PXPA")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("JBSWY3DPEHPK3PXPAAA")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("JBSWY3DPEHPK3PXPAAAAAA")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    // Illegal padding: unaligned total length, mid-string '=', invalid pad count (2 '=')
    expect(validateTotpSecret("JBSWY3DPEHPK3PXP===")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("JBSW=Y3DPEHPK3PX")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(validateTotpSecret("JBSWY3DPEHPK3PXPAAAAAA==")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    // Non-zero trailing unused bits: 18 chars (2 mod 8 -> 2 trailing unused bits); 'B' = 00001 (non-zero!)
    expect(validateTotpSecret("JBSWY3DPEHPK3PXPAB======")).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
    expect(
      validateTotpSecret("otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&algorithm=MD5"),
    ).toEqual({
      ok: false,
      error: "invalid_totp_secret",
    });
  });

  it("recognizes canonical and legacy TOTP field names", () => {
    expect(isTotpFieldName("totp_secret")).toBe(true);
    expect(isTotpFieldName("otpauth")).toBe(true);
    expect(isTotpFieldName("password")).toBe(false);
    expect(hasTotpField(["login", "password"])).toBe(false);
    expect(hasTotpField(["login", "password", "totp_secret"])).toBe(true);
  });
});

describe("CredentialVault setField and removeFields for TOTP", () => {
  it("adds, replaces, and removes totp_secret without touching login or password", async () => {
    const store = new InMemoryCredentialStore();
    const audit = new InMemoryVaultAuditStore();
    const kms = LocalKMS.withFixedKey(Buffer.alloc(32, 1));
    const vault = new CredentialVault({ store, audit, kms });

    const entry = await vault.store({
      account_id: "acct_1",
      subscription_id: "sub_1",
      service: "example.com",
      fields: { login: "alice@example.com", password: "pw" },
      metadata: { service: "example.com", auth_strategy: "username_password", login_hosts: ["example.com"] },
    });

    const added = await vault.setField(entry.reference, "acct_1", "totp_secret", "JBSWY3DPEHPK3PXP");
    expect(added.field_names).toEqual(["login", "password", "totp_secret"]);

    const replaced = await vault.setField(entry.reference, "acct_1", "totp_secret", RFC_SHA1_SECRET);
    expect(replaced.field_names).toEqual(["login", "password", "totp_secret"]);

    const decrypted = await vault.retrieveForAgentBrowserFill(entry.reference, "acct_1");
    expect(decrypted).toEqual({
      login: "alice@example.com",
      password: "pw",
      totp_secret: RFC_SHA1_SECRET,
    });

    const removed = await vault.removeFields(entry.reference, "acct_1", TOTP_FIELD_NAMES);
    expect(removed.removed).toBe(true);
    expect(removed.field_names).toEqual(["login", "password"]);

    const events = await audit.list("acct_1");
    expect(events.some((e) => e.type === VAULT_AUDIT_TYPES.totpUpdated)).toBe(true);
    expect(events.some((e) => e.type === VAULT_AUDIT_TYPES.totpRemoved)).toBe(true);
  });

  it("refuses to remove all fields from a credential", async () => {
    const store = new InMemoryCredentialStore();
    const audit = new InMemoryVaultAuditStore();
    const kms = LocalKMS.withFixedKey(Buffer.alloc(32, 1));
    const vault = new CredentialVault({ store, audit, kms });

    const entry = await vault.store({
      account_id: "acct_1",
      subscription_id: "sub_1",
      service: "example.com",
      fields: { totp_secret: "JBSWY3DPEHPK3PXP" },
      metadata: { service: "example.com", auth_strategy: "username_password", login_hosts: ["example.com"] },
    });

    await expect(
      vault.removeFields(entry.reference, "acct_1", TOTP_FIELD_NAMES),
    ).rejects.toThrow("cannot remove all fields");
  });

  it("preserves a concurrent password rotation via compare-and-swap retry during setField", async () => {
    const inner = new InMemoryCredentialStore();
    const audit = new InMemoryVaultAuditStore();
    const kms = LocalKMS.withFixedKey(Buffer.alloc(32, 1));
    let injectedRace = false;

    const vault = new CredentialVault({
      store: {
        insert: (r) => inner.insert(r),
        findActive: (ref) => inner.findActive(ref),
        isActive: (ref, a) => inner.isActive(ref, a),
        findActiveByServiceLabel: (a, s, l) => inner.findActiveByServiceLabel(a, s, l),
        markRetrieved: (ref, d) => inner.markRetrieved(ref, d),
        softDelete: (ref, d) => inner.softDelete(ref, d),
        replaceSecret: (ref, p) => inner.replaceSecret(ref, p),
        replaceSecretIfUnchanged: async (ref, expected, payload) => {
          if (!injectedRace) {
            injectedRace = true;
            // Simulate a password rotation landing between decrypt and write.
            await vault.replaceFields(ref, "acct_1", {
              login: "alice@example.com",
              password: "rotated-password-v2",
            });
          }
          return inner.replaceSecretIfUnchanged(ref, expected, payload);
        },
        listByAccount: (a) => inner.listByAccount(a),
        listByAccountIncludingDeleted: (a) => inner.listByAccountIncludingDeleted(a),
        findByIdForAccount: (id, a) => inner.findByIdForAccount(id, a),
        findByIdForAccountIncludingDeleted: (id, a) =>
          inner.findByIdForAccountIncludingDeleted(id, a),
        findByReferenceIncludingDeleted: (ref) => inner.findByReferenceIncludingDeleted(ref),
        restore: (ref) => inner.restore(ref),
        updateMetadata: (ref, exp, inp) => inner.updateMetadata(ref, exp, inp),
        purgeAccount: (a) => inner.purgeAccount(a),
      },
      audit,
      kms,
    });

    const entry = await vault.store({
      account_id: "acct_1",
      subscription_id: "sub_1",
      service: "example.com",
      fields: { login: "alice@example.com", password: "old-password-v1" },
      metadata: {
        service: "example.com",
        auth_strategy: "username_password",
        login_hosts: ["example.com"],
      },
    });

    const result = await vault.setField(entry.reference, "acct_1", "totp_secret", "JBSWY3DPEHPK3PXP", {
      updateMetadata: (meta) => ({ ...meta, require_vouchflow_for_2fa: true }),
    });
    expect(injectedRace).toBe(true);
    expect(result.field_names).toEqual(["login", "password", "totp_secret"]);
    expect(result.metadata.require_vouchflow_for_2fa).toBe(true);

    const decrypted = await vault.retrieveForAgentBrowserFill(entry.reference, "acct_1");
    expect(decrypted).toEqual({
      login: "alice@example.com",
      password: "rotated-password-v2",
      totp_secret: "JBSWY3DPEHPK3PXP",
    });
  });
});
