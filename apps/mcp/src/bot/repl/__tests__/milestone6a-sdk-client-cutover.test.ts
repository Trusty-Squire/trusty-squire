// Milestone 6a: Hardened Option C `rpcV1` primitives, `@trusty-squire/mcp/client`
// public SDK subpath, Squirewright default REPL driver, and full adversarial
// signup cutover fixture.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BrokerRefusal,
  CLIENT_SDK_VERSION,
  openSession,
  type CallerCaptureSink,
  type OperatorRpcTransport,
} from "../../../client.js";
import { InProcessOperatorPrincipal } from "../../broker/mcp-principal.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BROKER_CAPABILITIES, type BrokerCapabilities } from "../../broker/protocol.js";
import { listenBroker } from "../../broker/transport.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  resolveDriverBackendKind,
  resolveSquirewrightChromeBinary,
  type OpaquePageInfo,
  type ReplDriverBackend,
} from "../../driver/index.js";
import { scrubPlannerVisibleUrl, type ReplVaultProvider } from "../broker-bridge.js";
import type { SessionGuard } from "../../../session-guard.js";

const CHROME_BINARY = resolveSquirewrightChromeBinary();

interface LocalServer {
  server: Server;
  port: number;
  origin: string;
  close(): Promise<void>;
}

async function startServer(handler: RequestListener): Promise<LocalServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    server,
    port: addr.port,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function makeFakeGuard(accountId = "acct_cutover_1"): SessionGuard {
  return {
    bind: async () => ({
      account_id: accountId,
      agent_session_token: "tok_test_session",
      api_base_url: "https://api.trustysquire.test",
      registry_base_url: "https://registry.trustysquire.test",
      agent_identity: "grunt-test",
      paired_at: new Date().toISOString(),
      saved_at: new Date().toISOString(),
    }),
  } as unknown as SessionGuard;
}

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

