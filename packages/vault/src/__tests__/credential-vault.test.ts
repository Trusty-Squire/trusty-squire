// CredentialVault — field-map model: create-only store, multi-field,
// labels, retrieve/reveal, proxy with enforced allowlist, rate limit.

import { Buffer } from "node:buffer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AllowlistViolationError,
  CredentialAlreadyExistsError,
  CredentialNotFoundError,
  CredentialVault,
  RestoreConflictError,
  StaleAssertionError,
  VaultRateLimitError,
  mergeAllowedHosts,
  normalizeCredentialHosts,
  normalizeObservedHost,
  type DeviceAssertion,
  type ProxyResponse,
  type VaultStoreInput,
} from "../credential-vault.js";
import { InMemoryCredentialStore, InMemoryVaultAuditStore } from "../in-memory-stores.js";
import { LocalKMS } from "../kms-client.js";
import { VAULT_AUDIT_TYPES } from "../types.js";

const NOW = new Date("2026-05-30T12:00:00.000Z");
const ACCOUNT = "01HACCOUNTAAAAAAAAAAAAAAAA";
const SUB = "01HSUBAAAAAAAAAAAAAAAAAAAA";

function makeVault(
  opts: { now?: () => Date; proxyAuditFailureMode?: "strict" | "best_effort" } = {},
) {
  const store = new InMemoryCredentialStore();
  const audit = new InMemoryVaultAuditStore(opts.now ?? (() => NOW));
  const kms = LocalKMS.withFixedKey(Buffer.alloc(32, 0x42));
  const vault = new CredentialVault({
    store,
    audit,
    kms,
    now: opts.now ?? (() => NOW),
    ...(opts.proxyAuditFailureMode !== undefined
      ? { proxyAuditFailureMode: opts.proxyAuditFailureMode }
      : {}),
  });
  return { vault, store, audit };
}

function storeInput(over: Partial<VaultStoreInput> = {}): VaultStoreInput {
  return {
    account_id: ACCOUNT,
    subscription_id: SUB,
    service: "OpenAI",
    fields: { value: "sk_test_secret" },
    type: "api_key",
    ...over,
  };
}

function assertion(signedAt: Date | string = NOW): DeviceAssertion {
  return {
    signature: "sig",
    signed_at: typeof signedAt === "string" ? signedAt : signedAt.toISOString(),
    signing_device_id: "01HDEVICE",
  };
}

const okResponse: ProxyResponse = {
  status: 200,
  headers: { "content-type": "application/json" },
  body: '{"ok":true}',
  truncated: false,
};

describe("allowed-host derivation helpers", () => {
  it("normalizeObservedHost handles bare hosts and full URLs", () => {
    expect(normalizeObservedHost("api.x.com")).toBe("api.x.com");
    expect(normalizeObservedHost("https://API.x.com/keys?a=1")).toBe("api.x.com");
    expect(normalizeObservedHost("  fred.example.org  ")).toBe("fred.example.org");
    expect(normalizeObservedHost("")).toBeNull();
    expect(normalizeObservedHost("not a url at all")).toBeNull();
  });

  it("mergeAllowedHosts unions observed hosts with the service table, deduped", () => {
    // openai is in the table → api.openai.com; observed host comes first.
    expect(mergeAllowedHosts("openai", ["https://dash.openai.com"])).toEqual([
      "dash.openai.com",
      "api.openai.com",
    ]);
    // unknown service + observed host → never empty.
    expect(mergeAllowedHosts("totally-unknown-saas", ["api.stlouisfed.org"])).toEqual([
      "api.stlouisfed.org",
    ]);
    // unknown service + no observed host → empty (documents the gap).
    expect(mergeAllowedHosts("totally-unknown-saas")).toEqual([]);
    // dedupes when observed equals the table value.
    expect(mergeAllowedHosts("openai", ["api.openai.com"])).toEqual(["api.openai.com"]);
  });

  it("normalizes stored and edited allowlists with the same semantics", () => {
    expect(
      normalizeCredentialHosts(
        ["https://münich.example/path", "not a url at all", "XN--MNICH-KVA.EXAMPLE"],
        "allowed",
      ),
    ).toEqual(["xn--mnich-kva.example"]);
    expect(
      normalizeCredentialHosts(
        ["*.EXAMPLE.IO", "*.co.uk", "*.pages.dev", "*.site.pages.dev"],
        "allowed",
      ),
    ).toEqual(["*.example.io", "*.site.pages.dev"]);
  });
});

