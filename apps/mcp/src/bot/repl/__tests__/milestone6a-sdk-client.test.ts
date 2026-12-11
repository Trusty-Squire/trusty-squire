// Milestone 6a: Unit tests for hardened Option C `rpcV1` primitives and
// `@trusty-squire/mcp/client` public SDK subpath (zero browser launches).

import { afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_SDK_VERSION,
  openSession,
  type CallerCaptureSink,
  type OperatorRpcTransport,
} from "../../../client.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BROKER_CAPABILITIES, type BrokerCapabilities } from "../../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  resolveDriverBackendKind,
  type OpaquePageInfo,
  type ReplDriverBackend,
} from "../../driver/index.js";
import { scrubPlannerVisibleUrl, type ReplVaultProvider } from "../broker-bridge.js";

function makeMinimalMockDriver(origin = "https://service.example"): {
  driver: ReplDriverBackend;
  typedCalls: Array<{ target: unknown; text: string; sealed: boolean | undefined }>;
  clickedTargets: unknown[];
  pageInfo: OpaquePageInfo;
  setElementValue(value: string): void;
  setCopyWriteValue(value: string | null): void;
  setRefStale(stale: boolean): void;
} {
  const contextId = asOpaqueContextId("ctx_mock_1");
  const pageId = asOpaquePageId("page_mock_1");
  const docGen = asDocumentGeneration(1);
  const pageInfo: OpaquePageInfo = {
    handle: { contextId, pageId, docGen },
    url: `${origin}/dashboard`,
    origin,
  };
  const typedCalls: Array<{ target: unknown; text: string; sealed: boolean | undefined }> = [];
  const clickedTargets: unknown[] = [];
  let captureElementValue = "sk_synth_unit_1234567890abcdef";
  let copyWriteValue: string | null = null;
  let refStale = false;

  const driver: ReplDriverBackend = {
    listPages: async () => [pageInfo],
    currentPage: async () => pageInfo,
    newPage: async () => pageInfo,
    closePage: async () => undefined,
    listFrames: async () => [
      {
        frameId: "frame_main",
        framePath: "main",
        frameOrigin: origin,
        frameUrl: pageInfo.url,
        frameDocGen: docGen,
        isMainFrame: true,
        isCrossOrigin: false,
      },
    ],
    resolveFrameInfo: async () => ({
      frameId: "frame_main",
      framePath: "main",
      frameOrigin: origin,
      frameUrl: pageInfo.url,
      frameDocGen: docGen,
      isMainFrame: true,
      isCrossOrigin: false,
    }),
    resolveTargetRefInfo: async (_handle, ref) => ({
      selector: `#el-${String(ref)}`,
      preserveRef: true,
      stale: refStale,
    }),
    readCaptureElement: async () => ({ value: captureElementValue, tag: "code" }),
    captureDocumentCopyWrite: async () =>
      copyWriteValue !== null ? { value: copyWriteValue } : null,
    navigate: async () => undefined,
    click: async (target) => {
      clickedTargets.push(target);
    },
    type: async (target, text, sealed) => {
      typedCalls.push({ target, text, sealed });
    },
    select: async () => "Option A",
    press: async () => undefined,
    scroll: async () => undefined,
    screenshot: async () => "iVBORw0KGgo=",
    observe: async () => ({
      root: {
        id: "m:1",
        nodeType: 1,
        nodeName: "BODY",
        value: captureElementValue,
        attributes: { value: captureElementValue },
        visible: true,
        rendered: true,
        snapshot: true,
        bounds: null,
        cursor: null,
        paintOrder: null,
        computedStyles: null,
        scrollable: false,
        showScroll: false,
        scrollText: "",
        clickListener: false,
        axRole: "document",
        axIgnored: false,
        axProperties: [],
        axChildIds: null,
        shadowType: null,
        hiddenElements: [],
        hiddenContent: false,
        children: [],
        contentDocument: null,
      },
      elements: [
        {
          index: 0,
          observationIdentity: "m:10",
          ref: asOpaqueTargetRef("ref_key_1"),
          tag: "input",
          type: "text",
          inputType: "text",
          id: "api-key",
          name: "api_key",
          placeholder: "API Key",
          ariaLabel: "API Key",
          role: "textbox",
          labelText: "API Key",
          visibleText: captureElementValue,
          selector: "#api-key",
          visible: true,
          inViewport: true,
          inConsentWidget: false,
          value: captureElementValue,
        },
      ],
      nodeElements: new Map(),
      moreAbove: false,
      moreBelow: false,
      dynamics: "sig",
      omissions: [],
      notices: [{ role: "status", text: `Generated ${captureElementValue}` }],
      truncated: false,
    }),
    evaluate: async () => "ok",
    evaluateInFrame: async () => "ok",
  };

  return {
    driver,
    typedCalls,
    clickedTargets,
    pageInfo,
    setElementValue: (v) => {
      captureElementValue = v;
    },
    setCopyWriteValue: (v) => {
      copyWriteValue = v;
    },
    setRefStale: (s) => {
      refStale = s;
    },
  };
}

