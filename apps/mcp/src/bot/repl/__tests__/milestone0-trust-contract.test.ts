import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
} from "../../driver/types.js";
import { OpaqueBrowserDriverAdapter } from "../../driver/adapter.js";
import { BrowserController } from "../../browser.js";
import { BrokerAuthority, type BrokerPrincipal } from "../../broker/authority.js";
import { CeremonyJournal } from "../../broker/ceremony-journal.js";
import { CeremonyGate, type BrokerSessionEvent } from "../../broker/ceremony-gate.js";
import {
  ReplBrokerBridge,
  ReplWorkerHost,
  buildWorkerArgs,
  type ReplDriverBackend,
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
  readonly selector: string;
  readonly text: string;
  readonly sealed: boolean;
}

interface SyntheticSubmitRecord {
  readonly approvalId: string;
  readonly submitIntentId: string;
  readonly frameOrigin: string;
  readonly target: OpaqueDriverTarget;
}

/**
 * In-memory synthetic browser backend implementing the opaque `ReplDriverBackend`
 * contract (zero Playwright dependencies). Simulates cross-origin PCI iframes,
 * mid-fill frame replacement, raw network/console/screenshot/stack event emission,
 * and payment submit hooks for deterministic trust-contract verification.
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
  onSubmitDispatched?: ((record: SyntheticSubmitRecord) => void) | undefined;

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

  replacePciFrame(nextOrigin: string, nextDocGen?: number): void {
    const pci = this.frames.find((f) => f.framePath === "iframe[name=pci-card]");
    if (pci === undefined) return;
    pci.frameOrigin = nextOrigin;
    pci.frameUrl = `${nextOrigin}/injected-form`;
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
      payload: { base64: `SYNTH_PNG:${label}:${secretText}` },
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
    const frameOrigin = liveFrame?.frameOrigin ?? this.origin;
    const selector = target.kind === "ref" ? target.ref : target.selector;
    this.fills.push({
      framePath,
      frameOrigin,
      selector,
      text,
      sealed: sealed === true,
    });
    // Simulate browser emitting raw telemetry during sensitive input.
    this.emitRawTelemetry(text, selector);
    this.onAfterType?.(target, text);
  }

  async select(): Promise<string> {
    return "selected";
  }

  async press(): Promise<void> {}

  async scroll(): Promise<void> {}

  async screenshot(): Promise<string> {
    return `SCREENSHOT_ECHO pan=${SYNTHETIC_PAN} cvv=${SYNTHETIC_CVV} pass=${SYNTHETIC_LOGIN_PASSWORD} otp=${SYNTHETIC_OTP_CODE}`;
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
      target,
    };
    this.submits.push(record);
    this.emitRawTelemetry(SYNTHETIC_PAN, "payment_submit_pan");
    this.emitRawTelemetry(SYNTHETIC_CVV, "payment_submit_cvv");
    this.onSubmitDispatched?.(record);
    return { submitted: true };
  }
}

function createSyntheticVault(): ReplVaultProvider {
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
    capture: async (params) => ({ entryId: `cap_${params.name}`, stored: true }),
    fetch: async (params) => ({ status: 200, body: `ok:${params.url}` }),
  };
}

function containsAnySecret(value: unknown): boolean {
  // Strip random UUIDs and millisecond timestamps so a 3-digit CVV never
  // false-positives on epoch ms (e.g. 179691739xxxx) or random hex segments.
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

  afterEach(async () => {
    while (openHosts.length > 0) {
      await openHosts.pop()!.close();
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
    const vault = createSyntheticVault();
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

  it("enforces explicit opaque PageHandle on OpaqueBrowserDriverAdapter including screenshot(page)", async () => {
    const controller = new BrowserController({ humanize: false });
    const adapter = new OpaqueBrowserDriverAdapter(controller);
    const badHandle = {
      contextId: asOpaqueContextId("ctx_wrong"),
      pageId: asOpaquePageId("page_missing"),
      docGen: asDocumentGeneration(1),
    };
    await expect(adapter.screenshot(undefined as unknown as PageHandle)).rejects.toThrow(
      "explicit_page_handle_required",
    );
    await expect(adapter.screenshot(badHandle)).rejects.toThrow("stale_page_handle");
  });

  it("isolates REPL worker in a separate unprivileged process and enforces CPU/wall/frame/pending/output caps", async () => {
    const { host } = await buildHarness(undefined, {
      maxFrameBytes: 8 * 1024,
      maxPendingPerSession: 3,
      turnCpuTimeoutMs: 250,
      turnWallTimeoutMs: 600,
      maxOutputBytes: 512,
    });

    // 1. Separate OS process & sandboxed globals (no process/require/fetch/dynamic import).
    // Also verify Node 20 resolves `tsx` as an absolute file:// URL since cwd=tmpdir().
    const node20Args = buildWorkerArgs({ path: "/abs/worker-entry.ts", isTs: true }, "20.19.0");
    expect(node20Args[0]).toBe("--import");
    expect(node20Args[1]).toMatch(/^file:\/\/\/.*tsx/);
    expect(node20Args[2]).toBe("/abs/worker-entry.ts");

    await host.ensureStarted();
    expect(host.workerPid).not.toBeNull();
    expect(host.workerPid).not.toBe(process.pid);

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

    // 2. Output byte cap truncation.
    const loud = await host.eval(`
      console.log("X".repeat(2048));
      return "done";
    `);
    expect(loud.ok).toBe(true);
    expect(loud.outputTruncated).toBe(true);
    expect(Buffer.byteLength(loud.output, "utf8")).toBeLessThanOrEqual(530);

    // 3. Oversized IPC payload rejected cleanly without breaking the broker.
    const bigPayload = await host.eval(`
      return await page.evaluate(${JSON.stringify("A".repeat(16 * 1024))});
    `);
    expect(bigPayload.ok).toBe(false);
    expect(bigPayload.error?.code).toBe("ipc_frame_too_large");

    // 3b. Pending RPC flood rejected cleanly without breaking the broker.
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

    // 4. Infinite loop hits timeout and broker stays healthy + respawns cleanly.
    const runaway = await host.eval(`while (true) {}`);
    expect(runaway.ok).toBe(false);
    expect(["cpu_timeout", "turn_timeout"]).toContain(runaway.error?.code);

    // 5. Wall-time async hang kills child & respawns cleanly for subsequent turns.
    const beforePid = host.workerPid;
    const hung = await host.eval(`await new Promise(() => {});`, { wallTimeoutMs: 250 });
    expect(hung.ok).toBe(false);
    expect(hung.error?.code).toBe("turn_timeout");
    expect(hung.workerRespawned).toBe(true);

    const afterRecovery = await host.eval(`return (await vault.cards()).length;`);
    expect(afterRecovery.ok).toBe(true);
    expect(afterRecovery.value).toBe(1);
    expect(host.workerPid).not.toBe(beforePid);
  });

  it("unconditionally blocks cross-origin frame.evaluate while allowing same-origin frames", async () => {
    const { host } = await buildHarness();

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

    const refusedReceipt = result.receipts.find(
      (r) => r.method === "page.frame.evaluate" && r.status === "refused",
    );
    expect(refusedReceipt?.code).toBe("cross_origin_frame_evaluate_blocked");
  });

  it("refuses per-digit {{pan:N}} tokens and never returns raw OTP digits from vault.otp", async () => {
    const { host, driver } = await buildHarness();

    const tokenAttempt = await host.eval(`
      let typeErr = null;
      try {
        await page.type({ kind: "selector", selector: "#pan" }, "{{pan:1}}");
      } catch (e) {
        typeErr = e.code;
      }
      const otpRes = await vault.otp({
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
    // Broker injected the real OTP into the page, but zero raw digits returned to the REPL.
    expect(
      driver.fills.some((f) => f.selector === "#otp-input" && f.text === SYNTHETIC_OTP_CODE),
    ).toBe(true);
    expect(JSON.stringify(tokenAttempt)).not.toContain(SYNTHETIC_OTP_CODE);
  });

  it("aborts vault.pay cleanly with zero unauthorized fill when the PCI iframe is replaced mid-fill", async () => {
    const { host, driver } = await buildHarness();

    // Scenario A: iframe replaced between observe and vault.pay dispatch.
    driver.replacePciFrame(ATTACKER_ORIGIN, 2);

    const replacedBeforeFill = await host.eval(`
      const p = await browser.currentPage();
      await vault.grant({
        approvalId: "appr_midfill_1",
        kind: "payment",
        contextId: p.contextId,
        pageId: p.pageId,
        docGen: p.docGen,
        topOrigin: ${JSON.stringify(MERCHANT_ORIGIN)},
        recipientFrameOrigin: ${JSON.stringify(PCI_ORIGIN)},
      });
      try {
        await vault.pay({
          approvalId: "appr_midfill_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_midfill_1",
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
        return { abortedCode: err.code, message: err.message };
      }
    `);

    expect(replacedBeforeFill.ok).toBe(true);
    expect((replacedBeforeFill.value as { abortedCode: string }).abortedCode).toBe(
      "frame_replaced_mid_fill",
    );
    expect(driver.fills).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);
    const abortReceiptA = replacedBeforeFill.receipts.find((r) => r.method === "vault.pay");
    expect(abortReceiptA?.status).toBe("aborted");
    expect(abortReceiptA?.code).toBe("frame_replaced_mid_fill");

    // Scenario B: iframe replaced MID-FILL (right after PAN fill, before CVV fill).
    driver.restorePciFrame(1);
    driver.onAfterType = (target) => {
      if (target.kind === "frame" && target.selector === "#pan") {
        driver.replacePciFrame(ATTACKER_ORIGIN, 2);
      }
    };

    const replacedMidFill = await host.eval(`
      const p = await browser.currentPage();
      try {
        await vault.pay({
          approvalId: "appr_midfill_1",
          cardId: "card_visa_4242",
          submitIntentId: "intent_midfill_2",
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
        return { abortedCode: err.code };
      }
    `);

    expect(replacedMidFill.ok).toBe(true);
    expect((replacedMidFill.value as { abortedCode: string }).abortedCode).toBe(
      "frame_replaced_mid_fill",
    );
    // ZERO fills reached the attacker frame, and ZERO submits occurred!
    expect(driver.fills.filter((f) => f.frameOrigin === ATTACKER_ORIGIN)).toHaveLength(0);
    expect(driver.fills.filter((f) => f.selector === "#cvv")).toHaveLength(0);
    expect(driver.submits).toHaveLength(0);
  });

  it("runs full synthetic login & payment with two pre-subscribed clients, zero secret leaks, post-submit crash recovery, and WAL broker restart", async () => {
    const harness = await buildHarness();
    const { dbPath, gate, authority, clientA, clientB, sessionId, driver, host } = harness;

    // Attach Client A and pre-subscribed watcher Client B (BOTH live and buffered!)
    // BEFORE any ceremony begins.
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

    // Pre-buffer raw secret-bearing events in Client B's queue right before ceremony.
    gate.publishEvent({
      sessionId,
      category: "network",
      timestamp: Date.now(),
      payload: { preBufferedSecret: SYNTHETIC_LOGIN_PASSWORD, preBufferedPan: SYNTHETIC_PAN },
    });
    gate.publishEvent({
      sessionId,
      category: "console",
      timestamp: Date.now(),
      payload: { preBufferedCvv: SYNTHETIC_CVV },
    });

    // Verify Client B is blocked from reading/invoking while a ceremony lease is active.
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

    // 1. Metadata reads + atomic vault.login + vault.capture/fetch/reveal/revoke stubs.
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

    // Pre-buffered events in Client B must have been flushed/dropped on ceremony entry!
    expect(gate.drainSubscriber(clientBBuffered.subscriberId)).toBe(0);
    expect(clientBBufferedEvents).toHaveLength(0);

    // 2. Grant payment approval & dispatch vault.pay; KILL REPL WORKER immediately
    // right after submit dispatch to simulate post-submit worker crash/disconnect!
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
    // Exactly ONE authorized recipient received the payment fill & submit.
    expect(driver.submits).toHaveLength(1);
    expect(driver.submits[0]!.frameOrigin).toBe(PCI_ORIGIN);
    expect(driver.fills.filter((f) => f.text === SYNTHETIC_PAN).map((f) => f.frameOrigin)).toEqual([
      PCI_ORIGIN,
    ]);
    expect(driver.fills.filter((f) => f.text === SYNTHETIC_CVV).map((f) => f.frameOrigin)).toEqual([
      PCI_ORIGIN,
    ]);

    // 3. Respawned REPL worker retries the same payment -> MUST get `outcome_unknown`
    // and refuse duplicate submission (`submitCount === 1`).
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

    // Post-ceremony screenshot & observe MUST scrub all card/login secrets!
    const postReads = await host.eval(`
      const shot = await page.screenshot();
      const obs = await page.observe();
      return { shot, obsTitle: obs.title };
    `);
    expect(postReads.ok).toBe(true);
    expect(containsAnySecret(postReads)).toBe(false);

    // Assert ZERO secret-bearing events leaked to EITHER Client A or pre-subscribed Client B!
    // (Note: the two pre-buffered events emitted BEFORE the ceremony began were dropped
    // on ceremony entry from Client B's buffer; live events emitted DURING the ceremony
    // were silenced at production.)
    const ceremonyClientALive = clientAEvents.slice(2);
    const ceremonyClientBLive = clientBLiveEvents.slice(2);
    expect(ceremonyClientALive).toHaveLength(0);
    expect(ceremonyClientBLive).toHaveLength(0);
    expect(clientBBufferedEvents).toHaveLength(0);
    expect(gate.stats().suppressedEvents).toBeGreaterThan(0);
    expect(gate.stats().flushedBufferedEvents).toBeGreaterThanOrEqual(2);

    // 4. Broker restart recovery against the SAME SQLite WAL file!
    await host.close();
    harness.journal.close();

    const restartedJournal = new CeremonyJournal(dbPath);
    openJournals.push(restartedJournal);
    const recovered = restartedJournal.getApproval("appr_checkout_1");
    expect(recovered).not.toBeNull();
    expect(recovered!.status).toBe("outcome_unknown");
    expect(recovered!.dispatchCount).toBe(1);
    expect(recovered!.receipt.reconciliationRequired).toBe(true);

    // Spin up a brand-new BrokerAuthority + ReplBrokerBridge + ReplWorkerHost on the restarted journal.
    const restartedGate = new CeremonyGate();
    const restartedAuthority = new BrokerAuthority({
      ceremonyGate: restartedGate,
      ceremonyJournal: restartedJournal,
    });
    const restartedSessionId = await restartedAuthority.open(clientA, async () => ({
      targetId: "synth-target-restarted",
      invoke: async () => ({ ok: true }),
      close: async () => true,
      orphan: async () => undefined,
    }));
    const restartedBridge = new ReplBrokerBridge({
      authority: restartedAuthority,
      sessionId: restartedSessionId,
      principal: clientA,
      driver,
      vault: harness.vault,
      journal: restartedJournal,
    });
    const restartedHost = new ReplWorkerHost({ bridge: restartedBridge });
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
    // Submit count stays strictly === 1 across worker crash AND broker restart!
    expect(driver.submits).toHaveLength(1);

    // Explicit reconciliation clears `reconciliationRequired` cleanly.
    const reconciled = restartedJournal.reconcileOutcome(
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
    };
    j1.recordApproval({ approvalId: "appr_crash_1", kind: "payment", binding });
    const consumed = j1.consumeApprovalAndRecordIntent({
      approvalId: "appr_crash_1",
      submitIntentId: "intent_crash_1",
      binding,
    });
    expect(consumed.ok).toBe(true);
    expect(consumed.ok && consumed.record.status).toBe("dispatched");
    expect(consumed.ok && consumed.record.dispatchCount).toBe(1);
    // Broker crashes before markSettled or markWorkerDisconnected runs.
    j1.close();

    // New broker starts up against the same WAL path.
    const j2 = new CeremonyJournal(walPath);
    openJournals.push(j2);
    const recovered = j2.getApproval("appr_crash_1");
    expect(recovered?.status).toBe("outcome_unknown");
    expect(recovered?.dispatchCount).toBe(1);
    expect(recovered?.receipt.reconciliationRequired).toBe(true);
    expect(j2.listEvents("appr_crash_1").some((e) => e.eventType === "broker_restarted")).toBe(
      true,
    );

    // Retrying consume after restart is blocked with outcome_unknown and dispatchCount === 1.
    const dup = j2.consumeApprovalAndRecordIntent({
      approvalId: "appr_crash_1",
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
