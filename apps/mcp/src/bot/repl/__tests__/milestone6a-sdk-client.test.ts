// Milestone 6a: Unit tests for hardened Option C `rpcV1` primitives and
// `@trusty-squire/mcp/client` public SDK subpath (zero browser launches).

import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ApiCallError, ApiClient } from "../../../api-client.js";
import {
  CLIENT_SDK_VERSION,
  openSession,
  supportsBrokerRpcV1,
  supportsBrokerMultiSessionV1,
  supportsBrokerClientSdkV1,
  type ConnectResult,
  type CallerCaptureSink,
  type OperatorRpcTransport,
} from "../../../client.js";
import { CeremonyGate } from "../../broker/ceremony-gate.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerRefusal } from "../../broker/refusal.js";
import {
  BROKER_CAPABILITIES,
  encodeCaptureDestinationIdentity,
  type BrokerCapabilities,
} from "../../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  resolveDriverBackendKind,
  type OpaquePageInfo,
  type PageCapture,
  type ReplDriverBackend,
} from "../../driver/index.js";
import {
  createBitwardenVaultProvider,
  createOnePasswordVaultProvider,
  createSquireVaultProvider,
  VaultProviderRouter,
  type CommandRunner,
} from "../../vault/index.js";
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
    fillOtpGroup: async (_handle, targets, values) => {
      for (let i = 0; i < targets.length; i += 1) {
        typedCalls.push({ target: targets[i]!, text: values[i]!, sealed: true });
      }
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

  it("defaults REPL driver backend to squirewright, rejects patchright, and advertises clientSdkV1 capability", () => {
    expect(resolveDriverBackendKind(undefined, {})).toBe("squirewright");
    expect(() =>
      resolveDriverBackendKind(undefined, { TRUSTY_SQUIRE_DRIVER: "patchright" }),
    ).toThrow(/unsupported_driver_backend/);
    expect(BROKER_CAPABILITIES.rpcV1).toBe(true);
    expect(BROKER_CAPABILITIES.clientSdkV1).toBe(true);
    expect(CLIENT_SDK_VERSION).toBe(1);
  });

  it("checks handshake and session capability flags with the same requirements", () => {
    const handshake: ConnectResult = { version: 1, clientId: "test" };
    for (const input of [BROKER_CAPABILITIES, { ...handshake, capabilities: BROKER_CAPABILITIES }]) {
      expect([supportsBrokerRpcV1(input), supportsBrokerMultiSessionV1(input), supportsBrokerClientSdkV1(input)])
        .toEqual([true, true, true]);
    }
    for (const input of [handshake, undefined, { clientSdkV1: true }]) {
      expect([supportsBrokerRpcV1(input), supportsBrokerMultiSessionV1(input), supportsBrokerClientSdkV1(input)])
        .toEqual([false, false, false]);
    }
  });

  it("fails fast in openSession when connected to an older broker lacking clientSdkV1", async () => {
    let openCalled = false;
    let rpcCalled = false;
    const oldBrokerTransport: OperatorRpcTransport = {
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

  it("scrubs OAuth callback query strings and token fragments while preserving benign queries and SPA fragments", () => {
    expect(
      scrubPlannerVisibleUrl(
        "https://app.example/oauth/callback?code=SECRET_123&state=xyz#access_token=FRAG_456",
      ),
    ).toBe("https://app.example/oauth/callback");
    expect(scrubPlannerVisibleUrl("https://app.example/done?token=SECRET_TOK")).toBe(
      "https://app.example/done",
    );
    expect(scrubPlannerVisibleUrl("https://app.example/page#access_token=IMPLICIT_999")).toBe(
      "https://app.example/page",
    );
    expect(scrubPlannerVisibleUrl("https://app.example/settings#/api-keys")).toBe(
      "https://app.example/settings#/api-keys",
    );
    expect(scrubPlannerVisibleUrl("https://docs.example/help?topic=billing")).toBe(
      "https://docs.example/help?topic=billing",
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
    // Restricted AX strips page-authored ids/names/testIds/labels/headings, returning ONLY
    // broker-generated refs and closed-set enumerated HTML/ARIA metadata!
    const rCapture = restrictedObs.result as {
      elements: Array<Record<string, unknown>>;
      headings?: unknown[];
      notices?: unknown[];
    };
    expect(rCapture.notices).toEqual([]);
    for (const el of rCapture.elements) {
      expect(el.id).toBeNull();
      expect(el.name).toBeNull();
      expect(el.testId).toBeNull();
      expect(el.ariaLabel).toBeNull();
      expect(el.labelText).toBeNull();
      expect(el.visibleText).toBeNull();
      expect(el.value).toBeNull();
    }

    // Small AX budgets truncate with explicit `truncated: true` instead of refusing!
    const smallTotal = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.observe",
        params: { mode: "ax", maxTotalBytes: 256 },
      },
      "req_small_total",
    );
    expect(smallTotal.ok).toBe(true);
    expect((smallTotal.result as { truncated?: boolean }).truncated).toBe(true);
    expect(smallTotal.receipt.outputTruncated).toBe(true);

    const smallField = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.observe",
        params: { mode: "ax", maxFieldBytes: 8 },
      },
      "req_small_field",
    );
    expect(smallField.ok).toBe(true);

    // caller_sink destination with omitted or blank sinkId defaults to "default"!
    expect(encodeCaptureDestinationIdentity({ kind: "caller_sink" })).toBe(
      JSON.stringify(["caller_sink", "default"]),
    );
    expect(encodeCaptureDestinationIdentity({ kind: "caller_sink", sinkId: "   " })).toBe(
      JSON.stringify(["caller_sink", "default"]),
    );
    expect(encodeCaptureDestinationIdentity({ kind: "caller_sink", sinkId: "custom-sink" })).toBe(
      JSON.stringify(["caller_sink", "custom-sink"]),
    );
    const defaultSinkSessionOmitted = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink" },
    });
    expect(defaultSinkSessionOmitted).toBeTruthy();
    const defaultSinkSessionBlank = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "   " },
    });
    expect(defaultSinkSessionBlank).toBeTruthy();

    // SDK openSession() also normalizes omitted caller_sink.sinkId to "default" on the wire!
    let capturedWireDest: unknown;
    const defaultSinkTransport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async (_url, _reqId, _signal, _onNotif, opts) => {
        capturedWireDest = opts?.captureDestination;
        return {
          sessionId: defaultSinkSessionOmitted,
          observation: { driver: "squirewright" },
        };
      },
      rpc: async (req, reqId) =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, reqId ?? "req_def_sink"),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => defaultSinkSessionOmitted,
    };
    const defaultSdkSess = await openSession({
      url: "https://service.example/dashboard",
      transport: defaultSinkTransport,
      captureDestination: { kind: "caller_sink" },
    });
    expect(capturedWireDest).toEqual({ kind: "caller_sink", sinkId: "default" });
    await defaultSdkSess.close();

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

  it("fills Gmail OTPs and opens verification links without returning either secret", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const topOrigin = "https://signup.service.example.com";
    const mock = makeMinimalMockDriver(topOrigin);
    const page = mock.pageInfo.handle;
    const code = "738162";
    const link = "https://auth.service.example.com/confirm?token=test-mail-token";
    const navigated: string[] = [];
    mock.driver.navigate = async (url) => { navigated.push(url); };
    const principal = { clientId: "client_gmail", agentId: "grunt-sdk" };
    const readKinds: string[] = [];
    const sessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveOtpSecret: async () => { throw new Error("Gmail must bypass vault OTP adapters"); },
        resolveCardSecret: async () => null,
      },
      gmail: {
        contextId: page.contextId,
        read: async (kind, origin, options) => {
          expect(origin).toBe(topOrigin);
          expect(options.recipient).toBe("signup+test@example.com");
          readKinds.push(kind);
          return { status: "available", value: kind === "code" ? code : link };
        },
      },
    });
    const gmail = { recipient: "signup+test@example.com" };
    const target = { kind: "selector", selector: "#code" };
    const otp = await broker.rpc(principal, {
      rpcVersion: 1, sessionId, method: "vault.otp",
      params: { ...page, topOrigin, gmail, target },
    }, "gmail_code");
    expect(otp.result).toMatchObject({ injected: true, submitted: false });
    expect(mock.typedCalls).toEqual([{ target, text: code, sealed: true }]);
    expect(JSON.stringify(otp)).not.toContain(code);

    const verification = await broker.rpc(principal, {
      rpcVersion: 1, sessionId, method: "vault.verifyEmail",
      params: { ...page, topOrigin, gmail },
    }, "gmail_link");
    expect(verification.result).toEqual({ opened: true, status: "opened" });
    expect(navigated).toEqual([link]);
    expect(JSON.stringify(verification)).not.toContain(link);

    const mismatched = await broker.rpc(principal, {
      rpcVersion: 1, sessionId, method: "vault.verifyEmail",
      params: { ...page, topOrigin: "https://another.example.org", gmail },
    }, "gmail_wrong_site");
    expect(mismatched.error?.code).toBe("binding_mismatch");
    expect(readKinds).toEqual(["code", "link"]);
    expect(navigated).toEqual([link]);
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

  it("enforces provider-side create-only + reconciliation across Squire, 1Password, Bitwarden, and durable SQLite WAL router", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ts-m6a-journal-"));
    cleanups.push(async () => {
      rmSync(tmpDir, { recursive: true, force: true });
    });
    const walPath = join(tmpDir, "capture.wal.sqlite");

    // 1. Squire adapter: passes write_id (never upserts/rotates) and reconciles deterministic ref.
    const squireStoreCalls: Array<Record<string, unknown>> = [];
    const squireCreds: Array<{ reference: string; service: string }> = [];
    const fakeApi = {
      listCredentials: async () => ({ credentials: squireCreds }),
      storeCredential: async (input: Record<string, unknown>) => {
        squireStoreCalls.push(input);
        if (input.write_id === undefined) {
          throw new Error("write_id was omitted on createOnly capture");
        }
        const digest = createHash("sha256")
          .update(JSON.stringify(["acct_squire_1", input.write_id]))
          .digest("hex");
        const reference = `vault://acct_squire_1/capture/${digest}`;
        if (squireCreds.some((c) => c.service === input.service && c.reference !== reference)) {
          throw new ApiCallError(
            409,
            "conflict",
            "capture refuses to rotate an existing credential; choose a fresh label",
          );
        }
        if (!squireCreds.some((c) => c.reference === reference)) {
          squireCreds.push({ reference, service: String(input.service) });
        }
        return { reference, updated: false, allowed_hosts: input.observed_hosts };
      },
    } as unknown as ApiClient;

    const squireProvider = createSquireVaultProvider(() => fakeApi, {
      getAccountId: () => "acct_squire_1",
    });
    const sqCreated = await squireProvider.capture!({
      name: "openai-key",
      origin: "https://platform.openai.com",
      kind: "api_key",
      fields: { api_key: "sk_live_squire_create_only_1" },
      createOnly: true,
      operationId: "op_squire_1",
    });
    expect(sqCreated.entryId).toMatch(/^vault:\/\/acct_squire_1\/capture\//);
    expect(squireStoreCalls[0]?.write_id).toBe("op_squire_1");

    expect(squireStoreCalls[0]?.observed_hosts).toEqual(["platform.openai.com"]);
    const capture = {
      name: "ipinfo",
      kind: "api_key" as const,
      fields: { api_key: "fixture-value" },
      origin: "https://ipinfo.io",
      createOnly: true,
    };
    const ipinfo = await squireProvider.capture!({
      ...capture,
      apiHosts: ["ipinfo.io", "api.ipinfo.io", "api.ipinfo.io"],
    });
    expect(squireStoreCalls.at(-1)?.observed_hosts).toEqual(["ipinfo.io", "api.ipinfo.io"]);
    expect(ipinfo.allowedHosts).toEqual(["ipinfo.io", "api.ipinfo.io"]);
    const longPrefix = ("a".repeat(63) + ".").repeat(3);
    const longHost = (length: number) =>
      longPrefix + "b".repeat(length - longPrefix.length - ".ipinfo.io".length) + ".ipinfo.io";
    for (const apiHosts of [
      [longHost(254)],
      [longHost(255)],
      ["xn--a.ipinfo.io"],
      ["API.ipinfo.io"],
      ["evil.com"],
      ["*.ipinfo.io"],
      ["https://ipinfo.io"],
      ["ipinfo.io/path"],
      ["ipinfo.io:443"],
      [" api.ipinfo.io"],
      ["api.ipinfo.io\n"],
      [""],
      ["127.0.0.1"],
      ["[::1]"],
      Array(11).fill("api.ipinfo.io"),
    ]) {
      await expect(squireProvider.capture!({ ...capture, apiHosts })).rejects.toMatchObject({
        code: "invalid_arguments",
      });
    }
    for (const params of [
      { origin: "https://tenant1.pages.dev", apiHosts: ["tenant2.pages.dev"] },
      { origin: "https://localhost", apiHosts: ["localhost"] },
      { origin: "https://127.0.0.1", apiHosts: ["api.ipinfo.io"] },
      { kind: "login" as const, apiHosts: ["api.ipinfo.io"] },
    ]) {
      await expect(squireProvider.capture!({ ...capture, ...params })).rejects.toMatchObject({
        code: "invalid_arguments",
      });
    }
    expect(squireStoreCalls).toHaveLength(2);
    const longest = await squireProvider.capture!({
      ...capture,
      name: "long-host",
      apiHosts: [longHost(253)],
    });
    expect(longest.allowedHosts).toContain(longHost(253));
    const tenant = await squireProvider.capture!({
      ...capture,
      name: "tenant",
      origin: "https://tenant1.pages.dev",
      apiHosts: ["api.tenant1.pages.dev"],
    });
    expect(tenant.allowedHosts).toEqual(["tenant1.pages.dev", "api.tenant1.pages.dev"]);

    const sqReconciled = await squireProvider.reconcileCapture!("op_squire_1");
    expect(sqReconciled?.entryId).toBe(sqCreated.entryId);

    // Different operationId targeting the same existing service name MUST refuse rotation!
    await expect(
      squireProvider.capture!({
        name: "openai-key",
        origin: "https://platform.openai.com",
        kind: "api_key",
        fields: { api_key: "sk_live_squire_create_only_2" },
        createOnly: true,
        operationId: "op_squire_collision",
      }),
    ).rejects.toMatchObject({ code: "credential_already_exists" });

    // 2. 1Password adapter: tags with trusty-squire-op:<id>, reconciles via tags, refuses collision.
    const opItems: Array<{ id: string; title: string; tags: string[]; vault: { name: string } }> = [];
    const opRunner: CommandRunner = async (_bin, opts) => {
      if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
      if (opts.args[0] === "item" && opts.args[1] === "list") {
        const tagIdx = opts.args.indexOf("--tags");
        const tag = tagIdx >= 0 ? opts.args[tagIdx + 1] : undefined;
        const matched = tag ? opItems.filter((it) => it.tags.includes(tag)) : opItems;
        return { exitCode: 0, stdout: JSON.stringify(matched), stderr: "" };
      }
      if (opts.args[0] === "item" && opts.args[1] === "create") {
        const parsed = JSON.parse(opts.stdin ?? "{}") as { title: string; tags?: string[] };
        const rec = {
          id: `op_id_${opItems.length + 1}`,
          title: parsed.title,
          tags: parsed.tags ?? [],
          vault: { name: "Private" },
        };
        opItems.push(rec);
        return { exitCode: 0, stdout: JSON.stringify(rec), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const opProvider = createOnePasswordVaultProvider({ runner: opRunner });
    const opRes = await opProvider.capture!({
      name: "stripe-key",
      origin: "https://dashboard.stripe.com",
      kind: "api_key",
      fields: { api_key: "sk_live_op_1" },
      createOnly: true,
      operationId: "op_1p_1",
    });
    expect(opRes.entryId).toBe("op://Private/op_id_1");
    expect((await opProvider.reconcileCapture!("op_1p_1"))?.entryId).toBe("op://Private/op_id_1");
    await expect(
      opProvider.capture!({
        name: "stripe-key",
        origin: "https://dashboard.stripe.com",
        kind: "api_key",
        fields: { api_key: "sk_live_op_2" },
        createOnly: true,
        operationId: "op_1p_2",
      }),
    ).rejects.toMatchObject({ code: "credential_already_exists" });

    // 1Password fail-closed on pre-create list failure / invalid JSON / empty stdout -> outcome_unknown, ZERO create calls!
    let opCreateCallsOnError = 0;
    let opListMode: "fail" | "malformed" | "empty" = "fail";
    const failingOpProvider = createOnePasswordVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "list") {
          if (opListMode === "fail") {
            return { exitCode: 1, stdout: "", stderr: "transient_cli_error" };
          }
          if (opListMode === "empty") {
            return { exitCode: 0, stdout: "   \n", stderr: "" };
          }
          return { exitCode: 0, stdout: "{not-json", stderr: "" };
        }
        if (opts.args[0] === "item" && opts.args[1] === "create") {
          opCreateCallsOnError += 1;
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    });
    for (const mode of ["fail", "malformed", "empty"] as const) {
      opListMode = mode;
      await expect(
        failingOpProvider.capture!({
          name: "op-fail-closed",
          origin: "https://dashboard.stripe.com",
          kind: "api_key",
          fields: { api_key: "sk_live_op_fail" },
          createOnly: true,
          operationId: "op_1p_fail",
        }),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
      await expect(failingOpProvider.reconcileCapture!("op_1p_fail")).rejects.toMatchObject({
        code: "outcome_unknown",
      });
    }
    expect(opCreateCallsOnError).toBe(0);

    // 3. Bitwarden adapter: stdin-only base64 create, reconciles via squire_operation_id, refuses collision.
    const bwItems: Array<{ id: string; name: string; fields: Array<{ name: string; value: string }> }> = [];
    const bwRunner: CommandRunner = async (_bin, opts) => {
      if (opts.args[0] === "status") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ status: "unlocked", userEmail: "u@bw.test" }),
          stderr: "",
        };
      }
      if (opts.args[0] === "list" && opts.args[1] === "items") {
        return { exitCode: 0, stdout: JSON.stringify(bwItems), stderr: "" };
      }
      if (opts.args[0] === "create" && opts.args[1] === "item") {
        // Verify zero secrets in argv; payload arrives strictly via stdin base64!
        expect(opts.args.join(" ")).not.toContain("sk_live_bw_1");
        const decoded = JSON.parse(Buffer.from(opts.stdin ?? "", "base64").toString("utf8")) as {
          name: string;
          fields?: Array<{ name: string; value: string }>;
        };
        const rec = {
          id: `bw_id_${bwItems.length + 1}`,
          name: decoded.name,
          fields: decoded.fields ?? [],
        };
        bwItems.push(rec);
        return { exitCode: 0, stdout: JSON.stringify(rec), stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    };
    const bwProvider = createBitwardenVaultProvider({ runner: bwRunner });
    const bwRes = await bwProvider.capture!({
      name: "resend-key",
      origin: "https://resend.com",
      kind: "api_key",
      fields: { api_key: "sk_live_bw_1" },
      createOnly: true,
      operationId: "op_bw_1",
    });
    expect(bwRes.entryId).toBe("bw://bw_id_1");
    expect((await bwProvider.reconcileCapture!("op_bw_1"))?.entryId).toBe("bw://bw_id_1");
    await expect(
      bwProvider.capture!({
        name: "resend-key",
        origin: "https://resend.com",
        kind: "api_key",
        fields: { api_key: "sk_live_bw_2" },
        createOnly: true,
        operationId: "op_bw_2",
      }),
    ).rejects.toMatchObject({ code: "credential_already_exists" });

    // Bitwarden fail-closed on pre-create list failure / invalid JSON / empty stdout -> outcome_unknown, ZERO create calls!
    let bwCreateCallsOnError = 0;
    let bwListMode: "fail" | "malformed" | "empty" = "fail";
    const failingBwProvider = createBitwardenVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "unlocked", userEmail: "u@bw.test" }),
            stderr: "",
          };
        }
        if (opts.args[0] === "list" && opts.args[1] === "items") {
          if (bwListMode === "fail") {
            return { exitCode: 1, stdout: "", stderr: "bw_transient_error" };
          }
          if (bwListMode === "empty") {
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          return { exitCode: 0, stdout: "not-valid-json", stderr: "" };
        }
        if (opts.args[0] === "create" && opts.args[1] === "item") {
          bwCreateCallsOnError += 1;
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    });
    for (const mode of ["fail", "malformed", "empty"] as const) {
      bwListMode = mode;
      await expect(
        failingBwProvider.capture!({
          name: "bw-fail-closed",
          origin: "https://resend.com",
          kind: "api_key",
          fields: { api_key: "sk_live_bw_fail" },
          createOnly: true,
          operationId: "op_bw_fail",
        }),
      ).rejects.toMatchObject({ code: "outcome_unknown" });
      await expect(failingBwProvider.reconcileCapture!("op_bw_fail")).rejects.toMatchObject({
        code: "outcome_unknown",
      });
    }
    expect(bwCreateCallsOnError).toBe(0);

    // 4. Durable WAL journal persists capture operationId across router restarts.
    const journal1 = new CeremonyJournal(walPath);
    const router1 = new VaultProviderRouter({
      providers: { squire: squireProvider },
      journal: journal1,
    });
    const firstWrite = await router1.capture({
      name: "durable-key",
      origin: "https://durable.example",
      kind: "api_key",
      fields: { api_key: "sk_durable_wal_1234567890" },
      provider: "squire",
      createOnly: true,
      operationId: "op_durable_1",
    });
    await expect(
      router1.capture({
        name: "durable-key",
        origin: "https://durable.example",
        kind: "api_key",
        operationId: "op_durable_1",
        apiHosts: ["api.durable.example"],
      }),
    ).rejects.toMatchObject({ code: "operation_parameter_mismatch" });
    journal1.close();

    // Restart with a fresh router + fresh journal handle pointing at the same SQLite WAL!
    const journal2 = new CeremonyJournal(walPath);
    cleanups.push(async () => journal2.close());
    let adapterCalledAfterRestart = false;
    const router2 = new VaultProviderRouter({
      providers: {
        squire: {
          ...squireProvider,
          capture: async () => {
            adapterCalledAfterRestart = true;
            throw new Error("should not re-call adapter for committed WAL operationId");
          },
          reconcileCapture: async () => null,
        },
      },
      journal: journal2,
    });
    const reconciledAfterRestart = await router2.reconcileCapture("op_durable_1", {
      provider: "squire",
    });
    expect(reconciledAfterRestart?.entryId).toBe(firstWrite.entryId);
    expect(adapterCalledAfterRestart).toBe(false);
  });

  it("reports wire caller_sink storage only after confirmation, binds plain vault.capture strictly, rolls back partial split-box OTP, and limits/disarms preRevealFence cleanly", async () => {
    const broker = new OperatorBroker({
      enableThirdPartyVaults: true,
      registryBaseUrl: "https://registry.trustysquire.test",
    });
    cleanups.push(() => broker.shutdown());

    const mock = makeMinimalMockDriver("https://service.example");
    const principal = { clientId: "client_hardened", agentId: "grunt-sdk" };

    // 1. Plain vault.capture on caller_sink session (no broker-side sink) MUST refuse rather than writing to vault!
    const wireSinkSessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "wire-only" },
    });
    const page = mock.pageInfo.handle;

    const leakedVaultCapture = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.capture",
        params: {
          name: "should-not-hit-vault",
          origin: "https://service.example",
          kind: "api_key",
          fields: { api_key: "sk_test_1234567890" },
        },
      },
      "req_no_vault_from_sink",
    );
    expect(leakedVaultCapture.ok).toBe(false);
    expect(leakedVaultCapture.error?.code).toBe("destination_override_rejected");

    // 2. Wire-mode caller_sink MUST return stored:false + pendingCallerSink:true and keep preRevealFence armed until the AUTHORIZED capture is confirmed!
    // Operation-ID-only preRevealFence MUST be rejected so an unrelated target cannot lift the fence!
    const opOnlyFenceReject = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.observe",
        params: { mode: "ax", preRevealFence: { operationId: "op_wire_commit_ok" } },
      },
      "req_arm_fence_op_only",
    );
    expect(opOnlyFenceReject.ok).toBe(false);
    expect(opOnlyFenceReject.error?.code).toBe("invalid_arguments");

    await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.observe",
        params: {
          mode: "ax",
          preRevealFence: { operationId: "op_wire_commit_ok", targetRef: "ref_key_1" },
        },
      },
      "req_arm_fence",
    );

    // Restricted fence restricts outputs (screenshots, mode:"full", AX text, frame URLs),
    // NOT page.evaluate / page.frame.evaluate! Evaluation succeeds and still scrubs secrets.
    const evalUnderFence = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.evaluate",
        params: { expression: "1 + 1" },
      },
      "req_eval_under_fence",
    );
    expect(evalUnderFence.ok).toBe(true);
    expect(evalUnderFence.result).toBe("ok");

    const frameEvalUnderFence = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.frame.evaluate",
        params: { frame: { frameId: "frame_main" }, expression: "1 + 1" },
      },
      "req_frame_eval_under_fence",
    );
    expect(frameEvalUnderFence.ok).toBe(true);
    expect(frameEvalUnderFence.result).toBe("ok");

    // Raw selector targets on vault.captureFromPage MUST be rejected (opaque node ref required)!
    const selectorCaptureRejected = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          target: { kind: "selector", selector: "#api-key-box" },
          name: "selector-rejected",
          operationId: "op_selector_rejected",
        },
      },
      "req_selector_rejected",
    );
    expect(selectorCaptureRejected.ok).toBe(false);
    expect(selectorCaptureRejected.error?.code).toBe("invalid_arguments");

    const pendingWireRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "wire-key",
          operationId: "op_wire_pending",
        },
      },
      "req_wire_pending",
    );
    expect(pendingWireRes.ok).toBe(true);
    expect(pendingWireRes.result).toMatchObject({
      captured: true,
      stored: false,
      pendingCallerSink: true,
    });
    expect(pendingWireRes.callerSinkDelivery?.confirmToken).toBeTruthy();

    // Fence stays armed while wire sink has NOT confirmed yet!
    const shotWhilePending = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_pending",
    );
    expect(shotWhilePending.ok).toBe(false);
    expect(shotWhilePending.error?.code).toBe("restricted_mode_active");

    // Confirming failed sink write marks stored:false while KEEPING preRevealFence armed
    // because the one-time value may still be visible on screen!
    const confirmFail = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_wire_pending",
          confirmToken: pendingWireRes.callerSinkDelivery!.confirmToken,
          stored: false,
          outcome: "failed",
        },
      },
      "req_wire_confirm_fail",
    );
    expect(confirmFail.ok).toBe(true);
    expect(confirmFail.result).toMatchObject({ confirmed: true, stored: false });

    const shotStillFencedAfterFailedSink = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_still_fenced_after_fail",
    );
    expect(shotStillFencedAfterFailedSink.ok).toBe(false);
    expect(shotStillFencedAfterFailedSink.error?.code).toBe("restricted_mode_active");

    // 3. Failed page capture (capture_unavailable) ALSO keeps preRevealFence armed while value is still on screen!
    mock.setCopyWriteValue(null);
    const failedCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          strategy: "copy_click",
          name: "wire-key-fail",
          operationId: "op_fail_keep_fence",
        },
      },
      "req_fail_keep_fence",
    );
    expect(failedCap.ok).toBe(false);
    expect(failedCap.error?.code).toBe("capture_unavailable");

    const shotStillFencedAfterFailedCap = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_still_fenced_after_failed_cap",
    );
    expect(shotStillFencedAfterFailedCap.ok).toBe(false);
    expect(shotStillFencedAfterFailedCap.error?.code).toBe("restricted_mode_active");

    // Disarms ONLY once the SPECIFIC capture authorized for this reveal commits (confirmed stored:true)!
    // First prove an UNRELATED capture committed in the SAME document & SAME epoch does NOT clear the fence!
    const unrelatedSameDocCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "unrelated-same-doc",
          operationId: "op_unrelated_same_doc",
        },
      },
      "req_unrelated_same_doc",
    );
    expect(unrelatedSameDocCap.ok).toBe(true);
    const confirmUnrelated = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_unrelated_same_doc",
          confirmToken: unrelatedSameDocCap.callerSinkDelivery!.confirmToken,
          stored: true,
          entryId: "sink_unrelated_1",
          outcome: "committed",
        },
      },
      "req_confirm_unrelated_same_doc",
    );
    expect(confirmUnrelated.ok).toBe(true);
    const shotStillFencedAfterUnrelated = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_still_fenced_after_unrelated",
    );
    expect(shotStillFencedAfterUnrelated.ok).toBe(false);
    expect(shotStillFencedAfterUnrelated.error?.code).toBe("restricted_mode_active");

    const retryWireCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "wire-key-ok",
          operationId: "op_wire_commit_ok",
        },
      },
      "req_wire_commit_ok",
    );
    expect(retryWireCap.ok).toBe(true);
    const confirmCommit = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_wire_commit_ok",
          confirmToken: retryWireCap.callerSinkDelivery!.confirmToken,
          stored: true,
          entryId: "sink_ok_1",
          outcome: "committed",
        },
      },
      "req_wire_confirm_ok",
    );
    expect(confirmCommit.ok).toBe(true);
    expect(confirmCommit.result).toMatchObject({ confirmed: true, stored: true, entryId: "sink_ok_1" });

    // Idempotent retry of the same confirmation token succeeds cleanly!
    const confirmCommitRetry = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_wire_commit_ok",
          confirmToken: retryWireCap.callerSinkDelivery!.confirmToken,
          stored: true,
          entryId: "sink_ok_1",
          outcome: "committed",
        },
      },
      "req_wire_confirm_ok_retry",
    );
    expect(confirmCommitRetry.ok).toBe(true);
    expect(confirmCommitRetry.result).toMatchObject({ confirmed: true, stored: true, entryId: "sink_ok_1" });

    const shotAfterCommitDisarm = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_commit_disarm",
    );
    expect(shotAfterCommitDisarm.ok).toBe(true);

    // 3a. Fence ownership across multiple reveals: a delayed confirmation or replayed cached
    //     capture from Reveal 1 MUST NOT lift a newer Reveal 2's pre-reveal fence!
    await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.observe",
        params: {
          mode: "ax",
          preRevealFence: { operationId: "op_reveal_1", targetRef: "ref_key_1" },
        },
      },
      "req_arm_reveal_1",
    );
    const reveal1Cap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "reveal-1-key",
          operationId: "op_reveal_1",
        },
      },
      "req_cap_reveal_1",
    );
    expect(reveal1Cap.ok).toBe(true);
    const reveal1Token = reveal1Cap.callerSinkDelivery!.confirmToken;

    // A later `page.observe` MUST NOT replace an already-bound reveal authorization!
    const hijackObserve = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.observe",
        params: {
          mode: "ax",
          preRevealFence: { operationId: "op_hijack_fence", targetRef: "ref_unrelated_node" },
        },
      },
      "req_hijack_fence_observe",
    );
    expect(hijackObserve.ok).toBe(false);
    expect(hijackObserve.error?.code).toBe("restricted_mode_active");

    // Committing a mismatched capture on an unrelated target MUST leave Reveal 1's original fence ACTIVE!
    const mismatchedCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_unrelated_node",
          name: "hijack-unrelated-key",
          operationId: "op_hijack_fence",
        },
      },
      "req_cap_hijack_unrelated",
    );
    expect(mismatchedCap.ok).toBe(true);
    const mismatchedConfirm = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_hijack_fence",
          confirmToken: mismatchedCap.callerSinkDelivery!.confirmToken,
          stored: true,
          entryId: "sink_hijack_unrelated",
          outcome: "committed",
          paramsFingerprint: mismatchedCap.callerSinkDelivery!.paramsFingerprint,
        },
      },
      "req_confirm_hijack_unrelated",
    );
    expect(mismatchedConfirm.ok).toBe(true);
    const shotAfterMismatchedCommit = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_mismatched_commit",
    );
    expect(shotAfterMismatchedCommit.ok).toBe(false);
    expect(shotAfterMismatchedCommit.error?.code).toBe("restricted_mode_active");

    // Second reveal click arms a brand-new fence epoch authorized for op_reveal_2 + ref_key_1 BEFORE Reveal 1's confirmation arrives!
    const armReveal2 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "page.click",
        params: {
          target: { kind: "selector", selector: "#reveal-2-btn" },
          preRevealFence: { operationId: "op_reveal_2", targetRef: "ref_key_1" },
        },
      },
      "req_arm_reveal_2",
    );
    expect(armReveal2.ok).toBe(true);

    // Delayed confirmation for Reveal 1 commits op_reveal_1, but MUST NOT disarm Reveal 2's fence!
    const delayedReveal1Confirm = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_reveal_1",
          confirmToken: reveal1Token,
          stored: true,
          entryId: "sink_reveal_1",
          outcome: "committed",
        },
      },
      "req_delayed_confirm_reveal_1",
    );
    expect(delayedReveal1Confirm.ok).toBe(true);
    expect(delayedReveal1Confirm.result).toMatchObject({ confirmed: true, stored: true });
    const shotAfterDelayedReveal1 = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_delayed_reveal_1",
    );
    expect(shotAfterDelayedReveal1.ok).toBe(false);
    expect(shotAfterDelayedReveal1.error?.code).toBe("restricted_mode_active");

    // Replaying Reveal 1's cached committed capture ALSO MUST NOT disarm Reveal 2's fence!
    const replayedReveal1Cap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "reveal-1-key",
          operationId: "op_reveal_1",
        },
      },
      "req_replay_cached_reveal_1",
    );
    expect(replayedReveal1Cap.ok).toBe(true);
    expect(replayedReveal1Cap.result).toMatchObject({ stored: true, reconciled: true });
    const shotAfterCachedReplay = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_cached_replay",
    );
    expect(shotAfterCachedReplay.ok).toBe(false);
    expect(shotAfterCachedReplay.error?.code).toBe("restricted_mode_active");

    // Replaying Reveal 1's idempotent confirmation ALSO MUST NOT disarm Reveal 2's fence!
    const replayedReveal1Confirm = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_reveal_1",
          confirmToken: reveal1Token,
          stored: true,
          entryId: "sink_reveal_1",
          outcome: "committed",
        },
      },
      "req_replay_confirm_reveal_1",
    );
    expect(replayedReveal1Confirm.ok).toBe(true);
    const shotAfterConfirmReplay = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_confirm_replay",
    );
    expect(shotAfterConfirmReplay.ok).toBe(false);
    expect(shotAfterConfirmReplay.error?.code).toBe("restricted_mode_active");

    // Committing & confirming Reveal 2's own capture DOES disarm Reveal 2's fence!
    const reveal2Cap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "reveal-2-key",
          operationId: "op_reveal_2",
        },
      },
      "req_cap_reveal_2",
    );
    expect(reveal2Cap.ok).toBe(true);
    const reveal2Confirm = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: wireSinkSessionId,
        method: "vault.captureFromPage",
        params: {
          confirmOperationId: "op_reveal_2",
          confirmToken: reveal2Cap.callerSinkDelivery!.confirmToken,
          stored: true,
          entryId: "sink_reveal_2",
          outcome: "committed",
        },
      },
      "req_confirm_reveal_2",
    );
    expect(reveal2Confirm.ok).toBe(true);
    const shotAfterReveal2Commit = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: wireSinkSessionId, method: "page.screenshot", params: {} },
      "req_shot_after_reveal_2_commit",
    );
    expect(shotAfterReveal2Commit.ok).toBe(true);

    // 3b. SDK wire-mode confirmation retry & reconciliation when broker confirmation drops!
    let confirmDropCount = 3; // Fail all 3 attempts of initial confirmation so SDK returns outcome_unknown!
    let sinkStoreInvocations = 0;
    const wireSdkSessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "flaky-confirm" },
    });
    const flakyConfirmTransport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async () => ({
        sessionId: wireSdkSessionId,
        observation: { driver: "squirewright" },
      }),
      rpc: async (req, reqId) => {
        if (
          req.method === "vault.captureFromPage" &&
          "confirmOperationId" in req.params &&
          confirmDropCount > 0
        ) {
          confirmDropCount -= 1;
          throw new Error("simulated_confirm_transport_drop");
        }
        return await broker.rpc(principal, { rpcVersion: 1, ...req }, reqId ?? "req_flaky");
      },
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => wireSdkSessionId,
    };
    const sdkSess = await openSession({
      url: "https://service.example/dashboard",
      transport: flakyConfirmTransport,
      captureDestination: {
        kind: "caller_sink",
        sinkId: "flaky-confirm",
        sink: {
          store: async (record) => {
            expect(record.apiHosts).toEqual(["api.service.example", "data.service.example"]);
            sinkStoreInvocations += 1;
            return { entryId: "flaky_confirm_entry_1", stored: true, created: true };
          },
          reconcile: async () =>
            sinkStoreInvocations > 0
              ? { entryId: "flaky_confirm_entry_1", stored: true }
              : null,
        },
      },
    });
    await sdkSess.observe({
      mode: "ax",
      preRevealFence: { operationId: "op_flaky_confirm", targetRef: "ref_key_1" },
    });
    const captureParams = {
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      expectedOrigin: "https://service.example",
      elementRef: "ref_key_1",
      name: "flaky-confirm-key",
      operationId: "op_flaky_confirm",
      apiHosts: ["api.service.example", "data.service.example"],
    };
    for (const hints of [
      { apiHosts: ["evil.com"] },
      { kind: "login" as const, apiHosts: ["api.service.example"] },
    ]) {
      const refused = await sdkSess.vaultCaptureFromPage({ ...captureParams, ...hints });
      expect(refused.error?.code).toBe("invalid_arguments");
    }
    const firstDropRes = await sdkSess.vaultCaptureFromPage({
      ...captureParams,
      apiHosts: ["data.service.example", "api.service.example", "data.service.example"],
    });
    // Sink committed locally, but broker confirmation failed -> MUST return outcome_unknown and keep fence armed!
    expect(firstDropRes.ok).toBe(false);
    expect(firstDropRes.error?.code).toBe("outcome_unknown");
    expect(firstDropRes.receipt.reconciliationRequired).toBe(true);
    expect(sinkStoreInvocations).toBe(1);
    const shotBeforeConfirmReconcile = await sdkSess.screenshot();
    expect(shotBeforeConfirmReconcile.ok).toBe(false);
    expect(shotBeforeConfirmReconcile.error?.code).toBe("restricted_mode_active");

    // Replaying the SAME operationId with a MISMATCHED targetRef or strategy MUST fail closed
    // (`operation_parameter_mismatch`) instead of returning a reconciled receipt!
    const changedHosts = await sdkSess.vaultCaptureFromPage({
      ...captureParams,
      apiHosts: ["other.service.example"],
    });
    expect(changedHosts.error?.code).toBe("operation_parameter_mismatch");

    const sdkTargetMismatch = await sdkSess.vaultCaptureFromPage({
      ...captureParams,
      elementRef: "ref_different_element",
    });
    expect(sdkTargetMismatch.ok).toBe(false);
    expect(sdkTargetMismatch.error?.code).toBe("operation_parameter_mismatch");

    const sdkStrategyMismatch = await sdkSess.vaultCaptureFromPage({
      ...captureParams,
      strategy: "copy_click",
    });
    expect(sdkStrategyMismatch.ok).toBe(false);
    expect(sdkStrategyMismatch.error?.code).toBe("operation_parameter_mismatch");

    // Retrying with same operationId flushes the pending broker confirmation WITHOUT re-writing sink, and disarms fence!
    const reconciledConfirmRes = await sdkSess.vaultCaptureFromPage(captureParams);
    expect(reconciledConfirmRes.ok).toBe(true);
    expect(reconciledConfirmRes.result).toMatchObject({
      stored: true,
      reconciled: true,
      entryId: "flaky_confirm_entry_1",
    });
    expect(sinkStoreInvocations).toBe(1);
    const shotAfterConfirmReconcile = await sdkSess.screenshot();
    expect(shotAfterConfirmReconcile.ok).toBe(true);

    // 4. Plain vault.capture on vault-bound session with omitted account MUST reject an explicit account arg!
    const vaultSessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "vault", provider: "1password" },
    });
    const acctOverride = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: vaultSessionId,
        method: "vault.capture",
        params: {
          name: "acct-override",
          origin: "https://service.example",
          kind: "api_key",
          fields: { api_key: "sk_test_1234567890" },
          account: "sneaky-account",
        },
      },
      "req_acct_override",
    );
    expect(acctOverride.ok).toBe(false);
    expect(acctOverride.error?.code).toBe("destination_override_rejected");

    // 5. Verified OTP group fill: drivers WITHOUT `fillOtpGroup` (e.g. Patchright) return the
    //    brief's typed `unavailable` (`otp_unavailable`) outcome BEFORE OTP lookup or length
    //    validation (never `otp_length_mismatch` even if vault would return a mismatched code)!
    const noGroupDriver: ReplDriverBackend = { ...mock.driver };
    delete noGroupDriver.fillOtpGroup;
    let otpCode = "1234"; // Intentionally mismatched length vs 6 targets!
    let resolveOtpCalls = 0;
    const rollbackVault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => {
        throw new Error("unused");
      },
      resolveOtpSecret: async () => {
        resolveOtpCalls += 1;
        return { status: "available", code: otpCode };
      },
      requestApproval: async () => {
        throw new Error("Vouchflow must not be called");
      },
      resolveCardSecret: async () => null,
    };
    const unsupportedOtpSession = await broker.openReplSession(principal, {
      driver: noGroupDriver,
      vault: rollbackVault,
    });
    const unsupportedOtp = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: unsupportedOtpSession,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: [0, 1, 2, 3, 4, 5].map((i) => ({ kind: "selector", selector: `#otp-${i}` })),
        },
      },
      "req_otp_unsupported_driver",
    );
    expect(unsupportedOtp.ok).toBe(true);
    expect(unsupportedOtp.result).toMatchObject({
      injected: false,
      status: "unavailable",
      code: "otp_unavailable",
    });
    expect(resolveOtpCalls).toBe(0);

    // And >16 split-box targets (20 boxes) are accepted when verified `fillOtpGroup` is supported!
    const otpSessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault: rollbackVault,
    });
    otpCode = "12345678901234567890";
    const bigOtp = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: otpSessionId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: Array.from({ length: 20 }, (_, i) => ({
            kind: "selector" as const,
            selector: `#big-${i}`,
          })),
        },
      },
      "req_otp_20",
    );
    expect(bigOtp.ok).toBe(true);
    expect(bigOtp.result).toMatchObject({ injected: true, length: 20, targetsFilled: 20 });

    // 6. Atomic capture reservation: concurrent captures on same name, parameter mismatch replay,
    //    cross-destination isolation, and locked ambiguous writes!
    const journalPath = join(mkdtempSync(join(tmpdir(), "squire-m6a-res-")), "wal.sqlite");
    const resJournal = new CeremonyJournal(journalPath);
    cleanups.push(async () => resJournal.close());
    const sharedBroker = new OperatorBroker({
      registryBaseUrl: "https://registry.trustysquire.test",
      ceremonyJournal: resJournal,
    });
    cleanups.push(() => sharedBroker.shutdown());

    let releaseFirstStore!: () => void;
    const firstStoreEntered = new Promise<void>((r) => {
      // resolved below
      void r;
    });
    let markFirstStoreEntered!: () => void;
    const firstStoreStarted = new Promise<void>((r) => {
      markFirstStoreEntered = r;
    });
    const firstStoreGate = new Promise<void>((r) => {
      releaseFirstStore = r;
    });
    void firstStoreEntered;

    let sinkAStoreCalls = 0;
    const sinkASession = await sharedBroker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "sink-a" },
      callerCaptureSink: {
        store: async () => {
          sinkAStoreCalls += 1;
          if (sinkAStoreCalls === 1) {
            markFirstStoreEntered();
            await firstStoreGate;
          }
          return { entryId: `sink_a_${sinkAStoreCalls}`, stored: true, created: true };
        },
        reconcile: async () => null,
      },
    });
    const sinkASession2 = await sharedBroker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "sink-a" },
      callerCaptureSink: {
        store: async () => ({ entryId: "sink_a_other", stored: true, created: true }),
        reconcile: async () => null,
      },
    });
    let sinkBStoreCalls = 0;
    const sinkBSession = await sharedBroker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "sink-b" },
      callerCaptureSink: {
        store: async () => {
          sinkBStoreCalls += 1;
          return { entryId: `sink_b_${sinkBStoreCalls}`, stored: true, created: true };
        },
        reconcile: async () => null,
      },
    });

    // Launch two concurrent captures with the SAME name on sink-a (different operationIds)!
    const concurrentFirst = sharedBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: sinkASession,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "raced-key",
          operationId: "op_race_1",
        },
      },
      "req_race_1",
    );
    await firstStoreStarted;
    const concurrentSecond = await sharedBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: sinkASession2,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "raced-key",
          operationId: "op_race_2",
        },
      },
      "req_race_2",
    );
    expect(concurrentSecond.ok).toBe(false);
    expect(concurrentSecond.error?.code).toBe("credential_already_exists");
    releaseFirstStore();
    const firstDone = await concurrentFirst;
    expect(firstDone.ok).toBe(true);
    expect(firstDone.result).toMatchObject({ stored: true, entryId: "sink_a_1" });

    // Replaying op_race_1 with mismatched capture parameters (different name) MUST be rejected!
    const mismatchReplay = await sharedBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: sinkASession,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "different-key-name",
          operationId: "op_race_1",
        },
      },
      "req_mismatch_replay",
    );
    expect(mismatchReplay.ok).toBe(false);
    expect(mismatchReplay.error?.code).toBe("operation_parameter_mismatch");

    // Replaying op_race_1 against a DIFFERENT bound destination (sink-b) MUST NOT return sink-a's receipt!
    const crossDestReplay = await sharedBroker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: sinkBSession,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "raced-key",
          operationId: "op_race_1",
        },
      },
      "req_cross_dest_replay",
    );
    expect(crossDestReplay.ok).toBe(true);
    expect(crossDestReplay.result).toMatchObject({ stored: true, entryId: "sink_b_1", reconciled: false });
    expect(sinkBStoreCalls).toBe(1);

    // 7. Shipped vault adapters (Squire, 1Password, Bitwarden) resolve OTP via default router
    //    with typed available/unavailable/expired/ambiguous outcomes (NEVER vault_otp_not_supported)!
    const squireDefaultOtp = createSquireVaultProvider(() => null, {
      getAccountId: () => "acct_otp",
    });
    const opOtpProvider = createOnePasswordVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "list") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { id: "op_totp_1", title: "Service OTP", urls: [{ href: "https://otp.example/login" }] },
            ]),
            stderr: "",
          };
        }
        if (opts.args[0] === "item" && opts.args[1] === "get" && opts.args.includes("--format")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "op_totp_1",
              title: "Service OTP",
              urls: [{ href: "https://otp.example/login" }],
            }),
            stderr: "",
          };
        }
        if (opts.args[0] === "item" && opts.args[1] === "get" && opts.args.includes("--otp")) {
          return { exitCode: 0, stdout: "654321\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const bwOtpProvider = createBitwardenVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "unlocked", userEmail: "u@bw.test" }),
            stderr: "",
          };
        }
        if (opts.args[0] === "list" && opts.args[1] === "items") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              { id: "bw_totp_1", name: "Service OTP", login: { uris: [{ uri: "https://otp.example" }] } },
            ]),
            stderr: "",
          };
        }
        if (opts.args[0] === "get" && opts.args[1] === "item") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              id: "bw_totp_1",
              name: "Service OTP",
              login: { uris: [{ uri: "https://otp.example" }] },
            }),
            stderr: "",
          };
        }
        if (opts.args[0] === "get" && opts.args[1] === "totp") {
          return { exitCode: 0, stdout: "987654\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const defaultOtpRouter = new VaultProviderRouter({
      providers: { squire: squireDefaultOtp, "1password": opOtpProvider, bitwarden: bwOtpProvider },
    });
    expect(await defaultOtpRouter.resolveOtpSecret(undefined, "https://otp.example")).toMatchObject({
      status: "unavailable",
    });
    expect(
      await defaultOtpRouter.resolveOtpSecret(undefined, "https://otp.example", {
        provider: "1password",
      }),
    ).toEqual({ status: "available", code: "654321" });
    expect(
      await defaultOtpRouter.resolveOtpSecret(undefined, "https://otp.example", {
        provider: "bitwarden",
      }),
    ).toEqual({ status: "available", code: "987654" });
    // Omitted-sourceId auto-discovery MUST still enforce strict exact-origin matching:
    // reject different host, HTTP scheme downgrade, alternate port, and subdomain!
    for (const badOrigin of [
      "https://evil.example",
      "http://otp.example",
      "https://otp.example:8443",
      "https://sub.otp.example",
    ]) {
      expect(
        await defaultOtpRouter.resolveOtpSecret(undefined, badOrigin, {
          provider: "1password",
        }),
      ).toMatchObject({ status: "unavailable" });
      expect(
        await defaultOtpRouter.resolveOtpSecret(undefined, badOrigin, {
          provider: "bitwarden",
        }),
      ).toMatchObject({ status: "unavailable" });
    }

    // Explicit sourceId resolves owner-chosen OTP items directly without requiring
    // saved URL/origin metadata (and without calling `op item get --format json` / `bw get item`)!
    const opExplicitOnlyCalls: Array<readonly string[]> = [];
    const opExplicitNoUrl = createOnePasswordVaultProvider({
      runner: async (_bin, opts) => {
        opExplicitOnlyCalls.push(opts.args);
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "get" && opts.args.includes("--otp")) {
          return { exitCode: 0, stdout: "654321\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `unexpected op call: ${opts.args.join(" ")}` };
      },
    });
    expect(
      await opExplicitNoUrl.resolveOtpSecret!("op://Personal/op_no_url_item", "https://any.example"),
    ).toEqual({ status: "available", code: "654321" });
    expect(
      opExplicitOnlyCalls.some((a) => a[0] === "item" && a[1] === "get" && a.includes("--format")),
    ).toBe(false);

    const bwExplicitOnlyCalls: Array<readonly string[]> = [];
    const bwExplicitNoUrl = createBitwardenVaultProvider({
      runner: async (_bin, opts) => {
        bwExplicitOnlyCalls.push(opts.args);
        if (opts.args[0] === "status") {
          return { exitCode: 0, stdout: JSON.stringify({ status: "unlocked" }), stderr: "" };
        }
        if (opts.args[0] === "get" && opts.args[1] === "totp") {
          return { exitCode: 0, stdout: "987654\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `unexpected bw call: ${opts.args.join(" ")}` };
      },
    });
    expect(
      await bwExplicitNoUrl.resolveOtpSecret!("bw://bw_no_url_item", "https://any.example"),
    ).toEqual({ status: "available", code: "987654" });
    expect(bwExplicitOnlyCalls.some((a) => a[0] === "get" && a[1] === "item")).toBe(false);

    // Bitwarden explicit BaseDomain policy (match === 0) on auto-discovery authorizes
    // same-scheme/port subdomain while still rejecting HTTP downgrade or alternate port!
    const bwBaseDomain = createBitwardenVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "status") {
          return { exitCode: 0, stdout: JSON.stringify({ status: "unlocked" }), stderr: "" };
        }
        if (opts.args[0] === "list" && opts.args[1] === "items") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "bw_base_1",
                login: { uris: [{ uri: "https://otp.example", match: 0 }] },
              },
            ]),
            stderr: "",
          };
        }
        if (opts.args[0] === "get" && opts.args[1] === "totp") {
          return { exitCode: 0, stdout: "112233\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    expect(await bwBaseDomain.resolveOtpSecret!(undefined, "https://sub.otp.example")).toEqual({
      status: "available",
      code: "112233",
    });
    expect(await bwBaseDomain.resolveOtpSecret!(undefined, "http://sub.otp.example")).toMatchObject(
      { status: "unavailable" },
    );
    expect(
      await bwBaseDomain.resolveOtpSecret!(undefined, "https://sub.otp.example:8443"),
    ).toMatchObject({ status: "unavailable" });

    // 9. Broker-boundary restricted observe allowlist: strip `dynamics` (shadow/frame tags),
    //    omission `source`, and raw extra node metadata even from a Patchright-style driver!
    const SHADOW_DYN_MARKER = "x-shadow-host-secret-8844";
    const FRAME_DYN_MARKER = "x-frame-tag-secret-7733";
    const EXTRA_META_MARKER = "RAW-NODE-METADATA-LEAK-6622";
    const rawMetaDriver: ReplDriverBackend = {
      ...mock.driver,
      observe: async () =>
        ({
          root: {
            id: "1",
            nodeType: 1,
            nodeName: SHADOW_DYN_MARKER.toUpperCase(),
            value: EXTRA_META_MARKER,
            attributes: { "data-secret": EXTRA_META_MARKER },
            visible: true,
            snapshot: false,
            bounds: null,
            cursor: null,
            paintOrder: null,
            computedStyles: null,
            scrollable: false,
            showScroll: false,
            scrollText: "",
            clickListener: false,
            axRole: "RootWebArea",
            axProperties: [],
            axChildIds: null,
            shadowType: "closed",
            hiddenElements: [],
            hiddenContent: false,
            children: [],
            contentDocument: null,
          },
          elements: [
            {
              index: 0,
              ref: "ref_safe_1",
              observationIdentity: "m:42",
              tag: SHADOW_DYN_MARKER,
              type: "text",
              id: EXTRA_META_MARKER,
              name: EXTRA_META_MARKER,
              placeholder: EXTRA_META_MARKER,
              ariaLabel: EXTRA_META_MARKER,
              role: "textbox",
              labelText: EXTRA_META_MARKER,
              visibleText: EXTRA_META_MARKER,
              selector: `#${EXTRA_META_MARKER}`,
              visible: true,
              inViewport: true,
              inConsentWidget: false,
              iconLabel: EXTRA_META_MARKER,
              dataRole: EXTRA_META_MARKER,
              extraUnlistedField: EXTRA_META_MARKER,
              frameOrigin: "https://service.example",
              frameUrl: `https://service.example/path?leak=${EXTRA_META_MARKER}`,
            } as unknown as PageCapture["elements"][number],
          ],
          nodeElements: new Map(),
          moreAbove: false,
          moreBelow: false,
          dynamics: `shadow:${SHADOW_DYN_MARKER}|frame:${FRAME_DYN_MARKER}`,
          omissions: [
            {
              kind: "frame_attach_failed",
              framePath: "0",
              url: `https://frame.example/secret?token=${EXTRA_META_MARKER}`,
              source: {
                src: `https://frame.example/${FRAME_DYN_MARKER}`,
                id: FRAME_DYN_MARKER,
                name: FRAME_DYN_MARKER,
                title: FRAME_DYN_MARKER,
              },
            },
          ],
        }) as PageCapture,
    };
    const rawMetaSessId = await broker.openReplSession(principal, { driver: rawMetaDriver });
    const strictRestrictedRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: rawMetaSessId,
        method: "page.observe",
        params: { mode: "ax", restricted: true },
      },
      "req_strict_restricted_allowlist",
    );
    expect(strictRestrictedRes.ok).toBe(true);
    const serializedRestricted = JSON.stringify(strictRestrictedRes);
    expect((strictRestrictedRes.result as PageCapture).dynamics).toBe("");
    expect(serializedRestricted).not.toContain(SHADOW_DYN_MARKER);
    expect(serializedRestricted).not.toContain(SHADOW_DYN_MARKER.toUpperCase());
    expect(serializedRestricted).not.toContain(FRAME_DYN_MARKER);
    expect(serializedRestricted).not.toContain(EXTRA_META_MARKER);
    expect((strictRestrictedRes.result as PageCapture).elements[0]?.tag).toBe("element");

    // 10. Single-target form enforcement (`elementRef` XOR `target`), broker-first scope/docGen validation,
    //     and delimiter-collision-proof structured tuple journal keys!
    const bothTargetForms = await sdkSess.rpc("vault.captureFromPage", {
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      expectedOrigin: "https://service.example",
      elementRef: "ref_key_1",
      target: { kind: "ref", ref: "ref_key_2" },
      name: "both-forms",
      operationId: "op_both_forms",
    });
    expect(bothTargetForms.ok).toBe(false);
    expect(bothTargetForms.error?.code).toBe("invalid_arguments");

    // Even after `op_flaky_confirm` is in SDK's localCommittedOps, replaying with a stale/changed
    // `docGen` or `frameDocGen` MUST be validated by the broker FIRST and rejected!
    const staleDocGenReplay = await sdkSess.vaultCaptureFromPage({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen + 1,
      expectedOrigin: "https://service.example",
      elementRef: "ref_key_1",
      name: "flaky-confirm-key",
      operationId: "op_flaky_confirm",
    });
    expect(staleDocGenReplay.ok).toBe(false);
    expect(["stale_doc_gen", "operation_parameter_mismatch", "stale_page_handle"]).toContain(
      staleDocGenReplay.error?.code,
    );

    const changedFrameDocGenReplay = await sdkSess.vaultCaptureFromPage({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      frameDocGen: page.docGen + 99,
      expectedOrigin: "https://service.example",
      elementRef: "ref_key_1",
      name: "flaky-confirm-key",
      operationId: "op_flaky_confirm",
    });
    expect(changedFrameDocGenReplay.ok).toBe(false);
    expect(["operation_parameter_mismatch", "frame_doc_gen_mismatch", "target_binding_mismatch"]).toContain(
      changedFrameDocGenReplay.error?.code,
    );

    // Delimiter collision isolation: sinkId="a:b" + opId="c" vs sinkId="a" + opId="b:c"
    const delimSink1Writes: string[] = [];
    const delimSink2Writes: string[] = [];
    const delimSess1 = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "a:b" },
      callerCaptureSink: {
        store: async (input) => {
          delimSink1Writes.push(input.operationId);
          return { entryId: "delim_entry_1", stored: true, created: true };
        },
      },
    });
    const delimSess2 = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "a" },
      callerCaptureSink: {
        store: async (input) => {
          delimSink2Writes.push(input.operationId);
          return { entryId: "delim_entry_2", stored: true, created: true };
        },
      },
    });
    const d1 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: delimSess1,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "delim-key",
          operationId: "c",
        },
      },
      "req_delim_1",
    );
    const d2 = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: delimSess2,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "delim-key",
          operationId: "b:c",
        },
      },
      "req_delim_2",
    );
    expect(d1.ok).toBe(true);
    expect(d2.ok).toBe(true);
    expect(d1.result).toMatchObject({ entryId: "delim_entry_1", reconciled: false });
    expect(d2.result).toMatchObject({ entryId: "delim_entry_2", reconciled: false });
    expect(delimSink1Writes).toEqual(["c"]);
    expect(delimSink2Writes).toEqual(["b:c"]);

    // 11. Driver without `fillOtpGroup` (Patchright override): single-field OTP succeeds while
    //     split-box OTP groups return typed `unavailable` (`otp_unavailable`) before OTP lookup/length check!
    const singleFieldTyped: string[] = [];
    const { fillOtpGroup: _omitFillOtpGroup, ...driverWithoutOtpGroup } = mock.driver;
    void _omitFillOtpGroup;
    const patchrightLikeDriver: ReplDriverBackend = {
      ...driverWithoutOtpGroup,
      readInputValue: async () => singleFieldTyped[singleFieldTyped.length - 1] ?? "",
      type: async (_target, text) => {
        singleFieldTyped.push(text);
      },
    };
    let prOtpResolveCalls = 0;
    let prOtpCode = "739152";
    const prOtpSessId = await broker.openReplSession(principal, {
      driver: patchrightLikeDriver,
      vault: {
        list: async () => [],
        cards: async () => [],
        resolveLoginSecret: async () => null,
        resolveCardSecret: async () => null,
        resolveOtpSecret: async () => {
          prOtpResolveCalls += 1;
          return { status: "available", code: prOtpCode };
        },
      },
    });
    const prSingleOtp = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: prOtpSessId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          target: { kind: "selector", selector: "#otp-single" },
        },
      },
      "req_pr_single_otp",
    );
    expect(prSingleOtp.ok).toBe(true);
    expect(prSingleOtp.result).toMatchObject({ injected: true, length: 6 });
    expect(singleFieldTyped).toEqual(["739152"]);
    expect(prOtpResolveCalls).toBe(1);

    // Even when vault would return a mismatched-length code (4 digits for 6 boxes), driver capability
    // check runs first so split-box OTP returns typed `unavailable` without touching the vault!
    prOtpCode = "9999";
    const prSplitOtp = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: prOtpSessId,
        method: "vault.otp",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          topOrigin: "https://service.example",
          targets: [0, 1, 2, 3, 4, 5].map((i) => ({ kind: "selector", selector: `#o${i}` })),
        },
      },
      "req_pr_split_otp",
    );
    expect(prSplitOtp.ok).toBe(true);
    expect(prSplitOtp.result).toMatchObject({
      injected: false,
      status: "unavailable",
      code: "otp_unavailable",
    });
    expect(prOtpResolveCalls).toBe(1);

    // 12. Child-frame wire caller_sink capture with `frameId` supplied ONLY on `target.frame`:
    //     broker issues the canonical fingerprint on delivery and SDK echoes it back cleanly!
    const childFrameInfo = {
      frameId: "frame_child_only_on_target",
      framePath: "0",
      frameOrigin: "https://child.example",
      frameUrl: "https://child.example/keys",
      frameDocGen: asDocumentGeneration(1),
      isMainFrame: false,
      isCrossOrigin: true,
    };
    const childFrameDriver: ReplDriverBackend = {
      ...mock.driver,
      listFrames: async () => [
        {
          frameId: "frame_main",
          framePath: "main",
          frameOrigin: "https://service.example",
          frameUrl: "https://service.example/dashboard",
          frameDocGen: page.docGen,
          isMainFrame: true,
          isCrossOrigin: false,
        },
        childFrameInfo,
      ],
      resolveFrameInfo: async (_p, frameRef) => {
        if (frameRef.framePath === "0" || frameRef.frameId === childFrameInfo.frameId) {
          return childFrameInfo;
        }
        return null;
      },
      resolveTargetRefInfo: async () => ({
        selector: "#child-key",
        frame: {
          frameId: childFrameInfo.frameId,
          framePath: childFrameInfo.framePath,
          frameOrigin: childFrameInfo.frameOrigin,
          frameUrl: childFrameInfo.frameUrl,
          frameDocGen: childFrameInfo.frameDocGen,
        },
        preserveRef: true,
        nodeIdentity: "sess_child:99",
      }),
    };
    const childSinkWrites: string[] = [];
    const childSessionId = await broker.openReplSession(principal, {
      driver: childFrameDriver,
      captureDestination: { kind: "caller_sink", sinkId: "child-frame-sink" },
    });
    const childTransport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async () => ({
        sessionId: childSessionId,
        observation: { driver: "squirewright" },
      }),
      rpc: async (req, id) =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, id ?? "req_child_default"),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => childSessionId,
    };
    const childSdkSess = await openSession({
      url: "https://service.example/dashboard",
      transport: childTransport,
      captureDestination: {
        kind: "caller_sink",
        sinkId: "child-frame-sink",
        sink: {
          store: async (input) => {
            childSinkWrites.push(input.operationId);
            return { entryId: "child_entry_1", stored: true, created: true };
          },
        },
      },
    });
    const childCapRes = await childSdkSess.vaultCaptureFromPage({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      expectedOrigin: "https://service.example",
      recipientFrameOrigin: "https://child.example",
      framePath: "0",
      frameDocGen: 1,
      // Deliberately omit top-level `frameId` and supply it ONLY on `target.frame`!
      target: {
        kind: "ref",
        ref: "ref_child_key_1",
        frame: {
          frameId: childFrameInfo.frameId,
          framePath: childFrameInfo.framePath,
          frameOrigin: childFrameInfo.frameOrigin,
          frameUrl: childFrameInfo.frameUrl,
          frameDocGen: childFrameInfo.frameDocGen,
        },
      },
      name: "child-frame-api-key",
      operationId: "op_child_frame_1",
    });
    expect(childCapRes.ok, JSON.stringify(childCapRes.error)).toBe(true);
    expect(childCapRes.result).toMatchObject({
      captured: true,
      stored: true,
      entryId: "child_entry_1",
      reconciled: false,
    });
    expect(childSinkWrites).toEqual(["op_child_frame_1"]);
    await childSdkSess.close();

    // 13. Fresh journal reservation MUST NOT attach an old provider/sink receipt by operationId
    //     alone to a brand-new capture intent!
    const freshSinkWrites: string[] = [];
    const freshSinkReconcileCalls: string[] = [];
    const freshSinkSessId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "fresh-reconcile-guard-sink" },
      callerCaptureSink: {
        store: async (input) => {
          freshSinkWrites.push(input.name);
          return { entryId: "fresh_new_entry_1", stored: true, created: true };
        },
        // Pre-populated old entry from a DIFFERENT intent sharing the same operationId!
        reconcile: async (opId) => {
          freshSinkReconcileCalls.push(opId);
          return { entryId: "stale_unrelated_entry_from_other_intent", stored: true };
        },
      },
    });
    const freshCapRes = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: freshSinkSessId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "brand-new-intent-key",
          operationId: "op_old_id_reused_across_intents",
        },
      },
      "req_fresh_no_blind_reconcile",
    );
    expect(freshCapRes.ok, JSON.stringify(freshCapRes.error)).toBe(true);
    expect(freshCapRes.result).toMatchObject({
      stored: true,
      reconciled: false,
      entryId: "fresh_new_entry_1",
    });
    expect(freshSinkReconcileCalls).toEqual([]);
    expect(freshSinkWrites).toEqual(["brand-new-intent-key"]);

    // 14. Provider capture (`1password` & `bitwarden`) MUST bind idempotency key to
    //     destination + canonical intent: an existing provider item tagged with the
    //     caller's raw operationId MUST NOT be returned on a fresh capture reservation!
    const preExistingOpItems: Array<{
      id: string;
      title: string;
      tags: string[];
      vault: { name: string };
    }> = [
      {
        id: "op_stale_other_intent",
        title: "unrelated-old-key",
        tags: ["trusty-squire-op:op_reused_provider_id"],
        vault: { name: "Private" },
      },
    ];
    const opIntentProvider = createOnePasswordVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "whoami") return { exitCode: 0, stdout: "{}", stderr: "" };
        if (opts.args[0] === "item" && opts.args[1] === "list") {
          const tagIdx = opts.args.indexOf("--tags");
          const tag = tagIdx >= 0 ? opts.args[tagIdx + 1] : undefined;
          const matched = tag
            ? preExistingOpItems.filter((it) => it.tags.includes(tag))
            : preExistingOpItems;
          return { exitCode: 0, stdout: JSON.stringify(matched), stderr: "" };
        }
        if (opts.args[0] === "item" && opts.args[1] === "create") {
          const parsed = JSON.parse(opts.stdin ?? "{}") as { title: string; tags?: string[] };
          const rec = {
            id: `op_new_${preExistingOpItems.length + 1}`,
            title: parsed.title,
            tags: parsed.tags ?? [],
            vault: { name: "Private" },
          };
          preExistingOpItems.push(rec);
          return { exitCode: 0, stdout: JSON.stringify(rec), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const opIntentSessId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault: new VaultProviderRouter({ providers: { "1password": opIntentProvider } }),
      captureDestination: { kind: "vault", provider: "1password" },
    });
    const opFreshCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: opIntentSessId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "new-1p-intent-key",
          operationId: "op_reused_provider_id",
        },
      },
      "req_op_fresh_intent_bound",
    );
    expect(opFreshCap.ok, JSON.stringify(opFreshCap.error)).toBe(true);
    expect(opFreshCap.result).toMatchObject({
      stored: true,
      created: true,
      reconciled: false,
      entryId: "op://Private/op_new_2",
    });
    expect(preExistingOpItems).toHaveLength(2);
    expect(preExistingOpItems[1]!.tags[0]).toMatch(/^trusty-squire-op:tsq_/);

    const preExistingBwItems: Array<{
      id: string;
      name: string;
      fields: Array<{ name: string; value: string }>;
    }> = [
      {
        id: "bw_stale_other_intent",
        name: "unrelated-old-bw-key",
        fields: [{ name: "squire_operation_id", value: "op_reused_provider_id" }],
      },
    ];
    const bwIntentProvider = createBitwardenVaultProvider({
      runner: async (_bin, opts) => {
        if (opts.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ status: "unlocked", userEmail: "u@bw.test" }),
            stderr: "",
          };
        }
        if (opts.args[0] === "list" && opts.args[1] === "items") {
          return { exitCode: 0, stdout: JSON.stringify(preExistingBwItems), stderr: "" };
        }
        if (opts.args[0] === "create" && opts.args[1] === "item") {
          const decoded = JSON.parse(Buffer.from(opts.stdin ?? "", "base64").toString("utf8")) as {
            name: string;
            fields?: Array<{ name: string; value: string }>;
          };
          const rec = {
            id: `bw_new_${preExistingBwItems.length + 1}`,
            name: decoded.name,
            fields: decoded.fields ?? [],
          };
          preExistingBwItems.push(rec);
          return { exitCode: 0, stdout: JSON.stringify(rec), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    });
    const bwIntentSessId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault: new VaultProviderRouter({ providers: { bitwarden: bwIntentProvider } }),
      captureDestination: { kind: "vault", provider: "bitwarden" },
    });
    const bwFreshCap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: bwIntentSessId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: page.docGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_key_1",
          name: "new-bw-intent-key",
          operationId: "op_reused_provider_id",
        },
      },
      "req_bw_fresh_intent_bound",
    );
    expect(bwFreshCap.ok, JSON.stringify(bwFreshCap.error)).toBe(true);
    expect(bwFreshCap.result).toMatchObject({
      stored: true,
      created: true,
      reconciled: false,
      entryId: "bw://bw_new_2",
    });
    expect(preExistingBwItems).toHaveLength(2);
    expect(
      preExistingBwItems[1]!.fields.find((f) => f.name === "squire_operation_id")?.value,
    ).toMatch(/^tsq_/);

    // 15. Concurrent `page.observe` race on an unbound reveal fence MUST bind atomically
    //     (exactly one wins; the loser rejects with `restricted_mode_active`), AND a newly
    //     armed reveal click that navigates MUST retire older fences for the departed docGen!
    let liveRaceDocGen = page.docGen;
    const raceDriver: ReplDriverBackend = {
      ...mock.driver,
      listPages: async () => [
        {
          ...mock.pageInfo,
          handle: { ...page, docGen: liveRaceDocGen },
        },
      ],
      currentPage: async () => ({
        ...mock.pageInfo,
        handle: { ...page, docGen: liveRaceDocGen },
      }),
      click: async (target) => {
        if (target.kind === "selector" && target.selector === "#nav-reveal-btn") {
          liveRaceDocGen = asDocumentGeneration(liveRaceDocGen + 1);
        }
      },
      resolveTargetRefInfo: async (_p, ref) => {
        // Async delay to guarantee overlap between concurrent `page.observe` calls!
        await new Promise((r) => setTimeout(r, 25));
        return {
          selector: `#${String(ref)}`,
          preserveRef: true,
          nodeIdentity: `race_node:${String(ref)}`,
        };
      },
    };
    const raceSessId = await broker.openReplSession(principal, {
      driver: raceDriver,
      captureDestination: { kind: "caller_sink", sinkId: "race-fence-sink" },
      callerCaptureSink: {
        store: async (input) => ({
          entryId: `race_entry_${input.operationId}`,
          stored: true,
          created: true,
        }),
      },
    });
    // Arm unbound fence first:
    const armUnbound = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: raceSessId,
        method: "page.observe",
        params: { mode: "ax", preRevealFence: true },
      },
      "req_race_arm_unbound",
    );
    expect(armUnbound.ok).toBe(true);

    // Fire two concurrent `page.observe` calls attempting to bind different operation+target pairs:
    const [raceA, raceB] = await Promise.all([
      broker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: raceSessId,
          method: "page.observe",
          params: {
            mode: "ax",
            preRevealFence: { operationId: "op_race_A", targetRef: "ref_race_A" },
          },
        },
        "req_race_bind_A",
      ),
      broker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId: raceSessId,
          method: "page.observe",
          params: {
            mode: "ax",
            preRevealFence: { operationId: "op_race_B", targetRef: "ref_race_B" },
          },
        },
        "req_race_bind_B",
      ),
    ]);
    expect([raceA.ok, raceB.ok].filter(Boolean)).toHaveLength(1);
    const raceLoser = raceA.ok ? raceB : raceA;
    expect(raceLoser.error?.code).toBe("restricted_mode_active");

    // Now click a button armed with a NEW reveal fence that navigates to `docGen + 1`:
    // the older bound fence on the departed docGen MUST be retired so committing the
    // new document's capture cleanly lifts the restriction!
    const navRevealClick = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: raceSessId,
        method: "page.click",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: liveRaceDocGen,
          target: { kind: "selector", selector: "#nav-reveal-btn" },
          preRevealFence: { operationId: "op_after_nav", targetRef: "ref_after_nav" },
        },
      },
      "req_nav_reveal_click",
    );
    expect(navRevealClick.ok, JSON.stringify(navRevealClick.error)).toBe(true);
    expect(navRevealClick.receipt.docGen).toBe(page.docGen + 1);

    const capAfterNav = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: raceSessId,
        method: "vault.captureFromPage",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: liveRaceDocGen,
          expectedOrigin: "https://service.example",
          elementRef: "ref_after_nav",
          name: "after-nav-key",
          operationId: "op_after_nav",
        },
      },
      "req_cap_after_nav",
    );
    expect(capAfterNav.ok, JSON.stringify(capAfterNav.error)).toBe(true);

    // Screenshot MUST succeed now (older departed-docGen fence did NOT linger)!
    const shotAfterNavCommit = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: raceSessId,
        method: "page.screenshot",
        params: {
          contextId: page.contextId,
          pageId: page.pageId,
          docGen: liveRaceDocGen,
        },
      },
      "req_shot_after_nav_commit",
    );
    expect(shotAfterNavCommit.ok, JSON.stringify(shotAfterNavCommit.error)).toBe(true);
  });

  it("returns page scope metadata on page.observe and hides the full URL and title when restricted", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeMinimalMockDriver("https://service.example");
    Object.assign(mock.pageInfo, {
      url: "https://service.example/keys?token=SECRET_QUERY#frag=SECRET_HASH",
      title: "Key SECRET_TITLE",
    });
    const page = mock.pageInfo.handle;
    const principal = { clientId: "client_observe_meta", agentId: "grunt-observe" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver });
    const observe = (params: Record<string, unknown>, id: string) =>
      broker.rpc(principal, { rpcVersion: 1, sessionId, method: "page.observe", params }, id);

    const normal = await observe({ mode: "ax" }, "req_observe_meta");
    expect(normal.ok, JSON.stringify(normal.error)).toBe(true);
    expect(normal.result).toMatchObject({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      origin: "https://service.example",
      url: "https://service.example/keys?token=SECRET_QUERY#frag=SECRET_HASH",
      title: "Key SECRET_TITLE",
    });

    const restricted = await observe({ mode: "ax", restricted: true }, "req_observe_meta_r");
    expect(restricted.ok, JSON.stringify(restricted.error)).toBe(true);
    const rResult = restricted.result as Record<string, unknown>;
    expect(rResult).toMatchObject({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      origin: "https://service.example",
      url: "https://service.example",
    });
    expect("title" in rResult).toBe(false);
    for (const secret of ["SECRET_QUERY", "SECRET_HASH", "SECRET_TITLE"]) {
      expect(JSON.stringify(rResult)).not.toContain(secret);
    }

    // The observe metadata feeds vault.captureFromPage directly (no page.handle() call).
    const sink: CallerCaptureSink = {
      store: async () => ({ entryId: "meta_entry", stored: true, created: true }),
    };
    const capSessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "meta-sink" },
      callerCaptureSink: sink,
    });
    const obs = await broker.rpc(
      principal,
      { rpcVersion: 1, sessionId: capSessionId, method: "page.observe", params: { mode: "ax" } },
      "req_observe_meta_cap_obs",
    );
    const o = obs.result as {
      contextId: string;
      pageId: string;
      docGen: number;
      origin: string;
      elements: Array<{ ref?: string }>;
    };
    const cap = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId: capSessionId,
        method: "vault.captureFromPage",
        params: {
          contextId: o.contextId,
          pageId: o.pageId,
          docGen: o.docGen,
          expectedOrigin: o.origin,
          target: { kind: "ref", ref: o.elements[0]!.ref },
          name: "meta-key",
          operationId: "op_meta_1",
        },
      },
      "req_observe_meta_cap",
    );
    expect(cap.ok, JSON.stringify(cap.error)).toBe(true);
  });

  it("withholds the full URL and title when a reveal fence is armed while the observe metadata refresh is pending", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeMinimalMockDriver("https://service.example");
    Object.assign(mock.pageInfo, {
      url: "https://service.example/keys?token=SECRET_QUERY#SECRET_HASH",
      title: "Key SECRET_TITLE",
    });
    let refreshStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const released = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let pauseRefresh = true;
    const driver: ReplDriverBackend = {
      ...mock.driver,
      refreshPageInfo: async () => {
        if (pauseRefresh) {
          pauseRefresh = false;
          refreshStarted();
          await released;
        }
        return mock.pageInfo;
      },
    };
    const principal = { clientId: "client_fence_race", agentId: "grunt-fence-race" };
    const sessionId = await broker.openReplSession(principal, {
      driver,
      captureDestination: { kind: "caller_sink", sinkId: "fence-race-sink" },
      callerCaptureSink: {
        store: async () => ({ entryId: "unused", stored: true, created: true }),
      },
    });
    const observe = (params: Record<string, unknown>, id: string) =>
      broker.rpc(principal, { rpcVersion: 1, sessionId, method: "page.observe", params }, id);

    const plain = observe({ mode: "ax" }, "req_fence_race_plain");
    await started;
    const arm = await observe(
      { mode: "ax", preRevealFence: { operationId: "op_fence_race", targetRef: "ref_key_1" } },
      "req_fence_race_arm",
    );
    expect(arm.ok, JSON.stringify(arm.error)).toBe(true);
    releaseRefresh();
    const res = await plain;
    const serialized = JSON.stringify(res);
    for (const secret of ["SECRET_QUERY", "SECRET_HASH", "SECRET_TITLE"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    const r = res.result as Record<string, unknown>;
    expect(r.url).toBe("https://service.example");
    expect(r.pageId).toBe(mock.pageInfo.handle.pageId);
    expect("title" in r).toBe(false);
  });

  it("captures labeled keys with authShape, keys the name lock and replay fingerprint on them, and validates both", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeMinimalMockDriver("https://ipinfo.io");
    const page = mock.pageInfo.handle;
    const storeCalls: Array<Record<string, unknown>> = [];
    const fakeApi = {
      listCredentials: async () => ({ credentials: [] }),
      storeCredential: async (input: Record<string, unknown>) => {
        storeCalls.push(input);
        return {
          reference: `vault://acct_label/capture/${storeCalls.length}`,
          updated: false,
          label: input.label ?? "default",
        };
      },
    } as unknown as ApiClient;
    const squire = createSquireVaultProvider(() => fakeApi, { getAccountId: () => "acct_label" });
    const principal = { clientId: "client_label", agentId: "grunt-label" };
    const sessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      vault: new VaultProviderRouter({ providers: { squire } }),
      captureDestination: { kind: "vault", provider: "squire" },
    });
    const capture = (params: Record<string, unknown>, id: string) =>
      broker.rpc(
        principal,
        {
          rpcVersion: 1,
          sessionId,
          method: "vault.captureFromPage",
          params: {
            contextId: page.contextId,
            pageId: page.pageId,
            docGen: page.docGen,
            expectedOrigin: "https://ipinfo.io",
            elementRef: "ref_key_1",
            name: "ipinfo",
            ...params,
          },
        },
        id,
      );

    const prod = await capture(
      { label: "prod", authShape: "query:token", operationId: "op_prod" },
      "req_label_prod",
    );
    expect(prod.ok, JSON.stringify(prod.error)).toBe(true);
    expect(prod.result).toMatchObject({ stored: true, created: true, label: "prod" });
    expect(storeCalls[0]).toMatchObject({ service: "ipinfo", label: "prod", auth_shape: "query:token" });

    // A second label under the same name is a different credential, not a collision.
    const dev = await capture({ label: "dev", operationId: "op_dev" }, "req_label_dev");
    expect(dev.ok, JSON.stringify(dev.error)).toBe(true);
    expect(dev.result).toMatchObject({ stored: true, label: "dev" });
    expect(storeCalls[1]).toMatchObject({ label: "dev" });
    expect(storeCalls[1]).not.toHaveProperty("auth_shape");

    // The same label again collides.
    const prodAgain = await capture({ label: "prod", operationId: "op_prod_2" }, "req_label_prod2");
    expect(prodAgain.error?.code).toBe("credential_already_exists");

    // Omitted label and "default" are the same credential slot.
    const unlabeled = await capture({ operationId: "op_unlabeled" }, "req_label_none");
    expect(unlabeled.ok, JSON.stringify(unlabeled.error)).toBe(true);
    expect(unlabeled.result).not.toHaveProperty("label");
    const explicitDefault = await capture(
      { label: "default", operationId: "op_default" },
      "req_label_default",
    );
    expect(explicitDefault.error?.code).toBe("credential_already_exists");

    // Replaying an operationId with a drifted label or authShape is refused.
    const labelDrift = await capture({ label: "staging", operationId: "op_dev" }, "req_label_drift");
    expect(labelDrift.error?.code).toBe("operation_parameter_mismatch");
    const shapeDrift = await capture(
      { label: "prod", authShape: "bearer", operationId: "op_prod" },
      "req_shape_drift",
    );
    expect(shapeDrift.error?.code).toBe("operation_parameter_mismatch");
    const sameReplay = await capture(
      { label: "prod", authShape: "query:token", operationId: "op_prod" },
      "req_same_replay",
    );
    expect(sameReplay.ok, JSON.stringify(sameReplay.error)).toBe(true);
    expect(sameReplay.result).toMatchObject({ reconciled: true, label: "prod" });

    // Validation matches store_credential, and logins never take an authShape.
    for (const [params, id] of [
      [{ label: "x".repeat(61), operationId: "op_bad_label" }, "req_bad_label"],
      [{ label: "   ", operationId: "op_blank_label" }, "req_blank_label"],
      [{ authShape: "basic", operationId: "op_bad_shape" }, "req_bad_shape"],
      [{ authShape: `header:${"x".repeat(120)}`, operationId: "op_long_shape" }, "req_long_shape"],
      [{ kind: "login", authShape: "bearer", operationId: "op_login_shape" }, "req_login_shape"],
    ] as const) {
      const bad = await capture(params, id);
      expect(bad.error?.code, id).toBe("invalid_arguments");
    }
    const badDirect = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.capture",
        params: {
          name: "ipinfo-login",
          origin: "https://ipinfo.io",
          kind: "login",
          fields: { username: "u", password: "p" },
          authShape: "bearer",
        },
      },
      "req_direct_login_shape",
    );
    expect(badDirect.error?.code).toBe("invalid_arguments");
    expect(storeCalls).toHaveLength(3);

    // vault.capture forwards label and authShape too.
    const direct = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "vault.capture",
        params: {
          name: "ipinfo-direct",
          origin: "https://ipinfo.io",
          kind: "api_key",
          fields: { api_key: "k" },
          label: "ci",
          authShape: "header:Authorization",
        },
      },
      "req_direct_label",
    );
    expect(direct.ok, JSON.stringify(direct.error)).toBe(true);
    expect(direct.result).toMatchObject({ label: "ci" });
    expect(storeCalls[3]).toMatchObject({
      service: "ipinfo-direct",
      label: "ci",
      auth_shape: "header:Authorization",
    });
  });

  it("forwards label and authShape from the client SDK to the local caller sink", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeMinimalMockDriver("https://ipinfo.io");
    const page = mock.pageInfo.handle;
    const principal = { clientId: "client_sdk_label", agentId: "grunt-sdk-label" };
    const sessionId = await broker.openReplSession(principal, {
      driver: mock.driver,
      captureDestination: { kind: "caller_sink", sinkId: "label-sink" },
    });
    const transport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async () => ({ sessionId, observation: { driver: "squirewright" } }),
      rpc: async (req, id) =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, id ?? "req_sdk_label_default"),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => sessionId,
    };
    const sinkRecords: Array<Parameters<CallerCaptureSink["store"]>[0]> = [];
    const sdkSess = await openSession({
      url: "https://ipinfo.io/account/token",
      transport,
      captureDestination: {
        kind: "caller_sink",
        sinkId: "label-sink",
        sink: {
          store: async (record) => {
            sinkRecords.push(record);
            return { entryId: `label_entry_${sinkRecords.length}`, stored: true, created: true };
          },
        },
      },
    });
    const obs = await sdkSess.observe({ mode: "ax" });
    expect(obs.ok, JSON.stringify(obs.error)).toBe(true);
    const meta = obs.result!;
    expect(meta).toMatchObject({ pageId: page.pageId, origin: "https://ipinfo.io" });
    const res = await sdkSess.vaultCaptureFromPage({
      contextId: meta.contextId,
      pageId: meta.pageId,
      docGen: meta.docGen,
      expectedOrigin: meta.origin,
      elementRef: "ref_key_1",
      name: "ipinfo",
      label: "prod",
      authShape: "query:token",
      operationId: "op_sdk_label",
    });
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    expect(res.result).toMatchObject({ stored: true, label: "prod" });
    expect(sinkRecords).toHaveLength(1);
    expect(sinkRecords[0]).toMatchObject({ name: "ipinfo", label: "prod", authShape: "query:token" });
    await sdkSess.close();
  });

  it("maps target_occluded click failures to refusal code target_occluded instead of broker_execution_failed", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());
    const mock = makeMinimalMockDriver("https://www.orcarouter.ai");
    mock.driver.click = async () => {
      throw new Error("target_occluded: hit-test at (1186, 150) intercepted by backendNodeId 1198");
    };
    const principal = { clientId: "client_occluded_click", agentId: "grunt-occluded" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver });
    const res = await broker.rpc(
      principal,
      {
        rpcVersion: 1,
        sessionId,
        method: "page.click",
        params: { target: { kind: "selector", selector: "#create-key" } },
      },
      "req_occluded_click",
    );
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("target_occluded");
    expect(res.receipt.status).toBe("refused");
    expect(res.receipt.code).toBe("target_occluded");
  });

  it("enrolls TOTP via SDK vaultEnrollTotp, scrubs raw secret on errors/receipts, and immediately fills via vaultOtp with zero Vouchflow", async () => {
    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());

    const mock = makeMinimalMockDriver("https://github.com");
    const rawSeed = "JBSWY3DPEHPK3PXP";
    let storedSeed: string | null = null;
    let filledValues: string[] = [];
    mock.driver.fillOtpGroup = async (_handle, _targets, values) => {
      filledValues = [...values];
    };

    const vault: ReplVaultProvider = {
      list: async () => [],
      cards: async () => [],
      resolveLoginSecret: async () => null,
      enrollTotp: async (params) => {
        if (storedSeed !== null) {
          // Deliberately include secret in thrown error to verify broker scrubs it!
          throw new BrokerRefusal(
            "totp_already_configured",
            `Already configured; refusing replacement ${params.secret}`,
          );
        }
        storedSeed = params.secret;
        return {
          enrolled: true,
          reference: "vault://acct_1/github.com/default",
          hasTotp: true,
          provider: "squire",
        };
      },
      resolveOtpSecret: async () =>
        storedSeed !== null
          ? { status: "available", code: "482910" }
          : { status: "unavailable", reason: "No TOTP configured" },
      resolveCardSecret: async () => null,
      requestApproval: async () => {
        throw new Error("Vouchflow approval MUST NOT be invoked for vault.enrollTotp or vault.otp");
      },
    };

    const principal = { clientId: "client_enroll_totp", agentId: "sdk-enroll-totp" };
    const sessionId = await broker.openReplSession(principal, { driver: mock.driver, vault });
    const transport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async () => ({ sessionId, observation: { driver: "squirewright" } }),
      rpc: async (req, id) =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, id ?? "req_enroll_totp_default"),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => sessionId,
    };
    const sdkSess = await openSession({
      url: "https://github.com/settings/two_factor_authentication/setup",
      transport,
    });
    cleanups.push(() => sdkSess.close());

    const page = mock.pageInfo.handle;

    // 1. Enroll TOTP hands-free
    const enrolled = await sdkSess.vaultEnrollTotp({
      service: "github.com",
      secret: `otpauth://totp/GitHub:bot@example.com?secret=${rawSeed}&issuer=GitHub`,
      origin: "https://github.com/settings/two_factor_authentication/setup",
    });
    expect(enrolled.ok, JSON.stringify(enrolled.error)).toBe(true);
    expect(enrolled.result).toEqual({
      enrolled: true,
      reference: "vault://acct_1/github.com/default",
      hasTotp: true,
      provider: "squire",
    });
    expect(JSON.stringify(enrolled)).not.toContain(rawSeed);

    // 2. Immediately call vaultOtp to fill the verification code (zero Vouchflow)
    const otp = await sdkSess.vaultOtp({
      contextId: page.contextId,
      pageId: page.pageId,
      docGen: page.docGen,
      sourceId: enrolled.result!.reference,
      topOrigin: "https://github.com",
      target: { kind: "selector", selector: "#totp-code" },
    });
    expect(otp.ok, JSON.stringify(otp.error)).toBe(true);
    expect(otp.result).toMatchObject({ injected: true, length: 6 });
    expect(filledValues).toEqual(["482910"]);
    expect(JSON.stringify(otp)).not.toContain("482910");

    // 3. Name-only selector ({ name, secret } without reference/service/sourceId/origin)
    // passes broker validation and scrubs the raw secret from error/receipt on 409 refusal
    const secondSeed = "GEZDGNBVGY3TQOJQ";
    const dup = await sdkSess.vaultEnrollTotp({
      name: "default",
      secret: secondSeed,
    });
    expect(dup.ok).toBe(false);
    expect(dup.error?.code).toBe("totp_already_configured");
    expect(JSON.stringify(dup)).not.toContain(secondSeed);
  });

  it("enrolls TOTP and verifies server-derived code end-to-end across real SDK, broker, Squire provider, in-memory API, and local verification page", async () => {
    const mcpPkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const apiDir = resolve(mcpPkgRoot, "../api");
    const apiTsxBin = join(apiDir, "node_modules", ".bin", "tsx");
    const hasRealApi =
      existsSync(join(apiDir, "node_modules", "fastify")) &&
      existsSync(apiTsxBin) &&
      existsSync(resolve(mcpPkgRoot, "../../packages/vault/dist/index.js"));
    if (!hasRealApi) {
      // MCP-only release jobs do not install apps/api dependencies; monorepo CI runs this path.
      return;
    }

    const dir = mkdtempSync(join(tmpdir(), "ts-m6a-real-totp-e2e-"));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    // Helper: independent RFC 6238 verifier for the local 2FA verification page
    const verifyRfc6238 = (base32Seed: string, code: string): boolean => {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
      const clean = base32Seed.toUpperCase().replace(/[^A-Z2-7]/g, "");
      let bits = 0;
      let value = 0;
      const bytes: number[] = [];
      for (const ch of clean) {
        value = (value << 5) | alphabet.indexOf(ch);
        bits += 5;
        if (bits >= 8) {
          bits -= 8;
          bytes.push((value >>> bits) & 0xff);
        }
      }
      const key = Buffer.from(bytes);
      const step = Math.floor(Date.now() / 30_000);
      for (const delta of [-1, 0, 1]) {
        const counter = Buffer.alloc(8);
        counter.writeBigUInt64BE(BigInt(step + delta));
        const hmac = createHmac("sha1", key).update(counter).digest();
        const offset = hmac[hmac.length - 1]! & 0x0f;
        const bin =
          ((hmac[offset]! & 0x7f) << 24) |
          ((hmac[offset + 1]! & 0xff) << 16) |
          ((hmac[offset + 2]! & 0xff) << 8) |
          (hmac[offset + 3]! & 0xff);
        if (String(bin % 1_000_000).padStart(6, "0") === code) return true;
      }
      return false;
    };

    const fixtureSeed = "JBSWY3DPEHPK3PXP";
    const otpauthUri = `otpauth://totp/VerifyApp:bot@verify.example.test?secret=${fixtureSeed}&issuer=VerifyApp`;
    let verifiedCount = 0;
    let lastSubmittedCode = "";

    // 1. Real local HTTP verification page server
    const verifyServer = createServer((req, res) => {
      if (req.url === "/verify" && req.method === "POST") {
        let raw = "";
        req.on("data", (c: Buffer) => {
          raw += c.toString("utf8");
        });
        req.on("end", () => {
          const body = JSON.parse(raw) as { code?: string };
          const code = typeof body.code === "string" ? body.code.trim() : "";
          lastSubmittedCode = code;
          if (verifyRfc6238(fixtureSeed, code)) {
            verifiedCount += 1;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ verified: true, two_factor_enabled: true }));
          } else {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ verified: false, error: "invalid_code" }));
          }
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><form><input id="totp-code" /><button id="verify-btn" type="submit">Enable 2FA</button></form>`,
      );
    });
    await new Promise<void>((resolveListen) => verifyServer.listen(0, "127.0.0.1", () => resolveListen()));
    cleanups.push(() => new Promise<void>((resolveClose) => verifyServer.close(() => resolveClose())));
    const verifyPort = (verifyServer.address() as AddressInfo).port;

    // 2. Real in-memory Fastify API server with real KMS vault & routes
    const bootScriptPath = join(dir, "boot-real-totp-api.mts");
    const bootScript = `
      import { pathToFileURL } from "node:url";
      import { join } from "node:path";
      const apiSrc = ${JSON.stringify(join(apiDir, "src"))};
      const { buildServer } = await import(pathToFileURL(join(apiSrc, "server.ts")).href);
      const { buildInMemoryDeps } = await import(pathToFileURL(join(apiSrc, "services/deps.ts")).href);
      const { issueAgentSession } = await import(pathToFileURL(join(apiSrc, "auth/agent.ts")).href);

      const deps = buildInMemoryDeps({ sessionSecret: "totp-e2e-session-secret-32-bytes!!" });
      let approvalCreateCount = 0;
      const origCreate = deps.totpReleaseApprovalStore.create.bind(deps.totpReleaseApprovalStore);
      deps.totpReleaseApprovalStore.create = async (...args) => {
        approvalCreateCount += 1;
        return origCreate(...args);
      };

      const server = await buildServer({ deps });
      server.get("/__test/approval-count", async () => ({ approvalCreateCount }));

      const account = await deps.accountStore.createAccount("totp-e2e@example.test", "Totp E2E");
      const { raw_token, record: aRec } = issueAgentSession({
        account_id: account.id,
        agent_identity: "sdk-e2e",
        agent_version: "1",
        now: new Date(),
      });
      await deps.agentSessionStore.insert(aRec);

      const created = await server.inject({
        method: "POST",
        url: "/v1/vault/credentials",
        headers: { authorization: "Bearer " + raw_token, "content-type": "application/json" },
        payload: {
          service: "verify.example.test",
          label: "work-login",
          type: "username_password",
          auth_strategy: "username_password",
          login_hosts: ["verify.example.test"],
          fields: { login: "bot@verify.example.test", password: "e2e-login-password" },
        },
      });
      if (created.statusCode !== 201) {
        throw new Error("create_failed: " + created.statusCode + " " + created.body);
      }
      const loginRef = JSON.parse(created.body).reference as string;
      const apiBaseUrl = await server.listen({ host: "127.0.0.1", port: 0 });
      process.stdout.write(JSON.stringify({ apiBaseUrl, accountId: account.id, agentToken: raw_token, loginRef }) + "\\n");
      process.on("SIGTERM", async () => { await server.close(); process.exit(0); });
    `;
    writeFileSync(bootScriptPath, bootScript, "utf8");
    const child = spawn(apiTsxBin, [bootScriptPath], {
      cwd: apiDir,
      env: { ...process.env, LOCAL_KMS_KEY: "0123456789abcdef".repeat(4) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(async () => {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        await new Promise((resolveExit) => child.once("exit", resolveExit));
      }
    });

    const ready = await new Promise<{
      apiBaseUrl: string;
      accountId: string;
      agentToken: string;
      loginRef: string;
    }>((resolveReady, rejectReady) => {
      let out = "";
      let err = "";
      const timer = setTimeout(
        () => rejectReady(new Error(`Real API startup timed out: ${err}`)),
        20_000,
      );
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          try {
            resolveReady(JSON.parse(out.slice(0, nl)));
          } catch (parseErr) {
            rejectReady(parseErr);
          }
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        err += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        rejectReady(new Error(`Real API exited early (${code}): ${err}`));
      });
    });

    // 3. Real ApiClient + real Squire VaultProvider + real VaultProviderRouter + real OperatorBroker
    const apiClient = new ApiClient({
      apiBaseUrl: ready.apiBaseUrl,
      registryBaseUrl: "https://registry.trustysquire.test",
      agentSessionToken: ready.agentToken,
    });
    const ceremonyGate = new CeremonyGate();
    const squireProvider = createSquireVaultProvider(() => apiClient, { ceremonyGate });
    const vaultRouter = new VaultProviderRouter({
      providers: { squire: squireProvider },
      defaultProvider: "squire",
      ceremonyGate,
    });

    const broker = new OperatorBroker({ registryBaseUrl: "https://registry.trustysquire.test" });
    cleanups.push(() => broker.shutdown());

    // Local verification page driver wired to the local HTTP verification server
    const pageMock = makeMinimalMockDriver("https://verify.example.test");
    const formValues = new Map<string, string>();
    let verificationResponse: { verified: boolean; two_factor_enabled?: boolean } | null = null;
    pageMock.driver.fillOtpGroup = async (_handle, targets, values) => {
      for (let i = 0; i < targets.length; i += 1) {
        const t = targets[i]!;
        const key = t.kind === "selector" ? t.selector : t.kind;
        formValues.set(key, values[i] ?? "");
      }
    };
    pageMock.driver.click = async (target) => {
      if (target.kind === "selector" && target.selector === "#verify-btn") {
        const res = await fetch(`http://127.0.0.1:${verifyPort}/verify`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: formValues.get("#totp-code") ?? "" }),
        });
        verificationResponse = (await res.json()) as {
          verified: boolean;
          two_factor_enabled?: boolean;
        };
      }
    };

    const principal = { clientId: "client_real_totp_e2e", agentId: "sdk-real-totp-e2e" };
    const sessionId = await broker.openReplSession(principal, {
      driver: pageMock.driver,
      vault: vaultRouter,
    });
    const transport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      openReplSession: async () => ({ sessionId, observation: { driver: "squirewright" } }),
      rpc: async (req, id) =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, id ?? "req_real_totp_e2e"),
      abortRpc: async () => undefined,
      createRpcClient: async () => ({ call: async () => ({}), abort: async () => undefined }),
      closeReplSession: async () => ({}),
      hasSession: () => true,
      defaultSessionId: () => sessionId,
    };

    const sdkSess = await openSession({
      url: "https://verify.example.test/2fa/setup",
      transport,
    });
    cleanups.push(() => sdkSess.close());

    // 4. Observe page -> enroll fixture seed via real name-only selector -> immediately fill & submit verification code
    const obs = await sdkSess.observe({ mode: "ax" });
    expect(obs.ok, JSON.stringify(obs.error)).toBe(true);
    const meta = obs.result!;

    const enrolled = await sdkSess.vaultEnrollTotp({
      name: "work-login",
      secret: otpauthUri,
      origin: meta.origin,
    });
    expect(enrolled.ok, JSON.stringify(enrolled.error)).toBe(true);
    expect(enrolled.result).toEqual({
      enrolled: true,
      reference: ready.loginRef,
      hasTotp: true,
      provider: "squire",
    });
    expect(JSON.stringify(enrolled)).not.toContain(fixtureSeed);

    const otpRes = await sdkSess.vaultOtp({
      contextId: meta.contextId,
      pageId: meta.pageId,
      docGen: meta.docGen,
      sourceId: enrolled.result!.reference,
      topOrigin: meta.origin,
      target: { kind: "selector", selector: "#totp-code" },
      submitTarget: { kind: "selector", selector: "#verify-btn" },
    });
    expect(otpRes.ok, JSON.stringify(otpRes.error)).toBe(true);
    expect(otpRes.result).toMatchObject({ injected: true, length: 6, submitted: true });

    // Local verification page verified the live server-derived RFC 6238 code!
    expect(verificationResponse).toEqual({ verified: true, two_factor_enabled: true });
    expect(verifiedCount).toBe(1);
    expect(lastSubmittedCode).toMatch(/^\d{6}$/);

    // Neither the raw seed nor the live 6-digit code ever leaked into SDK results or receipts
    expect(JSON.stringify(otpRes)).not.toContain(fixtureSeed);
    expect(JSON.stringify(otpRes)).not.toContain(lastSubmittedCode);

    // Real API recorded zero Vouchflow approval requests and audited totp_mode: "auto"
    const approvalCountRes = await fetch(`${ready.apiBaseUrl}/__test/approval-count`);
    expect(await approvalCountRes.json()).toEqual({ approvalCreateCount: 0 });

    const auditRes = await fetch(`${ready.apiBaseUrl}/v1/vault/audit`, {
      headers: { authorization: `Bearer ${ready.agentToken}` },
    });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      events: Array<Record<string, unknown>>;
    };
    const releaseEvent = auditBody.events.find((e) => e.type === "vault.totp_released");
    expect(releaseEvent).toMatchObject({
      reference: ready.loginRef,
      totp_mode: "auto",
      outcome: "success",
      target_host: "verify.example.test",
    });
    expect(releaseEvent?.approval_id).toBeUndefined();
    expect(JSON.stringify(auditBody)).not.toContain(fixtureSeed);
    expect(JSON.stringify(auditBody)).not.toContain(lastSubmittedCode);

    // Name-only duplicate enroll (without origin) passes broker validation and refuses 409 on real API
    const secondSeed = "GEZDGNBVGY3TQOJQ";
    const dupEnroll = await sdkSess.vaultEnrollTotp({
      name: "work-login",
      secret: secondSeed,
    });
    expect(dupEnroll.ok).toBe(false);
    expect(dupEnroll.error?.code).toBe("totp_already_configured");
    expect(JSON.stringify(dupEnroll)).not.toContain(secondSeed);
  }, 30_000);
});
