import type { CDPSession, ConsoleMessage, Page } from "playwright";
import type { CardValueOutputMask } from "./card-value-output-mask.js";
import type { BrokerEventCategory, CeremonyGate } from "./broker/ceremony-gate.js";
import { BrokerRefusal } from "./broker/refusal.js";

export interface OperatorNetworkRecord {
  seq: number;
  request_id: string;
  frame_id: string | null;
  target_url: string;
  method: string;
  url: string;
  started_at: number;
  completed_at: number | null;
  state: "pending" | "completed" | "failed";
  status: number | null;
  request_headers: Record<string, string>;
  request_body: string | null;
  response_headers: Record<string, string> | null;
  response_body: string | null;
  loading_failed: {
    error_text: string;
    canceled: boolean;
    blocked_reason: string | null;
    cors_error: string | null;
  } | null;
}

export interface OperatorConsoleRecord {
  seq: number;
  kind: "console" | "exception";
  level: string;
  text: string;
  url: string;
  at: number;
}

export interface OperatorScreenshotRecord {
  seq: number;
  kind: "screenshot";
  url: string;
  frame_url: string | null;
  full_page: boolean;
  at: number;
}

type CdpRequest = {
  requestId: string;
  frameId?: string;
  timestamp: number;
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    postData?: string;
  };
};

type CdpResponse = {
  requestId: string;
  response: { status: number; headers?: Record<string, string> };
};

type CdpFailure = {
  requestId: string;
  timestamp: number;
  errorText: string;
  canceled?: boolean;
  blockedReason?: string;
  corsErrorStatus?: { corsError?: string };
};

/** braintree-web's stable error code for "the Cardinal 3-D Secure SDK could
 * not run" — including its challenge-launch race, where the ACS render fires
 * before the SDK's UI-framework chunks finish loading. The rendered page
 * usually shows only a generic checkout error, so the marker is the operator's
 * only durable evidence. */
export const THREE_DS_SDK_ERROR_MARKER = "THREEDS_CARDINAL_SDK_ERROR";
export interface ThreeDsSdkErrorEvidence {
  code: typeof THREE_DS_SDK_ERROR_MARKER;
  source: "network_request_body" | "console" | "page_exception";
  observed_at: number;
}

/** Pure per-record classifier: does this one captured text carry the marker?
 * Only ever applied to text the merchant page EMITS (see noteThreeDsSdkError)
 * — a bare substring test cannot tell an emitted failure from source that
 * merely names the code. */
export function isThreeDsSdkErrorText(text: string | null): boolean {
  return text !== null && text.includes(THREE_DS_SDK_ERROR_MARKER);
}

/** Bounded, session-local evidence stream. It diagnoses nothing. */
export class OperatorEvidenceCollector {
  private sequence = 0;
  private readonly network = new Map<string, OperatorNetworkRecord>();
  private readonly console: OperatorConsoleRecord[] = [];
  private readonly screenshots: OperatorScreenshotRecord[] = [];
  private readonly attachments = new WeakMap<Page, Promise<void>>();
  private readonly sessions = new WeakMap<Page, CDPSession>();
  private threeDsSdkError: ThreeDsSdkErrorEvidence | null = null;
  private ceremonyGate: CeremonyGate | null = null;
  private unsubscribeGate: (() => void) | null = null;
  private silenced = false;
  private suppressedCount = 0;
  private drainedCount = 0;

  constructor(private readonly mask: CardValueOutputMask) {}

  /**
   * Bind this collector to the broker's `CeremonyGate` so raw console,
   * exception, network, and screenshot events are silenced at production and
   * all pre-buffered evidence is drained on ceremony entry and exit.
   */
  attachCeremonyGate(gate: CeremonyGate): () => void {
    this.unsubscribeGate?.();
    this.ceremonyGate = gate;
    this.silenced = gate.isCeremonyActive();
    if (this.silenced) this.drainAllBuffers();
    const unsub = gate.registerProducerSilencer({
      onSilence: () => {
        this.silenced = true;
        this.drainAllBuffers();
      },
      onResume: () => {
        this.drainAllBuffers();
        this.silenced = false;
      },
    });
    this.unsubscribeGate = () => {
      unsub();
      if (this.ceremonyGate === gate) {
        this.ceremonyGate = null;
        this.silenced = false;
      }
      this.unsubscribeGate = null;
    };
    return this.unsubscribeGate;
  }

