import { describe, expect, it, vi } from "vitest";
import {
  captureCredentialBaseline,
  provision,
  revokeCredential,
} from "./bounded-credential-driver.mjs";

const run = { run_label: "trusty-squire-run-0" };

describe("bounded credential driver", () => {
  it("runs one reusable declarative driver and resolves observed evidence", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: { text: "account acct-1 old-key" } })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://new" } })
      .mockResolvedValueOnce({
        ok: true,
        value: { text: "trusty-squire-run-0 id=new-key created=2026-09-09T20:00:00Z" },
      });
    const service = {
      driverEvidence: {
        baseline: {
          steps: [
            {
              id: "page",
              tool: "repl",
              arguments: {
                code: 'return { text: await page.evaluate("document.body?.innerText ?? \\"\\"") };',
              },
              require_pattern: "acct-1",
            },
          ],
          evidence: {
            account_id: { literal: "acct-1" },
            provider_credential_ids: [{ literal: "old-key" }],
            initial_auth_state: { literal: "authenticated" },
          },
        },
        provision: {
          steps: [
            {
              id: "capture",
              tool: "repl",
              arguments: { code: "return await vault.captureFromPage({ name: '$RUN_LABEL' });" },
            },
            {
              id: "row",
              tool: "repl",
              arguments: {
                code: 'return { text: await page.evaluate("document.body?.innerText ?? \\"\\"") };',
              },
              require_pattern: "$RUN_LABEL",
            },
          ],
          evidence: {
            provider_id: { step: "row", path: "value.text", pattern: "id=(?<value>[^ ]+)" },
            label: { literal: "$RUN_LABEL" },
            account_id: { literal: "acct-1" },
            created_at: {
              step: "row",
              path: "value.text",
              pattern: "created=(?<value>[^ ]+)",
              as: "timestamp",
            },
            vault_reference: { step: "capture", path: "value.entryId" },
          },
        },
      },
    };

    await expect(
      captureCredentialBaseline({ call, sessionId: "session-1", run, service }),
    ).resolves.toEqual({
      account_id: "acct-1",
      provider_credential_ids: ["old-key"],
      initial_auth_state: "authenticated",
    });
    await expect(provision({ call, sessionId: "session-1", run, service })).resolves.toEqual({
      credential_policy: "force_fresh",
      provider_credential: {
        id: "new-key",
        label: "trusty-squire-run-0",
        account_id: "acct-1",
        created_at: Date.parse("2026-09-09T20:00:00Z"),
      },
      vault_reference: "vault://new",
    });
    expect(call).toHaveBeenCalledWith(
      "repl",
      {
        code: 'return { text: await page.evaluate("document.body?.innerText ?? \\"\\"") };',
        sessionId: "session-1",
      },
      20_000,
    );
  });

  it("returns observed revocation metadata for the supplied new credential", async () => {
    const providerCredential = { id: "new-key", account_id: "acct-1", label: run.run_label };
    const service = {
      driverEvidence: {
        revoke: {
          steps: [
            {
              id: "remove",
              tool: "repl",
              arguments: {
                code: "await page.click({ kind: 'selector', selector: '[data-key=\"$CREDENTIAL_ID\"]' });",
              },
            },
            {
              id: "evidence",
              tool: "repl",
              arguments: { code: "return { id: '$CREDENTIAL_ID', status: 'revoked' };" },
            },
          ],
          evidence: {
            provider_credential_id: { step: "evidence", path: "value.id" },
            status: { step: "evidence", path: "value.status" },
          },
        },
      },
    };
    const call = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, value: { id: "new-key", status: "revoked" } });
    const receipt = await revokeCredential({
      call,
      sessionId: "session",
      run: { ...run, provider_account_id: "acct-1" },
      service,
      providerCredential,
    });
    expect(receipt).toEqual({
      policy: "revoke",
      status: "revoked",
      provider_credential_id: "new-key",
      completed_at: expect.any(Number),
    });
    expect(call).toHaveBeenCalledWith(
      "repl",
      {
        code: "await page.click({ kind: 'selector', selector: '[data-key=\"new-key\"]' });",
        sessionId: "session",
      },
      20000,
    );
    call.mockResolvedValue({ ok: true, value: { id: "other-key", status: "revoked" } });
    await expect(
      revokeCredential({
        call,
        sessionId: "session",
        run: { ...run, provider_account_id: "acct-1" },
        service,
        providerCredential,
      }),
    ).rejects.toThrow(/credential mismatch/);
  });

  it("rejects unbounded, retired v1, or unreviewed driver calls", async () => {
    await expect(
      captureCredentialBaseline({
        call: vi.fn(),
        sessionId: "session-1",
        run,
        service: {
          driverEvidence: {
            baseline: { steps: [{ id: "bad", tool: "use_credential" }], evidence: {} },
          },
        },
      }),
    ).rejects.toThrow(/Unreviewed driver tool/);
    await expect(
      captureCredentialBaseline({
        call: vi.fn(),
        sessionId: "session-1",
        run,
        service: {
          driverEvidence: {
            baseline: { steps: [{ id: "legacy", tool: "operate_observe" }], evidence: {} },
          },
        },
      }),
    ).rejects.toThrow(/Unreviewed driver tool/);
  });
});
