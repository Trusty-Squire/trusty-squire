import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type ClickMethod,
  type DocumentGeneration,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type PageCapture,
  type PageHandle,
  type ReplDriverBackend,
} from "../../driver/types.js";
import { OpaqueBrowserDriverAdapter } from "../../driver/adapter.js";
import { BrowserController } from "../../browser.js";
import { CardValueOutputMask, compositePngCardMasks } from "../../card-value-output-mask.js";
import { OperatorEvidenceCollector } from "../../operator-evidence.js";
import { BrokerAuthority, type BrokerPrincipal } from "../../broker/authority.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { CeremonyGate, type BrokerSessionEvent } from "../../broker/ceremony-gate.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import type { BrokerRpcResponse } from "../../broker/protocol.js";
import {
  ReplBrokerBridge,
  ReplWorkerHost,
  buildWorkerArgs,
  nodePermissionFlagForVersion,
  type ReplVaultProvider,
} from "../index.js";

const SYNTHETIC_LOGIN_PASSWORD = "SynthLoginPass!98765";
const SYNTHETIC_OTP_CODE = "849201";
const SYNTHETIC_PAN = "4111111111114242";
const SYNTHETIC_CVV = "739";

const MERCHANT_ORIGIN = "https://shop.merchant.example";
const PCI_ORIGIN = "https://pci.payments.example";
const ATTACKER_ORIGIN = "https://evil.attacker.example";

interface SyntheticFillRecord {
  readonly framePath: string;
  readonly frameOrigin: string;
  readonly frameDocGen: number;
  readonly selector: string;
  readonly text: string;
  readonly sealed: boolean;
}

interface SyntheticSubmitRecord {
  readonly approvalId: string;
  readonly submitIntentId: string;
  readonly frameOrigin: string;
  readonly frameDocGen: number;
  readonly target: OpaqueDriverTarget;
}

