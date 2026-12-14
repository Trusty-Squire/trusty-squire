import { inputJsonSchema } from "../tools/input-json-schema.js";
// Tests for the surviving MCP tools.
//
// The native-provision cluster (provision/cancel/get_usage/list_services/
// list_subscriptions/rotate_credential/wait_for_approval) was sunset in
// 0.8 along with the runtime + mandate-validator packages. What's left:
// the interactive provisioning driver, vault tools, and extract-failure
// diagnostic pair.

import { describe, expect, it, vi } from "vitest";
import { ApiCallError, type ApiClient } from "../api-client.js";
import {
  auditLogTool,
  editAppAccessTool,
  grantAppAccessTool,
  listAppAccessTool,
  listCredentialsTool,
  listPaymentCardsTool,
  revokeAppAccessTool,
  buildToolRegistry,
  findTool,
  TOOLS,
} from "../tools/index.js";

function makeMockApi(overrides: Partial<ApiClient> = {}): ApiClient {
  return {
    listCredentials: vi.fn(),
    ...overrides,
  } as unknown as ApiClient;
}

describe("list_credentials", () => {
  it("returns the vault credential metadata list", async () => {
    const listCredentials = vi.fn().mockResolvedValue({
      credentials: [
        {
          id: "c1",
          reference: "vault://acct/c1",
          service: "Resend",
          key_name: "RESEND_API_KEY",
          type: "api_key",
          created_at: "now",
          stale: true,
          last_retrieved_at: null,
          retrieval_count: 0,
        },
      ],
    });
    const api = makeMockApi({ listCredentials } as unknown as ApiClient);
    const parsed = listCredentialsTool.inputSchema.parse({});
    const res = (await listCredentialsTool.handler(parsed, api)) as {
      credentials: { reference: string }[];
    };
    expect(res.credentials).toHaveLength(1);
    expect(res.credentials[0]?.reference).toBe("vault://acct/c1");
    expect(res.credentials[0]).not.toHaveProperty("stale");
    expect(listCredentials).toHaveBeenCalledOnce();
  });

  it("filters by service case-insensitively (string) and skips null-service rows", async () => {
    const listCredentials = vi.fn().mockResolvedValue({
      credentials: [
        { reference: "vault://acct/exa", service: "Exa", label: "default" },
        { reference: "vault://acct/groq", service: "groq", label: "default" },
        { reference: "vault://acct/misc", service: null, label: "misc" },
      ],
    });
    const api = makeMockApi({ listCredentials } as unknown as ApiClient);
    const parsed = listCredentialsTool.inputSchema.parse({ service: "EXA" });
    const res = (await listCredentialsTool.handler(parsed, api)) as {
      credentials: { reference: string }[];
    };
    expect(res.credentials).toEqual([
      { reference: "vault://acct/exa", service: "Exa", label: "default" },
    ]);
  });

  it("filters by an array of services (any match, case-insensitive)", async () => {
    const listCredentials = vi.fn().mockResolvedValue({
      credentials: [
        { reference: "vault://acct/exa", service: "Exa", label: "default" },
        { reference: "vault://acct/groq", service: "groq", label: "default" },
        { reference: "vault://acct/other", service: "Resend", label: "default" },
      ],
    });
    const api = makeMockApi({ listCredentials } as unknown as ApiClient);
    const parsed = listCredentialsTool.inputSchema.parse({ service: ["GROQ", "exa"] });
    const res = (await listCredentialsTool.handler(parsed, api)) as {
      credentials: { reference: string }[];
    };
    expect(res.credentials.map((c) => c.reference)).toEqual([
      "vault://acct/exa",
      "vault://acct/groq",
    ]);
  });

  it("fields=summary returns only the compact summary projection", async () => {
    const listCredentials = vi.fn().mockResolvedValue({
      credentials: [
        {
          id: "c1",
          reference: "vault://acct/c1",
          service: "Exa",
          label: "default",
          field_names: ["api_key"],
          key_name: "EXA_API_KEY",
          type: "api_key",
          allowed_hosts: ["api.exa.ai"],
          auth_strategy: "api_key",
          signin_url: null,
          login_hosts: [],
          created_at: "2026-09-11T00:00:00.000Z",
          stale: true,
          last_retrieved_at: null,
          retrieval_count: 0,
        },
      ],
    });
    const api = makeMockApi({ listCredentials } as unknown as ApiClient);
    const parsed = listCredentialsTool.inputSchema.parse({ fields: "summary" });
    const res = (await listCredentialsTool.handler(parsed, api)) as {
      credentials: Record<string, unknown>[];
    };
    expect(res.credentials).toHaveLength(1);
    // Exactly the summary shape — no key_name, type, auth_strategy, ids, etc.
    expect(Object.keys(res.credentials[0]!).sort()).toEqual([
      "allowed_hosts",
      "created_at",
      "field_names",
      "label",
      "reference",
      "service",
    ]);
    expect(res.credentials[0]).not.toHaveProperty("stale");
  });

  it("requires an active session", async () => {
    await expect(listCredentialsTool.handler({}, null)).rejects.toThrow(/Trusty Squire session/);
  });
});