  /** Flush all pre-buffered network, console, and screenshot entries immediately. */
  drainAllBuffers(): number {
    const count = this.network.size + this.console.length + this.screenshots.length;
    this.network.clear();
    this.console.length = 0;
    this.screenshots.length = 0;
    this.drainedCount += count;
    return count;
  }

  ceremonySuppressionStats(): { silenced: boolean; suppressed: number; drained: number } {
    return {
      silenced: this.silenced,
      suppressed: this.suppressedCount,
      drained: this.drainedCount,
    };
  }

  private isSuppressed(category: BrokerEventCategory): boolean {
    if (this.silenced || (this.ceremonyGate !== null && !this.ceremonyGate.shouldEmit(category))) {
      this.suppressedCount += 1;
      return true;
    }
    return false;
  }

  private scrubOutput<T>(value: T): T {
    const cardMasked = this.mask.maskValue(value);
    return this.ceremonyGate !== null ? this.ceremonyGate.scrubValue(cardMasked) : cardMasked;
  }

  private next(): number {
    this.sequence += 1;
    return this.sequence;
  }

  /** Wall-clock time the 3-D Secure SDK-error marker was MOST RECENTLY
   * captured, or null. Every sighting re-arms it, so a repeat failure during a
   * resubmit refreshes the timestamp instead of aging out behind the first
   * one. Latched at capture time so nothing has to rescan the buffer, and
   * never cleared; freshness is the caller's to bound. */
  threeDsSdkErrorSeenAt(): number | null {
    return this.threeDsSdkError?.observed_at ?? null;
  }

  threeDsSdkErrorEvidence(): ThreeDsSdkErrorEvidence | null {
    return this.threeDsSdkError;
  }

  /** Arm the latch from evidence the merchant page EMITS. The primary class is
   * a REQUEST body — the page's own error/telemetry POST reporting the code.
   * Console text is a secondary signal: it arms only when the page prints the
   * code itself, which a thrown BraintreeError does not do on its own (the
   * code rides `BraintreeError.code`, while the captured exception text is
   * only `error.message`). Fetched RESPONSE bodies are deliberately never
   * passed here — braintree-web's own three-d-secure bundle ships the literal
   * error code, so scanning script bodies would arm the latch on every
   * Braintree 3DS checkout, failure or not. */
  private noteThreeDsSdkError(
    text: string | null,
    source: ThreeDsSdkErrorEvidence["source"],
  ): void {
    if (isThreeDsSdkErrorText(text))
      this.threeDsSdkError = { code: THREE_DS_SDK_ERROR_MARKER, source, observed_at: Date.now() };
  }

  private boundedPush<T>(target: T[], value: T): void {
    target.push(value);
    if (target.length > 500) target.splice(0, target.length - 500);
  }

  attach(page: Page): Promise<void> {
    const existing = this.attachments.get(page);
    if (existing !== undefined) return existing;
    const attaching = this.attachPage(page);
    this.attachments.set(page, attaching);
    return attaching;
  }

