import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startShieldServer } from "../server.js";
import type { ProbeSubmission } from "../types.js";

function sampleSubmission(): ProbeSubmission {
  return {
    sessionId: "srv-test-session",
    submittedAt: "2026-11-28T00:00:00.000Z",
    protocol: {
      runtimeEnableTrap: {
        initial: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        duringSession: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        postInteraction: {
          consoleDebugGetter: false,
          errorStackGetter: false,
          prepareStackTrace: false,
          triggered: false,
        },
        triggered: false,
      },
      webdriver: {
        value: false,
        ownPropertyOnNavigator: false,
        prototypeDescriptorExists: true,
        prototypeGetterNative: true,
        prototypeGetterSnippet: "function get webdriver() { [native code] }",
      },
      automationGlobals: {
        matchedWindowKeys: [],
        matchedDocumentKeys: [],
        chromePresent: true,
        chromeRuntimePresent: true,
        chromeRuntimeIdPresent: false,
        chromeCsiPresent: true,
        chromeLoadTimesPresent: true,
        chromeRuntimeAnomaly: false,
      },
      nativeFunctionIntegrity: {
        checks: [{ name: "Function.prototype.toString", native: true, snippet: "function toString() { [native code] }" }],
        allNative: true,
      },
      workerConsistency: {
        available: true,
        error: null,
        main: {
          userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
          platform: "Linux x86_64",
          languages: ["en-US"],
          hardwareConcurrency: 8,
          deviceMemory: 8,
          webdriver: false,
        },
        worker: {
          userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
          platform: "Linux x86_64",
          languages: ["en-US"],
          hardwareConcurrency: 8,
          deviceMemory: 8,
          webdriver: false,
        },
        mismatches: [],
      },
    },
    environment: {
      webgl: {
        available: true,
        vendor: "Google Inc.",
        renderer: "ANGLE",
        unmaskedVendor: "Google Inc.",
        unmaskedRenderer: "ANGLE (Intel)",
        softwareRenderer: false,
        canvasReadable: true,
        canvasHash: "deadbeef",
        webglPixelHash: "00112233",
      },
      windowGeometry: {
        outerWidth: 1280,
        outerHeight: 900,
        innerWidth: 1280,
        innerHeight: 810,
        screenWidth: 1920,
        screenHeight: 1080,
        availWidth: 1920,
        availHeight: 1040,
        screenX: 40,
        screenY: 40,
        devicePixelRatio: 1,
        chromeWidthDelta: 0,
        chromeHeightDelta: 90,
        zeroChrome: false,
        originZeroZero: false,
      },
      permissions: {
        clipboardRead: "prompt",
        clipboardWrite: "prompt",
        notifications: "prompt",
        geolocation: "prompt",
        preGrantedWithoutGesture: [],
      },
      browserSurface: {
        userAgent: "Mozilla/5.0 Chrome/131.0.0.0",
        headlessUa: false,
        pluginsLength: 5,
        mimeTypesLength: 2,
        pdfViewerEnabled: true,
        h264Support: "probably",
        aacSupport: "probably",
        intlTimeZone: "UTC",
        timezoneOffsetMinutes: 0,
        timezoneConsistent: true,
        languages: ["en-US"],
      },
    },
    behavioral: {
      pageLoadTs: 0,
      firstActionTs: 500,
      submitTs: 2000,
      pointerMoves: [],
      pointerClicks: [],
      keyEvents: [],
      inputEvents: [],
      scrollEvents: [],
      iframeInteraction: {
        attempted: false,
        focused: false,
        typedLength: 0,
        clicked: false,
        pointerTrusted: null,
        keyTrusted: null,
      },
    },
    observation: {
      focusBlurEvents: [],
      programmaticScrollJumps: 0,
      scrollBeforePointerCount: 0,
      domAttributeMutations: 0,
      unexpectedDataAttributes: [],
      focusBlurChurnCount: 0,
    },
  };
}

describe("local shield probe server", () => {
  it("binds strictly to 127.0.0.1 and serves gauntlet, iframe, worker, health, and /api/report", async () => {
    const server = await startShieldServer({ mode: "run", port: 0 });
    try {
      expect(server.host).toBe("127.0.0.1");
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      const healthResp = await fetch(`${server.url}/api/health`);
      expect(healthResp.status).toBe(200);
      const health = (await healthResp.json()) as { ok: boolean; host: string; mode: string };
      expect(health).toEqual({ ok: true, mode: "run", host: "127.0.0.1" });

      const htmlResp = await fetch(`${server.url}/`);
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain("Local Shield Signup Gauntlet");
      expect(html).toContain('id="full-name"');
      expect(html).toContain('id="shield-frame"');

      const iframeResp = await fetch(`${server.url}/iframe.html`);
      expect(iframeResp.status).toBe(200);
      expect(await iframeResp.text()).toContain('id="iframe-code"');

      const workerResp = await fetch(`${server.url}/worker.js`);
      expect(workerResp.status).toBe(200);
      expect(await workerResp.text()).toContain("self.navigator");

      const notFound = await fetch(`${server.url}/missing`);
      expect(notFound.status).toBe(404);

      const badReport = await fetch(`${server.url}/api/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bogus: true }),
      });
      expect(badReport.status).toBe(400);

      server.setActiveRunnerContext({ runnerName: "integration-runner" });
      const waiter = server.waitForReport(5_000);
      const reportResp = await fetch(`${server.url}/api/report`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sampleSubmission()),
      });
      expect(reportResp.status).toBe(200);
      const reportBody = (await reportResp.json()) as {
        ok: boolean;
        scorecard: { runnerName: string; hardTellsFailed: number };
      };
      expect(reportBody.ok).toBe(true);
      expect(reportBody.scorecard.runnerName).toBe("integration-runner");
      expect(reportBody.scorecard.hardTellsFailed).toBe(0);

      const waited = await waiter;
      expect(waited.scorecard.sessionId).toBe("srv-test-session");
      expect(server.getLastReport()?.scorecard.sessionId).toBe("srv-test-session");
    } finally {
      await server.close();
    }
  });

  it("saves anonymous human baseline JSON without persisting any extra PII fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "shield-server-baseline-"));
    const baselinePath = join(dir, "human.json");
    const server = await startShieldServer({
      mode: "human",
      port: 0,
      baselineSavePath: baselinePath,
    });
    try {
      const waiter = server.waitForBaseline(5_000);
      const payloadWithExtraPii = {
        ...sampleSubmission(),
        formValues: {
          fullName: "Private Person Name",
          email: "private-human@example.test",
        },
      };
      const resp = await fetch(`${server.url}/api/baseline`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payloadWithExtraPii),
      });
      expect(resp.status).toBe(200);
      const record = await waiter;
      expect(record.savedPath).toBe(baselinePath);
      expect(record.baseline.hardTellsPassed).toBe(true);

      const diskContent = await readFile(baselinePath, "utf8");
      expect(diskContent).not.toContain("Private Person Name");
      expect(diskContent).not.toContain("private-human@example.test");
      expect(diskContent).not.toContain("formValues");
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
