import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { renderGauntletHtml, renderIframeHtml, renderWorkerScript } from "./gauntlet-assets.js";
import {
  extractHumanBaseline,
  saveHumanBaseline,
  scoreSubmission,
} from "./score.js";
import type {
  HostContext,
  HumanBaseline,
  ProbeSubmission,
  ScorecardResult,
  ShieldMode,
} from "./types.js";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface ShieldServerOptions {
  port?: number | undefined;
  mode?: ShieldMode | undefined;
  baseline?: HumanBaseline | undefined;
  baselineSavePath?: string | undefined;
  hostContext?: Partial<HostContext> | undefined;
}

export interface ShieldSubmissionRecord {
  submission: ProbeSubmission;
  scorecard: ScorecardResult;
}

export interface ShieldBaselineRecord {
  baseline: HumanBaseline;
  savedPath: string | null;
}

export interface ShieldServerHandle {
  url: string;
  host: "127.0.0.1";
  port: number;
  setActiveRunnerContext: (context: Partial<HostContext>) => void;
  waitForReport: (timeoutMs?: number) => Promise<ShieldSubmissionRecord>;
  waitForBaseline: (timeoutMs?: number) => Promise<ShieldBaselineRecord>;
  getLastReport: () => ShieldSubmissionRecord | null;
  close: () => Promise<void>;
}

export function buildHostContext(overrides: Partial<HostContext> = {}): HostContext {
  const display = process.env.DISPLAY ?? null;
  return {
    platform: overrides.platform ?? process.platform,
    arch: overrides.arch ?? process.arch,
    nodeVersion: overrides.nodeVersion ?? process.version,
    display: overrides.display !== undefined ? overrides.display : display,
    hasDisplay:
      overrides.hasDisplay !== undefined ? overrides.hasDisplay : Boolean(display && display.trim()),
    runnerName: overrides.runnerName ?? "unknown",
    ...(overrides.channel !== undefined ? { channel: overrides.channel } : {}),
    ...(overrides.launchMode !== undefined ? { launchMode: overrides.launchMode } : {}),
    ...(overrides.stealthProfile !== undefined ? { stealthProfile: overrides.stealthProfile } : {}),
  };
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds 2 MiB limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", reject);
  });
}

function isValidProbeSubmission(input: unknown): input is ProbeSubmission {
  if (typeof input !== "object" || input === null) return false;
  const obj = input as Record<string, unknown>;
  return (
    typeof obj.sessionId === "string" &&
    typeof obj.protocol === "object" &&
    obj.protocol !== null &&
    typeof obj.environment === "object" &&
    obj.environment !== null &&
    typeof obj.behavioral === "object" &&
    obj.behavioral !== null &&
    typeof obj.observation === "object" &&
    obj.observation !== null
  );
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

export async function startShieldServer(
  options: ShieldServerOptions = {},
): Promise<ShieldServerHandle> {
  const mode: ShieldMode = options.mode ?? "run";
  const host: "127.0.0.1" = "127.0.0.1";
  const requestedPort = options.port ?? 0;

  let activeContext: Partial<HostContext> = { ...(options.hostContext ?? {}) };
  let lastReport: ShieldSubmissionRecord | null = null;
  let reportWaiters: Array<{
    resolve: (record: ShieldSubmissionRecord) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let baselineWaiters: Array<{
    resolve: (record: ShieldBaselineRecord) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsedUrl.pathname;

    try {
      if (method === "GET" && pathname === "/") {
        const sessionId = randomUUID();
        const html = renderGauntletHtml({ mode, sessionId });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/iframe.html") {
        const html = renderIframeHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/worker.js") {
        const js = renderWorkerScript();
        res.writeHead(200, {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(js);
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, { ok: true, mode, host });
        return;
      }

      if (method === "POST" && pathname === "/api/report") {
        const raw = await readJsonBody(req);
        if (!isValidProbeSubmission(raw)) {
          sendJson(res, 400, { ok: false, error: "Invalid probe submission payload" });
          return;
        }
        const hostContext = buildHostContext({
          ...activeContext,
          ...(raw.runner !== undefined ? { runnerName: raw.runner } : {}),
        });
        const scorecard = scoreSubmission(raw, {
          hostContext,
          ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
        });
        const record: ShieldSubmissionRecord = { submission: raw, scorecard };
        lastReport = record;
        const pending = reportWaiters;
        reportWaiters = [];
        for (const waiter of pending) {
          clearTimeout(waiter.timer);
          waiter.resolve(record);
        }
        sendJson(res, 200, { ok: true, scorecard });
        return;
      }

      if (method === "POST" && pathname === "/api/baseline") {
        const raw = await readJsonBody(req);
        if (!isValidProbeSubmission(raw)) {
          sendJson(res, 400, { ok: false, error: "Invalid baseline submission payload" });
          return;
        }
        const hostContext = buildHostContext({
          ...activeContext,
          runnerName: "human-chrome",
        });
        const baseline = extractHumanBaseline(raw, hostContext);
        let savedPath: string | null = null;
        if (options.baselineSavePath !== undefined) {
          await saveHumanBaseline(options.baselineSavePath, baseline);
          savedPath = options.baselineSavePath;
        }
        const record: ShieldBaselineRecord = { baseline, savedPath };
        const pending = baselineWaiters;
        baselineWaiters = [];
        for (const waiter of pending) {
          clearTimeout(waiter.timer);
          waiter.resolve(record);
        }
        sendJson(res, 200, { ok: true, baseline, savedPath });
        return;
      }

      sendJson(res, 404, { ok: false, error: "Not found" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { ok: false, error: message });
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo | null;
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to resolve bound loopback address");
  }

  return {
    url: `http://${host}:${addr.port}`,
    host,
    port: addr.port,
    setActiveRunnerContext(context: Partial<HostContext>): void {
      activeContext = { ...context };
    },
    waitForReport(timeoutMs = 30_000): Promise<ShieldSubmissionRecord> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reportWaiters = reportWaiters.filter((w) => w.resolve !== resolve);
          reject(new Error(`Timed out waiting for shield report after ${timeoutMs}ms`));
        }, timeoutMs);
        reportWaiters.push({ resolve, reject, timer });
      });
    },
    waitForBaseline(timeoutMs = 300_000): Promise<ShieldBaselineRecord> {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          baselineWaiters = baselineWaiters.filter((w) => w.resolve !== resolve);
          reject(new Error(`Timed out waiting for human baseline submission after ${timeoutMs}ms`));
        }, timeoutMs);
        baselineWaiters.push({ resolve, reject, timer });
      });
    },
    getLastReport(): ShieldSubmissionRecord | null {
      return lastReport;
    },
    close(): Promise<void> {
      for (const waiter of reportWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Shield server closed"));
      }
      reportWaiters = [];
      for (const waiter of baselineWaiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("Shield server closed"));
      }
      baselineWaiters = [];
      return new Promise((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
  };
}