describe("store sets allowed_hosts from observed capture hosts", () => {
  it("a new credential for an unknown service still gets a non-empty allowlist", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({ service: "Quirkly", observed_hosts: ["https://api.quirkly.dev/v1"] }),
    );
    expect(entry.allowed_hosts).toEqual(["api.quirkly.dev"]);
  });

  it("re-storing cannot overwrite or change an existing credential's allowlist", async () => {
    const { vault, store } = makeVault();
    // First store: unknown service, no observed host → empty allowlist.
    const a = await vault.store(storeInput({ service: "Quirkly", fields: { value: "sk_1" } }));
    expect(a.allowed_hosts).toEqual([]);
    await expect(
      vault.store(
        storeInput({
          service: "Quirkly",
          fields: { value: "sk_2" },
          observed_hosts: ["api.quirkly.dev"],
        }),
      ),
    ).rejects.toThrow(CredentialAlreadyExistsError);
    const current = await store.findActive(a.reference);
    expect(current?.allowed_hosts).toEqual([]);
  });
});

describe("store + retrieve (field map)", () => {
  it("round-trips a single-field credential", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    expect(entry.field_names).toEqual(["value"]);
    expect(entry.allowed_hosts).toEqual(["api.openai.com"]);
    expect(entry.updated).toBe(false);
    const fields = await vault.retrieve(entry.reference, "user:read", assertion());
    expect(fields).toEqual({ value: "sk_test_secret" });
  });

  it("round-trips a multi-field credential", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({
        service: "AWS",
        fields: { access_key_id: "AKIA", secret_access_key: "abc/123" },
      }),
    );
    expect(entry.field_names.sort()).toEqual(["access_key_id", "secret_access_key"]);
    const fields = await vault.retrieve(entry.reference, "user:read", assertion());
    expect(fields).toEqual({ access_key_id: "AKIA", secret_access_key: "abc/123" });
  });
});

describe("proxy audit failure mode", () => {
  it("records retrieval and audit concurrently after the upstream response", async () => {
    const { vault, store, audit } = makeVault({ proxyAuditFailureMode: "best_effort" });
    const entry = await vault.store(storeInput());
    let retrievalStarted = false;
    let auditStarted = false;
    let releaseRetrieval!: () => void;
    let releaseAudit!: () => void;
    const retrievalReleased = new Promise<void>((resolve) => {
      releaseRetrieval = resolve;
    });
    const auditReleased = new Promise<void>((resolve) => {
      releaseAudit = resolve;
    });
    store.markRetrieved = async () => {
      retrievalStarted = true;
      await retrievalReleased;
    };
    audit.record = async () => {
      auditStarted = true;
      await auditReleased;
    };

    const pending = vault.proxy(
      entry.reference,
      ACCOUNT,
      { method: "POST", url: "https://api.openai.com/v1/chat/completions" },
      async () => okResponse,
    );
    await vi.waitFor(() => expect(retrievalStarted).toBe(true));
    try {
      expect(auditStarted).toBe(true);
    } finally {
      releaseRetrieval();
      releaseAudit();
    }
    await expect(pending).resolves.toEqual(okResponse);
  });

  it("best_effort returns the upstream response even when proxy audit writes fail", async () => {
    const { vault, audit } = makeVault({ proxyAuditFailureMode: "best_effort" });
    const entry = await vault.store(storeInput());
    const originalRecord = audit.record.bind(audit);
    let failAudit = false;
    audit.record = async (event) => {
      if (failAudit) throw new Error("audit database unavailable");
      await originalRecord(event);
    };
    failAudit = true;

    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "POST", url: "https://api.openai.com/v1/chat/completions" },
        async () => okResponse,
      ),
    ).resolves.toEqual(okResponse);
  });

  it("strict mode keeps proxy audit writes on the success path", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput());
    audit.record = async () => {
      throw new Error("audit database unavailable");
    };

    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "POST", url: "https://api.openai.com/v1/chat/completions" },
        async () => okResponse,
      ),
    ).rejects.toThrow(/audit database unavailable/);
  });
});

