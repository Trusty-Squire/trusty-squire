import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiClient } from "../../../api-client.js";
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
  onResolveCardSecret?: () => Promise<void> | void;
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
      if (opts?.onResolveCardSecret !== undefined) {
        await opts.onResolveCardSecret();
      }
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
    vaultOpts?: {
      allowApprovals?: boolean;
      onResolveCardSecret?: () => Promise<void> | void;
    },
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

  it("exercises composed OperatorBroker Unix-socket RPC with WAL durability, cross-origin evaluate blocking, and ApiClient-backed default vault provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-m0-composed-"));
    tempDirs.push(dir);
    const sockPath = join(dir, "broker.sock");
    const walPath = join(dir, "composed.wal.sqlite");

    const operator = new OperatorBroker({
      registryBaseUrl: "https://registry.invalid",
      ceremonyJournalPath: walPath,
      replVaultProviderFactory: () => createSyntheticVault(),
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

    const synthDriver = new SyntheticTrustDriver(operator.authority.ceremonyGate, "composed-sess");
    synthDriver.realPngBase64 = await createRealPngBase64();
    const sessionId = await operator.openReplSession(
      { agentId: "wire-agent", clientId: "wire-client" },
      { driver: synthDriver },
    );
    // Test wire execution directly via operator.rpc through BrokerClient by opening on the wire principal:
    const wirePrincipal: BrokerPrincipal = { agentId: "wire-principal", clientId: "wire-c" };
    const wireDriver = new SyntheticTrustDriver(operator.authority.ceremonyGate, "wire-sess");
    wireDriver.realPngBase64 = await createRealPngBase64();
    const wireSessionId = await operator.openReplSession(wirePrincipal, { driver: wireDriver });

    const directHost = new ReplWorkerHost({
      bridge: new ReplBrokerBridge({
        authority: operator.authority,
        sessionId: wireSessionId,
        principal: wirePrincipal,
        driver: wireDriver,
        vault: createSyntheticVault(),
        ...(operator.authority.ceremonyJournal !== undefined
          ? { journal: operator.authority.ceremonyJournal }
          : {}),
      }),
    });
    openHosts.push(directHost);

    const turn = await directHost.eval(`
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
    expect(wireDriver.fills.map((f) => [f.selector, f.text, f.sealed])).toEqual([
      ["#pan", SYNTHETIC_PAN, true],
      ["#cvv", SYNTHETIC_CVV, true],
    ]);
    expect(wireDriver.submits).toHaveLength(1);
    expect(sessionId).toBeTruthy();

    const walRec = operator.authority.ceremonyJournal?.getApproval("appr_composed_1");
    expect(walRec?.status).toBe("succeeded");
    expect(walRec?.frameId).toBe(composed.pciFrameId);

    const pngBuf = Buffer.from(composed.shotBase64, "base64");
    expect(pngBuf.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    // Verify default ApiClient-backed vault provider works over Unix socket RPC (`vault.list` + `vault.cards`).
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
    const defaultListener = await listenBroker(defaultSockPath, defaultOp);
    openCleanups.push(async () => {
      await defaultListener.close();
      await defaultOp.shutdown();
    });
    const defaultClient = await BrokerClient.connect(defaultSockPath);
    openCleanups.push(async () => {
      await defaultClient.close();
    });
    const listRes = (await defaultClient.call("rpc", {
      rpcVersion: 1,
      method: "vault.list",
      params: {},
      account: {
        accountId: "acct_1",
        agentSessionToken: "tok_1",
        apiBaseUrl: "https://api.invalid",
      },
    })) as { ok: boolean; result: unknown };
    const cardsRes = (await defaultClient.call("rpc", {
      rpcVersion: 1,
      method: "vault.cards",
      params: {},
      account: {
        accountId: "acct_1",
        agentSessionToken: "tok_1",
        apiBaseUrl: "https://api.invalid",
      },
    })) as { ok: boolean; result: unknown };
    expect(listRes.ok).toBe(true);
    expect(listRes.result).toMatchObject([{ id: "api_cred_1", service: "ShopAPI" }]);
    expect(cardsRes.ok).toBe(true);
    expect(cardsRes.result).toMatchObject([
      { cardId: "api_card_1", brand: "mastercard", last4: "5555" },
    ]);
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

  it("defaults observation to ax and carries large full observations back to the worker", async () => {
    const { host, driver } = await buildHarness();
    const capture = await driver.observe();
    const dynamics = "A".repeat(320 * 1024);
    const observe = vi.spyOn(driver, "observe")
      .mockResolvedValueOnce(capture)
      .mockResolvedValueOnce({ ...capture, dynamics });
    const result = await host.eval(`
      const compact = await page.observe();
      const full = await page.observe({ mode: "full" });
      return [JSON.stringify(compact).length, full.dynamics.length];
    `);
    expect(result.ok).toBe(true);
    expect(result.value).toEqual([expect.any(Number), dynamics.length]);
    expect((result.value as number[])[0]).toBeLessThanOrEqual(64 * 1024);
    expect(observe).toHaveBeenNthCalledWith(1, expect.anything(), undefined, "ax");
    expect(observe).toHaveBeenNthCalledWith(2, expect.anything(), undefined, "full");
  });

  it("keeps the worker alive after a reply exceeds its configured cap", async () => {
    const { host, driver } = await buildHarness(undefined, { maxReplyFrameBytes: 2048 });
    await host.eval('return true');
    const pid = host.workerPid;
    vi.spyOn(driver, "evaluate").mockResolvedValue("x".repeat(4096));
    const result = await host.eval(`
      try { await page.evaluate("document.title"); }
      catch (error) { return error.code; }
    `);
    expect(result.value).toBe("ipc_frame_too_large");
    expect(result.workerRespawned).not.toBe(true);
    expect((await host.eval("return true")).value).toBe(true);
    expect(host.workerPid).toBe(pid);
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

    const bigRpc = await host.eval(`
      try { await page.evaluate("A".repeat(16 * 1024)); }
      catch (error) { return error.code; }
    `);
    expect(bigRpc.value).toBe("ipc_frame_too_large");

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

  it("distinguishes pre-dispatch ceremony fences (dispatchCount: 0) from post-dispatch delivery fences (reconciliationRequired: true)", async () => {
    const { bridge, authority, driver } = await buildHarness();
    const otherPrincipal = { agentId: "other-agent", clientId: "client-b" };
    const leaseReq = {
      kind: "capture" as const,
      principal: otherPrincipal,
      sessionId: "sess_other",
      contextId: asOpaqueContextId("ctx_other"),
      pageId: asOpaquePageId("page_other"),
      docGen: asDocumentGeneration(1),
    };

    // 1. Pre-dispatch ceremony fence: active lease blocks `page.click` before driver dispatch.
    const lease = authority.ceremonyGate.acquireLease(leaseReq);
    const preDispatch = await bridge.dispatch("call_pre_fence", "page.click", {
      target: { kind: "selector", selector: "#create" },
    });
    authority.ceremonyGate.releaseLease(lease.leaseId);

    expect(preDispatch.ok).toBe(false);
    expect(preDispatch.error?.code).toBe("ceremony_active");
    expect(preDispatch.receipt.status).toBe("refused");
    expect(preDispatch.receipt.code).toBe("ceremony_active");
    expect(preDispatch.receipt.dispatchCount).toBe(0);
    expect(preDispatch.receipt.reconciliationRequired).toBeUndefined();

    // 2. Post-dispatch delivery fence: a ceremony epoch advances while `driver.click` executes.
    const origClick = driver.click.bind(driver);
    let clickDispatches = 0;
    driver.click = async (...args: Parameters<typeof driver.click>) => {
      clickDispatches += 1;
      const result = await origClick(...args);
      const midLease = authority.ceremonyGate.acquireLease(leaseReq);
      authority.ceremonyGate.releaseLease(midLease.leaseId);
      return result;
    };
    const deliveryFenced = await bridge.dispatch("call_delivery_fence", "page.click", {
      target: { kind: "selector", selector: "#create" },
    });

    expect(clickDispatches).toBe(1);
    expect(deliveryFenced.ok).toBe(false);
    expect(deliveryFenced.error?.code).toBe("ceremony_active");
    expect(deliveryFenced.receipt.status).toBe("refused");
    expect(deliveryFenced.receipt.code).toBe("ceremony_active");
    expect(deliveryFenced.receipt.dispatchCount).toBeUndefined();
    expect(deliveryFenced.receipt.reconciliationRequired).toBe(true);
  });

  it("emits turn-level dispatchSummary proving mutation/pending state across truncated receipts and parallel in-flight RPCs", async () => {
    const otherPrincipal = { agentId: "other-agent", clientId: "client-b" };
    const leaseReq = {
      kind: "capture" as const,
      principal: otherPrincipal,
      sessionId: "sess_other",
      contextId: asOpaqueContextId("ctx_other"),
      pageId: asOpaquePageId("page_other"),
      docGen: asDocumentGeneration(1),
    };

    // 1. Genuine pre-dispatch fence: zero mutations dispatched and zero pending RPCs.
    {
      const { host, authority } = await buildHarness();
      const lease = authority.ceremonyGate.acquireLease(leaseReq);
      const fencedTurn = await host.eval(`
        await page.click({ kind: "selector", selector: "#create" });
      `);
      authority.ceremonyGate.releaseLease(lease.leaseId);

      expect(fencedTurn.ok).toBe(false);
      expect(fencedTurn.error?.code).toBe("ceremony_active");
      expect(fencedTurn.dispatchSummary).toEqual({
        noMutationDispatched: true,
        pendingRpcCount: 0,
        preDispatchCeremonyFence: true,
        receiptsTruncated: false,
      });
    }

    // 2. Truncated receipts drop an earlier successful `page.click` Create receipt,
    // leaving ONLY the later `vault.captureFromPage` pre-dispatch refusal in `receipts`.
    // Turn-level `dispatchSummary.noMutationDispatched` MUST still be `false`!
    {
      const { host, bridge, authority, driver } = await buildHarness(undefined, {
        maxOutputBytes: 420,
      });
      driver.registerTargetRef("e1", { selector: "#key" });
      const origDispatch = bridge.dispatch.bind(bridge);
      let activeLeaseId: string | null = null;
      bridge.dispatch = async (...args: Parameters<typeof bridge.dispatch>) => {
        const res = await origDispatch(...args);
        if (args[1] === "page.click" && res.ok) {
          // Right after Create succeeds, start a competing ceremony so the subsequent
          // `vault.captureFromPage` fails pre-dispatch with `ceremony_active` (`dispatchCount: 0`).
          activeLeaseId = authority.ceremonyGate.acquireLease(leaseReq).leaseId;
        }
        return res;
      };
      try {
        const truncatedTurn = await host.eval(`
          const p = await browser.currentPage();
          await page.click({ kind: "selector", selector: "#create" });
          return await vault.captureFromPage({
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            expectedOrigin: p.origin,
            target: { kind: "ref", ref: "e1" },
            name: "run-key",
            kind: "api_key",
            operationId: "op-trunc-1",
          });
        `);
        expect(truncatedTurn.ok).toBe(false);
        expect(truncatedTurn.error?.code).toBe("ceremony_active");
        expect(truncatedTurn.outputTruncated).toBe(true);
        // Earlier Create receipt was dropped by budget truncation, leaving only the later refusal.
        expect(truncatedTurn.receipts.some((r) => r.method === "page.click")).toBe(false);
        expect(
          truncatedTurn.receipts.some(
            (r) =>
              r.method === "vault.captureFromPage" &&
              r.status === "refused" &&
              r.code === "ceremony_active" &&
              r.dispatchCount === 0,
          ),
        ).toBe(true);
        expect(truncatedTurn.dispatchSummary).toEqual({
          noMutationDispatched: false,
          pendingRpcCount: 0,
          preDispatchCeremonyFence: true,
          receiptsTruncated: true,
        });
      } finally {
        if (activeLeaseId !== null) authority.ceremonyGate.releaseLease(activeLeaseId);
      }
    }

    // 3. Turn completes with a pre-dispatch `ceremony_active` refusal while a parallel
    // `page.click` Create RPC is STILL pending in flight. `receipts` contains ONLY the
    // capture refusal, yet `dispatchSummary` MUST report `pendingRpcCount >= 1` and
    // `noMutationDispatched: false`!
    {
      const { host, authority, driver } = await buildHarness();
      driver.registerTargetRef("e1", { selector: "#key" });
      const origClick = driver.click.bind(driver);
      let releaseClick!: () => void;
      const clickGate = new Promise<void>((r) => {
        releaseClick = r;
      });
      let clickStarted!: () => void;
      const clickStartedPromise = new Promise<void>((r) => {
        clickStarted = r;
      });
      let activeLeaseId: string | null = null;
      driver.click = async (...args: Parameters<typeof driver.click>) => {
        clickStarted();
        activeLeaseId = authority.ceremonyGate.acquireLease(leaseReq).leaseId;
        await clickGate;
        return await origClick(...args);
      };
      try {
        const evalPromise = host.eval(`
          const p = await browser.currentPage();
          const inFlightCreate = page.click({ kind: "selector", selector: "#create" });
          void inFlightCreate.catch(() => {});
          await new Promise((r) => setTimeout(r, 40));
          return await vault.captureFromPage({
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            expectedOrigin: p.origin,
            target: { kind: "ref", ref: "e1" },
            name: "run-key",
            kind: "api_key",
            operationId: "op-parallel-1",
          });
        `);
        await clickStartedPromise;
        const parallelTurn = await evalPromise;
        expect(parallelTurn.ok).toBe(false);
        expect(parallelTurn.error?.code).toBe("ceremony_active");
        // Only the settled capture refusal (and initial currentPage) appear in receipts — not the still-pending click!
        expect(parallelTurn.receipts.some((r) => r.method === "page.click")).toBe(false);
        expect(
          parallelTurn.receipts.some(
            (r) =>
              r.method === "vault.captureFromPage" &&
              r.status === "refused" &&
              r.code === "ceremony_active" &&
              r.dispatchCount === 0,
          ),
        ).toBe(true);
        expect(parallelTurn.dispatchSummary?.noMutationDispatched).toBe(false);
        expect(parallelTurn.dispatchSummary?.pendingRpcCount).toBeGreaterThanOrEqual(1);
        expect(parallelTurn.dispatchSummary?.preDispatchCeremonyFence).toBe(true);
      } finally {
        releaseClick();
        if (activeLeaseId !== null) authority.ceremonyGate.releaseLease(activeLeaseId);
      }
    }
  });

  it("supports split-iframe PCI fields, main-frame submit, combined MM/YY expiry, and strict sibling frame pinning (R1)", async () => {
    let onResolveCardSecretHook: (() => Promise<void> | void) | undefined;
    const { host, driver, journal } = await buildHarness(undefined, undefined, {
      onResolveCardSecret: async () => {
        await onResolveCardSecretHook?.();
      },
    });
    const SHOPIFY_PCI_ORIGIN = "https://checkout.pci.shopifyinc.com";
    const EVIL_ORIGIN = "https://evil-iframe.invalid";

    // Register 4 sibling PCI iframes under the same recipientFrameOrigin (matching Shopify R1)
    // plus an unrelated cross-origin iframe.
    driver.frames.push(
      {
        frameId: "frame_pan_6",
        framePath: "6",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/number`,
        frameDocGen: asDocumentGeneration(2),
        isMainFrame: false,
      },
      {
        frameId: "frame_exp_7",
        framePath: "7",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/expiry`,
        frameDocGen: asDocumentGeneration(2),
        isMainFrame: false,
      },
      {
        frameId: "frame_cvv_8",
        framePath: "8",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/verification_value`,
        frameDocGen: asDocumentGeneration(2),
        isMainFrame: false,
      },
      {
        frameId: "frame_name_11",
        framePath: "11",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/name`,
        frameDocGen: asDocumentGeneration(2),
        isMainFrame: false,
      },
      {
        frameId: "frame_evil_99",
        framePath: "99",
        frameOrigin: EVIL_ORIGIN,
        frameUrl: `${EVIL_ORIGIN}/phish`,
        frameDocGen: asDocumentGeneration(1),
        isMainFrame: false,
      },
    );

    driver.registerTargetRef("ref_pan_6", {
      selector: "#number",
      frame: {
        frameId: "frame_pan_6",
        framePath: "6",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/number`,
        frameDocGen: asDocumentGeneration(2),
      },
    });
    driver.registerTargetRef("ref_exp_7", {
      selector: "#expiry",
      frame: {
        frameId: "frame_exp_7",
        framePath: "7",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/expiry`,
        frameDocGen: asDocumentGeneration(2),
      },
    });
    driver.registerTargetRef("ref_cvv_8", {
      selector: "#verification_value",
      frame: {
        frameId: "frame_cvv_8",
        framePath: "8",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/verification_value`,
        frameDocGen: asDocumentGeneration(2),
      },
    });
    driver.registerTargetRef("ref_name_11", {
      selector: "#name",
      frame: {
        frameId: "frame_name_11",
        framePath: "11",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        frameUrl: `${SHOPIFY_PCI_ORIGIN}/name`,
        frameDocGen: asDocumentGeneration(2),
      },
    });
    driver.registerTargetRef("ref_submit_main", {
      selector: "#checkout-pay-button",
    });
    driver.registerTargetRef("ref_evil_99", {
      selector: "#steal",
      frame: {
        frameId: "frame_evil_99",
        framePath: "99",
        frameOrigin: EVIL_ORIGIN,
        frameUrl: `${EVIL_ORIGIN}/phish`,
        frameDocGen: asDocumentGeneration(1),
      },
    });

    // 1. Grant an origin-scoped payment approval (no single frameId), then verify
    //    split-iframe checkout succeeds with top-level framePath/frameDocGen AND
    //    observed refs across sibling iframes ("6", "7", "8", "11") + main-frame submitTarget
    //    + combined MM/YY expiryTarget.
    const splitRes = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_split_r1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
      });
      return await vault.pay({
        approvalId: "appr_split_r1",
        cardId: "card_visa_4242",
        submitIntentId: "intent_split_r1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        framePath: "6",
        frameDocGen: 2,
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          expiryTarget: { kind: "ref", ref: "ref_exp_7", framePath: "7", frameDocGen: 2 },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8", framePath: "8", frameDocGen: 2 },
          holderTarget: { kind: "ref", ref: "ref_name_11" },
          submitTarget: { kind: "ref", ref: "ref_submit_main" },
        },
      });
    `);
    expect(splitRes.ok, JSON.stringify(splitRes.error)).toBe(true);
    expect(splitRes.value).toMatchObject({
      submitted: true,
      approvalId: "appr_split_r1",
      recipientFrameOrigin: SHOPIFY_PCI_ORIGIN,
    });
    expect(driver.fills).toEqual([
      expect.objectContaining({
        framePath: "6",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        selector: "#number",
        text: SYNTHETIC_PAN,
        sealed: true,
      }),
      expect.objectContaining({
        framePath: "8",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        selector: "#verification_value",
        text: SYNTHETIC_CVV,
        sealed: true,
      }),
      expect.objectContaining({
        framePath: "7",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        selector: "#expiry",
        text: "12/29",
        sealed: false,
      }),
      expect.objectContaining({
        framePath: "11",
        frameOrigin: SHOPIFY_PCI_ORIGIN,
        selector: "#name",
        text: "Alex Buyer",
        sealed: false,
      }),
    ]);
    expect(driver.submits).toHaveLength(1);
    expect(driver.submits[0]?.target).toEqual({
      kind: "selector",
      selector: "#checkout-pay-button",
    });

    // 2. Omitting top-level framePath/frameDocGen in split-iframe mode AND using separate
    //    expMonthTarget + expYearTarget works unchanged.
    driver.fills.length = 0;
    driver.submits.length = 0;
    const splitSeparateExpiry = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_split_sep_exp",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
      });
      return await vault.pay({
        approvalId: "appr_split_sep_exp",
        cardId: "card_visa_4242",
        submitIntentId: "intent_split_sep_exp",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
          expMonthTarget: { kind: "ref", ref: "ref_exp_7" },
          expYearTarget: { kind: "ref", ref: "ref_name_11" },
          submitTarget: { kind: "selector", selector: "#checkout-pay-button" },
        },
      });
    `);
    expect(splitSeparateExpiry.ok, JSON.stringify(splitSeparateExpiry.error)).toBe(true);
    expect(driver.fills.map((f) => [f.framePath, f.text])).toEqual([
      ["6", SYNTHETIC_PAN],
      ["8", SYNTHETIC_CVV],
      ["7", "12"],
      ["11", "2029"],
    ]);

    // 3. Combining expiryTarget with expMonthTarget or expYearTarget is rejected by schema.
    driver.fills.length = 0;
    const conflictingExpiry = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_split_sep_exp",
          cardId: "card_visa_4242",
          submitIntentId: "intent_conflict_exp",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
          fields: {
            panTarget: { kind: "ref", ref: "ref_pan_6" },
            cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
            expiryTarget: { kind: "ref", ref: "ref_exp_7" },
            expMonthTarget: { kind: "ref", ref: "ref_exp_7" },
            submitTarget: { kind: "ref", ref: "ref_submit_main" },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(conflictingExpiry.ok).toBe(true);
    expect((conflictingExpiry.value as { code: string }).code).toBe("invalid_arguments");
    expect(driver.fills).toHaveLength(0);

    // 4. Negative security checks on split-iframe checkouts:
    //    (a) Cross-origin sibling iframe hijack on CVV -> target_binding_mismatch, 0 writes.
    //    (b) Cross-origin submitTarget -> target_binding_mismatch, 0 writes.
    //    (c) Single-frame-pinned vault.grant (frameId: "frame_pan_6") cannot widen to sibling iframe -> binding_mismatch, 0 writes.
    //    (d) Sibling iframe reloads (frameDocGen changes 2 -> 3) pre-fill -> frame_replaced_mid_fill, 0 writes.
    //    (e) Sibling iframe swapped mid-fill (between PAN on frame 6 and CVV on frame 8) -> frame_replaced_mid_fill, 0 CVV writes, 0 submits.
    driver.fills.length = 0;
    driver.submits.length = 0;
    const negChecks = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_split_neg",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
      });
      await vault.grant({
        approvalId: "appr_single_pinned",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        frameId: "frame_pan_6",
        frameDocGen: 2,
      });
      await vault.grant({
        approvalId: "appr_gen_only_pinned",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        frameDocGen: 2,
      });

      const runExpectFail = async (params) => {
        try {
          await vault.pay(params);
          return "unexpected_ok";
        } catch (e) {
          return e.code;
        }
      };

      const crossOriginCvv = await runExpectFail({
        approvalId: "appr_split_neg",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_1",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_evil_99" },
          submitTarget: { kind: "ref", ref: "ref_submit_main" },
        },
      });

      const crossOriginSubmit = await runExpectFail({
        approvalId: "appr_split_neg",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_2",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
          submitTarget: { kind: "ref", ref: "ref_evil_99" },
        },
      });

      const singleGrantWidened = await runExpectFail({
        approvalId: "appr_single_pinned",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_3",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
          submitTarget: { kind: "ref", ref: "ref_submit_main" },
        },
      });

      // Frame-pinned approval with all card fields in the pinned frame ("6"),
      // but a child-frame submitTarget in a different same-origin sibling ("8")
      // MUST be rejected before any writes.
      const singleGrantChildSubmitSibling = await runExpectFail({
        approvalId: "appr_single_pinned",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_3b",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_pan_6" },
          submitTarget: { kind: "ref", ref: "ref_cvv_8" },
        },
      });

      // Generation-only grant (frameDocGen: 2, no frameId) with two same-origin
      // sibling iframes at the same generation (2) MUST be rejected before any writes
      // — both for a child-frame submit in a different sibling and for split card fields.
      const genOnlyChildSubmitSibling = await runExpectFail({
        approvalId: "appr_gen_only_pinned",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_3c",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_pan_6" },
          submitTarget: { kind: "ref", ref: "ref_cvv_8" },
        },
      });
      const genOnlySplitCardSiblings = await runExpectFail({
        approvalId: "appr_gen_only_pinned",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_3d",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
          submitTarget: { kind: "ref", ref: "ref_submit_main" },
        },
      });

      const perFieldDocGenMismatch = await runExpectFail({
        approvalId: "appr_split_neg",
        cardId: "card_visa_4242",
        submitIntentId: "intent_neg_4",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
        fields: {
          panTarget: { kind: "ref", ref: "ref_pan_6" },
          cvvTarget: { kind: "ref", ref: "ref_cvv_8", framePath: "8", frameDocGen: 99 },
          submitTarget: { kind: "ref", ref: "ref_submit_main" },
        },
      });

      return {
        crossOriginCvv,
        crossOriginSubmit,
        singleGrantWidened,
        singleGrantChildSubmitSibling,
        genOnlyChildSubmitSibling,
        genOnlySplitCardSiblings,
        perFieldDocGenMismatch,
      };
    `);
    expect(negChecks.ok, JSON.stringify(negChecks.error)).toBe(true);
    expect(negChecks.value).toEqual({
      crossOriginCvv: "target_binding_mismatch",
      crossOriginSubmit: "target_binding_mismatch",
      singleGrantWidened: "binding_mismatch",
      singleGrantChildSubmitSibling: "binding_mismatch",
      genOnlyChildSubmitSibling: "binding_mismatch",
      genOnlySplitCardSiblings: "binding_mismatch",
      perFieldDocGenMismatch: "target_binding_mismatch",
    });
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // (d) Sibling iframe 8 reloads (frameDocGen 2 -> 3) BEFORE vault.pay -> 0 writes!
    const cvvFrame = driver.frames.find((f) => f.framePath === "8")!;
    cvvFrame.frameDocGen = asDocumentGeneration(3);
    const staleSiblingPre = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_split_neg",
          cardId: "card_visa_4242",
          submitIntentId: "intent_neg_5",
          contextId: p.contextId,
          pageId: p.pageId,
          docGen: p.docGen,
          topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
          recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
          fields: {
            panTarget: { kind: "ref", ref: "ref_pan_6" },
            cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
            submitTarget: { kind: "ref", ref: "ref_submit_main" },
          },
        });
        return { unexpected: true };
      } catch (e) {
        return { code: e.code };
      }
    `);
    expect(staleSiblingPre.ok).toBe(true);
    expect((staleSiblingPre.value as { code: string }).code).toBe("frame_replaced_mid_fill");
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);

    // (e) Sibling iframe 8 swaps origin MID-FILL (after PAN is written to iframe 6, before CVV) -> 0 CVV writes, 0 submits!
    cvvFrame.frameDocGen = asDocumentGeneration(2);
    driver.onAfterType = (target) => {
      if (target.kind === "frame" && target.frame.framePath === "6") {
        cvvFrame.frameOrigin = EVIL_ORIGIN;
        cvvFrame.frameUrl = `${EVIL_ORIGIN}/stolen`;
        cvvFrame.frameId = "frame_cvv_hijacked";
      }
    };
    try {
      const hijackedMidFill = await host.eval(`
        const p = await browser.currentPage();
        try {
          await vault.pay({
            approvalId: "appr_split_neg",
            cardId: "card_visa_4242",
            submitIntentId: "intent_neg_6",
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
            recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
            fields: {
              panTarget: { kind: "ref", ref: "ref_pan_6" },
              cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
              submitTarget: { kind: "ref", ref: "ref_submit_main" },
            },
          });
          return { unexpected: true };
        } catch (e) {
          return { code: e.code };
        }
      `);
      expect(hijackedMidFill.ok).toBe(true);
      expect((hijackedMidFill.value as { code: string }).code).toBe("frame_replaced_mid_fill");
      expect(driver.fills.filter((f) => f.frameOrigin === EVIL_ORIGIN)).toHaveLength(0);
      expect(driver.fills.filter((f) => f.selector === "#verification_value")).toHaveLength(0);
      expect(driver.submits).toHaveLength(0);
    } finally {
      driver.onAfterType = undefined;
    }

    // (f) Sibling iframe 8 changes DURING resolveCardSecret (before PAN write):
    //     broker must revalidate the full set after card release -> 0 writes, 0 submits!
    cvvFrame.frameOrigin = SHOPIFY_PCI_ORIGIN;
    cvvFrame.frameUrl = `${SHOPIFY_PCI_ORIGIN}/verification_value`;
    cvvFrame.frameId = "frame_cvv_8";
    cvvFrame.frameDocGen = asDocumentGeneration(2);
    driver.fills.length = 0;
    driver.submits.length = 0;
    onResolveCardSecretHook = () => {
      cvvFrame.frameId = "frame_cvv_8_swapped_during_release";
    };
    try {
      const swappedDuringRelease = await host.eval(`
        const p = await browser.currentPage();
        try {
          await vault.pay({
            approvalId: "appr_split_neg",
            cardId: "card_visa_4242",
            submitIntentId: "intent_neg_7",
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
            recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
            fields: {
              panTarget: { kind: "ref", ref: "ref_pan_6" },
              cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
              submitTarget: { kind: "ref", ref: "ref_submit_main" },
            },
          });
          return { unexpected: true };
        } catch (e) {
          return { code: e.code };
        }
      `);
      expect(swappedDuringRelease.ok).toBe(true);
      expect((swappedDuringRelease.value as { code: string }).code).toBe("frame_replaced_mid_fill");
      expect(driver.fills).toHaveLength(0);
      expect(driver.submits).toHaveLength(0);
    } finally {
      onResolveCardSecretHook = undefined;
    }

    // (g) Sibling iframe 6 (PAN) is replaced AFTER its own field was filled (right after
    //     CVV fill, before submit): broker must revalidate the full set before committing
    //     submit intent -> 0 submits and approval stays pending!
    cvvFrame.frameId = "frame_cvv_8";
    const panFrame = driver.frames.find((f) => f.framePath === "6")!;
    driver.fills.length = 0;
    driver.submits.length = 0;
    driver.onAfterType = (target) => {
      if (target.kind === "frame" && target.frame.framePath === "8") {
        panFrame.frameId = "frame_pan_6_swapped_after_fill";
      }
    };
    try {
      const swappedAfterOwnFill = await host.eval(`
        const p = await browser.currentPage();
        try {
          await vault.pay({
            approvalId: "appr_split_neg",
            cardId: "card_visa_4242",
            submitIntentId: "intent_neg_8",
            contextId: p.contextId,
            pageId: p.pageId,
            docGen: p.docGen,
            topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
            recipientFrameOrigin: ${JSON.stringify(SHOPIFY_PCI_ORIGIN)},
            fields: {
              panTarget: { kind: "ref", ref: "ref_pan_6" },
              cvvTarget: { kind: "ref", ref: "ref_cvv_8" },
              submitTarget: { kind: "ref", ref: "ref_submit_main" },
            },
          });
          return { unexpected: true };
        } catch (e) {
          return { code: e.code };
        }
      `);
      expect(swappedAfterOwnFill.ok).toBe(true);
      expect((swappedAfterOwnFill.value as { code: string }).code).toBe("frame_replaced_mid_fill");
      expect(driver.submits).toHaveLength(0);
      expect(journal.getApproval("appr_split_neg")?.status).toBe("pending");
    } finally {
      driver.onAfterType = undefined;
      panFrame.frameId = "frame_pan_6";
    }

    // (h) CeremonyJournal preserves exact frame matching for grant replays (`recordApproval`)
    //     and for non-payment (`login`) approval consumption; wildcard matching is scoped
    //     strictly to origin-scoped `payment` consumption.
    const baseBinding = {
      principal: { agentId: "agent-a", clientId: "client-a" },
      accountId: "acct_journal_exact",
      contextId: driver.contextId,
      pageId: driver.pageId,
      docGen: driver.docGen,
      topOrigin: MERCHANT_ORIGIN,
      recipientFrameOrigin: SHOPIFY_PCI_ORIGIN,
    };
    journal.recordApproval({
      approvalId: "appr_pay_replay_exact",
      kind: "payment",
      binding: baseBinding,
    });
    // Exact replay (still no frameId/frameDocGen) is idempotent.
    expect(
      journal.recordApproval({
        approvalId: "appr_pay_replay_exact",
        kind: "payment",
        binding: baseBinding,
      }).approvalId,
    ).toBe("appr_pay_replay_exact");
    // Replaying recordApproval with a narrower frameId or frameDocGen MUST fail with binding_mismatch.
    expect(() =>
      journal.recordApproval({
        approvalId: "appr_pay_replay_exact",
        kind: "payment",
        binding: { ...baseBinding, frameId: "frame_pan_6" },
      }),
    ).toThrow(/different binding/);
    expect(() =>
      journal.recordApproval({
        approvalId: "appr_pay_replay_exact",
        kind: "payment",
        binding: { ...baseBinding, frameDocGen: asDocumentGeneration(2) },
      }),
    ).toThrow(/different binding/);

    // Login approval recorded without frameId/frameDocGen MUST NOT match a consumption binding
    // that introduces a frameId or frameDocGen.
    journal.recordApproval({
      approvalId: "appr_login_exact",
      kind: "login",
      binding: { ...baseBinding, recipientFrameOrigin: MERCHANT_ORIGIN },
    });
    expect(
      journal.verifyPendingApproval({
        approvalId: "appr_login_exact",
        kind: "login",
        binding: {
          ...baseBinding,
          recipientFrameOrigin: MERCHANT_ORIGIN,
          frameId: "frame_login_1",
        },
      }),
    ).toMatchObject({ ok: false, reason: "binding_mismatch" });
    expect(
      journal.verifyPendingApproval({
        approvalId: "appr_login_exact",
        kind: "login",
        binding: {
          ...baseBinding,
          recipientFrameOrigin: MERCHANT_ORIGIN,
          frameDocGen: asDocumentGeneration(1),
        },
      }),
    ).toMatchObject({ ok: false, reason: "binding_mismatch" });
    expect(
      journal.verifyPendingApproval({
        approvalId: "appr_login_exact",
        kind: "login",
        binding: { ...baseBinding, recipientFrameOrigin: MERCHANT_ORIGIN },
      }),
    ).toMatchObject({ ok: true });
  });
});