describe("list_payment_cards", () => {
  it("distinguishes identically labelled saved cards by last4 without returning blobs", async () => {
    const listPaymentCards = vi.fn().mockResolvedValue([
      { id: "card_1", label: "Personal", last4: "6413", brand: "Mastercard DBS", blob: "sealed" },
      { id: "card_2", label: "Personal", last4: "9192", brand: "Mastercard DBS", blob: "sealed" },
      { id: "legacy", label: "Old card", last4: null },
    ]);
    const api = makeMockApi({ listPaymentCards } as unknown as ApiClient);

    await expect(listPaymentCardsTool.handler({}, api)).resolves.toEqual({
      cards: [
        { id: "card_1", label: "Personal", last4: "6413" },
        { id: "card_2", label: "Personal", last4: "9192" },
        { id: "legacy", label: "Old card", last4: null },
      ],
    });
  });
});

// Approval detection is system-owned: progress notifications surface the link
// while inject_card waits, and a bounded wait preserves the same approval.
describe("revoke_app_access", () => {
  it("revokes a grant by id via the egress DELETE route", async () => {
    const revokeEgressGrant = vi.fn().mockResolvedValue({ revoked: true, grant_id: "g_abc" });
    const api = makeMockApi({ revokeEgressGrant } as unknown as ApiClient);
    const parsed = revokeAppAccessTool.inputSchema.parse({ grant_id: "g_abc" });
    const res = (await revokeAppAccessTool.handler(parsed, api)) as { revoked: boolean };
    expect(res.revoked).toBe(true);
    expect(revokeEgressGrant).toHaveBeenCalledWith("g_abc");
  });

  it("requires grant_id", () => {
    expect(() => revokeAppAccessTool.inputSchema.parse({})).toThrow();
  });

  it("requires an active session", async () => {
    await expect(revokeAppAccessTool.handler({ grant_id: "g" }, null)).rejects.toThrow(
      /Trusty Squire session/,
    );
  });

  it("is marked destructive", () => {
    expect(revokeAppAccessTool.annotations?.destructiveHint).toBe(true);
  });
});

describe("list_app_access", () => {
  it.each([{}, { active_only: true }, { active_only: false }])("lists grants with filter %o", async (filter) => {
    const listEgressGrants = vi.fn().mockResolvedValue({
      grants: [{ grant_id: "g1", credential_ref: "vault://a/c", revoked_at: null }],
    });
    const api = makeMockApi({ listEgressGrants } as unknown as ApiClient);
    const parsed = listAppAccessTool.inputSchema.parse(filter);
    const res = (await listAppAccessTool.handler(parsed, api)) as { grants: unknown[] };
    expect(res.grants).toHaveLength(1);
    expect(listEgressGrants).toHaveBeenCalledWith(
      ...("active_only" in filter ? [{ activeOnly: filter.active_only }] : []),
    );
  });
});