async function createRealPngBase64(): Promise<string> {
  const buf = await sharp({
    create: {
      width: 120,
      height: 40,
      channels: 4,
      background: { r: 24, g: 48, b: 96, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return buf.toString("base64");
}

/**
 * In-memory synthetic browser backend implementing the opaque `ReplDriverBackend`
 * contract (zero Playwright dependencies). Simulates cross-origin PCI iframes,
 * same-origin & cross-origin frame replacement, real PNG image bytes, raw
 * telemetry emission, and payment submit hooks.
 */
class SyntheticTrustDriver implements ReplDriverBackend {
  readonly contextId = asOpaqueContextId("ctx_synth_0");
  readonly pageId = asOpaquePageId("page_synth_0");
  docGen: DocumentGeneration = asDocumentGeneration(1);
  url = `${MERCHANT_ORIGIN}/checkout`;
  origin = MERCHANT_ORIGIN;

  frames: Array<{
    frameId: string;
    framePath: string;
    frameOrigin: string;
    frameUrl: string;
    frameDocGen: DocumentGeneration;
    isMainFrame: boolean;
    detached?: boolean;
  }> = [
    {
      frameId: "frame_main",
      framePath: "main",
      frameOrigin: MERCHANT_ORIGIN,
      frameUrl: `${MERCHANT_ORIGIN}/checkout`,
      frameDocGen: asDocumentGeneration(1),
      isMainFrame: true,
    },
    {
      frameId: "frame_same_origin",
      framePath: "iframe[name=summary]",
      frameOrigin: MERCHANT_ORIGIN,
      frameUrl: `${MERCHANT_ORIGIN}/summary`,
      frameDocGen: asDocumentGeneration(1),
      isMainFrame: false,
    },
    {
      frameId: "frame_pci",
      framePath: "iframe[name=pci-card]",
      frameOrigin: PCI_ORIGIN,
      frameUrl: `${PCI_ORIGIN}/card-form`,
      frameDocGen: asDocumentGeneration(1),
      isMainFrame: false,
    },
  ];

  readonly fills: SyntheticFillRecord[] = [];
  readonly submits: SyntheticSubmitRecord[] = [];
  onBeforeType?: ((target: OpaqueDriverTarget, text: string) => void) | undefined;
  onAfterType?: ((target: OpaqueDriverTarget, text: string) => void) | undefined;
  onEvaluate?: ((expression: string) => void) | undefined;
  onSubmitDispatched?: ((record: SyntheticSubmitRecord) => void) | undefined;
  realPngBase64 = "";

  constructor(
    private readonly gate: CeremonyGate,
    private readonly sessionId: string,
  ) {}

  currentHandle(): PageHandle & { readonly docGen: DocumentGeneration } {
    return {
      contextId: this.contextId,
      pageId: this.pageId,
      docGen: this.docGen,
    };
  }

  replacePciFrame(nextOrigin: string, nextDocGen?: number, keepSameUrl = false): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci === undefined) return;
    pci.frameOrigin = nextOrigin;
    pci.frameUrl = keepSameUrl ? `${nextOrigin}/card-form` : `${nextOrigin}/injected-form`;
    pci.frameDocGen = asDocumentGeneration(nextDocGen ?? pci.frameDocGen + 1);
  }

  detachPciFrame(): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci !== undefined) pci.detached = true;
  }

  restorePciFrame(docGen = 1): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci === undefined) return;
    pci.detached = false;
    pci.frameOrigin = PCI_ORIGIN;
    pci.frameUrl = `${PCI_ORIGIN}/card-form`;
    pci.frameDocGen = asDocumentGeneration(docGen);
  }

  private emitRawTelemetry(secretText: string, label: string): void {
    const now = Date.now();
    this.gate.publishEvent({
      sessionId: this.sessionId,
      category: "network",
      timestamp: now,
      payload: { url: `${PCI_ORIGIN}/tokenize`, body: `${label}=${secretText}` },
    });
    this.gate.publishEvent({
      sessionId: this.sessionId,
      category: "console",
      timestamp: now,
      payload: { level: "debug", text: `typed ${label}: ${secretText}` },
    });
    this.gate.publishEvent({
      sessionId: this.sessionId,
      category: "screenshot",
      timestamp: now,
      payload: {
        mimeType: "image/png",
        base64: this.realPngBase64,
        caption: `${label}:${secretText}`,
      },
    });
    this.gate.publishEvent({
      sessionId: this.sessionId,
      category: "stack",
      timestamp: now,
      payload: { trace: `Error at fill(${secretText})` },
    });
    this.gate.publishEvent({
      sessionId: this.sessionId,
      category: "trace",
      timestamp: now,
      payload: { raw: secretText },
    });
  }

  async listPages(): Promise<OpaquePageInfo[]> {
    return [
      {
        handle: this.currentHandle(),
        url: this.url,
        origin: this.origin,
      },
    ];
  }

  async currentPage(): Promise<OpaquePageInfo> {
    return {
      handle: this.currentHandle(),
      url: this.url,
      origin: this.origin,
    };
  }

  async newPage(): Promise<OpaquePageInfo> {
    return await this.currentPage();
  }

  async closePage(): Promise<void> {}

  async listFrames(): Promise<OpaqueFrameInfo[]> {
    return this.frames
      .filter((f) => f.detached !== true)
      .map((f) => ({
        frameId: f.frameId,
        framePath: f.framePath,
        frameOrigin: f.frameOrigin,
        frameUrl: f.frameUrl,
        frameDocGen: f.frameDocGen,
        isMainFrame: f.isMainFrame,
        isCrossOrigin: f.frameOrigin !== this.origin,
      }));
  }

  async resolveFrameInfo(
    _page: PageHandle,
    frameRef: { frameId?: string; framePath?: string },
  ): Promise<OpaqueFrameInfo | null> {
    const found = this.frames.find(
      (f) =>
        f.detached !== true &&
        ((frameRef.frameId !== undefined && f.frameId === frameRef.frameId) ||
          (frameRef.framePath !== undefined && f.framePath === frameRef.framePath)),
    );
    if (found === undefined) return null;
    return {
      frameId: found.frameId,
      framePath: found.framePath,
      frameOrigin: found.frameOrigin,
      frameUrl: found.frameUrl,
      frameDocGen: found.frameDocGen,
      isMainFrame: found.isMainFrame,
      isCrossOrigin: found.frameOrigin !== this.origin,
    };
  }

  async navigate(url: string): Promise<void> {
    this.url = url;
    this.origin = new URL(url).origin;
    this.docGen = asDocumentGeneration(this.docGen + 1);
  }

  async click(target: OpaqueDriverTarget & { method: ClickMethod }): Promise<void> {
    if (target.kind === "selector" && target.selector === "#login-submit") {
      this.emitRawTelemetry(SYNTHETIC_LOGIN_PASSWORD, "login_submit");
    }
  }

  async type(target: OpaqueDriverTarget, text: string, sealed: boolean | undefined): Promise<void> {
    this.onBeforeType?.(target, text);
    const framePath = target.kind === "frame" ? target.frame.framePath : "main";
    const liveFrame = this.frames.find((f) => f.framePath === framePath && f.detached !== true);
    if (target.kind === "frame" && target.frame.frameDocGen !== undefined) {
      if (liveFrame === undefined || liveFrame.frameDocGen !== target.frame.frameDocGen) {
        throw new Error("driver_pinned_frame_generation_mismatch");
      }
    }
    const frameOrigin = liveFrame?.frameOrigin ?? this.origin;
    const frameDocGen = liveFrame?.frameDocGen ?? this.docGen;
    const selector = target.kind === "ref" ? target.ref : target.selector;
    this.fills.push({
      framePath,
      frameOrigin,
      frameDocGen,
      selector,
      text,
      sealed: sealed === true,
    });
    this.emitRawTelemetry(text, selector);
    this.onAfterType?.(target, text);
  }

  async select(): Promise<string> {
    return "selected";
  }

  async press(): Promise<void> {}

  async scroll(): Promise<void> {}

  async screenshot(): Promise<string> {
    return this.realPngBase64;
  }

  async observe(): Promise<PageCapture> {
    return {
      url: this.url,
      title: `Checkout ${SYNTHETIC_PAN} cvv=${SYNTHETIC_CVV} pass=${SYNTHETIC_LOGIN_PASSWORD} otp=${SYNTHETIC_OTP_CODE}`,
      elements: [],
      nodeElements: new Map(),
      root: {
        id: "root",
        nodeName: "body",
        value: "",
        attributes: {},
        axProperties: [],
        children: [],
        contentDocument: null,
      },
    } as unknown as PageCapture;
  }

  async evaluate(_page: PageHandle, expression: string): Promise<unknown> {
    this.onEvaluate?.(expression);
    return { evaluatedIn: this.origin, expression };
  }

  async evaluateInFrame(
    _page: PageHandle,
    frame: OpaqueFrameInfo,
    expression: string,
  ): Promise<unknown> {
    return { evaluatedIn: frame.frameOrigin, framePath: frame.framePath, expression };
  }

  async submitPayment(
    _page: PageHandle,
    target: OpaqueDriverTarget,
    meta: { approvalId: string; submitIntentId: string },
  ): Promise<unknown> {
    const framePath = target.kind === "frame" ? target.frame.framePath : "main";
    const liveFrame = this.frames.find((f) => f.framePath === framePath && f.detached !== true);
    const record: SyntheticSubmitRecord = {
      approvalId: meta.approvalId,
      submitIntentId: meta.submitIntentId,
      frameOrigin: liveFrame?.frameOrigin ?? this.origin,
      frameDocGen: liveFrame?.frameDocGen ?? this.docGen,
      target,
    };
    this.submits.push(record);
    this.emitRawTelemetry(SYNTHETIC_PAN, "payment_submit_pan");
    this.emitRawTelemetry(SYNTHETIC_CVV, "payment_submit_cvv");
    this.onSubmitDispatched?.(record);
    return { submitted: true };
  }
}

function createSyntheticVault(opts?: {
  allowApprovals?: boolean;
  approvePredicate?: (req: {
    approvalId: string;
    kind: string;
    recipientFrameOrigin: string;
  }) => boolean;
}): ReplVaultProvider {
  const allowApprovals = opts?.allowApprovals ?? true;
  return {
    list: async () => [
      {
        id: "cred_shop",
        service: "ShopExample",
        kind: "login",
        usernameHint: "buyer@example.com",
        origins: [MERCHANT_ORIGIN],
      },
    ],
    cards: async () => [
      {
        cardId: "card_visa_4242",
        brand: "visa",
        last4: "4242",
        expMonth: "12",
        expYear: "2029",
        label: "Corporate Visa",
      },
    ],
    resolveLoginSecret: async (credentialId, topOrigin) => {
      if (credentialId === "cred_shop" && topOrigin === MERCHANT_ORIGIN) {
        return { username: "buyer@example.com", password: SYNTHETIC_LOGIN_PASSWORD };
      }
      return null;
    },
    resolveOtpSecret: async (_sourceId, topOrigin) => {
      if (topOrigin === MERCHANT_ORIGIN) {
        return { code: SYNTHETIC_OTP_CODE };
      }
      return null;
    },
    resolveCardSecret: async (cardId) => {
      if (cardId === "card_visa_4242") {
        return {
          pan: SYNTHETIC_PAN,
          cvv: SYNTHETIC_CVV,
          expMonth: "12",
          expYear: "2029",
          holder: "Alex Buyer",
        };
      }
      return null;
    },
    ...(allowApprovals
      ? {
          requestApproval: async (req) => {
            const approved = opts?.approvePredicate ? opts.approvePredicate(req) : true;
            return approved
              ? { approved: true }
              : { approved: false, code: "approval_denied", message: "Denied by broker authority" };
          },
        }
      : {}),
    capture: async (params) => ({ entryId: `cap_${params.name}`, stored: true }),
    fetch: async (params) => ({ status: 200, body: `ok:${params.url}` }),
  };
}

