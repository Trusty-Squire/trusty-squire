import { describe, expect, it, vi } from "vitest";
import {
  captureCredentialBaseline,
  provedNoMutationDispatched,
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

  it("retries only on proven pre-dispatch ceremony fences and resumes capture without replaying Create on delivery or post-click fences", async () => {
    const createCode = "await page.click('#create'); return await vault.captureFromPage({ name: '$RUN_LABEL' });";
    const resumeCode = "const obs = await page.observe({ mode: 'ax' }); return await vault.captureFromPage({ name: '$RUN_LABEL' });";
    const makeService = (withResume = true) => ({
      driverEvidence: {
        provision: {
          steps: [
            {
              id: "create-and-capture",
              tool: "repl",
              arguments: { code: createCode },
              ...(withResume ? { on_fence_resume: { arguments: { code: resumeCode } } } : {}),
            },
            {
              id: "row",
              tool: "repl",
              arguments: { code: "return { text: 'id=new-key created=2026-09-09T20:00:00Z' };" },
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
            vault_reference: { step: "create-and-capture", path: "value.entryId" },
          },
        },
      },
    });

    // 1. Pre-dispatch fence with broker-owned turn-level proof (`noMutationDispatched: true`, `pendingRpcCount: 0`) -> retries Create safely.
    const preDispatchCall = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "ceremony_active", message: "Broker RPC is blocked by an exclusive capture ceremony" },
        receipts: [{ method: "page.click", status: "refused", code: "ceremony_active", dispatchCount: 0 }],
        dispatchSummary: {
          noMutationDispatched: true,
          pendingRpcCount: 0,
          preDispatchCeremonyFence: true,
          receiptsTruncated: false,
        },
      })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://pre-dispatch-ok" } })
      .mockResolvedValueOnce({ ok: true, value: { text: "id=new-key created=2026-09-09T20:00:00Z" } });
    const res1 = await provision({ call: preDispatchCall, sessionId: "s1", run, service: makeService(true) });
    expect(res1.vault_reference).toBe("vault://pre-dispatch-ok");
    expect(preDispatchCall.mock.calls.filter(([, args]) => args.code.includes("page.click"))).toHaveLength(2);

    // 2. Simulated delivery fence after Create dispatched -> MUST NOT replay Create; runs on_fence_resume once.
    const deliveryFenceCall = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "ceremony_active", message: "Broker RPC delivery overlapped an exclusive ceremony" },
        receipts: [{ method: "page.click", status: "refused", code: "ceremony_active", reconciliationRequired: true }],
        dispatchSummary: {
          noMutationDispatched: false,
          pendingRpcCount: 0,
          preDispatchCeremonyFence: false,
          receiptsTruncated: false,
        },
      })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://resumed-after-delivery-fence" } })
      .mockResolvedValueOnce({ ok: true, value: { text: "id=new-key created=2026-09-09T20:00:00Z" } });
    const res2 = await provision({ call: deliveryFenceCall, sessionId: "s2", run, service: makeService(true) });
    expect(res2.vault_reference).toBe("vault://resumed-after-delivery-fence");
    expect(deliveryFenceCall.mock.calls.filter(([, args]) => args.code.includes("page.click"))).toHaveLength(1);
    expect(deliveryFenceCall.mock.calls.filter(([, args]) => args.code.includes("page.observe"))).toHaveLength(1);

    // 3. Truncated receipts dropped an earlier successful Create receipt, leaving ONLY the
    // later capture pre-dispatch refusal (`dispatchCount: 0`) in `receipts` -> MUST NOT replay Create!
    const truncatedReceiptsCall = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "ceremony_active", message: "Exclusive ceremony lease already held" },
        outputTruncated: true,
        receipts: [
          { method: "vault.captureFromPage", status: "refused", code: "ceremony_active", dispatchCount: 0 },
        ],
        dispatchSummary: {
          noMutationDispatched: false,
          pendingRpcCount: 0,
          preDispatchCeremonyFence: true,
          receiptsTruncated: true,
        },
      })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://resumed-after-truncated-receipts" } })
      .mockResolvedValueOnce({ ok: true, value: { text: "id=new-key created=2026-09-09T20:00:00Z" } });
    const res3 = await provision({ call: truncatedReceiptsCall, sessionId: "s3", run, service: makeService(true) });
    expect(res3.vault_reference).toBe("vault://resumed-after-truncated-receipts");
    expect(truncatedReceiptsCall.mock.calls.filter(([, args]) => args.code.includes("page.click"))).toHaveLength(1);
    expect(truncatedReceiptsCall.mock.calls.filter(([, args]) => args.code.includes("page.observe"))).toHaveLength(1);

    // 4. Turn returned while a parallel Create RPC was still pending (`pendingRpcCount: 1`),
    // leaving ONLY the later capture pre-dispatch refusal in `receipts` -> MUST NOT replay Create!
    const parallelPendingCall = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "ceremony_active", message: "Exclusive ceremony lease already held" },
        receipts: [
          { method: "vault.captureFromPage", status: "refused", code: "ceremony_active", dispatchCount: 0 },
        ],
        dispatchSummary: {
          noMutationDispatched: false,
          pendingRpcCount: 1,
          preDispatchCeremonyFence: true,
          receiptsTruncated: false,
        },
      })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://resumed-after-parallel-pending" } })
      .mockResolvedValueOnce({ ok: true, value: { text: "id=new-key created=2026-09-09T20:00:00Z" } });
    const res4 = await provision({ call: parallelPendingCall, sessionId: "s4", run, service: makeService(true) });
    expect(res4.vault_reference).toBe("vault://resumed-after-parallel-pending");
    expect(parallelPendingCall.mock.calls.filter(([, args]) => args.code.includes("page.click"))).toHaveLength(1);
    expect(parallelPendingCall.mock.calls.filter(([, args]) => args.code.includes("page.observe"))).toHaveLength(1);

    // 5. Missing turn-level `dispatchSummary` -> fails closed (uses on_fence_resume, never replays Create).
    const missingSummaryCall = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: "ceremony_active", message: "Exclusive ceremony lease already held" },
        receipts: [
          { method: "vault.captureFromPage", status: "refused", code: "ceremony_active", dispatchCount: 0 },
        ],
      })
      .mockResolvedValueOnce({ ok: true, value: { entryId: "vault://resumed-when-proof-absent" } })
      .mockResolvedValueOnce({ ok: true, value: { text: "id=new-key created=2026-09-09T20:00:00Z" } });
    const res5 = await provision({ call: missingSummaryCall, sessionId: "s5", run, service: makeService(true) });
    expect(res5.vault_reference).toBe("vault://resumed-when-proof-absent");
    expect(missingSummaryCall.mock.calls.filter(([, args]) => args.code.includes("page.click"))).toHaveLength(1);
    expect(missingSummaryCall.mock.calls.filter(([, args]) => args.code.includes("page.observe"))).toHaveLength(1);

    // 6. Delivery fence without on_fence_resume -> fails closed without replaying Create.
    const noResumeCall = vi.fn().mockResolvedValueOnce({
      ok: false,
      error: { code: "ceremony_active", message: "RPC delivery fenced by ceremony" },
      receipts: [{ method: "page.click", status: "refused", code: "ceremony_active", reconciliationRequired: true }],
      dispatchSummary: {
        noMutationDispatched: false,
        pendingRpcCount: 0,
        preDispatchCeremonyFence: false,
        receiptsTruncated: false,
      },
    });
    await expect(
      provision({ call: noResumeCall, sessionId: "s6", run, service: makeService(false) }),
    ).rejects.toThrow(/refusing to replay mutation/);
    expect(noResumeCall).toHaveBeenCalledTimes(1);

    // 7. Missing dispatchSummary or ceremony_drain_timeout never count as proven undispatched.
    expect(
      provedNoMutationDispatched({
        ok: false,
        error: { code: "ceremony_active", message: "blocked" },
        receipts: [{ method: "page.click", status: "refused", code: "ceremony_active", dispatchCount: 0 }],
      }),
    ).toBe(false);
    expect(
      provedNoMutationDispatched({
        ok: false,
        error: { code: "ceremony_drain_timeout", message: "drain timeout" },
        receipts: [{ method: "page.click", status: "refused", code: "ceremony_drain_timeout", dispatchCount: 0 }],
        dispatchSummary: {
          noMutationDispatched: true,
          pendingRpcCount: 0,
          preDispatchCeremonyFence: true,
          receiptsTruncated: false,
        },
      }),
    ).toBe(false);
  });
});