describe("create-only store (refuses silent overwrites by service+label)", () => {
  it("re-storing the same service+label throws CredentialAlreadyExistsError without overwriting", async () => {
    const { vault, store, audit } = makeVault();
    const a = await vault.store(
      storeInput({
        service: "Lulu.com",
        fields: { "Client id": "sandbox-id", "Client secret": "sandbox-secret" },
        observed_hosts: ["api.sandbox.lulu.com"],
      }),
    );
    await expect(
      vault.store(
        storeInput({
          service: "lulu.com",
          fields: { "Client id": "prod-id", "Client secret": "prod-secret" },
          observed_hosts: ["api.lulu.com"],
        }),
      ),
    ).rejects.toThrow(CredentialAlreadyExistsError);

    expect(await store.listByAccount(ACCOUNT)).toHaveLength(1);
    const fields = await vault.retrieve(a.reference, "user:read", assertion());
    expect(fields).toEqual({ "Client id": "sandbox-id", "Client secret": "sandbox-secret" });
    expect(audit.events.filter((e) => e.type === VAULT_AUDIT_TYPES.rotated)).toHaveLength(0);
  });

  it("concurrent first stores let one win and reject the other with CredentialAlreadyExistsError", async () => {
    const { vault, store } = makeVault();
    const results = await Promise.allSettled([
      vault.store(storeInput({ fields: { value: "sk_first" } })),
      vault.store(storeInput({ fields: { value: "sk_second" } })),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      CredentialAlreadyExistsError,
    );
    expect(await store.listByAccount(ACCOUNT)).toHaveLength(1);
    const winner = (fulfilled[0] as PromiseFulfilledResult<{ reference: string; updated: boolean }>)
      .value;
    expect(winner.updated).toBe(false);
    expect(await vault.retrieve(winner.reference, "user:read", assertion())).toMatchObject({
      value: expect.stringMatching(/^sk_(first|second)$/),
    });
  });

  it("a different label is a separate entry", async () => {
    const { vault } = makeVault();
    const def = await vault.store(storeInput({ fields: { value: "sk_default" } }));
    const prod = await vault.store(storeInput({ label: "prod", fields: { value: "sk_prod" } }));
    expect(prod.reference).not.toBe(def.reference);
    expect(prod.label).toBe("prod");
    expect(await vault.retrieve(def.reference, "user:read", assertion())).toEqual({
      value: "sk_default",
    });
    expect(await vault.retrieve(prod.reference, "user:read", assertion())).toEqual({
      value: "sk_prod",
    });
  });

  it("metadata update refuses to collide with another active service label", async () => {
    const { vault, store } = makeVault();
    const def = await vault.store(storeInput({ fields: { value: "sk_default" } }));
    const prod = await vault.store(storeInput({ label: "prod", fields: { value: "sk_prod" } }));
    const current = (await store.findActive(prod.reference))!;
    await expect(
      store.updateMetadata(
        prod.reference,
        {
          label: current.label,
          allowed_hosts: current.allowed_hosts,
          metadata: current.metadata,
        },
        { label: def.label },
      ),
    ).resolves.toBe("conflict");
  });

  it("keeps one active service-label slot across concurrent rename and restore", async () => {
    const { vault, store } = makeVault();
    const first = await vault.store(
      storeInput({ service: "Stripe", label: "first", fields: { value: "sk_first" } }),
    );
    const shared = await vault.store(
      storeInput({ service: "Stripe", label: "shared", fields: { value: "sk_shared" } }),
    );
    await vault.delete(shared.reference, ACCOUNT);

    const current = (await store.findActive(first.reference))!;
    const rename = async (): Promise<void> => {
      const result = await store.updateMetadata(
        first.reference,
        {
          label: current.label,
          allowed_hosts: current.allowed_hosts,
          metadata: current.metadata,
        },
        { label: "shared" },
      );
      if (result !== "updated") throw new RestoreConflictError(first.reference, "Stripe", "shared");
    };
    const results = await Promise.allSettled([rename(), vault.restore(shared.reference, ACCOUNT)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(
      results.some(
        (result) => result.status === "rejected" && result.reason instanceof RestoreConflictError,
      ),
    ).toBe(true);
    expect(
      (await store.listByAccount(ACCOUNT)).filter(
        (credential) => credential.label === "shared" && credential.metadata.service === "Stripe",
      ),
    ).toHaveLength(1);
  });

  it("rejects an empty field map", async () => {
    const { vault } = makeVault();
    await expect(vault.store(storeInput({ fields: {} }))).rejects.toThrow(/at least one field/);
  });
});

describe("delete + reveal", () => {
  it("delete soft-deletes, audits pre-deletion display metadata, then retrieve 404s", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput({ service: "OpenRouter", label: "production" }));
    await vault.delete(entry.reference, ACCOUNT);
    expect((await audit.list(ACCOUNT, { type: VAULT_AUDIT_TYPES.deleted }))[0]).toMatchObject({
      type: "vault.credential_deleted",
      payload: { reference: entry.reference, service: "OpenRouter", label: "production" },
    });
    await expect(vault.retrieve(entry.reference, "user:read", assertion())).rejects.toThrow(
      CredentialNotFoundError,
    );
  });

  it("reveal returns the field map, account-scoped", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    expect(await vault.reveal(entry.reference, ACCOUNT)).toEqual({ value: "sk_test_secret" });
    await expect(vault.reveal(entry.reference, "01HOTHER")).rejects.toThrow(
      CredentialNotFoundError,
    );
  });
});