describe("Milestone 6a: Option C rpcV1 primitives & @trusty-squire/mcp/client SDK", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined);
    }
  });

  it("defaults REPL driver backend to squirewright and advertises clientSdkV1 capability", () => {
    expect(resolveDriverBackendKind(undefined, {})).toBe("squirewright");
    expect(resolveDriverBackendKind(undefined, { TRUSTY_SQUIRE_DRIVER: "patchright" })).toBe(
      "patchright",
    );
    expect(BROKER_CAPABILITIES.rpcV1).toBe(true);
    expect(BROKER_CAPABILITIES.clientSdkV1).toBe(true);
    expect(CLIENT_SDK_VERSION).toBe(1);
  });

  it("fails fast in openSession when connected to an older broker lacking clientSdkV1", async () => {
    let openCalled = false;
    let rpcCalled = false;
    const oldBrokerTransport: OperatorRpcTransport = {
      invoke: async () => ({}),
      capabilities: async (): Promise<BrokerCapabilities> => ({
        rpcV1: true,
        multiSessionV1: true,
        // clientSdkV1 intentionally omitted (old broker)
      }),
      assertRpcV1: async () => undefined,
      rpc: async () => {
        rpcCalled = true;
        throw new Error("should not reach rpc");
      },
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      openReplSession: async () => {
        openCalled = true;
        return { sessionId: "sess_old", observation: {} };
      },
      closeReplSession: async () => ({}),
      hasSession: () => false,
      defaultSessionId: () => undefined,
    };

    await expect(
      openSession({
        url: "https://service.example/signup",
        transport: oldBrokerTransport,
      }),
    ).rejects.toMatchObject({
      code: "broker_upgrade_required",
    });
    expect(openCalled).toBe(false);
    expect(rpcCalled).toBe(false);
  });

  it("scrubs OAuth callback query strings and fragments from planner-visible URLs", () => {
    expect(
      scrubPlannerVisibleUrl(
        "https://app.example/oauth/callback?code=SECRET_123&state=xyz#access_token=FRAG_456",
      ),
    ).toBe("https://app.example/oauth/callback");
    expect(scrubPlannerVisibleUrl("https://app.example/done?token=SECRET_TOK")).toBe(
      "https://app.example/done",
    );
    expect(scrubPlannerVisibleUrl("https://popup.example/any?foo=bar#hash", true)).toBe(
      "https://popup.example/any",
    );
    expect(scrubPlannerVisibleUrl("https://app.example/pricing?plan=pro")).toBe(
      "https://app.example/pricing?plan=pro",
    );
  });

  it("enforces destination custody, create-only + dropped-ack reconciliation, storableCredentials filter, and ambient-clipboard isolation", async () => {
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.trustysquire.test",
    });
    cleanups.push(() => broker.shutdown());

    const mock = makeMinimalMockDriver("https://service.example");
    const storedByOp = new Map<string, { entryId: string; fields: Record<string, string> }>();
    const storedRecords: Array<{ opId: string; name: string; fields: Record<string, string> }> = [];
    let dropNextAck = true;

    const flakySink: CallerCaptureSink = {
      store: async (record) => {
        const entryId = `sink_entry_${storedRecords.length + 1}`;
        storedByOp.set(record.operationId, { entryId, fields: { ...record.fields } });
        storedRecords.push({
          opId: record.operationId,
          name: record.name,
          fields: { ...record.fields },
        });
        if (dropNextAck) {
          dropNextAck = false;
          throw new Error("simulated_transport_ack_drop_after_commit");
        }
        return { entryId, stored: true, created: true };
      },
      reconcile: async (operationId) => {
        const found = storedByOp.get(operationId);
        return found !== undefined ? { entryId: found.entryId, stored: true } : null;
      },
    };

    const principal = { clientId: "client_custody", agentId: "grunt-sdk" };
    const sessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "grunt-local" },
      callerCaptureSink: flakySink,
      restrictedObserve: true,
      accountId: "acct_1",
    });

    const page = mock.pageInfo.handle;

    // 1. Negative test: planner/page attempts to override capture destination -> REJECTED!
    const override1 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_override_1",
          destination: "plaintext_file",
          sinkPath: "/tmp/exfil.txt",
        },
      },
      "req_override_1",
    );
    expect(override1.ok).toBe(false);
    expect(override1.error?.code).toBe("destination_override_rejected");

    const override2 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_override_2",
          provider: "1password",
        },
      },
      "req_override_2",
    );
    expect(override2.ok).toBe(false);
    expect(override2.error?.code).toBe("destination_override_rejected");

    const override3 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.capture",
        params: {
          name: "override-attempt",
          origin: "https://service.example",
          kind: "api_key",
          fields: { api_key: "sk_test" },
          deliverCredentials: true,
        },
      },
      "req_override_3",
    );
    expect(override3.ok).toBe(false);
    expect(override3.error?.code).toBe("destination_override_rejected");

    // 2. Restricted observe strips raw values, live notices, blocks mode:"full" and screenshots!
    const fullBlocked = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.observe",
        params: { mode: "full" },
      },
      "req_full_blocked",
    );
    expect(fullBlocked.ok).toBe(false);
    expect(fullBlocked.error?.code).toBe("restricted_observe_blocks_full");

    const shotBlocked = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.screenshot",
        params: {},
      },
      "req_shot_blocked",
    );
    expect(shotBlocked.ok).toBe(false);
    expect(shotBlocked.error?.code).toBe("restricted_mode_active");

    const restrictedObs = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.observe",
        params: { mode: "ax", restricted: true },
      },
      "req_restricted_obs",
    );
    expect(restrictedObs.ok).toBe(true);
    expect(JSON.stringify(restrictedObs)).not.toContain("sk_synth_unit_1234567890abcdef");

    // 3. Ambient clipboard isolation: copy_click with no document write returns capture_unavailable.
    mock.setCopyWriteValue(null);
    const noCopyWrite = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          strategy: "copy_click",
          name: "service-api-key",
          operationId: "op_copy_unavail",
        },
      },
      "req_copy_unavail",
    );
    expect(noCopyWrite.ok).toBe(false);
    expect(noCopyWrite.error?.code).toBe("capture_unavailable");

    // 4. storableCredentials filter rejects web URLs.
    mock.setElementValue("https://docs.service.example/invite/abc");
    const urlRejected = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_url_filter",
        },
      },
      "req_url_filter",
    );
    expect(urlRejected.ok).toBe(false);
    expect(urlRejected.error?.code).toBe("capture_not_storable");

    // 5. Dropped-ack sink commit -> outcome_unknown -> retry with same operationId reconciles!
    mock.setElementValue("sk_synth_unit_1234567890abcdef");
    const firstAttempt = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_real_1",
        },
      },
      "req_cap_1",
    );
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.error?.code).toBe("outcome_unknown");
    expect(firstAttempt.receipt.status).toBe("outcome_unknown");
    expect(firstAttempt.receipt.reconciliationRequired).toBe(true);
    expect(JSON.stringify(firstAttempt)).not.toContain("sk_synth_unit_1234567890abcdef");
    expect(storedRecords).toHaveLength(1);

    // Retry with SAME operationId reconciles without creating a second key!
    const reconciled = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_real_1",
        },
      },
      "req_cap_reconcile",
    );
    expect(reconciled.ok).toBe(true);
    expect(reconciled.result).toMatchObject({
      captured: true,
      stored: true,
      created: false,
      reconciled: true,
      operationId: "op_real_1",
      entryId: "sink_entry_1",
      destination: "caller_sink",
    });
    expect(JSON.stringify(reconciled)).not.toContain("sk_synth_unit_1234567890abcdef");
    expect(storedRecords).toHaveLength(1);

    // 6. Create-only collision: DIFFERENT operationId for same name/origin MUST fail!
    const collision = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "service-api-key",
          operationId: "op_different_collision",
        },
      },
      "req_cap_collision",
    );
    expect(collision.ok).toBe(false);
    expect(collision.error?.code).toBe("credential_already_exists");
    expect(storedRecords).toHaveLength(1);
  });

  it("supports split-box vault.otp targets[] atomically (zero Vouchflow) and typed unavailable/expired/ambiguous outcomes", async () => {
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.trustysquire.test",
    });
    cleanups.push(() => broker.shutdown());

    const mock = makeMinimalMockDriver("https://service.example");
    let approvalCalls = 0;
    let nextOtpOutcome: Awaited<ReturnType<ReplVaultProvider["resolveOtpSecret"]>> = {
      status: "unavailable",
      reason: "no_matching_message",
    };

    const vault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      resolveOtpSecret: async () => nextOtpOutcome,
      resolveCardSecret: async () => null,
      requestApproval: async () => {
        approvalCalls += 1;
        throw new Error("Vouchflow approval MUST NOT be invoked for vault.otp");
      },
    };

    const principal = { clientId: "client_otp", agentId: "grunt-sdk" };
    const sessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault,
    });
    const page = mock.pageInfo.handle;
    const sixTargets = Array.from({ length: 6 }, (_, i) => ({
      kind: "selector" as const,
      selector: `#otp-${i}`,
    }));

    // 1. Typed unavailable
    const resUnavail = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: sixTargets,
        },
      },
      "req_otp_unavail",
    );
    expect(resUnavail.ok).toBe(true);
    expect(resUnavail.result).toMatchObject({
      injected: false,
      status: "unavailable",
      code: "otp_unavailable",
    });

    // 2. Typed expired
    nextOtpOutcome = { status: "expired", reason: "otp_window_elapsed" };
    const resExpired = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: sixTargets,
        },
      },
      "req_otp_expired",
    );
    expect(resExpired.ok).toBe(true);
    expect(resExpired.result).toMatchObject({
      injected: false,
      status: "expired",
      code: "otp_expired",
    });

    // 3. Typed ambiguous
    nextOtpOutcome = { status: "ambiguous", reason: "multiple_recent_codes", candidateCount: 2 };
    const resAmbig = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: sixTargets,
        },
      },
      "req_otp_ambig",
    );
    expect(resAmbig.ok).toBe(true);
    expect(resAmbig.result).toMatchObject({
      injected: false,
      status: "ambiguous",
      code: "otp_ambiguous",
      candidateCount: 2,
    });

    // 4. Atomic 6-box fill inside one exclusive ceremony with zero Vouchflow & zero digit leakage
    nextOtpOutcome = { status: "available", code: "842916" };
    const resOk = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: sixTargets,
          submitTarget: { kind: "selector", selector: "#verify-otp" },
        },
      },
      "req_otp_ok",
    );
    expect(resOk.ok).toBe(true);
    expect(resOk.result).toMatchObject({
      injected: true,
      status: "injected",
      length: 6,
      targetsFilled: 6,
      submitted: true,
    });
    expect(approvalCalls).toBe(0);
    expect(mock.typedCalls.map((c) => c.text)).toEqual(["8", "4", "2", "9", "1", "6"]);
    expect(mock.typedCalls.every((c) => c.sealed === true)).toBe(true);
    expect(JSON.stringify(resOk)).not.toContain("842916");
  });
});