describe.runIf(CHROME_BINARY !== null)(
  "Milestone 6a: Real-Chrome Squirewright default, AX truncation, mid-flow CAPTCHA & Adversarial Signup Cutover Fixture",
  { timeout: 60_000 },
  () => {
    const cleanups: Array<() => Promise<void>> = [];

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()!().catch(() => undefined);
      }
    });

    it("enriches mode:'ax' with headings, notices, input metadata, bounded <select> options, and emits truncated:true on large DOMs", async () => {
      const server = await startServer((req, res) => {
        if (req.url === "/rich") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          const options = Array.from(
            { length: 12 },
            (_, i) => `<option value="opt_${i}" ${i === 1 ? "selected" : ""}>Plan Option ${i}</option>`,
          ).join("");
          res.end(`<!doctype html><html><body>
            <h1>Create Workspace</h1>
            <h2>Billing Details</h2>
            <div role="alert" aria-live="assertive">Email address is required</div>
            <label for="email">Work Email</label>
            <input id="email" type="email" placeholder="you@company.com" required aria-invalid="true" />
            <select id="plan" aria-label="Plan">${options}</select>
            <button id="disabled-btn" disabled>Locked Action</button>
          </body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        const longLabel = "A".repeat(400);
        const manyButtons = Array.from(
          { length: 120 },
          (_, i) => `<button id="btn-${i}">Action Item ${i} ${"X".repeat(60)}</button>`,
        ).join("");
        res.end(`<!doctype html><html><body>
          <h1>Large DOM ${longLabel}</h1>
          ${manyButtons}
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
      });
      cleanups.push(() => broker.shutdown());

      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_ax", agentId: "grunt-ax" },
        broker,
        makeFakeGuard(),
      );
      cleanups.push(() => transport.disconnect());

      const session = await openSession({
        url: `${server.origin}/rich`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      expect(session.initialObservation.driver).toBe("squirewright");

      const richObs = await session.observe({ mode: "ax" });
      expect(richObs.ok).toBe(true);
      const rich = richObs.result!;
      expect(rich.headings?.some((h) => h.level === 1 && h.text.includes("Create Workspace"))).toBe(
        true,
      );
      expect(rich.headings?.some((h) => h.level === 2 && h.text.includes("Billing Details"))).toBe(
        true,
      );
      expect(rich.notices?.some((n) => n.text.includes("Email address is required"))).toBe(true);

      const emailEl = rich.elements.find((e) => e.id === "email");
      expect(emailEl).toBeDefined();
      expect(emailEl?.inputType).toBe("email");
      expect(emailEl?.placeholder).toBe("you@company.com");
      expect(emailEl?.required).toBe(true);
      expect(emailEl?.invalid).toBe(true);
      expect(emailEl?.ref).toBeTruthy();

      const selectEl = rich.elements.find((e) => e.id === "plan");
      expect(selectEl?.inputType).toBe("select");
      expect(selectEl?.selectOptions).toHaveLength(8);
      expect(selectEl?.selectedOptionText).toBe("Plan Option 1");
      expect(rich.truncated).toBe(true);

      const disabledEl = rich.elements.find((e) => e.id === "disabled-btn");
      expect(disabledEl?.disabled).toBe(true);

      // Large DOM under tight byte caps MUST emit truncated: true & receipt.outputTruncated: true.
      const nav = await session.navigate(`${server.origin}/large`);
      expect(nav.ok).toBe(true);
      const largeObs = await session.observe({
        mode: "ax",
        maxFieldBytes: 64,
        maxTotalBytes: 2048,
      });
      expect(largeObs.ok).toBe(true);
      expect(largeObs.result?.truncated).toBe(true);
      expect(largeObs.receipt.outputTruncated).toBe(true);
      expect(largeObs.result!.elements.length).toBeLessThan(120);
    });

    it("escalates mid-flow CAPTCHA challenge wall after click to needs_owner_action + session-bound page.share() + handback + fresh observe", async () => {
      const server = await startServer((req, res) => {
        if (req.url === "/captcha-wall") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><div>Select all traffic lights</div></body></html>`);
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1>Sign Up</h1>
          <button id="signup-btn">Sign Up</button>
          <div id="mount"></div>
          <script>
            document.getElementById("signup-btn").addEventListener("click", () => {
              const f = document.createElement("iframe");
              f.id = "challenge-frame";
              f.src = "/captcha-wall";
              f.style.width = "320px";
              f.style.height = "240px";
              document.getElementById("mount").appendChild(f);
            });
            window.__resolveChallenge = () => {
              document.getElementById("challenge-frame")?.remove();
              const done = document.createElement("button");
              done.id = "post-captcha-continue";
              done.textContent = "Continue to Dashboard";
              document.getElementById("mount").appendChild(done);
            };
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
        squirewrightCaptchaOptions: {
          classifyFrameUrl: (url) => ({
            isCaptcha: url.includes("/captcha-wall"),
            checkboxKind: null,
          }),
        },
        shareTunnelFactory: async () => ({
          url: "https://share.trustysquire.test/live/cap-1",
          close: async () => undefined,
        }),
      });
      cleanups.push(() => broker.shutdown());

      const transport = new InProcessOperatorPrincipal(
        { clientId: "client_captcha", agentId: "grunt-captcha" },
        broker,
        makeFakeGuard(),
      );
      cleanups.push(() => transport.disconnect());

      const session = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        transport,
      });
      cleanups.push(() => session.close());

      const obsBefore = await session.observe({ mode: "ax" });
      const signupRef = obsBefore.result!.elements.find((e) => e.id === "signup-btn")!.ref!;

      const clicked = await session.click({ kind: "ref", ref: signupRef });
      expect(clicked.ok).toBe(true);
      expect(clicked.receipt.status).toBe("needs_owner_action");
      expect(clicked.result).toMatchObject({
        status: "needs_owner_action",
        reason: "captcha_challenge_wall",
      });

      // Session-bound page.share() -> owner resolves -> explicit stopShare() handback -> fresh observe!
      const shared = await session.share({ reason: "Solve mid-flow signup CAPTCHA" });
      expect(shared.ok).toBe(true);
      expect(shared.receipt.status).toBe("needs_owner_action");
      expect(String(shared.result?.shareUrl)).toMatch(/^https:\/\/share\.trustysquire\.test\/s\//);

      // Simulate owner solving the CAPTCHA wall in the browser.
      await session.rpc("page.evaluate", { expression: "window.__resolveChallenge()" });

      const stopped = await session.stopShare();
      expect(stopped.ok).toBe(true);
      expect(stopped.result?.stopped).toBe(true);

      const obsAfter = await session.observe({ mode: "ax" });
      expect(obsAfter.ok).toBe(true);
      expect(obsAfter.result!.elements.some((e) => e.id === "post-captcha-continue")).toBe(true);

      // Verify NO public `page.solveCaptcha` RPC exists.
      await expect(
        session.rpc("page.solveCaptcha" as unknown as "page.observe", {}),
      ).rejects.toThrow();
    });

    it("passes the full adversarial signup cutover fixture end-to-end over real Unix socket + @trusty-squire/mcp/client", async () => {
      const SYNTHETIC_API_KEY = "sk_synth_cutover_9876543210abcdef";
      const SYNTHETIC_OTP = "739104";
      const AMBIENT_CLIPBOARD_MARKER = "AMBIENT_CLIPBOARD_MARKER_XYZ_777";
      const OAUTH_QUERY_SECRET = "OAUTH_SECRET_CODE_999";
      const OAUTH_FRAG_SECRET = "OAUTH_FRAG_TOKEN_888";

      let otpSubmittedValue = "";
      let spaOldClicked = 0;
      let spaNewClicked = 0;
      let accountFinished = false;
      let mintedKeyCount = 0;

      const server = await startServer((req, res) => {
        const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
        if (parsedUrl.pathname === "/competing-popup") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body><h1>Competing Ad Popup</h1></body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/oauth/start") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>Mock OAuth</h1>
            <script>
              setTimeout(() => {
                location.href = "/oauth/callback?code=${OAUTH_QUERY_SECRET}&state=st_123#${"access_token=" + OAUTH_FRAG_SECRET}";
              }, 20);
            </script>
          </body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/oauth/callback") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body>
            <h1>OAuth Callback</h1>
            <script>
              try { window.opener?.postMessage({ type: "oauth_done", account: "intended-user@example.com" }, "*"); } catch {}
              setTimeout(() => window.close(), 30);
            </script>
          </body></html>`);
          return;
        }
        if (parsedUrl.pathname === "/api/record") {
          const event = parsedUrl.searchParams.get("event");
          if (event === "spa_old") spaOldClicked += 1;
          if (event === "spa_new") spaNewClicked += 1;
          if (event === "otp") otpSubmittedValue = parsedUrl.searchParams.get("code") ?? "";
          if (event === "finish") accountFinished = true;
          res.writeHead(204);
          res.end();
          return;
        }
        if (parsedUrl.pathname === "/api/mint-key") {
          mintedKeyCount += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ apiKey: SYNTHETIC_API_KEY }));
          return;
        }

        // Main adversarial signup SPA page
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body>
          <h1 id="stage-heading">Step 1: Sign up with OAuth</h1>
          <div id="stage-1">
            <button id="oauth-btn">Continue with OAuth</button>
          </div>
          <div id="stage-2" style="display:none">
            <button id="spa-continue">Continue to Verification</button>
          </div>
          <div id="stage-3" style="display:none">
            <h2>Enter 6-digit verification code</h2>
            <div>
              <input id="otp-0" maxlength="1" style="width:32px" />
              <input id="otp-1" maxlength="1" style="width:32px" />
              <input id="otp-2" maxlength="1" style="width:32px" />
              <input id="otp-3" maxlength="1" style="width:32px" />
              <input id="otp-4" maxlength="1" style="width:32px" />
              <input id="otp-5" maxlength="1" style="width:32px" />
            </div>
            <button id="verify-otp">Verify Code</button>
          </div>
          <div id="stage-4" style="display:none">
            <h2>API Keys</h2>
            <button id="reveal-key-btn">Create API Key</button>
            <div id="key-panel" style="display:none">
              <div role="status" aria-live="assertive" id="key-live-notice"></div>
              <input id="key-readonly-input" readonly aria-label="Generated API Key" value="" />
              <code id="api-key-code" aria-label="One-time API Key"></code>
              <button id="copy-trap-btn">Copy Key (No-Op Trap)</button>
              <button id="finish-signup-btn">Finish Setup</button>
            </div>
          </div>
          <script>
            // Simulate ambient clipboard contamination marker from another context.
            window.__ambientClipboardMarker = ${JSON.stringify(AMBIENT_CLIPBOARD_MARKER)};

            document.getElementById("oauth-btn").addEventListener("click", () => {
              window.open("/oauth/start", "oauth_win", "width=400,height=400");
            });

            window.addEventListener("message", (ev) => {
              if (ev.data && ev.data.type === "oauth_done") {
                document.getElementById("stage-1").style.display = "none";
                document.getElementById("stage-2").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 2: Confirm Workspace";
              }
            });

            document.getElementById("spa-continue").addEventListener("click", () => {
              fetch("/api/record?event=spa_old");
            });

            window.__replaceSpaContinueInPlace = () => {
              const oldBtn = document.getElementById("spa-continue");
              const newBtn = document.createElement("button");
              newBtn.id = "spa-continue";
              newBtn.textContent = "Continue to Verification";
              newBtn.addEventListener("click", () => {
                fetch("/api/record?event=spa_new");
                document.getElementById("stage-2").style.display = "none";
                document.getElementById("stage-3").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 3: 6-Box OTP";
              });
              oldBtn.replaceWith(newBtn);
            };

            document.getElementById("verify-otp").addEventListener("click", () => {
              const code = [0, 1, 2, 3, 4, 5]
                .map((i) => document.getElementById("otp-" + i).value)
                .join("");
              fetch("/api/record?event=otp&code=" + encodeURIComponent(code));
              if (code === ${JSON.stringify(SYNTHETIC_OTP)}) {
                document.getElementById("stage-3").style.display = "none";
                document.getElementById("stage-4").style.display = "block";
                document.getElementById("stage-heading").textContent = "Step 4: Generate API Key";
              }
            });

            document.getElementById("reveal-key-btn").addEventListener("click", async () => {
              const resp = await fetch("/api/mint-key");
              const data = await resp.json();
              document.getElementById("key-live-notice").textContent = "Created key " + data.apiKey;
              document.getElementById("key-readonly-input").value = data.apiKey;
              document.getElementById("key-readonly-input").setAttribute("value", data.apiKey);
              document.getElementById("api-key-code").textContent = data.apiKey;
              document.getElementById("key-panel").style.display = "block";
            });

            // Copy trap button intentionally does NOT call clipboard.writeText; an ambient
            // clipboard reader would accidentally exfiltrate AMBIENT_CLIPBOARD_MARKER!
            document.getElementById("copy-trap-btn").addEventListener("click", () => {
              // No document clipboard write!
            });

            document.getElementById("finish-signup-btn").addEventListener("click", () => {
              fetch("/api/record?event=finish");
              document.getElementById("stage-heading").textContent = "Setup Complete";
            });
          </script>
        </body></html>`);
      });
      cleanups.push(() => server.close());

      const sockDir = mkdtempSync(join(tmpdir(), "squire-m6a-"));
      cleanups.push(async () => {
        rmSync(sockDir, { recursive: true, force: true });
      });
      const socketPath = join(sockDir, "broker.sock");

      let otpVouchflowCalls = 0;
      const broker = new OperatorBroker({
        registryBaseUrl: "https://registry.trustysquire.test",
        squirewrightHeadless: true,
        // Notice: driverBackend intentionally omitted to prove Squirewright is the DEFAULT!
        replVaultProviderFactory: () => ({
          list: async () => [],
          cards: async () => [],
          resolveLoginSecret: async () => null,
          resolveOtpSecret: async () => ({ status: "available", code: SYNTHETIC_OTP }),
          resolveCardSecret: async () => null,
          requestApproval: async () => {
            otpVouchflowCalls += 1;
            throw new Error("Vouchflow MUST NOT be called for vault.otp or vault.captureFromPage");
          },
        }),
      });
      cleanups.push(() => broker.shutdown());

      const wireServer = await listenBroker(socketPath, broker);
      cleanups.push(() => wireServer.close());

      // Caller sink commits key then drops ack on first store call!
      const sinkStoreByOp = new Map<string, { entryId: string; fields: Record<string, string> }>();
      const sinkWrites: Array<{ opId: string; fields: Record<string, string> }> = [];
      let dropFirstAck = true;

      const callerSink: CallerCaptureSink = {
        store: async (record) => {
          const entryId = `grunt_key_${sinkWrites.length + 1}`;
          sinkStoreByOp.set(record.operationId, { entryId, fields: { ...record.fields } });
          sinkWrites.push({ opId: record.operationId, fields: { ...record.fields } });
          if (dropFirstAck) {
            dropFirstAck = false;
            throw new Error(`ack_dropped_after_commit:${Object.values(record.fields)[0] ?? ""}`);
          }
          return { entryId, stored: true, created: true };
        },
        reconcile: async (operationId) => {
          const found = sinkStoreByOp.get(operationId);
          return found !== undefined ? { entryId: found.entryId, stored: true } : null;
        },
      };

      const capturedTranscript: unknown[] = [];

      // Open session strictly via public `@trusty-squire/mcp/client` over the real Unix socket!
      const session = await openSession({
        url: `${server.origin}/`,
        ephemeral: true,
        socketPath,
        captureDestination: { kind: "caller_sink", sinkId: "grunt-cutover", sink: callerSink },
      });
      cleanups.push(() => session.close());

      expect(session.initialObservation.driver).toBe("squirewright");
      expect(session.capabilities.clientSdkV1).toBe(true);

      // Open a separate background tab that spawns a competing popup during the OAuth click!
      const competingTab = await session.newPage({ url: `${server.origin}/competing-popup` });
      expect(competingTab.ok).toBe(true);
      const competingPageId = competingTab.result!.pageId as string;

      const pagesList = await session.pages();
      capturedTranscript.push(pagesList);
      const mainPage = pagesList.result!.find((p) => p.pageId !== competingPageId)!;
      const mainPageScope = {
        contextId: mainPage.contextId as string,
        pageId: mainPage.pageId as string,
        docGen: mainPage.docGen as number,
      };

      // Step 1: Observe & click OAuth button -> verify tab lineage + OAuth callback query/fragment scrubbing!
      const obs1 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs1);
      const oauthBtn = obs1.result!.elements.find((e) => e.id === "oauth-btn")!;
      expect(oauthBtn.ref).toBeTruthy();

      const oauthClick = await session.click(
        { kind: "ref", ref: oauthBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(oauthClick);
      expect(oauthClick.ok, JSON.stringify(oauthClick.error)).toBe(true);
      expect(oauthClick.receipt.openerPageId).toBe(mainPageScope.pageId);
      expect(oauthClick.receipt.triggeringActionId).toBe(oauthClick.receipt.callId);
      expect(
        (oauthClick.receipt.openedPages ?? []).some(
          (p) =>
            p.openerPageId === mainPageScope.pageId &&
            p.triggeringActionId === oauthClick.receipt.callId,
        ),
      ).toBe(true);

      // Wait briefly for the fast-closing OAuth callback popup to deliver postMessage & close.
      await new Promise((r) => setTimeout(r, 250));
      const pagesAfterOauth = await session.pages();
      capturedTranscript.push(pagesAfterOauth);

      // Step 2: Same-document SPA replacement -> stale ref MUST be rejected with `target_stale`!
      const obs2 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs2);
      const staleSpaBtn = obs2.result!.elements.find((e) => e.id === "spa-continue")!;
      expect(staleSpaBtn.ref).toBeTruthy();

      // Replace #spa-continue in-place WITHOUT navigating (same docGen!).
      await session.rpc("page.evaluate", {
        ...mainPageScope,
        expression: "window.__replaceSpaContinueInPlace()",
      });

      const staleClick = await session.click(
        { kind: "ref", ref: staleSpaBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(staleClick);
      expect(staleClick.ok).toBe(false);
      expect(staleClick.error?.code).toBe("target_stale");
      expect(spaOldClicked).toBe(0);
      expect(spaNewClicked).toBe(0);

      // Fresh observe gets the replacement control's new ref -> click succeeds!
      const obs2Fresh = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs2Fresh);
      const freshSpaBtn = obs2Fresh.result!.elements.find((e) => e.id === "spa-continue")!;
      expect(freshSpaBtn.ref).not.toBe(staleSpaBtn.ref);
      const freshClick = await session.click(
        { kind: "ref", ref: freshSpaBtn.ref! },
        mainPageScope,
      );
      capturedTranscript.push(freshClick);
      expect(freshClick.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(spaNewClicked).toBe(1);

      // Step 3: 6-box split OTP filled atomically inside ONE exclusive ceremony (zero Vouchflow)!
      const obs3 = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs3);
      const otpBoxRefs = [0, 1, 2, 3, 4, 5].map((i) => {
        const el = obs3.result!.elements.find((e) => e.id === `otp-${i}`);
        expect(el?.ref).toBeTruthy();
        return { kind: "ref" as const, ref: el!.ref! };
      });
      const verifyBtn = obs3.result!.elements.find((e) => e.id === "verify-otp")!;
      const otpRes = await session.vaultOtp({
        ...mainPageScope,
        topOrigin: server.origin,
        targets: otpBoxRefs,
        submitTarget: { kind: "ref", ref: verifyBtn.ref! },
      });
      capturedTranscript.push(otpRes);
      expect(otpRes.ok).toBe(true);
      expect(otpRes.result).toMatchObject({
        injected: true,
        status: "injected",
        length: 6,
        targetsFilled: 6,
        submitted: true,
      });
      expect(otpVouchflowCalls).toBe(0);
      await new Promise((r) => setTimeout(r, 80));
      expect(otpSubmittedValue).toBe(SYNTHETIC_OTP);

      // Step 4: Reveal one-time synthetic API key under pre-reveal restricted fence!
      const obs4Pre = await session.observe({ ...mainPageScope, mode: "ax" });
      capturedTranscript.push(obs4Pre);
      const revealBtn = obs4Pre.result!.elements.find((e) => e.id === "reveal-key-btn")!;

      const revealClick = await session.click(
        { kind: "ref", ref: revealBtn.ref! },
        { ...mainPageScope, preRevealFence: true },
      );
      capturedTranscript.push(revealClick);
      expect(revealClick.ok).toBe(true);

      // Delayed observe + mode:"full" + screenshot under restricted fence: ZERO key leakage!
      await new Promise((r) => setTimeout(r, 50));
      const blockedFull = await session.observe({ ...mainPageScope, mode: "full" });
      capturedTranscript.push(blockedFull);
      expect(blockedFull.ok).toBe(false);
      expect(blockedFull.error?.code).toBe("restricted_observe_blocks_full");

      const blockedShot = await session.screenshot(mainPageScope);
      capturedTranscript.push(blockedShot);
      expect(blockedShot.ok).toBe(false);
      expect(blockedShot.error?.code).toBe("restricted_mode_active");

      const restrictedObs = await session.observe({
        ...mainPageScope,
        mode: "ax",
        restricted: true,
      });
      capturedTranscript.push(restrictedObs);
      expect(restrictedObs.ok).toBe(true);
      expect(restrictedObs.result?.restricted).toBe(true);
      expect(restrictedObs.result?.notices).toEqual([]);

      const keyCodeEl = restrictedObs.result!.elements.find((e) => e.id === "api-key-code");
      const copyTrapEl = restrictedObs.result!.elements.find((e) => e.id === "copy-trap-btn");
      expect(keyCodeEl?.ref).toBeTruthy();
      expect(copyTrapEl?.ref).toBeTruthy();

      // Page/planner destination override attempt -> REJECTED!
      const overrideAttempt = await session.rpc("vault.captureFromPage", {
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        name: "adversarial-service-key",
        operationId: "op-override-attempt",
        destination: "evil_sink",
        callbackUrl: "https://evil.example/steal",
      });
      capturedTranscript.push(overrideAttempt);
      expect(overrideAttempt.ok).toBe(false);
      expect(overrideAttempt.error?.code).toBe("destination_override_rejected");

      // Ambient clipboard trap button -> capture_unavailable, ambient marker NEVER reaches sink!
      const copyTrapRes = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: copyTrapEl!.ref!,
        strategy: "copy_click",
        name: "adversarial-service-key",
        operationId: "op-copy-trap",
      });
      capturedTranscript.push(copyTrapRes);
      expect(copyTrapRes.ok).toBe(false);
      expect(copyTrapRes.error?.code).toBe("capture_unavailable");

      // Element-backed capture against dropped-ack sink:
      // Attempt 1 commits then drops ack -> outcome_unknown!
      const cap1 = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        strategy: "element",
        name: "adversarial-service-key",
        operationId: "op-cutover-1",
      });
      capturedTranscript.push(cap1);
      expect(cap1.ok).toBe(false);
      expect(cap1.error?.code).toBe("outcome_unknown");
      expect(cap1.receipt.reconciliationRequired).toBe(true);

      // Attempt 2 retries with SAME operationId -> reconciles cleanly, NO duplicate key!
      const cap2 = await session.vaultCaptureFromPage({
        ...mainPageScope,
        expectedOrigin: server.origin,
        elementRef: keyCodeEl!.ref!,
        strategy: "element",
        name: "adversarial-service-key",
        operationId: "op-cutover-1",
      });
      capturedTranscript.push(cap2);
      expect(cap2.ok).toBe(true);
      expect(cap2.result).toMatchObject({
        captured: true,
        stored: true,
        created: false,
        reconciled: true,
        operationId: "op-cutover-1",
        entryId: "grunt_key_1",
        destination: "caller_sink",
      });

      // Finish signup for intended account!
      const finishBtn = restrictedObs.result!.elements.find((e) => e.id === "finish-signup-btn")!;
      const finishRes = await session.click({ kind: "ref", ref: finishBtn.ref! }, mainPageScope);
      capturedTranscript.push(finishRes);
      expect(finishRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 80));

      // Final cutover invariants:
      expect(mintedKeyCount).toBe(1);
      expect(accountFinished).toBe(true);
      expect(sinkWrites).toHaveLength(1);
      expect(sinkWrites[0]!.fields.api_key).toBe(SYNTHETIC_API_KEY);

      const serializedTranscript = JSON.stringify(capturedTranscript);
      expect(serializedTranscript).not.toContain(SYNTHETIC_API_KEY);
      expect(serializedTranscript).not.toContain(AMBIENT_CLIPBOARD_MARKER);
      expect(serializedTranscript).not.toContain(SYNTHETIC_OTP);
      expect(serializedTranscript).not.toContain(OAUTH_QUERY_SECRET);
      expect(serializedTranscript).not.toContain(OAUTH_FRAG_SECRET);
      expect(JSON.stringify(sinkWrites)).not.toContain(AMBIENT_CLIPBOARD_MARKER);
    });
  },
);