describe("grant_app_access and edit_app_access", () => {
  it("passes labels and expiry to mint, and explicit clears to the update endpoint", async () => {
    const grantAppAccess = vi.fn().mockResolvedValue({ grant_id: "g_abc" });
    const updateEgressGrant = vi.fn().mockResolvedValue({ grant_id: "g_abc", expires_at: null });
    const api = makeMockApi({ grantAppAccess, updateEgressGrant });
    const mint = { service: "OpenAI", label: "Reports", expires_in_seconds: 60 };
    await grantAppAccessTool.handler(grantAppAccessTool.inputSchema.parse(mint), api);
    expect(grantAppAccess).toHaveBeenCalledWith(mint);

    const changes = { label: null, expires_in_seconds: null, rate_limit_per_hour: 3 };
    const parsed = editAppAccessTool.inputSchema.parse({ grant_id: "g_abc", ...changes });
    await expect(editAppAccessTool.handler(parsed, api)).resolves.toEqual({
      grant_id: "g_abc", expires_at: null,
    });
    expect(updateEgressGrant).toHaveBeenCalledWith("g_abc", changes);
    expect(editAppAccessTool.inputSchema.safeParse({ grant_id: "g_abc" }).success).toBe(false);
  });
});

describe("audit_log", () => {
  it("reads the account audit ledger with optional filters", async () => {
    const listAudit = vi.fn().mockResolvedValue({
      events: [{ id: "e1", type: "proxy_executed", emitted_at: "now" }],
      next_before: null,
    });
    const api = makeMockApi({ listAudit } as unknown as ApiClient);
    const parsed = auditLogTool.inputSchema.parse({ limit: 10, type: "proxy_executed" });
    const res = (await auditLogTool.handler(parsed, api)) as { view: string; events: unknown[] };
    // Default is the shaped security ledger; an egress row with no recorded
    // status can't be shown to have succeeded, so it surfaces as an anomaly.
    expect(res.view).toBe("ledger");
    expect(res.events).toHaveLength(1);
    expect(listAudit).toHaveBeenCalledWith(expect.objectContaining({ type: "proxy_executed" }));
  });

  it("view:raw passes the legacy filters straight through", async () => {
    const listAudit = vi.fn().mockResolvedValue({
      events: [{ id: "e1", type: "proxy_executed", emitted_at: "now" }],
      next_before: null,
    });
    const api = makeMockApi({ listAudit } as unknown as ApiClient);
    const parsed = auditLogTool.inputSchema.parse({
      view: "raw",
      limit: 10,
      type: "proxy_executed",
    });
    const res = (await auditLogTool.handler(parsed, api)) as { events: unknown[] };
    expect(res.events).toHaveLength(1);
    expect(listAudit).toHaveBeenCalledWith({ limit: 10, type: "proxy_executed" });
  });

  it("rejects an out-of-range limit", () => {
    expect(() => auditLogTool.inputSchema.parse({ limit: 9999 })).toThrow();
  });

  it("requires an active session", async () => {
    await expect(auditLogTool.handler({}, null)).rejects.toThrow(/Trusty Squire session/);
  });

  it("is read-only", () => {
    expect(auditLogTool.annotations?.readOnlyHint).toBe(true);
  });
});