describe("proxy (write-only sink, enforced allowlist)", () => {
  it("allows a domain-wide entry at the apex and subdomains only", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({ service: "Example", observed_hosts: ["app.example.io", "*.example.io"] }),
    );
    expect(entry.allowed_hosts).toEqual(["app.example.io", "*.example.io"]);

    for (const host of ["example.io", "api.example.io", "deep.api.example.io"]) {
      await expect(
        vault.proxy(
          entry.reference,
          ACCOUNT,
          { method: "GET", url: `https://${host}/` },
          async () => okResponse,
        ),
      ).resolves.toEqual(okResponse);
    }
    for (const host of ["example.com", "evil-example.io"]) {
      await expect(
        vault.proxy(
          entry.reference,
          ACCOUNT,
          { method: "GET", url: `https://${host}/` },
          async () => okResponse,
        ),
      ).rejects.toThrow(AllowlistViolationError);
    }
  });

  it("keeps exact host entries exact for existing credentials", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({ service: "Example", observed_hosts: ["app.example.io"] }),
    );
    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "GET", url: "https://api.example.io/" },
        async () => okResponse,
      ),
    ).rejects.toThrow(AllowlistViolationError);
  });

  it("scopes a private public suffix entry to one site", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({ service: "Example", observed_hosts: ["*.site.pages.dev"] }),
    );
    expect(entry.allowed_hosts).toEqual(["*.site.pages.dev"]);
    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "GET", url: "https://api.site.pages.dev/" },
        async () => okResponse,
      ),
    ).resolves.toEqual(okResponse);
    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "GET", url: "https://other.pages.dev/" },
        async () => okResponse,
      ),
    ).rejects.toThrow(AllowlistViolationError);
  });

  it("hands fields to the executor for an allowlisted host; secret never returned", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput());
    let seen: Record<string, string> | null = null;
    const res = await vault.proxy(
      entry.reference,
      ACCOUNT,
      { method: "GET", url: "https://api.openai.com/v1/models" },
      async ({ fields }) => {
        seen = fields;
        return okResponse;
      },
    );
    expect(res.status).toBe(200);
    expect(seen).toEqual({ value: "sk_test_secret" });
    expect(JSON.stringify(audit.events)).not.toContain("sk_test_secret");
  });

  it("allows audited server-side egress above the plaintext retrieval ceiling", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput());
    for (let i = 0; i < 100; i++) {
      await audit.record({
        account_id: ACCOUNT,
        type: VAULT_AUDIT_TYPES.retrieved,
        payload: { reference: entry.reference, requester: "user", outcome: "success" },
      });
    }

    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "GET", url: "https://api.openai.com/v1/models" },
        async () => okResponse,
      ),
    ).resolves.toEqual(okResponse);
    expect(
      audit.events.some(
        (event) =>
          event.type === VAULT_AUDIT_TYPES.proxyExecuted &&
          event.payload.reference === entry.reference,
      ),
    ).toBe(true);
    expect(await audit.countRecentRetrievals(ACCOUNT, NOW)).toBe(100);
  });

  it("hard-rejects an off-allowlist host before decrypt/dispatch", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    let called = false;
    await expect(
      vault.proxy(
        entry.reference,
        ACCOUNT,
        { method: "GET", url: "https://evil.example.com/x" },
        async () => {
          called = true;
          return okResponse;
        },
      ),
    ).rejects.toThrow(AllowlistViolationError);
    expect(called).toBe(false);
  });

  it("cannot proxy another account's credential", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    await expect(
      vault.proxy(
        entry.reference,
        "01HOTHER",
        { method: "GET", url: "https://api.openai.com/" },
        async () => okResponse,
      ),
    ).rejects.toThrow(CredentialNotFoundError);
  });
});

