import type { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Frame, Page } from "playwright";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiClient } from "../../../api-client.js";
import { z, type Tool } from "../../../tools/index.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  asOpaqueTargetRef,
  type ClickMethod,
  type DocumentGeneration,
  type FrameTarget,
  type OpaqueDriverTarget,
  type OpaqueFrameInfo,
  type OpaquePageInfo,
  type OpaqueTargetRef,
  type PageCapture,
  type PageHandle,
  type ReplDriverBackend,
} from "../../driver/types.js";
import { OpaqueBrowserDriverAdapter } from "../../driver/adapter.js";
import { BrowserController } from "../../browser.js";
import { CardValueOutputMask } from "../../card-value-output-mask.js";
import { OperatorEvidenceCollector } from "../../operator-evidence.js";
import { finishProvisionSession, startHarnessProvisionSession } from "../../session/lifecycle.js";
import { BrokerAuthority, type BrokerPrincipal } from "../../broker/authority.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { CeremonyGate, type BrokerSessionEvent } from "../../broker/ceremony-gate.js";
import { OperatorBroker } from "../../broker/operator.js";
import { BrokerClient, listenBroker } from "../../broker/transport.js";
import {
  ReplBrokerBridge,
  ReplWorkerHost,
  buildWorkerArgs,
  createWireReplWorkerHost,
  nodePermissionFlagForVersion,
  parsePsCpuTimeMs,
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
  private readonly targetRefs = new Map<
    OpaqueTargetRef,
    { selector: string; frame?: FrameTarget }
  >();
  onBeforeType?: ((target: OpaqueDriverTarget, text: string) => void) | undefined;
  onAfterType?: ((target: OpaqueDriverTarget, text: string) => void) | undefined;
  onEvaluate?: ((expression: string) => void) | undefined;
  onObserve?: (() => Promise<void> | void) | undefined;
  onSubmitDispatched?: ((record: SyntheticSubmitRecord) => Promise<void> | void) | undefined;
  realPngBase64 = "";

  constructor(
    private readonly gate: CeremonyGate,
    private readonly sessionId: string,
  ) {}

  registerTargetRef(
    ref: string,
    target: { selector: string; frame?: FrameTarget },
  ): OpaqueTargetRef {
    const branded = asOpaqueTargetRef(ref);
    this.targetRefs.set(branded, target);
    return branded;
  }

  async resolveTargetRefInfo(
    _page: PageHandle,
    ref: OpaqueTargetRef,
  ): Promise<{ selector: string; frame?: FrameTarget } | null> {
    return this.targetRefs.get(ref) ?? null;
  }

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

  /**
   * Simulate a brand-new replacement <iframe> at the EXACT SAME path, origin,
   * URL, AND starting generation (`frameDocGen = 1`), differing ONLY by its new
   * `frameId` — mirroring how real browser frame replacement starts a new frame counter.
   */
  replacePciFrameWithNewIdSameGen(newFrameId = "frame_pci_replacement"): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci === undefined) return;
    pci.frameId = newFrameId;
    pci.frameOrigin = PCI_ORIGIN;
    pci.frameUrl = `${PCI_ORIGIN}/card-form`;
    pci.frameDocGen = asDocumentGeneration(1);
  }

  detachPciFrame(): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci !== undefined) pci.detached = true;
  }

  restorePciFrame(docGen = 1, frameId = "frame_pci"): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci === undefined) return;
    pci.detached = false;
    pci.frameId = frameId;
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

  async fillOtpGroup(
    _page: PageHandle,
    targets: readonly OpaqueDriverTarget[],
    values: readonly string[],
  ): Promise<void> {
    for (let i = 0; i < targets.length; i += 1) {
      await this.type(targets[i]!, values[i]!, true);
    }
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
    await this.onObserve?.();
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
    await this.onSubmitDispatched?.(record);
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

  it("exercises composed OperatorBroker normal open, OpaqueBrowserDriverAdapter masked PNG screenshots, OperatorEvidenceCollector silencing, and default ApiClient vault bridge", async () => {
    // 1. OpaqueBrowserDriverAdapter implements ReplDriverBackend and enforces explicit handles.
    const rawController = new BrowserController({ humanize: false });
    const rawAdapter: ReplDriverBackend = new OpaqueBrowserDriverAdapter(rawController);
    const badHandle = {
      contextId: asOpaqueContextId("ctx_wrong"),
      pageId: asOpaquePageId("page_missing"),
      docGen: asDocumentGeneration(1),
    };
    await expect(rawAdapter.screenshot(undefined as unknown as PageHandle)).rejects.toThrow(
      "explicit_page_handle_required",
    );
    await expect(rawAdapter.screenshot(badHandle)).rejects.toThrow("stale_page_handle");

    // 2. Real production OperatorEvidenceCollector wired into CeremonyGate silences & drains buffers!
    const unitGate = new CeremonyGate();
    const mask = new CardValueOutputMask();
    mask.register({ pan: SYNTHETIC_PAN, cvv: SYNTHETIC_CVV });
    const evidence = new OperatorEvidenceCollector(mask);
    const detachEvidence = evidence.attachCeremonyGate(unitGate);
    const unbindRawController = rawController.bindCeremonyGate(unitGate);

    evidence.recordScreenshot({ url: MERCHANT_ORIGIN, frame_url: null, full_page: false });
    expect(evidence.read(0).screenshots).toHaveLength(1);

    const lease = unitGate.acquireLease({
      principal: { agentId: "repl-agent", clientId: "client-a" },
      sessionId: "sess-1",
      contextId: asOpaqueContextId("ctx_1"),
      pageId: asOpaquePageId("pg_1"),
      docGen: asDocumentGeneration(1),
      kind: "payment",
    });

    expect(evidence.ceremonySuppressionStats().drained).toBeGreaterThanOrEqual(1);
    expect(() => evidence.read(0)).toThrow("Evidence reads are silenced during ceremony");
    await expect(rawController.screenshot()).rejects.toThrow(
      "screenshot is silenced during an active ceremony",
    );

    evidence.recordScreenshot({ url: PCI_ORIGIN, frame_url: PCI_ORIGIN, full_page: false });
    expect(evidence.ceremonySuppressionStats().suppressed).toBeGreaterThanOrEqual(1);

    unitGate.releaseLease(lease.leaseId);
    expect(evidence.read(0).screenshots).toHaveLength(0);
    detachEvidence();
    unbindRawController();

    // 3. Composed normal `open` broker path over a real Unix socket:
    //    BrokerClient -> `open` -> OperatorBroker -> real BrowserController + OpaqueBrowserDriverAdapter
    //    + durable WAL + OS-confined ReplWorkerHost (`createWireReplWorkerHost`) -> vault.pay + masked PNG!
    const dir = mkdtempSync(join(tmpdir(), "ts-m0-composed-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");
    const walPath = join(dir, "composed.wal.sqlite");
    const rawPngBase64 = await createRealPngBase64();
    const rawPngBuf = Buffer.from(rawPngBase64, "base64");

    const pciFills: Array<{ selector: string; value: string; sealedAttr: boolean }> = [];
    const pciClicks: string[] = [];

    const makeFixtureHandle = (selector: string, frameRef: () => Frame) => {
      let sealedAttr = false;
      return {
        waitForElementState: async () => undefined,
        ownerFrame: async () => frameRef(),
        evaluate: async (fn: (el: unknown, arg?: unknown) => unknown, arg?: unknown) => {
          const src = String(fn);
          if (src.includes("data-ts-sealed-payment")) {
            sealedAttr = true;
            return undefined;
          }
          if (src.includes("labelTexts")) {
            return {
              ariaLabel: null,
              inputValue: null,
              textContent: selector === "#pay" ? "Pay Now" : "",
              labelTexts: [],
            };
          }
          if (src.includes("__trustySquireClickDispatch")) {
            return src.includes("not_dispatched") ? "dispatched" : undefined;
          }
          if (src.includes("isConnected")) return true;
          if (src.includes("inert")) return false;
          const fakeEl = {
            isConnected: true,
            tagName: selector === "#pay" ? "BUTTON" : "INPUT",
            textContent: selector === "#pay" ? "Pay Now" : "",
            value: "",
            parentNode: null,
            getAttribute: () => null,
            closest: () => null,
            setAttribute: (k: string, v: string) => {
              if (k === "data-ts-sealed-payment" && v === "1") sealedAttr = true;
            },
          };
          try {
            return fn(fakeEl, arg);
          } catch {
            return selector === "#pay" ? ["Pay Now"] : [];
          }
        },
        fill: async (val: string) => {
          pciFills.push({ selector, value: val, sealedAttr });
        },
        click: async () => {
          pciClicks.push(selector);
        },
        dispose: async () => undefined,
      };
    };

    let mainFrame!: Frame;
    let pciFrame!: Frame;
    pciFrame = {
      url: () => `${PCI_ORIGIN}/card-form`,
      isDetached: () => false,
      childFrames: () => [],
      parentFrame: () => mainFrame,
      frameElement: async () => ({
        boundingBox: async () => ({ x: 10, y: 10, width: 80, height: 20 }),
        dispose: async () => undefined,
      }),
      evaluate: async () => [{ x: 0, y: 0, width: 80, height: 20 }],
      locator: (selector: string) => ({
        nth: () => ({
          elementHandle: async () => makeFixtureHandle(selector, () => pciFrame),
        }),
        first: () => ({
          elementHandle: async () => makeFixtureHandle(selector, () => pciFrame),
        }),
      }),
    } as unknown as Frame;

    mainFrame = {
      url: () => `${MERCHANT_ORIGIN}/checkout`,
      isDetached: () => false,
      childFrames: () => [pciFrame],
      parentFrame: () => null,
      evaluate: async () => [],
    } as unknown as Frame;

    const fixturePage = {
      url: () => `${MERCHANT_ORIGIN}/checkout`,
      isClosed: () => false,
      mainFrame: () => mainFrame,
      frames: () => [mainFrame, pciFrame],
      on: (() => fixturePage) as unknown as EventEmitter["on"],
      off: (() => fixturePage) as unknown as EventEmitter["off"],
      goto: async () => undefined,
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      locator: () => ({
        first: () => ({
          count: async () => 0,
          isVisible: async () => false,
        }),
        count: async () => 0,
      }),
      screenshot: async (opts?: { type?: string }) => {
        expect(opts?.type).toBe("png");
        return rawPngBuf;
      },
      evaluate: async (_fn: unknown, expr?: string) => ({ evaluatedIn: MERCHANT_ORIGIN, expr }),
      close: async () => undefined,
    } as unknown as Page;

    const fixtureContext = {
      pages: () => [fixturePage],
      newCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: "composed-target-1" } }),
        detach: async () => undefined,
      }),
    };

    const controller = new BrowserController({ humanize: false });
    (controller as unknown as { processOwner: { context: unknown } }).processOwner.context =
      fixtureContext;
    controller.page = fixturePage;
    controller.primaryPage = fixturePage;

    const createdInternalIds: string[] = [];
    const operator = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => createSyntheticVault(),
    });
    const localStartTool: Tool = {
      name: "operate_start",
      description: "Local fixture operate_start for Milestone 0 composed broker test",
      inputSchema: z.object({ service_url: z.string() }).passthrough(),
      handler: async () => {
        const started = await startHarnessProvisionSession(
          {
            browser: controller,
            serviceUrl: `${MERCHANT_ORIGIN}/checkout`,
            initialObservation: "drive",
          },
          {
            observeSession: async () => {
              throw new Error("observeSession unused in drive start");
            },
            compactV2StartMetadata: () => ({}),
          },
        );
        createdInternalIds.push(started.session_id);
        return started;
      },
    } as unknown as Tool;
    Object.defineProperty(operator, "tools", { value: [localStartTool] });

    const listener = await listenBroker(sockPath, operator);
    openCleanups.push(async () => {
      await listener.close();
      await operator.shutdown();
      for (const internalId of createdInternalIds) {
        await finishProvisionSession(internalId).catch(() => undefined);
      }
    });

    const client = await BrokerClient.connect(sockPath);
    openCleanups.push(async () => {
      await client.close();
    });

    // Normal broker `open` constructs the real OpaqueBrowserDriverAdapter, binds CeremonyGate, and attaches WAL!
    const opened = (await client.call("open", {
      serviceUrl: `${MERCHANT_ORIGIN}/checkout`,
      initialObservation: "drive",
    })) as { sessionId: string; observation: unknown };
    expect(opened.sessionId).toBeTruthy();
    expect(opened.observation).toBeTruthy();

    const host = createWireReplWorkerHost(client, opened.sessionId);
    openHosts.push(host);

    const turn = await host.eval(`
      const p = await browser.currentPage();
      const frames = await page.frames();
      const pci = frames.find((f) => f.frameOrigin === ${JSON.stringify(PCI_ORIGIN)});
      let xoErr = null;
      try {
        await page.frame({ frameId: pci.frameId, framePath: pci.framePath }).evaluate("document.cookie");
      } catch (e) {
        xoErr = e.code;
      }
      await vault.grant({
        approvalId: "appr_composed_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: pci.frameOrigin,
        frameId: pci.frameId,
        frameDocGen: pci.frameDocGen,
      });
      const paid = await vault.pay({
        approvalId: "appr_composed_1",
        cardId: "card_visa_4242",
        submitIntentId: "intent_composed_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: pci.frameOrigin,
        frameId: pci.frameId,
        framePath: pci.framePath,
        frameDocGen: pci.frameDocGen,
        fields: {
          panTarget: {
            kind: "frame",
            frame: {
              frameId: pci.frameId,
              framePath: pci.framePath,
              frameOrigin: pci.frameOrigin,
              frameUrl: pci.frameUrl,
              frameDocGen: pci.frameDocGen,
            },
            selector: "#pan",
          },
          cvvTarget: {
            kind: "frame",
            frame: {
              frameId: pci.frameId,
              framePath: pci.framePath,
              frameOrigin: pci.frameOrigin,
              frameUrl: pci.frameUrl,
              frameDocGen: pci.frameDocGen,
            },
            selector: "#cvv",
          },
          submitTarget: {
            kind: "frame",
            frame: {
              frameId: pci.frameId,
              framePath: pci.framePath,
              frameOrigin: pci.frameOrigin,
              frameUrl: pci.frameUrl,
              frameDocGen: pci.frameDocGen,
            },
            selector: "#pay",
          },
        },
      });
      const shot = await page.screenshot();
      return { pciFrameId: pci.frameId, xoErr, paid, shotBase64: shot.image };
    `);

    expect(turn.error).toBeUndefined();
    expect(turn.ok).toBe(true);
    const composed = turn.value as {
      pciFrameId: string;
      xoErr: string;
      paid: { submitted: boolean; approvalId: string; dispatchCount: number };
      shotBase64: string;
    };
    expect(composed.xoErr).toBe("cross_origin_frame_evaluate_blocked");
    expect(composed.paid).toMatchObject({
      submitted: true,
      approvalId: "appr_composed_1",
      dispatchCount: 1,
    });
    expect(pciFills.map((f) => [f.selector, f.value, f.sealedAttr])).toEqual([
      ["#pan", SYNTHETIC_PAN, true],
      ["#cvv", SYNTHETIC_CVV, true],
    ]);
    expect(pciClicks).toEqual(["#pay"]);

    const walRec = operator.authority.ceremonyJournal?.getApproval("appr_composed_1");
    expect(walRec?.status).toBe("succeeded");
    expect(walRec?.frameId).toBe(composed.pciFrameId);

    // Verify `OpaqueBrowserDriverAdapter.screenshot(page)` returned REAL masked PNG bytes!
    const maskedPngBuf = Buffer.from(composed.shotBase64, "base64");
    expect(maskedPngBuf.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    const meta = await sharp(maskedPngBuf).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(120);
    expect(meta.height).toBe(40);
    const { data } = await sharp(maskedPngBuf).raw().toBuffer({ resolveWithObject: true });
    const insideIdx = (20 * 120 + 20) * 4;
    const outsideIdx = (2 * 120 + 2) * 4;
    expect([data[insideIdx], data[insideIdx + 1], data[insideIdx + 2]]).toEqual([232, 232, 232]);
    expect([data[outsideIdx], data[outsideIdx + 1], data[outsideIdx + 2]]).toEqual([24, 48, 96]);

    // 4. Verify normal `open` WITHOUT a custom replVaultProviderFactory uses the ApiClient-backed
    //    vault provider (not an empty stub) for `vault.list()` and `vault.cards()`.
    const defaultSockPath = join(dir, "default-broker.sock");
    const defaultOp = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: join(dir, "default.wal.sqlite"),
      apiFactory: () =>
        ({
          listCredentials: async () => ({
            credentials: [
              {
                id: "api_cred_1",
                service: "ShopAPI",
                label: "ShopAPI",
                type: "login",
                login_hosts: [MERCHANT_ORIGIN],
                signin_url: `${MERCHANT_ORIGIN}/login`,
              },
            ],
          }),
          listPaymentCards: async () => [
            { id: "api_card_1", brand: "mastercard", last4: "5555", label: "Ops Card" },
          ],
        }) as unknown as ApiClient,
    });
    Object.defineProperty(defaultOp, "tools", { value: [localStartTool] });
    const defaultListener = await listenBroker(defaultSockPath, defaultOp);
    openCleanups.push(async () => {
      await defaultListener.close();
      await defaultOp.shutdown();
    });
    const defaultClient = await BrokerClient.connect(defaultSockPath);
    openCleanups.push(async () => {
      await defaultClient.close();
    });
    const defaultOpened = (await defaultClient.call("open", {
      serviceUrl: `${MERCHANT_ORIGIN}/checkout`,
      initialObservation: "drive",
      account: {
        accountId: "acct_1",
        agentSessionToken: "tok_1",
        apiBaseUrl: "https://api.invalid",
      },
    })) as { sessionId: string };
    const defaultHost = createWireReplWorkerHost(defaultClient, defaultOpened.sessionId);
    openHosts.push(defaultHost);
    const metaTurn = await defaultHost.eval(`
      return {
        creds: await vault.list(),
        cards: await vault.cards(),
      };
    `);
    expect(metaTurn.ok).toBe(true);
    expect(metaTurn.value).toMatchObject({
      creds: [{ id: "api_cred_1", service: "ShopAPI" }],
      cards: [{ cardId: "api_card_1", brand: "mastercard", last4: "5555" }],
    });
  });

  it("routes versioned REPL RPCs and request cancellation through OperatorBroker over a real broker Unix socket with durable WAL", async () => {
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

    // Attach ReplWorkerHost directly to the broker wire `rpc` method via the first-class helper
    // with NO custom onDisconnect callback (exercising the default wire abort + WAL receipt path!).
    const host = createWireReplWorkerHost(client, sessionId);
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
        frameId: "frame_pci",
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
        frameId: "frame_pci",
        framePath: "iframe[name=pci-card]",
        frameDocGen: 1,
        fields: {
          panTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pan",
          },
          cvvTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#cvv",
          },
          submitTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pay",
          },
        },
      });
      return { cardCount: cards.length, xoErr, paid };
    `);

    expect(turn.error).toBeUndefined();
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

    // Wire post-submit worker-death crash & retry via `createWireReplWorkerHost` (NO custom onDisconnect!):
    // Hold the underlying browser submit open across the crash:
    // 1. The interrupted caller receives the durable WAL `outcome_unknown` receipt PROMPTLY while the
    //    browser submit is still running.
    // 2. While the interrupted submit remains unsettled, NO second ceremony can start secret work!
    // 3. Once the held submit settles, subsequent ceremonies proceed cleanly and retries still submit 0 times.
    let releaseHeldSubmit!: () => void;
    const heldSubmitGate = new Promise<void>((r) => {
      releaseHeldSubmit = r;
    });
    let heldSubmitSettledAt = 0;
    driver.onSubmitDispatched = async () => {
      host.killWorker("SIGKILL");
      await heldSubmitGate;
      heldSubmitSettledAt = performance.now();
    };
    const wireCrashTurn = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_wire_crash_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        frameId: "frame_pci",
        frameDocGen: 1,
      });
      return await vault.pay({
        approvalId: "appr_wire_crash_1",
        cardId: "card_visa_4242",
        submitIntentId: "intent_wire_crash_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
        frameId: "frame_pci",
        framePath: "iframe[name=pci-card]",
        frameDocGen: 1,
        fields: {
          panTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pan",
          },
          cvvTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#cvv",
          },
          submitTarget: {
            kind: "frame",
            frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
            selector: "#pay",
          },
        },
      });
    `);
    driver.onSubmitDispatched = undefined;
    // Prompt return while the browser submit is STILL held open!
    expect(heldSubmitSettledAt).toBe(0);
    expect(wireCrashTurn.ok).toBe(false);
    expect(wireCrashTurn.error?.code).toBe("outcome_unknown");
    expect(
      wireCrashTurn.receipts.some(
        (r) =>
          r.approvalId === "appr_wire_crash_1" &&
          r.status === "outcome_unknown" &&
          r.reconciliationRequired === true &&
          r.dispatchCount === 1,
      ),
    ).toBe(true);
    expect(operator.authority.ceremonyJournal?.getApproval("appr_wire_crash_1")?.status).toBe(
      "outcome_unknown",
    );

    // While the interrupted browser submit is STILL open, a second ceremony CANNOT start secret work:
    // (a) Short drain timeout fails closed with `ceremony_drain_timeout` and 0 secret work.
    let blockedCeremonyRan = false;
    await expect(
      operator.authority.runExclusiveCeremony(
        {
          principal: clientPrincipal,
          sessionId,
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          kind: "login",
        },
        async () => {
          blockedCeremonyRan = true;
        },
        { mutationDrainTimeoutMs: 70 },
      ),
    ).rejects.toThrow(/did not settle/);
    expect(blockedCeremonyRan).toBe(false);

    // (b) A live second ceremony (`vault.login` over RPC) waits until the held submit settles!
    const fillsBeforeSecondCeremony = driver.fills.length;
    let secondCeremonyStartedAt = 0;
    const secondCeremonyPromise = operator.authority.runExclusiveCeremony(
      {
        principal: clientPrincipal,
        sessionId,
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        kind: "login",
      },
      async () => {
        secondCeremonyStartedAt = performance.now();
      },
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(secondCeremonyStartedAt).toBe(0);
    expect(driver.fills).toHaveLength(fillsBeforeSecondCeremony);
    releaseHeldSubmit();
    await secondCeremonyPromise;
    expect(heldSubmitSettledAt).toBeGreaterThan(0);
    expect(secondCeremonyStartedAt).toBeGreaterThanOrEqual(heldSubmitSettledAt);

    // Respawned wire worker retries the interrupted payment -> still `outcome_unknown` and ZERO duplicate submit!
    const wireRetryTurn = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_wire_crash_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_wire_crash_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          frameId: "frame_pci",
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code, receipt: e.receipt };
      }
    `);
    expect(wireRetryTurn.ok).toBe(true);
    expect(wireRetryTurn.value).toMatchObject({
      code: "outcome_unknown",
      receipt: {
        approvalId: "appr_wire_crash_1",
        status: "outcome_unknown",
        reconciliationRequired: true,
        dispatchCount: 1,
      },
    });
    expect(driver.submits.filter((s) => s.approvalId === "appr_wire_crash_1")).toHaveLength(1);

    // Wire disconnect recovery edge cases (single shared deadline + independent receipt retention):
    // (a) Stalled `abort` acknowledgement MUST NOT hang the interrupted turn after its wall timer clears!
    const stalledAbortClient = {
      call: async () => await new Promise(() => {}),
      abort: async () => await new Promise(() => {}),
    } as unknown as BrokerClient;
    const stalledAbortHost = createWireReplWorkerHost(stalledAbortClient, "sess_stalled_abort", {
      disconnectRecoveryTimeoutMs: 120,
    });
    openHosts.push(stalledAbortHost);
    const stalledAbortStart = performance.now();
    const stalledAbortTurn = await stalledAbortHost.eval(`await browser.pages();`, {
      wallTimeoutMs: 100,
    });
    const stalledAbortElapsed = performance.now() - stalledAbortStart;
    expect(stalledAbortTurn.ok).toBe(false);
    expect(stalledAbortTurn.error?.code).toBe("turn_timeout");
    expect(stalledAbortElapsed).toBeLessThan(2_000);

    // (b) When ONE sibling RPC reply stalls forever during disconnect recovery, durable WAL receipts
    //     returned by OTHER calls MUST still be preserved!
    let resolveFastPay!: (reply: unknown) => void;
    let bothInFlight!: () => void;
    const bothInFlightPromise = new Promise<void>((r) => {
      bothInFlight = r;
    });
    let seenCalls = 0;
    let fastPayCallId = "";
    const partialStallClient = {
      call: async (_method: string, params: Record<string, unknown>, id: string) => {
        seenCalls += 1;
        if (seenCalls === 2) bothInFlight();
        if (params.method === "vault.pay") {
          fastPayCallId = id;
          return await new Promise((resolve) => {
            resolveFastPay = resolve;
          });
        }
        // Sibling RPC stalls forever!
        return await new Promise(() => {});
      },
      abort: async (requestId: string) => {
        if (requestId === fastPayCallId) {
          resolveFastPay({
            rpcVersion: 1,
            ok: false,
            error: { code: "outcome_unknown", message: "Interrupted after WAL commit" },
            receipt: {
              version: 1,
              callId: requestId,
              method: "vault.pay",
              status: "outcome_unknown",
              code: "outcome_unknown",
              message: "Interrupted after WAL commit",
              principal: clientPrincipal,
              approvalId: "appr_sibling_stall_1",
              submitIntentId: "intent_sibling_stall_1",
              dispatchCount: 1,
              reconciliationRequired: true,
              startedAt: Date.now(),
              finishedAt: Date.now(),
            },
          });
          return;
        }
        // Sibling abort acknowledgement ALSO stalls forever!
        await new Promise(() => {});
      },
    } as unknown as BrokerClient;
    const partialStallHost = createWireReplWorkerHost(partialStallClient, "sess_partial_stall", {
      disconnectRecoveryTimeoutMs: 120,
    });
    openHosts.push(partialStallHost);
    const partialStallEval = partialStallHost.eval(`
      await Promise.all([
        page.evaluate("stalled"),
        vault.pay({
          approvalId: "appr_sibling_stall_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_sibling_stall_1",
          contextId: "ctx_1",
          pageId: "pg_1",
          docGen: 1,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          frameId: "frame_pci",
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: { kind: "frame", frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameDocGen: 1 }, selector: "#pan" },
            cvvTarget: { kind: "frame", frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameDocGen: 1 }, selector: "#cvv" },
            submitTarget: { kind: "frame", frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameDocGen: 1 }, selector: "#pay" },
          },
        }),
      ]);
    `);
    await bothInFlightPromise;
    partialStallHost.killWorker("SIGKILL");
    const partialStallTurn = await partialStallEval;
    expect(partialStallTurn.ok).toBe(false);
    expect(partialStallTurn.error?.code).toBe("outcome_unknown");
    expect(
      partialStallTurn.receipts.some(
        (r) =>
          r.approvalId === "appr_sibling_stall_1" &&
          r.status === "outcome_unknown" &&
          r.reconciliationRequired === true &&
          r.dispatchCount === 1,
      ),
    ).toBe(true);

    // Verify request cancellation propagates through OperatorBroker.rpc() and halts BEFORE browser writes!
    let resolveLookupGate!: () => void;
    const lookupGate = new Promise<void>((r) => {
      resolveLookupGate = r;
    });
    let lookupStarted!: () => void;
    const lookupStartedPromise = new Promise<void>((r) => {
      lookupStarted = r;
    });
    const cancelDriver = new SyntheticTrustDriver(operator.authority.ceremonyGate, "cancel-sess");
    const cancelVault: ReplVaultProvider = {
      ...createSyntheticVault(),
      resolveLoginSecret: async () => {
        lookupStarted();
        await lookupGate;
        return { username: "buyer@example.com", password: SYNTHETIC_LOGIN_PASSWORD };
      },
    };
    const cancelSessionId = await operator.openReplSession(clientPrincipal, {
      driver: cancelDriver,
      vault: cancelVault,
    });
    const cancelCall = operator.withRegisteredRequest(
      clientPrincipal,
      "req_cancel_login",
      async (signal) =>
        await operator.rpc(
          clientPrincipal,
          {
            rpcVersion: 1,
            sessionId: cancelSessionId,
            method: "vault.login",
            params: {
              credentialId: "cred_shop",
              contextId: cancelDriver.contextId,
              pageId: cancelDriver.pageId,
              docGen: cancelDriver.docGen,
              topOrigin: MERCHANT_ORIGIN,
              fields: {
                usernameTarget: { kind: "selector", selector: "#email" },
                passwordTarget: { kind: "selector", selector: "#password" },
              },
            },
          },
          "req_cancel_login",
          signal,
        ),
    );
    await lookupStartedPromise;
    expect(operator.cancel(clientPrincipal, "req_cancel_login")).toBe(true);
    resolveLookupGate();
    const cancelledRes = await cancelCall;
    expect(cancelledRes.ok).toBe(false);
    expect(cancelledRes.error?.code).toBe("cancelled");
    expect(cancelDriver.fills).toHaveLength(0);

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

    // 4. Combined output + return value + receipts byte cap strictly obeys configured maxOutputBytes (512).
    const loud = await host.eval(`
      console.log("X".repeat(2048));
      return "Y".repeat(2048);
    `);
    expect(loud.ok).toBe(true);
    expect(loud.outputTruncated).toBe(true);
    const loudTotalBytes =
      Buffer.byteLength(loud.output, "utf8") +
      (loud.value === undefined ? 0 : Buffer.byteLength(JSON.stringify(loud.value), "utf8")) +
      Buffer.byteLength(JSON.stringify(loud.receipts), "utf8");
    expect(loudTotalBytes).toBeLessThanOrEqual(512);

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

    // 12. Fail closed when no OS confinement backend is available!
    const unconfinedHost = new ReplWorkerHost({
      detectOsSandboxOverride: () => null,
      dispatchRpc: async () => {
        throw new Error("should never spawn unconfined");
      },
    });
    openHosts.push(unconfinedHost);
    const unconfinedRes = await unconfinedHost.eval(`return 1;`);
    expect(unconfinedRes.ok).toBe(false);
    expect(unconfinedRes.error?.code).toBe("worker_confinement_unavailable");

    // 13. macOS `ps -o time=` CPU accounting parser handles MM:SS.ss, HH:MM:SS, and D-HH:MM:SS.
    expect(parsePsCpuTimeMs("0:01.25")).toBe(1250);
    expect(parsePsCpuTimeMs("02:03.50")).toBe(123500);
    expect(parsePsCpuTimeMs("01:02:03")).toBe(3723000);
    expect(parsePsCpuTimeMs("1-00:02:03")).toBe(86523000);

    // 14. Aggregate output budget strictly caps combined `output` + `value` + `receipts` bytes to configured limit!
    const receiptBudgetHarness = await buildHarness(undefined, {
      maxOutputBytes: 420,
    });
    const manyReceiptsTurn = await receiptBudgetHarness.host.eval(`
      for (let i = 0; i < 6; i++) {
        await browser.pages();
      }
      return { ok: true, pad: "Z".repeat(300) };
    `);
    expect(manyReceiptsTurn.ok).toBe(true);
    expect(manyReceiptsTurn.outputTruncated).toBe(true);
    const totalSerializedBytes =
      Buffer.byteLength(manyReceiptsTurn.output, "utf8") +
      (manyReceiptsTurn.value === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(manyReceiptsTurn.value), "utf8")) +
      Buffer.byteLength(JSON.stringify(manyReceiptsTurn.receipts), "utf8");
    expect(totalSerializedBytes).toBeLessThanOrEqual(420);

    // 15. Tight configured cap (64 bytes, smaller than a single receipt!) holds on BOTH normal AND interrupted exits!
    const tinyCapHarness = await buildHarness(undefined, {
      maxOutputBytes: 64,
    });
    const tinyOkTurn = await tinyCapHarness.host.eval(`
      await browser.pages();
      return "ok";
    `);
    expect(tinyOkTurn.ok).toBe(true);
    expect(tinyOkTurn.outputTruncated).toBe(true);
    expect(tinyOkTurn.receipts).toHaveLength(0);
    const tinyOkBytes =
      Buffer.byteLength(tinyOkTurn.output, "utf8") +
      (tinyOkTurn.value === undefined
        ? 0
        : Buffer.byteLength(JSON.stringify(tinyOkTurn.value), "utf8")) +
      Buffer.byteLength(JSON.stringify(tinyOkTurn.receipts), "utf8");
    expect(tinyOkBytes).toBeLessThanOrEqual(64);

    const tinyInterruptedTurn = await tinyCapHarness.host.eval(
      `
      await browser.pages();
      await new Promise(() => {});
    `,
      { wallTimeoutMs: 150 },
    );
    expect(tinyInterruptedTurn.ok).toBe(false);
    expect(tinyInterruptedTurn.error?.code).toBe("turn_timeout");
    expect(tinyInterruptedTurn.outputTruncated).toBe(true);
    expect(tinyInterruptedTurn.receipts).toHaveLength(0);
    const tinyInterruptedBytes =
      Buffer.byteLength(tinyInterruptedTurn.output, "utf8") +
      Buffer.byteLength(JSON.stringify(tinyInterruptedTurn.receipts), "utf8");
    expect(tinyInterruptedBytes).toBeLessThanOrEqual(64);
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
        // Even the lease holder itself CANNOT bypass the ceremony fence with direct commands!
        expect(() =>
          authority.invoke(clientA, sessA, "req_holder_bypass", "operate_click", {}),
        ).toThrow(/ceremony/);
      },
    );
    expect(clientBDispatchedDuringCeremony).toBe(false);

    // Already-dispatched mutation that does NOT stop immediately upon abort MUST be drained
    // to settlement BEFORE `runExclusiveCeremony` begins secret work!
    let slowMutationEntered!: () => void;
    const slowMutationEnteredPromise = new Promise<void>((r) => {
      slowMutationEntered = r;
    });
    let slowMutationSawAbort = false;
    let slowMutationFinishedAt = 0;
    let ceremonyWorkStartedAt = 0;
    const sessSlow = await authority.open(clientB, async () => ({
      targetId: "slow-mut-target",
      invoke: async (name, _args, signal) => {
        if (name === "operate_type") {
          slowMutationEntered();
          // Intentionally ignore the abort signal for 90ms to simulate an already-dispatched
          // driver mutation finishing its current browser operation before settling.
          await new Promise((r) => setTimeout(r, 90));
          slowMutationSawAbort = signal.aborted;
          slowMutationFinishedAt = performance.now();
          return { typed: true };
        }
        return {};
      },
      close: async () => true,
      orphan: async () => undefined,
    }));

    const slowMutationPromise = authority.invoke(
      clientB,
      sessSlow,
      "req_slow_mut",
      "operate_type",
      {},
    );
    await slowMutationEnteredPromise;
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
        ceremonyWorkStartedAt = performance.now();
      },
    );
    await expect(slowMutationPromise).rejects.toThrow(/ceremony/);
    expect(slowMutationSawAbort).toBe(true);
    expect(slowMutationFinishedAt).toBeGreaterThan(0);
    expect(ceremonyWorkStartedAt).toBeGreaterThanOrEqual(slowMutationFinishedAt);

    // A wedged dispatched mutation that never settles fails the ceremony CLOSED before any secret work!
    let releaseWedged!: () => void;
    const wedgedGate = new Promise<void>((r) => {
      releaseWedged = r;
    });
    let wedgedEntered!: () => void;
    const wedgedEnteredPromise = new Promise<void>((r) => {
      wedgedEntered = r;
    });
    const sessWedged = await authority.open(clientB, async () => ({
      targetId: "wedged-mut-target",
      invoke: async () => {
        wedgedEntered();
        await wedgedGate;
        return {};
      },
      close: async () => true,
      orphan: async () => undefined,
    }));
    const wedgedMutation = authority.invoke(clientB, sessWedged, "req_wedged", "operate_click", {});
    await wedgedEnteredPromise;
    let ceremonyRanDespiteWedge = false;
    await expect(
      authority.runExclusiveCeremony(
        {
          principal: clientA,
          sessionId: sessA,
          contextId: driver.contextId,
          pageId: driver.pageId,
          docGen: driver.docGen,
          kind: "payment",
        },
        async () => {
          ceremonyRanDespiteWedge = true;
        },
        { mutationDrainTimeoutMs: 60 },
      ),
    ).rejects.toThrow(/did not settle/);
    expect(ceremonyRanDespiteWedge).toBe(false);
    releaseWedged();
    await expect(wedgedMutation).rejects.toThrow(/ceremony/);

    // Overlapping read started BEFORE a ceremony and finishing AFTER the ceremony releases
    // MUST fail delivery via `ceremonyEpoch` check!
    let observeEntered!: () => void;
    const observeEnteredPromise = new Promise<void>((r) => {
      observeEntered = r;
    });
    let releaseObserve!: () => void;
    const observeGate = new Promise<void>((r) => {
      releaseObserve = r;
    });
    driver.onObserve = async () => {
      observeEntered();
      await observeGate;
    };
    const overlappingReadTurn = host.eval(`
      try {
        await page.observe();
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    await observeEnteredPromise;
    await authority.runExclusiveCeremony(
      {
        principal: clientA,
        sessionId: sessA,
        contextId: driver.contextId,
        pageId: driver.pageId,
        docGen: driver.docGen,
        kind: "payment",
      },
      async () => undefined,
    );
    releaseObserve();
    driver.onObserve = undefined;
    const overlapResult = await overlappingReadTurn;
    expect(overlapResult.ok).toBe(true);
    expect((overlapResult.value as { code: string }).code).toBe("ceremony_active");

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
        frameId: "frame_pci",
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

    // 2b. Opaque target ref pointing to a mismatched stored frame (main doc) is ALSO rejected with 0 fills!
    driver.registerTargetRef("ref_main_spoof", { selector: "#stolen-cvv" });
    const mismatchedOpaqueRef = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_opaque_ref_mismatch_1",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
          frameId: "frame_pci",
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: { kind: "ref", ref: "ref_main_spoof" },
            submitTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pay",
            },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(mismatchedOpaqueRef.ok).toBe(true);
    expect((mismatchedOpaqueRef.value as { code: string }).code).toBe("target_binding_mismatch");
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

    // 4. SAME-ORIGIN, SAME-PATH, SAME-GENERATION (frameDocGen = 1!) replacement iframe with a new frameId:
    //    (a) Pre-fill replacement: even if caller omits frameId on vault.pay, WAL approval pinned "frame_pci" -> 0 fills!
    driver.replacePciFrameWithNewIdSameGen("frame_pci_replaced_pre");
    const sameGenPreReplaced = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_samegen_pre_1",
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
    expect(sameGenPreReplaced.ok).toBe(true);
    expect((sameGenPreReplaced.value as { code: string }).code).toBe("binding_mismatch");
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    //    (b) MID-FILL same-origin, same-path, SAME-GENERATION (frameDocGen = 1!) replacement between PAN and CVV:
    //        The ceremony locked the original frameId ("frame_pci") on initial resolution, so it rejects the
    //        replacement with `frame_replaced_mid_fill` (0 CVV fills, 0 submits)!
    driver.restorePciFrame(1, "frame_pci");
    driver.onAfterType = (target) => {
      if (target.kind === "frame" && target.selector === "#pan") {
        driver.replacePciFrameWithNewIdSameGen("frame_pci_replaced_mid");
      }
    };
    const sameGenMidReplaced = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_pin_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_samegen_mid_1",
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
    expect(sameGenMidReplaced.ok).toBe(true);
    expect((sameGenMidReplaced.value as { code: string }).code).toBe("frame_replaced_mid_fill");
    expect(driver.fills.filter((f) => f.selector === "#cvv")).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);
    driver.onAfterType = undefined;

    // 4c. SAME-ORIGIN frame navigation (bumped frameDocGen 1 -> 2 on same frameId): MUST abort with 0 new fills!
    const fillsBeforeNav = driver.fills.length;
    driver.restorePciFrame(1, "frame_pci");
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
          frameId: "frame_pci",
          framePath: "iframe[name=pci-card]",
          frameDocGen: 1,
          fields: {
            panTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#pan",
            },
            cvvTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
              selector: "#cvv",
            },
            submitTarget: {
              kind: "frame",
              frame: { frameId: "frame_pci", framePath: "iframe[name=pci-card]", frameOrigin: ${JSON.stringify(PCI_ORIGIN)}, frameUrl: "${PCI_ORIGIN}/card-form", frameDocGen: 1 },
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
    expect(driver.fills).toHaveLength(fillsBeforeNav);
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
        frameId: "frame_pci",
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
    // The interrupted caller receives the durable WAL `outcome_unknown` receipt directly!
    expect(payCrashTurn.error?.code).toBe("outcome_unknown");
    expect(
      payCrashTurn.receipts.some(
        (r) =>
          r.approvalId === "appr_checkout_1" &&
          r.status === "outcome_unknown" &&
          r.reconciliationRequired === true &&
          r.dispatchCount === 1,
      ),
    ).toBe(true);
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
      frameId: "frame_pci",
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
    expect(recovered?.frameId).toBe("frame_pci");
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