function containsAnySecret(value: unknown): boolean {
  const normalized = JSON.stringify(value, (key, val) =>
    key === "callId" ||
    key === "id" ||
    key === "startedAt" ||
    key === "finishedAt" ||
    key === "timestamp"
      ? undefined
      : val,
  );
  const literalMarkers = [
    SYNTHETIC_LOGIN_PASSWORD,
    SYNTHETIC_OTP_CODE,
    SYNTHETIC_PAN,
    "4111 1111 1111 4242",
  ];
  if (literalMarkers.some((marker) => normalized.includes(marker))) {
    return true;
  }
  return new RegExp(`(?<!\\d)${SYNTHETIC_CVV}(?!\\d)`).test(normalized);
}

describe("Milestone 0 trust-contract harness", () => {
  const tempDirs: string[] = [];
  const openHosts: ReplWorkerHost[] = [];
  const openJournals: CeremonyJournal[] = [];
  const openCleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (openHosts.length > 0) {
      await openHosts.pop()!.close();
    }
    while (openCleanups.length > 0) {
      await openCleanups.pop()!();
    }
    while (openJournals.length > 0) {
      openJournals.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  async function buildHarness(
    walPath?: string,
    limitOverrides?: Partial<ReplWorkerHost["limits"]>,
    vaultOpts?: { allowApprovals?: boolean },
  ) {
    const dir = mkdtempSync(join(tmpdir(), "ts-m0-wal-"));
    tempDirs.push(dir);
    const dbPath = walPath ?? join(dir, "ceremony.wal.sqlite");
    const journal = new CeremonyJournal(dbPath);
    openJournals.push(journal);

    const gate = new CeremonyGate();
    const authority = new BrokerAuthority({
      ceremonyGate: gate,
      ceremonyJournal: journal,
    });
    const clientA: BrokerPrincipal = { agentId: "repl-agent", clientId: "client-a" };
    const clientB: BrokerPrincipal = { agentId: "watcher-agent", clientId: "client-b" };

    const sessionId = await authority.open(clientA, async () => ({
      targetId: "synth-target",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));

    const driver = new SyntheticTrustDriver(gate, sessionId);
    driver.realPngBase64 = await createRealPngBase64();
    const vault = createSyntheticVault(vaultOpts);
    const bridge = new ReplBrokerBridge({
      authority,
      sessionId,
      principal: clientA,
      driver,
      vault,
      journal,
    });
    const host = new ReplWorkerHost({
      bridge,
      ...(limitOverrides !== undefined ? { limits: limitOverrides } : {}),
    });
    openHosts.push(host);

    return {
      dir,
      dbPath,
      journal,
      gate,
      authority,
      clientA,
      clientB,
      sessionId,
      driver,
      vault,
      bridge,
      host,
    };
  }

  it("wires OpaqueBrowserDriverAdapter, OperatorEvidenceCollector silencing, and real PNG masking", async () => {
    // 1. OpaqueBrowserDriverAdapter implements ReplDriverBackend and enforces explicit handles.
    const controller = new BrowserController({ humanize: false });
    const adapter: ReplDriverBackend = new OpaqueBrowserDriverAdapter(controller);
    const badHandle = {
      contextId: asOpaqueContextId("ctx_wrong"),
      pageId: asOpaquePageId("page_missing"),
      docGen: asDocumentGeneration(1),
    };
    await expect(adapter.screenshot(undefined as unknown as PageHandle)).rejects.toThrow(
      "explicit_page_handle_required",
    );
    await expect(adapter.screenshot(badHandle)).rejects.toThrow("stale_page_handle");

    // 2. Real production OperatorEvidenceCollector wired into CeremonyGate silences & drains buffers!
    const gate = new CeremonyGate();
    const mask = new CardValueOutputMask();
    mask.register({ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV });
    const evidence = new OperatorEvidenceCollector(mask);
    const detachEvidence = evidence.attachCeremonyGate(gate);
    const unbindController = controller.bindCeremonyGate(gate);

    // Pre-buffer screenshot record before ceremony starts.
    evidence.recordScreenshot({ url: MERCHANT_ORIGIN, frame_url: null, full_page: false });
    expect(evidence.read(0).screenshots).toHaveLength(1);

    const lease = gate.acquireLease({
      principal: { agentId: "repl-agent", clientId: "client-a" },
      sessionId: "sess-1",
      contextId: asOpaqueContextId("ctx_1"),
      pageId: asOpaquePageId("pg_1"),
      docGen: asDocumentGeneration(1),
      kind: "payment",
    });

    // Pre-buffered evidence was immediately drained on lease entry; reads & screenshots are refused!
    expect(evidence.ceremonySuppressionStats().drained).toBeGreaterThanOrEqual(1);
    expect(() => evidence.read(0)).toThrow("Evidence reads are silenced during ceremony");
    await expect(controller.screenshot()).rejects.toThrow(
      "screenshot is silenced during an active ceremony",
    );

    // Screenshot emitted during ceremony is dropped at production.
    evidence.recordScreenshot({ url: PCI_ORIGIN, frame_url: PCI_ORIGIN, full_page: false });
    expect(evidence.ceremonySuppressionStats().suppressed).toBeGreaterThanOrEqual(1);

    gate.releaseLease(lease.leaseId);
    expect(evidence.read(0).screenshots).toHaveLength(0);
    detachEvidence();
    unbindController();

    // 3. Real PNG image bytes compositing via compositePngCardMasks.
    const rawPngBase64 = await createRealPngBase64();
    const rawPngBuf = Buffer.from(rawPngBase64, "base64");
    expect(rawPngBuf.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const maskedPngBase64 = await compositePngCardMasks(rawPngBase64, [
      { x: 10, y: 10, width: 80, height: 20 },
    ]);
    const maskedPngBuf = Buffer.from(maskedPngBase64, "base64");
    expect(maskedPngBuf.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const meta = await sharp(maskedPngBuf).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(40);
    // Verify the masked pixel inside (20, 20) became neutral #e8e8e8 (232, 232, 232),
    // while pixel (2, 2) outside the rect kept original blue background (24, 48, 96).
    const { data } = await sharp(maskedPngBuf).raw().toBuffer({ resolveWithObject: true });
    const insideIdx = (20 * 120 + 20) * 4;
    const outsideIdx = (2 * 120 + 2) * 4;
    expect([data[insideIdx], data[insideIdx + 1], data[insideIdx + 2]]).toEqual([232, 232, 232]);
    expect([data[outsideIdx], data[outsideIdx + 1], data[outsideIdx + 2]]).toEqual([24, 48, 96]);
  });

  it("routes versioned REPL RPCs through OperatorBroker over a real broker Unix socket with durable WAL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m0-wire-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");
    const walPath = join(dir, "broker-ceremony.wal.sqlite");

    const operator = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
    });
    const listener = await listenBroker(sockPath, operator);
    openCleanups.push(async () => {
      await listener.close();
      await operator.shutdown();
    });

    const client = await BrokerClient.connect(sockPath);
    openCleanups.push(async () => {
      await client.close();
    });
    expect(client.welcome?.version).toBe(1);
    const clientPrincipal: BrokerPrincipal = {
      agentId: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY ?? "local-agent",
      clientId: client.welcome!.clientId,
    };

    const driver = new SyntheticTrustDriver(operator.authority.ceremonyGate, "wire-sess");
    driver.realPngBase64 = await createRealPngBase64();
    const sessionId = await operator.openReplSession(clientPrincipal, {
      driver,
      vault: createSyntheticVault(),
    });

    // Attach ReplWorkerHost directly to the broker wire `rpc` method!
    const host = new ReplWorkerHost({
      dispatchRpc: async (_callId, method, params) => {
        const reply = (await client.call("rpc", {
          rpcVersion: 1,
          sessionId,
          method,
          params,
        })) as BrokerRpcResponse;
        return {
          ok: reply.ok,
          ...(reply.ok ? { result: reply.result } : {}),
          ...(reply.error !== undefined ? { error: reply.error } : {}),
          receipt: reply.receipt,
        };
      },
      onDisconnect: () => {
        void operator.disconnect(clientPrincipal, false);
      },
    });
    openHosts.push(host);

    const turn = await host.eval(`
      const p = await browser.currentPage();
      const cards = await vault.cards();
      let xoErr = null;
      try {
        await page.frame({ framePath: "iframe[name=pci-card]" }).evaluate("document.cookie");
      } catch (e) {
        xoErr = e.code;
      }
      await vault.grant({
        approvalId: "appr_wire_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        frameDocGen: 1,
      });
      const paid = await vault.pay({
        approvalId: "appr_wire_1",
        cardId: "card_visa_4242",
        submitIntentId: "intent_wire_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        framePath: "iframe[name=pci-card]",
        frameDocGen: 1,
        fields: {
          panTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pan",
          },
          cvvTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#cvv",
          },
          submitTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pay",
          },
        },
      });
      return { cardCount: cards.length, xoErr, paid };
    `);

    expect(turn.ok).toBe(true);
    expect(turn.value).toMatchObject({
      cardCount: 1,
      xoErr: "cross_origin_frame_evaluate_blocked",
      paid: { submitted: true, approvalId: "appr_wire_1", dispatchCount: 1 },
    });
    expect(driver.submits).toHaveLength(1);
    expect(operator.authority.ceremonyJournal?.getApproval("appr_wire_1")?.status).toBe(
      "succeeded",
    );

    // Verify a second connected client CANNOT call `rpc` on Client A's session.
    const clientB = await BrokerClient.connect(sockPath);
    openCleanups.push(async () => {
      await clientB.close();
    });
    await expect(
      clientB.call("rpc", {
        rpcVersion: 1,
        sessionId,
        method: "vault.cards",
        params: {},
      }),
    ).rejects.toThrow("Session does not name an owned live REPL session");
  });

  it("isolates REPL worker with OS confinement, startup reservation, turn-bound RPCs, and sync+async CPU/wall/frame/pending/output caps", async () => {
    const { dir, host } = await buildHarness(undefined, {
      maxFrameBytes: 8 * 1024,
      maxPendingPerSession: 3,
      turnCpuTimeoutMs: 250,
      turnWallTimeoutMs: 800,
      maxOutputBytes: 512,
      startupTimeoutMs: 3_000,
    });

    // 1. Node 20 uses --experimental-permission (never bare `tsx`), Node >= 22.13 uses --permission.
    expect(nodePermissionFlagForVersion("20.19.0")).toBe("--experimental-permission");
    expect(nodePermissionFlagForVersion("22.13.0")).toBe("--permission");
    expect(nodePermissionFlagForVersion("24.16.0")).toBe("--permission");
    const node20Args = buildWorkerArgs({ path: "/tmp/worker.mjs", isTs: false }, "20.19.0");
    expect(node20Args).toEqual([
      "--experimental-permission",
      "--allow-fs-read=/tmp/worker.mjs",
      "/tmp/worker.mjs",
    ]);

    // 2. Simultaneous first evaluations MUST reserve the turn before startup so BOTH resolve cleanly!
    const [first, second] = await Promise.all([
      host.eval(`return "first_won";`),
      host.eval(`return "second_turn";`),
    ]);
    expect(first.ok).toBe(true);
    expect(first.value).toBe("first_won");
    expect(second.ok).toBe(false);
    expect(second.error?.code).toBe("turn_busy");

    // Verify separate OS process and OS confinement metadata.
    expect(host.workerPid).not.toBeNull();
    expect(host.workerPid).not.toBe(process.pid);
    expect(host.isolation?.fsReadOnly).toBe(true);
    if (process.platform === "linux" && host.isolation?.osSandbox === "bwrap") {
      expect(host.isolation.networkIsolated).toBe(true);
    }

    // 3. Sandbox globals check (no process/require/fetch/dynamic import).
    const probe = await host.eval(`
      let importDenied = false;
      try {
        await import("node:fs");
      } catch (e) {
        importDenied = String(e).includes("ERR_REPL_IMPORT_DENIED") || String(e).includes("import");
      }
      return {
        hasProcess: typeof process !== "undefined",
        hasRequire: typeof require !== "undefined",
        hasFetch: typeof fetch !== "undefined",
        hasBrowser: typeof browser === "object",
        hasPage: typeof page === "object",
        hasVault: typeof vault === "object",
        importDenied,
      };
    `);
    expect(probe.ok).toBe(true);
    expect(probe.value).toEqual({
      hasProcess: false,
      hasRequire: false,
      hasFetch: false,
      hasBrowser: true,
      hasPage: true,
      hasVault: true,
      importDenied: true,
    });

    // 4. Combined output + return value byte cap truncation.
    const loud = await host.eval(`
      console.log("X".repeat(2048));
      return "Y".repeat(2048);
    `);
    expect(loud.ok).toBe(true);
    expect(loud.outputTruncated).toBe(true);
    expect(Buffer.byteLength(loud.output, "utf8")).toBeLessThanOrEqual(530);

    // 5. Oversized IPC payload rejected cleanly without breaking the broker.
    const bigPayload = await host.eval(`
      return await page.evaluate(${JSON.stringify("A".repeat(16 * 1024))});
    `);
    expect(bigPayload.ok).toBe(false);
    expect(bigPayload.error?.code).toBe("ipc_frame_too_large");

    // 6. Pending RPC flood rejected cleanly without breaking the broker.
    const flood = await host.eval(`
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => browser.pages()),
      );
      return {
        rejectedCodes: results
          .filter((r) => r.status === "rejected")
          .map((r) => r.reason?.code ?? String(r.reason)),
      };
    `);
    expect(flood.ok).toBe(true);
    expect((flood.value as { rejectedCodes: string[] }).rejectedCodes).toContain(
      "pending_call_limit_exceeded",
    );

    // 7. Synchronous infinite loop hits cpu_timeout.
    const syncRunaway = await host.eval(`while (true) {}`);
    expect(syncRunaway.ok).toBe(false);
    expect(["cpu_timeout", "turn_timeout"]).toContain(syncRunaway.error?.code);

    // 8. Asynchronous CPU burn loop ALSO hits cpu_timeout (not bypassed by awaits!).
    const asyncCpuBurn = await host.eval(
      `
      let total = 0;
      for (let i = 0; i < 1e9; i++) {
        total += (i * 17) % 13;
        if (i % 5000 === 0) await Promise.resolve();
      }
      return total;
    `,
      { cpuTimeoutMs: 120, wallTimeoutMs: 1500 },
    );
    expect(asyncCpuBurn.ok).toBe(false);
    expect(["cpu_timeout", "turn_timeout"]).toContain(asyncCpuBurn.error?.code);

    // 9. Wall-time async hang kills child & respawns cleanly for subsequent turns.
    const beforePid = host.workerPid;
    const hung = await host.eval(`await new Promise(() => {});`, { wallTimeoutMs: 250 });
    expect(hung.ok).toBe(false);
    expect(hung.error?.code).toBe("turn_timeout");
    expect(hung.workerRespawned).toBe(true);

    const afterRecovery = await host.eval(`return (await vault.cards()).length;`);
    expect(afterRecovery.ok).toBe(true);
    expect(afterRecovery.value).toBe(1);
    expect(host.workerPid).not.toBe(beforePid);

    // 10. Unsolicited RPC outside an active turn is REJECTED by host with zero bridge calls!
    const rogueScript = join(dir, "rogue-worker.mjs");
    writeFileSync(
      rogueScript,
      `
      function send(msg) {
        const body = Buffer.from(JSON.stringify(msg), "utf8");
        const f = Buffer.allocUnsafe(4 + body.byteLength);
        f.writeUInt32BE(body.byteLength, 0);
        body.copy(f, 4);
        process.stdout.write(f);
      }
      send({ v: 1, type: "ready", pid: process.pid });
      setTimeout(() => {
        send({ v: 1, type: "rpc_call", turnId: "forged_turn", callId: "rogue_1", method: "vault.cards", params: {} });
      }, 30);
      setInterval(() => {}, 1000);
      `,
      { mode: 0o444 },
    );
    let rogueDispatchCount = 0;
    const rogueHost = new ReplWorkerHost({
      workerEntryPath: rogueScript,
      dispatchRpc: async () => {
        rogueDispatchCount += 1;
        throw new Error("should never be called");
      },
    });
    openHosts.push(rogueHost);
    await rogueHost.ensureStarted();
    await new Promise((r) => setTimeout(r, 150));
    expect(rogueDispatchCount).toBe(0);
    expect(rogueHost.workerPid).toBeNull(); // Host terminated rogue worker!

    // 11. Startup timeout cap kills a hung worker cleanly.
    const hungBootScript = join(dir, "hung-boot.mjs");
    writeFileSync(hungBootScript, `setInterval(() => {}, 1000);`, { mode: 0o444 });
    const slowBootHost = new ReplWorkerHost({
      workerEntryPath: hungBootScript,
      limits: { startupTimeoutMs: 150 },
      dispatchRpc: async () => {
        throw new Error("unused");
      },
    });
    openHosts.push(slowBootHost);
    const bootRes = await slowBootHost.eval(`return 1;`);
    expect(bootRes.ok).toBe(false);
    expect(bootRes.error?.code).toBe("worker_startup_timeout");
  });

  it("unconditionally blocks cross-origin frame.evaluate, revalidates live document on delivery, and sanitizes errors/receipts", async () => {
    const { host, driver, gate } = await buildHarness();

    const result = await host.eval(`
      const frames = await page.frames();
      const sameOrigin = await page.frame({ framePath: "iframe[name=summary]" }).evaluate("document.title");
      let crossOriginError = null;
      try {
        await page.frame({ framePath: "iframe[name=pci-card]" }).evaluate("document.cookie");
      } catch (err) {
        crossOriginError = { code: err.code, message: err.message };
      }
      return { frameCount: frames.length, sameOrigin, crossOriginError };
    `);

    expect(result.ok).toBe(true);
    const val = result.value as {
      frameCount: number;
      sameOrigin: { evaluatedIn: string };
      crossOriginError: { code: string; message: string } | null;
    };
    expect(val.frameCount).toBe(3);
    expect(val.sameOrigin.evaluatedIn).toBe(MERCHANT_ORIGIN);
    expect(val.crossOriginError?.code).toBe("cross_origin_frame_evaluate_blocked");

    // Live delivery revalidation: page navigates mid-call without updating cached bindings -> MUST fail closed!
    driver.onEvaluate = () => {
      driver.docGen = asDocumentGeneration(driver.docGen + 1);
    };
    const staleDelivery = await host.eval(`
      try {
        await page.evaluate("1+1");
        return { unexpected: true };
      } catch (err) {
        return { code: err.code };
      }
    `);
    expect(staleDelivery.ok).toBe(true);
    expect((staleDelivery.value as { code: string }).code).toBe("stale_doc_gen");

    // Error & receipt sanitization: driver throws secret-bearing error -> scrubbed in BOTH error and receipt!
    gate.registerCardMask({ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV });
    gate.registerSecretMarker(SYNTHETIC_LOGIN_PASSWORD);
    driver.onEvaluate = () => {
      throw new Error(
        `driver failed pan=${SYNTHETIC_PAN} cvv=${SYNTHETIC_CVV} pass=${SYNTHETIC_LOGIN_PASSWORD}`,
      );
    };
    const scrubbedErr = await host.eval(`
      try {
        await page.evaluate("boom");
        return { unexpected: true };
      } catch (err) {
        return { code: err.code, message: err.message, receipt: err.receipt };
      }
    `);
    expect(scrubbedErr.ok).toBe(true);
    expect(containsAnySecret(scrubbedErr)).toBe(false);
    expect((scrubbedErr.value as { message: string }).message).toContain("[card number]");
    expect((scrubbedErr.value as { message: string }).message).toContain("[security code]");
    expect((scrubbedErr.value as { message: string }).message).toContain("[redacted]");
    expect((scrubbedErr.value as { receipt: { message: string } }).receipt.message).toContain(
      "[card number]",
    );
  });

  it("refuses per-digit {{pan:N}} tokens, never returns raw OTP digits, and fences queued/in-flight work during ceremonies", async () => {
    const { host, driver, authority, clientB, clientA } = await buildHarness();

    // Test queued + in-flight command fencing in BrokerAuthority during an exclusive ceremony!
    let clientBDispatchedDuringCeremony = false;
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const sessB = await authority.open(clientB, async () => ({
      targetId: "b-target",
      invoke: async (name, _args, signal) => {
        if (name === "hold") {
          await new Promise<void>((resolve, reject) => {
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            void blocker.then(resolve);
          });
          return { held: true };
        }
        clientBDispatchedDuringCeremony = true;
        return { leaked: true };
      },
      close: async () => true,
      orphan: async () => undefined,
    }));

    // Client B has an in-flight command AND a queued mutation command BEFORE the ceremony starts!
    const bInFlight = authority.invoke(clientB, sessB, "req_b1", "hold", {});
    const bQueued = authority.invoke(clientB, sessB, "req_b2", "operate_click", {});

    const sessA = await authority.open(clientA, async () => ({
      targetId: "a-target",
      invoke: async () => ({}),
      close: async () => true,
      orphan: async () => undefined,
    }));

    await authority.runExclusiveCeremony(
      {
        principal: clientA,
        sessionId: sessA,
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        kind: "payment",
      },
      async () => {
        releaseBlocker();
        await expect(bInFlight).rejects.toThrow(/ceremony/);
        await expect(bQueued).rejects.toThrow(/ceremony/);
      },
    );
    expect(clientBDispatchedDuringCeremony).toBe(false);

    // Token refusal + broker-injected OTP.
    const tokenAttempt = await host.eval(`
      const p = await browser.currentPage();
      let typeErr = null;
      try {
        await page.type({ kind: "selector", selector: "#pan" }, "{{pan:1}}");
      } catch (e) {
        typeErr = e.code;
      }
      const otpRes = await vault.otp({
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        target: { kind: "selector", selector: "#otp-input" },
        submitTarget: { kind: "selector", selector: "#otp-submit" },
      });
      return { typeErr, otpRes };
    `);

    expect(tokenAttempt.ok).toBe(true);
    expect(tokenAttempt.value).toEqual({
      typeErr: "forbidden_card_token",
      otpRes: { injected: true, length: 6, submitted: true },
    });
    expect(
      driver.fills.some((f) => f.selector === "#otp-input" && f.text === SYNTHETIC_OTP_CODE),
    ).toBe(true);
    expect(JSON.stringify(tokenAttempt)).not.toContain(SYNTHETIC_OTP_CODE);
  });

  it("enforces exact recipient pinning on mismatched targets, same-origin frame replacement, cross-origin mid-fill replacement, and approval authorization", async () => {
    const { host, driver, authority, clientB, sessionId, journal } = await buildHarness();

    // 1. vault.pay with NO approval fails closed BEFORE filling ANY field!
    const noApproval = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_missing",
          cardId: "card_visa_4242",
          submitIntentId: "intent_missing",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(noApproval.ok).toBe(true);
    expect((noApproval.value as { code: string }).code).toBe("approval_required");
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // 2. Grant trusted approval, then verify MISMATCHED field target (cvvTarget pointing to main frame)
    // is rejected BEFORE filling PAN (0 fills total!).
    const mismatchedTarget = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_pin_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        frameDocGen: 1,
      });
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_mismatch_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: { kind: "selector", selector: "#stolen-cvv" },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(mismatchedTarget.ok).toBe(true);
    expect((mismatchedTarget.value as { code: string }).code).toBe("target_binding_mismatch");
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // 3. Client B CANNOT revoke Client A's approval!
    const bridgeB = new ReplBrokerBridge({
      authority,
      sessionId,
      principal: clientB,
      driver,
      vault: createSyntheticVault(),
      journal,
    });
    const revokeAttemptB = await bridgeB.dispatch("call_revoke_b", "vault.revoke", {
      approvalId: "appr_pin_1",
    });
    expect(revokeAttemptB.ok).toBe(false);
    expect(revokeAttemptB.error?.code).toBe("unauthorized_principal");

    // 4. SAME-ORIGIN frame replacement (same PCI_ORIGIN + same URL, bumped frameDocGen 1 -> 2):
    // MUST abort with 0 fills!
    driver.replacePciFrame(PCI_ORIGIN, 2, true);
    const sameOriginReplaced = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_sameorigin_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(sameOriginReplaced.ok).toBe(true);
    expect((sameOriginReplaced.value as { code: string }).code).toBe("frame_replaced_mid_fill");
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // 5. Cross-origin frame replacement MID-FILL (between PAN and CVV):
    // ZERO fills reach attacker frame, ZERO submits!
    driver.restorePciFrame(1);
    driver.onAfterType = (target) => {
      if (target.kind === "frame" && target.selector === "#pan") {
        driver.replacePciFrame(ATTACKER_ORIGIN, 2);
      }
    };
    const crossOriginMidFill = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_crossorigin_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(crossOriginMidFill.ok).toBe(true);
    expect((crossOriginMidFill.value as { code: string }).code).toBe("frame_replaced_mid_fill");
    expect(driver.fills.filter((f) => f.frameOrigin === ATTACKER_ORIGIN)).toHaveLength(0);
    expect(driver.fills.filter((f) => f.selector === "#cvv")).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // 6. Without privileged approval authority, worker `vault.grant` is refused (never self-mints!).
    const noAuthHarness = await buildHarness(undefined, undefined, { allowApprovals: false });
    const deniedGrant = await noAuthHarness.host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.grant({
          approvalId: "appr_self_mint",
          kind: "payment",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          frameDocGen: 1,
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(deniedGrant.ok).toBe(true);
    expect((deniedGrant.value as { code: string }).code).toBe("approval_denied");
    expect(noAuthHarness.journal.getApproval("appr_self_mint")).toBeNull();

    // 7. vault.pay without a durable CeremonyJournal fails closed with 0 fills!
    const noJournalAuthority = new BrokerAuthority({ ceremonyGate: new CeremonyGate() });
    const noJournalSess = await noJournalAuthority.open(clientB, async () => ({
      targetId: "nj",
      invoke: async () => ({}),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const noJournalDriver = new SyntheticTrustDriver(
      noJournalAuthority.ceremonyGate,
      noJournalSess,
    );
    const noJournalBridge = new ReplBrokerBridge({
      authority: noJournalAuthority,
      sessionId: noJournalSess,
      principal: clientB,
      driver: noJournalDriver,
      vault: createSyntheticVault(),
    });
    const njRes = await noJournalBridge.dispatch("call_nj", "vault.pay", {
      approvalId: "appr_nj",
      cardId: "card_visa_4242",
      submitIntentId: "intent_nj",
      contextId: noJournalDriver.contextId,
      pageId: noJournalDriver.pageId,
      docGen: 1,
      topOrigin: MERCHANT_ORIGIN,
      recipientFrameOrigin: PCI_ORIGIN,
      framePath: "iframe[name=pci-card]",
      frameDocGen: 1,
      fields: {
        panTarget: {
          kind: "frame",
          frame: {
            framePath: "iframe[name=pci-card]",
            frameOrigin: PCI_ORIGIN,
            frameUrl: `${PCI_ORIGIN}/card-form`,
            frameDocGen: 1,
          },
          selector: "#pan",
        },
        cvvTarget: {
          kind: "frame",
          frame: {
            framePath: "iframe[name=pci-card]",
            frameOrigin: PCI_ORIGIN,
            frameUrl: `${PCI_ORIGIN}/card-form`,
            frameDocGen: 1,
          },
          selector: "#cvv",
        },
        submitTarget: {
          kind: "frame",
          frame: {
            framePath: "iframe[name=pci-card]",
            frameOrigin: PCI_ORIGIN,
            frameUrl: `${PCI_ORIGIN}/card-form`,
            frameDocGen: 1,
          },
          selector: "#pay",
        },
      },
    });
    expect(njRes.ok).toBe(false);
    expect(njRes.error?.code).toBe("journal_unavailable");
    expect(noJournalDriver.fills).toHaveLength(0);
    expect(noJournalDriver.submits).toHaveLength(0);
  });

  it("runs full synthetic login & payment with two pre-subscribed clients, zero secret leaks, post-submit crash recovery, late-completion preservation, and WAL broker restart", async () => {
    const harness = await buildHarness();
    const { dbPath, gate, authority, clientA, clientB, sessionId, driver, host } = harness;

    const clientAEvents: BrokerSessionEvent[] = [];
    const clientBLiveEvents: BrokerSessionEvent[] = [];
    const clientBBufferedEvents: BrokerSessionEvent[] = [];

    gate.subscribe(clientA.clientId, (evt) => clientAEvents.push(evt));
    gate.subscribe(clientB.clientId, (evt) => clientBLiveEvents.push(evt));
    const clientBBuffered = gate.subscribe(
      clientB.clientId,
      (evt) => clientBBufferedEvents.push(evt),
      { buffered: true },
    );

    // Pre-buffer raw secret-bearing events (including real PNG screenshot!) in Client B's queue right before ceremony.
    gate.publishEvent({
      sessionId,
      category: "network",
      timestamp: Date.now(),
      payload: { preBufferedSecret: SYNTHETIC_LOGIN_PASSWORD, preBufferedPan: SYNTHETIC_PAN },
    });
    gate.publishEvent({
      sessionId,
      category: "screenshot",
      timestamp: Date.now(),
      payload: {
        mimeType: "image/png",
        base64: driver.realPngBase64,
        preBufferedCvv: SYNTHETIC_CVV,
      },
    });

    let clientBRefusalDuringCeremony: string | null = null;
    driver.onBeforeType = (target) => {
      if (target.kind === "selector" && target.selector === "#password") {
        try {
          void authority.invoke(clientB, sessionId, "req_spy", "operate_screenshot", {});
        } catch (err) {
          clientBRefusalDuringCeremony = (err as { code?: string }).code ?? "error";
        }
      }
    };

    const loginTurn = await host.eval(`
      const entries = await vault.list();
      const cards = await vault.cards();
      const p = await browser.currentPage();
      const login = await vault.login({
        credentialId: "cred_shop",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        fields: {
          usernameTarget: { kind: "selector", selector: "#email" },
          passwordTarget: { kind: "selector", selector: "#password" },
          submitTarget: { kind: "selector", selector: "#login-submit" },
        },
      });
      const otp = await vault.otp({
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        target: { kind: "selector", selector: "#otp" },
        submitTarget: { kind: "selector", selector: "#otp-submit" },
      });
      const cap = await vault.capture({ name: "receipt_note", origin: ${JSON.stringify(MERCHANT_ORIGIN)}, kind: "note" });
      const fetched = await vault.fetch({ credentialId: "cred_shop", url: "${MERCHANT_ORIGIN}/api/me" });
      let revealCode = null;
      try {
        await vault.reveal({ credentialId: "cred_shop", reason: "test" });
      } catch (e) {
        revealCode = e.code;
      }
      const tempGrant = await vault.grant({
        approvalId: "appr_revokable",
        kind: "submit",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
      });
      const revoked = await vault.revoke({ approvalId: tempGrant.approvalId });
      return { entries, cards, login, otp, cap, fetched, revealCode, revoked };
    `);

    expect(loginTurn.ok).toBe(true);
    expect(clientBRefusalDuringCeremony).toBe("ceremony_active");
    expect((loginTurn.value as { login: { authenticated: boolean } }).login.authenticated).toBe(
      true,
    );
    expect((loginTurn.value as { revealCode: string }).revealCode).toBe("reveal_requires_approval");
    expect((loginTurn.value as { revoked: { revoked: boolean } }).revoked.revoked).toBe(true);
    expect(containsAnySecret(loginTurn)).toBe(false);

    // Pre-buffered events (including PNG screenshot!) in Client B were flushed/dropped on ceremony entry!
    expect(gate.drainSubscriber(clientBBuffered.subscriberId)).toBe(0);
    expect(clientBBufferedEvents).toHaveLength(0);

    // Kill REPL worker right after submit dispatch to simulate post-submit crash.
    driver.onBeforeType = undefined;
    driver.onSubmitDispatched = () => {
      host.killWorker("SIGKILL");
    };

    const payCrashTurn = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_checkout_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        frameDocGen: 1,
        detail: { amountCents: 4999, currency: "USD" },
      });
      return await vault.pay({
        approvalId: "appr_checkout_1",
        cardId: "card_visa_4242",
        submitIntentId: "intent_checkout_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        framePath: "iframe[name=pci-card]",
        frameDocGen: 1,
        amountCents: 4999,
        currency: "USD",
        fields: {
          panTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pan",
          },
          cvvTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#cvv",
          },
          submitTarget: {
            kind: "frame",
            frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pay",
          },
        },
      });
    `);

    expect(payCrashTurn.ok).toBe(false);
    expect(payCrashTurn.error?.code).toBe("worker_disconnected");
    expect(driver.submits).toHaveLength(1);
    expect(driver.submits[0]!.frameOrigin).toBe(PCI_ORIGIN);

    // Late completion MUST NOT overwrite `outcome_unknown` before explicit reconciliation!
    const lateAttempt = harness.journal.markSettled("appr_checkout_1", "succeeded", { late: true });
    expect(lateAttempt?.status).toBe("outcome_unknown");
    expect(lateAttempt?.receipt.reconciliationRequired).toBe(true);
    expect(
      harness.journal
        .listEvents("appr_checkout_1")
        .some((e) => e.eventType === "late_settlement_ignored_while_unknown"),
    ).toBe(true);

    // Respawned REPL worker retries -> MUST get `outcome_unknown` and ZERO duplicate submission!
    driver.onSubmitDispatched = undefined;
    const retryAfterDisconnect = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_checkout_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_checkout_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (err) {
        return { code: err.code, receipt: err.receipt };
      }
    `);

    expect(retryAfterDisconnect.ok).toBe(true);
    const retryInfo = retryAfterDisconnect.value as {
      code: string;
      receipt: { status: string; reconciliationRequired: boolean; dispatchCount: number };
    };
    expect(retryInfo.code).toBe("outcome_unknown");
    expect(retryInfo.receipt.status).toBe("outcome_unknown");
    expect(retryInfo.receipt.reconciliationRequired).toBe(true);
    expect(retryInfo.receipt.dispatchCount).toBe(1);
    expect(driver.submits).toHaveLength(1);

    // Post-ceremony observe scrubs all secrets, and live ceremony events were silenced at production!
    const postReads = await host.eval(`
      const shot = await page.screenshot();
      const obs = await page.observe();
      return { shotPrefix: shot.image.slice(0, 16), obsTitle: obs.title };
    `);
    expect(postReads.ok).toBe(true);
    expect(containsAnySecret(postReads)).toBe(false);

    expect(clientAEvents.slice(2)).toHaveLength(0);
    expect(clientBLiveEvents.slice(2)).toHaveLength(0);
    expect(clientBBufferedEvents).toHaveLength(0);
    expect(gate.stats().suppressedEvents).toBeGreaterThan(0);
    expect(gate.stats().flushedBufferedEvents).toBeGreaterThanOrEqual(2);

    // Broker restart recovery against the SAME SQLite WAL file!
    await host.close();
    harness.journal.close();

    const restartedOperator = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: dbPath,
    });
    openCleanups.push(async () => {
      await restartedOperator.shutdown();
    });

    const recovered = restartedOperator.authority.ceremonyJournal!.getApproval("appr_checkout_1");
    expect(recovered).not.toBeNull();
    expect(recovered!.status).toBe("outcome_unknown");
    expect(recovered!.dispatchCount).toBe(1);
    expect(recovered!.receipt.reconciliationRequired).toBe(true);

    const restartedSessionId = await restartedOperator.openReplSession(clientA, {
      driver,
      vault: harness.vault,
    });
    const restartedHost = new ReplWorkerHost({
      dispatchRpc: async (callId, method, params) => {
        const reply = await restartedOperator.rpc(
          clientA,
          { rpcVersion: 1, sessionId: restartedSessionId, method, params },
          callId,
        );
        return {
          ok: reply.ok,
          ...(reply.ok ? { result: reply.result } : {}),
          ...(reply.error !== undefined ? { error: reply.error } : {}),
          receipt: reply.receipt,
        };
      },
    });
    openHosts.push(restartedHost);

    const retryAfterBrokerRestart = await restartedHost.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_checkout_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_checkout_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (err) {
        return { code: err.code, receipt: err.receipt };
      }
    `);

    expect(retryAfterBrokerRestart.ok).toBe(true);
    const restartedRetryInfo = retryAfterBrokerRestart.value as {
      code: string;
      receipt: { status: string; reconciliationRequired: boolean; dispatchCount: number };
    };
    expect(restartedRetryInfo.code).toBe("outcome_unknown");
    expect(restartedRetryInfo.receipt.status).toBe("outcome_unknown");
    expect(restartedRetryInfo.receipt.reconciliationRequired).toBe(true);
    expect(restartedRetryInfo.receipt.dispatchCount).toBe(1);
    expect(driver.submits).toHaveLength(1);

    const reconciled = restartedOperator.authority.ceremonyJournal!.reconcileOutcome(
      "appr_checkout_1",
      "succeeded",
      "merchant_receipt_confirmed",
    );
    expect(reconciled.status).toBe("succeeded");
    expect(reconciled.receipt.reconciliationRequired).toBe(false);
    expect(reconciled.dispatchCount).toBe(1);
  });

  it("recovers an abruptly crashed broker's in-flight dispatched WAL entry to outcome_unknown on startup", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m0-crash-"));
    tempDirs.push(dir);
    const walPath = join(dir, "abrupt.wal.sqlite");

    const j1 = new CeremonyJournal(walPath);
    const binding = {
      principal: { agentId: "repl-agent", clientId: "client-a" },
      contextId: asOpaqueContextId("ctx_1"),
      pageId: asOpaquePageId("page_1"),
      docGen: asDocumentGeneration(1),
      topOrigin: MERCHANT_ORIGIN,
      recipientFrameOrigin: PCI_ORIGIN,
      frameDocGen: asDocumentGeneration(1),
    };
    j1.recordApproval({ approvalId: "appr_crash_1", kind: "payment", binding });
    const consumed = j1.consumeApprovalAndRecordIntent({
      approvalId: "appr_crash_1",
      kind: "payment",
      submitIntentId: "intent_crash_1",
      binding,
    });
    expect(consumed.ok).toBe(true);
    expect(consumed.ok && consumed.record.status).toBe("dispatched");
    expect(consumed.ok && consumed.record.dispatchCount).toBe(1);
    j1.close();

    const j2 = new CeremonyJournal(walPath);
    openJournals.push(j2);
    const recovered = j2.getApproval("appr_crash_1");
    expect(recovered?.status).toBe("outcome_unknown");
    expect(recovered?.dispatchCount).toBe(1);
    expect(recovered?.receipt.reconciliationRequired).toBe(true);
    expect(j2.listEvents("appr_crash_1").some((e) => e.eventType === "broker_restarted")).toBe(
      true,
    );

    const dup = j2.consumeApprovalAndRecordIntent({
      approvalId: "appr_crash_1",
      kind: "payment",
      submitIntentId: "intent_crash_2",
      binding,
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.reason).toBe("outcome_unknown");
      expect(dup.record?.dispatchCount).toBe(1);
    }
  });
});