describe("retrieve guards", () => {
  it("stale assertion is rejected", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    const old = new Date(NOW.getTime() - 2 * 60 * 60 * 1000).toISOString();
    await expect(vault.retrieve(entry.reference, "user:read", assertion(old))).rejects.toThrow(
      StaleAssertionError,
    );
  });

  it("rate limit trips after 100 retrievals in the window", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput());
    for (let i = 0; i < 100; i++) {
      await audit.record({
        account_id: ACCOUNT,
        type: "vault.credential_retrieved",
        payload: { reference: entry.reference, requester: "user", outcome: "success" },
      });
    }
    await expect(vault.retrieve(entry.reference, "user:read", assertion())).rejects.toThrow(
      VaultRateLimitError,
    );
  });

  it("web reveal is subject to the same rate limit (no human bypass)", async () => {
    const { vault, audit } = makeVault();
    const entry = await vault.store(storeInput());
    for (let i = 0; i < 100; i++) {
      await audit.record({
        account_id: ACCOUNT,
        type: "vault.credential_retrieved",
        payload: { reference: entry.reference, requester: "user", outcome: "success" },
      });
    }
    await expect(vault.reveal(entry.reference, ACCOUNT)).rejects.toThrow(VaultRateLimitError);
    // and the breach is itself audited as a rate_limited reveal
    expect(
      audit.events.some(
        (e) => e.payload.outcome === "rate_limited" && e.payload.purpose === "user:vault_reveal",
      ),
    ).toBe(true);
  });
});

describe("envelope health check", () => {
  it("reports healthy when the envelope decrypts, with field count, no secret", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(
      storeInput({ fields: { access_key_id: "AKIA", secret_access_key: "shh" } }),
    );
    const health = await vault.checkHealth(entry.reference, ACCOUNT);
    expect(health.healthy).toBe(true);
    expect(health.field_count).toBe(2);
    expect(health.algorithm).toBe("AES-256-GCM");
    expect(JSON.stringify(health)).not.toContain("shh");
  });

  it("reports unhealthy when the master key can't decrypt the KEK", async () => {
    const store = new InMemoryCredentialStore();
    const audit = new InMemoryVaultAuditStore(() => NOW);
    const sealed = new CredentialVault({
      store,
      audit,
      kms: LocalKMS.withFixedKey(Buffer.alloc(32, 0x42)),
      now: () => NOW,
    });
    const entry = await sealed.store(storeInput());
    // a vault wired to a DIFFERENT master key sees the same row but the
    // KEK blob no longer authenticates — exactly the post-bad-rotation rot
    const wrongKey = new CredentialVault({
      store,
      audit,
      kms: LocalKMS.withFixedKey(Buffer.alloc(32, 0x99)),
      now: () => NOW,
    });
    const health = await wrongKey.checkHealth(entry.reference, ACCOUNT);
    expect(health.healthy).toBe(false);
    expect(health.error).toBeDefined();
    // the correctly-keyed vault still reports healthy
    expect((await sealed.checkHealth(entry.reference, ACCOUNT)).healthy).toBe(true);
  });

  it("rejects a cross-account health probe", async () => {
    const { vault } = makeVault();
    const entry = await vault.store(storeInput());
    await expect(vault.checkHealth(entry.reference, "01HOTHER")).rejects.toThrow(
      CredentialNotFoundError,
    );
  });
});

describe("LocalKMS sanity", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("round-trips through fromEnv hex key", async () => {
    const kms = LocalKMS.fromEnv({
      LOCAL_KMS_KEY: Buffer.alloc(32, 0x11).toString("hex"),
    } as NodeJS.ProcessEnv);
    const blob = await kms.encrypt(Buffer.from("secret"));
    expect((await kms.decrypt(blob)).toString("utf8")).toBe("secret");
  });
});