  private async attachPage(page: Page): Promise<void> {
    const onConsole = (message: ConsoleMessage): void => {
      if (this.isSuppressed("console")) return;
      const text = this.scrubOutput(message.text());
      this.noteThreeDsSdkError(text, "console");
      this.boundedPush(this.console, {
        seq: this.next(),
        kind: "console",
        level: message.type(),
        text,
        url: message.location().url || page.url(),
        at: Date.now(),
      });
    };
    const onPageError = (error: Error): void => {
      if (this.isSuppressed("stack")) return;
      const text = this.scrubOutput(error.message);
      this.noteThreeDsSdkError(text, "page_exception");
      this.boundedPush(this.console, {
        seq: this.next(),
        kind: "exception",
        level: "error",
        text,
        url: page.url(),
        at: Date.now(),
      });
    };
    page.on("console", onConsole);
    page.on("pageerror", onPageError);
    page.once("close", () => {
      page.off("console", onConsole);
      page.off("pageerror", onPageError);
      void this.sessions
        .get(page)
        ?.detach()
        .catch(() => undefined);
    });

    const cdp = await page.context().newCDPSession(page);
    this.sessions.set(page, cdp);
    await cdp.send("Network.enable", { maxPostDataSize: 65_536 });
    cdp.on("Network.requestWillBeSent", (event: CdpRequest) => {
      if (this.isSuppressed("network")) return;
      const previous = this.network.get(event.requestId);
      const record: OperatorNetworkRecord = {
        seq: this.next(),
        request_id: event.requestId,
        frame_id: event.frameId ?? null,
        target_url: page.url(),
        method: event.request.method,
        url: this.scrubOutput(event.request.url),
        started_at: Math.round(event.timestamp * 1000),
        completed_at: null,
        state: "pending",
        status: null,
        request_headers: this.scrubOutput(event.request.headers ?? {}),
        request_body:
          event.request.postData === undefined
            ? null
            : this.scrubOutput(this.mask.maskText(event.request.postData, "request_body")),
        response_headers: null,
        response_body: null,
        loading_failed: null,
      };
      this.noteThreeDsSdkError(record.request_body, "network_request_body");
      if (previous !== undefined && previous.state === "pending") previous.state = "completed";
      this.network.set(event.requestId, record);
      if (this.network.size > 500) this.network.delete(this.network.keys().next().value as string);
    });
    cdp.on("Network.responseReceived", (event: CdpResponse) => {
      if (this.isSuppressed("network")) return;
      const record = this.network.get(event.requestId);
      if (record === undefined) return;
      record.seq = this.next();
      record.status = event.response.status;
      record.response_headers = this.scrubOutput(event.response.headers ?? {});
    });
    cdp.on("Network.loadingFinished", (event: { requestId: string; timestamp: number }) => {
      if (this.isSuppressed("network")) return;
      const record = this.network.get(event.requestId);
      if (record === undefined) return;
      record.seq = this.next();
      record.state = "completed";
      record.completed_at = Math.round(event.timestamp * 1000);
      void cdp
        .send("Network.getResponseBody", { requestId: event.requestId })
        .then((body) => {
          if (this.isSuppressed("network")) return;
          record.response_body = this.scrubOutput(
            this.mask.maskText(body.body.slice(0, 65_536), "response_body"),
          );
          record.seq = this.next();
        })
        .catch(() => undefined);
    });
    cdp.on("Network.loadingFailed", (event: CdpFailure) => {
      if (this.isSuppressed("network")) return;
      const record = this.network.get(event.requestId);
      if (record === undefined) return;
      record.seq = this.next();
      record.state = "failed";
      record.completed_at = Math.round(event.timestamp * 1000);
      record.loading_failed = {
        error_text: this.scrubOutput(event.errorText),
        canceled: event.canceled === true,
        blocked_reason: event.blockedReason ?? null,
        cors_error: event.corsErrorStatus?.corsError ?? null,
      };
    });
  }

  recordScreenshot(value: Omit<OperatorScreenshotRecord, "seq" | "kind" | "at">): void {
    if (this.isSuppressed("screenshot")) return;
    this.boundedPush(this.screenshots, {
      seq: this.next(),
      kind: "screenshot",
      at: Date.now(),
      ...value,
    });
  }

  read(
    since = 0,
    requestId?: string,
  ): {
    cursor: number;
    network: OperatorNetworkRecord[];
    console: OperatorConsoleRecord[];
    screenshots: OperatorScreenshotRecord[];
  } {
    if (this.silenced || this.ceremonyGate?.isCeremonyActive() === true) {
      throw new BrokerRefusal("ceremony_active", "Evidence reads are silenced during ceremony");
    }
    const network = [...this.network.values()]
      .filter(
        (record) =>
          record.seq > since && (requestId === undefined || record.request_id === requestId),
      )
      .sort((left, right) => left.seq - right.seq)
      .map((record) => this.scrubOutput(record));
    return {
      cursor: this.sequence,
      network,
      console: this.console
        .filter((record) => record.seq > since && requestId === undefined)
        .map((record) => this.scrubOutput(record)),
      screenshots: this.screenshots
        .filter((record) => record.seq > since && requestId === undefined)
        .map((record) => this.scrubOutput(record)),
    };
  }
}