describe("TOOLS registry", () => {
  it("exposes exactly the lean v2.0 surface (repl + playbooks + vault tools) with clean input schemas", () => {
    const target = [
      "repl",
      "playbooks",
      "list_credentials",
      "list_payment_cards",
      "edit_payment_card",
    ];
    const unchanged = [
      "audit_log",
      "delete_credential",
      "edit_credential",
      "edit_app_access",
      "fetch_credential",
      "grant_app_access",
      "list_app_access",
      "revoke_app_access",
      "store_credential",
      "use_credential",
    ];
    expect(target).toHaveLength(5);
    expect(TOOLS.map((tool) => tool.name).sort()).toEqual([...target, ...unchanged].sort());
    const assertNoKind = (schema: unknown): void => {
      if (typeof schema !== "object" || schema === null) return;
      if (!Array.isArray(schema)) expect(Object.keys(schema)).not.toContain("kind");
      for (const child of Object.values(schema)) assertNoKind(child);
    };
    for (const name of target) assertNoKind(inputJsonSchema(findTool(name)!.inputSchema));
  });

  it("drops every legacy payment orchestration alias", () => {
    expect(TOOLS.map((t) => t.name)).not.toContain("operate_payment_await");
    expect(findTool("operate_payment_await")).toBeNull();
    expect(findTool("operate_payment_status")).toBeNull();
    expect(findTool("operate_pay")).toBeNull();
  });

  it("adds the two-stage extract diagnostics profile only when explicitly enabled", async () => {
    for (const disabled of [undefined, "", "0", "false", "off"]) {
      const tools = buildToolRegistry(
        disabled === undefined ? {} : { TRUSTY_SQUIRE_DIAGNOSTICS: disabled },
      );
      expect(tools).toHaveLength(15);
      expect(tools.map((tool) => tool.name)).not.toEqual(
        expect.arrayContaining(["list_extract_failures", "get_extract_failure"]),
      );
    }

    const tools = buildToolRegistry({ TRUSTY_SQUIRE_DIAGNOSTICS: "1" });
    expect(tools).toHaveLength(17);
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["list_extract_failures", "get_extract_failure"]),
    );

    const list = tools.find((tool) => tool.name === "list_extract_failures")!;
    const detail = tools.find((tool) => tool.name === "get_extract_failure")!;
    const listExtractFailures = vi.fn().mockResolvedValue({
      snapshots: [{ id: "extract_1", service: "railway" }],
    });
    const getExtractFailure = vi.fn().mockResolvedValue({
      id: "extract_1",
      html: "<button>Copy token</button>",
      screenshot_jpeg_base64: "jpeg-bytes",
    });
    const api = makeMockApi({ listExtractFailures, getExtractFailure } as unknown as ApiClient);

    const listed = (await list.handler(list.inputSchema.parse({ limit: 5 }), api)) as {
      snapshots: { id: string }[];
    };
    const fetched = (await detail.handler(
      detail.inputSchema.parse({ id: listed.snapshots[0]!.id }),
      api,
    )) as Record<string, unknown>;

    expect(listExtractFailures).toHaveBeenCalledWith(5);
    expect(getExtractFailure).toHaveBeenCalledWith("extract_1");
    expect(fetched).toMatchObject({
      id: "extract_1",
      html: "<button>Copy token</button>",
      screenshot_omitted: true,
    });
    expect(fetched).not.toHaveProperty("screenshot_jpeg_base64");
  });

  it("exposes the lean v2.0 tool surface (repl + playbooks + vault tools) with zero legacy operate_* or inject_card tools", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toContain("repl");
    expect(names).toContain("list_credentials");
    expect(names).toContain("store_credential");
    expect(names).toContain("edit_credential");
    expect(names).toContain("delete_credential");
    expect(names).toContain("use_credential");
    expect(names).toContain("fetch_credential");
    expect(names).toContain("grant_app_access");
    expect(names).toContain("list_app_access");
    expect(names).toContain("edit_app_access");
    expect(names).toContain("revoke_app_access");
    expect(names).toContain("audit_log");
    expect(names).toContain("list_payment_cards");
    expect(names).toContain("edit_payment_card");
    expect(names.filter((n) => n.startsWith("operate_"))).toEqual([]);
    expect(names).not.toContain("inject_card");
    expect(names).not.toContain("provision");
    expect(names).not.toContain("check_provision_status");
    expect(names.length).toBe(new Set(names).size);
  });

  it("does not register removed legacy operate_* or inject_card tools", () => {
    for (const name of [
      "operate_start",
      "operate_drive",
      "operate_finish",
      "operate_observe",
      "operate_click",
      "operate_login",
      "operate_extract",
      "operate_fetch_text",
      "operate_share",
      "operate_dialog",
      "inject_card",
      "operate_fill_credential",
    ]) {
      expect(findTool(name)).toBeNull();
    }
  });

  it("every tool has a non-trivial description (helps the coding agent decide when to call)", () => {
    for (const t of TOOLS) {
      // >40 chars catches empty/one-word descriptions while allowing the
      // intentionally-terse credential tools (delete_credential,
      // poll_credential_access) whose verbatim copy is short by design.
      expect(t.description.length).toBeGreaterThan(40);
    }
  });
});

describe("ApiCallError surface", () => {
  it("preserves status + code so the agent can decide how to handle", () => {
    const err = new ApiCallError(403, "wrong_account", "denied");
    expect(err.status).toBe(403);
    expect(err.code).toBe("wrong_account");
  });
});