describe("capture write identity", () => {
  it("repairs a failed storage audit across restart without duplicate events", async () => {
    const { vault, store, audit } = makeVault();
    const input = storeInput({ write_id: "audit-repair", label: "fresh" });
    vi.spyOn(audit, "record").mockRejectedValueOnce(new Error("audit unavailable"));
    await expect(vault.store(input)).rejects.toThrow("audit unavailable");
    expect(audit.events).toHaveLength(0);
    const insert = vi.spyOn(store, "insert");
    const restarted = new CredentialVault({
      store,
      audit,
      kms: LocalKMS.withFixedKey(Buffer.alloc(32, 0x42)),
    });
    const receipt = await restarted.store(input);
    expect(await restarted.store(input)).toEqual(receipt);
    expect(insert).not.toHaveBeenCalled();
    expect(audit.events).toHaveLength(1);
    expect(audit.events[0]).toMatchObject({
      type: VAULT_AUDIT_TYPES.stored,
      payload: { reference: receipt.reference },
    });
  });
  it("stores a concurrent capture once and reconciles without rotation", async () => {
    const { vault, store, audit } = makeVault();
    const insert = vi.spyOn(store, "insert");
    const rotate = vi.spyOn(store, "replaceSecret");
    const input = storeInput({ write_id: "operation-1", label: "fresh" });
    const [first, second] = await Promise.all([vault.store(input), vault.store(input)]);
    expect(second).toEqual(first);
    expect(first.updated).toBe(false);
    expect(rotate).not.toHaveBeenCalled();
    const calls = insert.mock.calls.length;
    const restarted = new CredentialVault({
      store,
      audit,
      kms: LocalKMS.withFixedKey(Buffer.alloc(32, 0x42)),
    });
    expect(await restarted.store(input)).toEqual(first);
    expect(insert).toHaveBeenCalledTimes(calls);
    expect(JSON.stringify(first)).not.toContain(input.fields.value);
    await expect(vault.store({ ...input, service: "Other" })).rejects.toThrow("conflicts");
    await expect(vault.store({ ...input, fields: { value: "different" } })).rejects.toThrow(
      "conflicts",
    );
    await expect(vault.store({ ...input, write_id: "operation-2" })).rejects.toThrow(
      "refuses to rotate",
    );
    expect(rotate).not.toHaveBeenCalled();
  });

  it("cannot replace an old credential or share capture identity across accounts", async () => {
    const { vault } = makeVault();
    const old = await vault.store(storeInput());
    await expect(
      vault.store(storeInput({ write_id: "capture", fields: { value: "new" } })),
    ).rejects.toThrow("refuses to rotate");
    const other = await vault.store(
      storeInput({ account_id: "other-account", write_id: "capture" }),
    );
    expect(other.reference).not.toBe(old.reference);
    const first = await vault.store(storeInput({ write_id: "capture", label: "fresh" }));
    expect(first.reference).not.toBe(other.reference);
  });

  it("replays when a concurrent identical write_id inserts between findActive and slot lookup", async () => {
    const { vault, store } = makeVault();
    const input = storeInput({
      write_id: "race-write-id",
      service: "Lulu.com",
      label: "sandbox",
      observed_hosts: ["api.sandbox.lulu.com"],
    });

    const originalFindActive = store.findActive.bind(store);
    let releaseFirstFind!: () => void;
    let firstFindEntered!: () => void;
    const firstFindReady = new Promise<void>((resolve) => {
      firstFindEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirstFind = resolve;
    });

    let callCount = 0;
    vi.spyOn(store, "findActive").mockImplementation(async (ref) => {
      callCount += 1;
      const result = await originalFindActive(ref);
      if (callCount === 1) {
        // Request A observed null on findActive(ref); pause before its slot lookup
        // so Request B can insert the exact same reference first.
        firstFindEntered();
        await gate;
      }
      return result;
    });

    const reqA = vault.store(input);
    await firstFindReady;
    const receiptB = await vault.store(input);
    releaseFirstFind();
    const receiptA = await reqA;

    expect(receiptA).toEqual(receiptB);
    expect(receiptA.updated).toBe(false);

    // A different write_id hitting the same slot still fails with CredentialAlreadyExistsError.
    await expect(vault.store({ ...input, write_id: "other-write-id" })).rejects.toThrow(
      CredentialAlreadyExistsError,
    );
  });

  it("rejects capture replays whose normalized metadata or observed_hosts changed", async () => {
    const { vault } = makeVault();
    const input = storeInput({
      write_id: "meta-check",
      service: "Lulu.com",
      label: "sandbox",
      type: "api_key",
      env_var_suggestion: "LULU_SANDBOX_KEY",
      observed_hosts: ["api.sandbox.lulu.com"],
      metadata: { source: "capture", auth_strategy: "bearer" },
    });

    const first = await vault.store(input);
    // Equivalent normalized host formatting still replays cleanly.
    const sameNormalized = await vault.store({
      ...input,
      observed_hosts: ["https://API.SANDBOX.LULU.COM/v1"],
    });
    expect(sameNormalized).toEqual(first);

    // Changing observed_hosts, type, env_var_suggestion, or metadata must be rejected.
    const withoutHosts = { ...input };
    delete withoutHosts.observed_hosts;
    await expect(
      vault.store({ ...input, observed_hosts: ["api.lulu.com"] }),
    ).rejects.toThrow("conflicts with credential metadata");
    await expect(vault.store(withoutHosts)).rejects.toThrow(
      "conflicts with credential metadata",
    );
    await expect(vault.store({ ...input, type: "oauth" })).rejects.toThrow(
      "conflicts with credential metadata",
    );
    await expect(
      vault.store({ ...input, env_var_suggestion: "LULU_PROD_KEY" }),
    ).rejects.toThrow("conflicts with credential metadata");
    await expect(
      vault.store({ ...input, metadata: { source: "capture", auth_strategy: "basic" } }),
    ).rejects.toThrow("conflicts with credential metadata");
  });

  it("validates capture replays against immutable creation metadata after host and label edits", async () => {
    const { vault, store } = makeVault();
    const original = storeInput({
      write_id: "immutable-meta-check",
      service: "Lulu.com",
      label: "sandbox",
      observed_hosts: ["api.sandbox.lulu.com"],
      metadata: { source: "capture" },
    });

    const created = await vault.store(original);
    const current = await store.findActive(created.reference);
    expect(current).not.toBeNull();

    // Edit allowed_hosts, label, and metadata (even omitting internal keys in the edit input).
    const editOutcome = await store.updateMetadata(
      created.reference,
      {
        label: current!.label,
        allowed_hosts: current!.allowed_hosts,
        metadata: current!.metadata,
      },
      {
        label: "sandbox-edited",
        allowed_hosts: ["api.lulu.com"],
        metadata: { service: "Lulu.com", source: "capture", login_hosts: ["login.lulu.com"] },
      },
    );
    expect(editOutcome).toBe("updated");

    // Retrying the exact original capture request still succeeds against the immutable creation metadata.
    const replayed = await vault.store(original);
    expect(replayed.reference).toBe(created.reference);
    expect(replayed.allowed_hosts).toEqual(["api.lulu.com"]);
    expect(replayed.label).toBe("sandbox-edited");
    expect(replayed.updated).toBe(false);

    // Reusing the same write_id with the newly edited hosts or label must be rejected.
    await expect(
      vault.store({ ...original, observed_hosts: ["api.lulu.com"] }),
    ).rejects.toThrow("conflicts with credential metadata");
    await expect(
      vault.store({ ...original, label: "sandbox-edited" }),
    ).rejects.toThrow("conflicts with credential metadata");
  });

  it("preserves legacy identity and field replay checks for preexisting rows without a digest", async () => {
    const { vault, store } = makeVault();
    const original = storeInput({
      write_id: "legacy-row-check",
      service: "Lulu.com",
      label: "sandbox",
      observed_hosts: ["api.sandbox.lulu.com"],
      metadata: { source: "capture" },
    });

    // Seed a preexisting-format row (lacking _capture_creation_digest) whose
    // allowed_hosts were later edited to a different host.
    const created = await vault.store(original);
    const createdRecord = await store.findActive(created.reference);
    expect(createdRecord).not.toBeNull();
    const legacyMetadata = { ...createdRecord!.metadata };
    delete legacyMetadata._capture_creation_digest;
    await store.purgeAccount(original.account_id);
    await store.insert({
      ...createdRecord!,
      allowed_hosts: ["api.lulu.com"],
      metadata: legacyMetadata,
    });

    // Exact retry of the original capture request still succeeds despite the host edit.
    const replayed = await vault.store(original);
    expect(replayed.reference).toBe(created.reference);
    expect(replayed.allowed_hosts).toEqual(["api.lulu.com"]);
    expect(replayed.updated).toBe(false);

    // Legacy identity and field checks still reject mismatched service, label, or fields.
    await expect(vault.store({ ...original, service: "Other" })).rejects.toThrow("conflicts");
    await expect(vault.store({ ...original, label: "other" })).rejects.toThrow("conflicts");
    await expect(
      vault.store({ ...original, fields: { value: "different-secret" } }),
    ).rejects.toThrow("conflicts");
  });
});
