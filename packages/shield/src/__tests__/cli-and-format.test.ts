import { describe, expect, it } from "vitest";
import { parseCliArgs, renderUsage } from "../cli.js";
import { formatComparativeScorecard } from "../format.js";
import { loadSquirewrightDriverModule } from "../runners.js";
import type { ComparativeReport } from "../types.js";

describe("shield CLI argument parser", () => {
  it("parses defaults cleanly", () => {
    const args = parseCliArgs([]);
    expect(args).toEqual({
      command: "run",
      port: 0,
      outPath: null,
      baselinePath: null,
      runners: [
        "vanilla-playwright",
        "squirewright-ax",
        "squirewright-full",
        "squirewright-fast",
      ],
      jsonOutput: false,
      help: false,
    });
  });

  it("parses subcommands, runners, aliases, and flags", () => {
    const args = parseCliArgs([
      "human",
      "--port",
      "4789",
      "--baseline",
      "./my-baseline.json",
      "--out",
      "./report.json",
      "--runners",
      "playwright,squirewright,squirewright-full,squirewright-fast",
      "--json",
    ]);
    expect(args.command).toBe("human");
    expect(args.port).toBe(4789);
    expect(args.baselinePath).toBe("./my-baseline.json");
    expect(args.outPath).toBe("./report.json");
    expect(args.runners).toEqual([
      "vanilla-playwright",
      "squirewright-ax",
      "squirewright-full",
      "squirewright-fast",
    ]);
    expect(args.jsonOutput).toBe(true);
  });

  it("rejects unknown commands, runners, flags, and invalid ports", () => {
    expect(() => parseCliArgs(["deploy"])).toThrow(/Unknown command/);
    expect(() => parseCliArgs(["--port", "99999"])).toThrow(/Invalid --port/);
    expect(() => parseCliArgs(["--runners", "invalid-bot"])).toThrow(/Unknown runner/);
    expect(() => parseCliArgs(["--mystery"])).toThrow(/Unknown option/);
  });

  it("rejects inherited Object.prototype property names passed to --runners", () => {
    for (const protoProp of ["constructor", "toString", "__proto__"]) {
      expect(() => parseCliArgs(["--runners", protoProp])).toThrow(/Unknown runner/);
    }
  });

  it("renders usage text with Squirewright runners", () => {
    const text = renderUsage();
    expect(text).toContain("run");
    expect(text).toContain("human");
    expect(text).toContain("serve");
    expect(text).toContain("squirewright-ax");
    expect(text).toContain("squirewright-full");
    expect(text).toContain("squirewright-fast");
  });

  it("throws an actionable build hint when apps/mcp driver dist is missing", async () => {
    await expect(
      loadSquirewrightDriverModule(new URL("./does-not-exist-driver.js", import.meta.url)),
    ).rejects.toThrow(/pnpm --filter @trusty-squire\/mcp build/);
  });
});

describe("comparative scorecard formatter", () => {
  it("renders multi-runner tables, host context, and error rows", () => {
    const report: ComparativeReport = {
      generatedAt: "2026-11-28T00:00:00.000Z",
      host: {
        platform: "linux",
        arch: "x64",
        nodeVersion: "v20.11.0",
        display: null,
        hasDisplay: false,
      },
      baselineSource: "built-in-reference",
      baselinePath: null,
      runs: [
        {
          runnerName: "vanilla-playwright",
          durationMs: 1200,
          scorecard: {
            sessionId: "s1",
            runnerName: "vanilla-playwright",
            verdict: "detected-hard",
            hardTells: [
              {
                id: "navigator-webdriver",
                label: "navigator.webdriver & descriptor integrity",
                severity: "fail",
                evidence: "navigator.webdriver === true",
              },
            ],
            hardTellsFailed: 1,
            environmentFlags: [
              {
                id: "webgl-renderer",
                label: "WebGL renderer & GPU authenticity",
                severity: "warn",
                hostContextSensitive: true,
                evidence: "Software renderer detected: SwiftShader",
              },
            ],
            environmentWarnings: 1,
            environmentFailures: 0,
            observationFlags: [
              {
                id: "programmatic-scroll-before-pointer",
                label: "Programmatic scroll jumps before pointer arrival",
                severity: "pass",
                evidence: "No unexpected programmatic scroll jumps",
              },
            ],
            observationFailures: 0,
            behavioralScore: 22,
            behavioralMetrics: [
              {
                id: "pointer-teleport-ratio",
                label: "Pointer teleport ratio",
                value: 1,
                unit: "ratio",
                referenceRange: "<= 0.2",
                severity: "fail",
                penalty: 18,
                evidence: "100% teleport clicks",
              },
            ],
            behavioralSummary: {
              pointerTeleportRatio: 1,
              pointerCurvatureMedian: null,
              pointerApproachDecelRatio: null,
              hoverToClickDwellMedianMs: 0,
              clickHoldMedianMs: 1,
              keyFlightMeanMs: null,
              keyFlightCv: null,
              keyHoldMedianMs: null,
              keyHoldCv: null,
              programmaticInputCount: 2,
              programmaticClearCount: 0,
              untrustedEventCount: 0,
              loadToFirstActionMs: 40,
              programmaticScrollRatio: 1,
              scrollDwellMedianMs: null,
              pointerMoveCount: 0,
              clickCount: 3,
              keydownCount: 0,
            },
            baselineSource: "built-in-reference",
            hostContext: {
              platform: "linux",
              arch: "x64",
              nodeVersion: "v20.11.0",
              display: null,
              hasDisplay: false,
              runnerName: "vanilla-playwright",
              channel: "bundled-chromium",
              launchMode: "headless",
              stealthProfile: "none",
            },
          },
        },
        {
          runnerName: "squirewright-ax",
          durationMs: 450,
          error: "simulated runner error",
        },
      ],
    };

    const output = formatComparativeScorecard(report);
    expect(output).toContain("TRUSTY SQUIRE SHIELD");
    expect(output).toContain("vanilla-playwright");
    expect(output).toContain("detected-hard");
    expect(output).toContain("22/100");
    expect(output).toContain("WARN (host)");
    expect(output).toContain("simulated runner error");
    expect(output).toContain("Layer 1: Deterministic Hard Tells");
    expect(output).toContain("Layer 3: Behavioral Biometrics");
  });
});
