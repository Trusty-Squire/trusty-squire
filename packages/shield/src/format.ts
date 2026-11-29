import type {
  CheckSeverity,
  ComparativeReport,
  RunnerExecutionReport,
  ScorecardResult,
} from "./types.js";

function badge(severity: CheckSeverity): string {
  if (severity === "pass") return "PASS";
  if (severity === "warn") return "WARN";
  return "FAIL";
}

function pad(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + " ".repeat(width - text.length);
}

function formatMetricValue(value: number | null, unit: string): string {
  if (value === null) return "n/a";
  if (unit === "ms") return `${value}ms`;
  if (unit === "ratio") return `${Math.round(value * 100)}%`;
  if (unit === "cv") return value.toFixed(3);
  if (unit === "flag") return value > 0 ? "yes" : "skipped";
  return String(value);
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, idx) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[idx] ?? "";
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const line = (cells: readonly string[]): string =>
    "| " + cells.map((c, i) => pad(c, widths[i]!)).join(" | ") + " |";
  const sep = "|-" + widths.map((w) => "-".repeat(w)).join("-|-") + "-|";

  return [line(headers), sep, ...rows.map((r) => line(r))].join("\n");
}

export function formatComparativeScorecard(report: ComparativeReport): string {
  const lines: string[] = [];
  const scoredRuns = report.runs.filter(
    (r): r is RunnerExecutionReport & { scorecard: ScorecardResult } =>
      r.scorecard !== undefined,
  );

  lines.push("========================================================================");
  lines.push("TRUSTY SQUIRE SHIELD — LOCAL AUTOMATION DETECTION SCORECARD");
  lines.push("========================================================================");
  lines.push(
    `Generated: ${report.generatedAt} | Host: ${report.host.platform}/${report.host.arch} | Node: ${report.host.nodeVersion}`,
  );
  lines.push(
    `Display: ${report.host.hasDisplay ? (report.host.display ?? "set") : "none (headless/Xvfb)"} | Baseline: ${report.baselineSource}${report.baselinePath ? ` (${report.baselinePath})` : ""}`,
  );
  lines.push("");

  // 1. High-level summary table
  lines.push("## Summary");
  const summaryRows = report.runs.map((run) => {
    if (run.error !== undefined || run.scorecard === undefined) {
      return [
        run.runnerName,
        "ERROR",
        "-",
        "-",
        "-",
        "-",
        `${run.durationMs}ms (${run.error ?? "no scorecard"})`,
      ];
    }
    const sc = run.scorecard;
    const ctxBits = [
      sc.hostContext.channel ?? null,
      sc.hostContext.launchMode ?? null,
      sc.hostContext.stealthProfile ?? null,
    ].filter((b): b is string => b !== null && b.length > 0);
    return [
      run.runnerName,
      sc.verdict,
      `${sc.hardTellsFailed}/${sc.hardTells.length}`,
      `${sc.environmentFailures}F / ${sc.environmentWarnings}W`,
      `${sc.observationFailures}F`,
      `${sc.behavioralScore}/100`,
      ctxBits.length > 0 ? ctxBits.join(" · ") : `${run.durationMs}ms`,
    ];
  });
  lines.push(
    renderTable(
      [
        "Runner",
        "Verdict",
        "Hard Tells Failed",
        "Env Flags",
        "Obs Flags",
        "Behavioral",
        "Runtime Context",
      ],
      summaryRows,
    ),
  );
  lines.push("");

  if (scoredRuns.length === 0) {
    lines.push("No completed scorecards to compare.");
    return lines.join("\n");
  }

  const runnerHeaders = scoredRuns.map((r) => r.runnerName);

  // 2. Hard Tells Matrix
  lines.push("## Layer 1: Deterministic Hard Tells (Protocol & CDP)");
  const hardIds = scoredRuns[0]!.scorecard.hardTells.map((h) => ({
    id: h.id,
    label: h.label,
  }));
  const hardRows = hardIds.map(({ id, label }) => [
    label,
    ...scoredRuns.map((r) => {
      const found = r.scorecard.hardTells.find((h) => h.id === id);
      return found ? badge(found.severity) : "n/a";
    }),
  ]);
  lines.push(renderTable(["Check", ...runnerHeaders], hardRows));
  lines.push("");

  // 3. Environment & Fingerprint Matrix
  lines.push("## Layer 2: Environment & Rendering Fingerprint");
  const envIds = scoredRuns[0]!.scorecard.environmentFlags.map((f) => ({
    id: f.id,
    label: f.label,
  }));
  const envRows = envIds.map(({ id, label }) => [
    label,
    ...scoredRuns.map((r) => {
      const found = r.scorecard.environmentFlags.find((f) => f.id === id);
      if (!found) return "n/a";
      const suffix = found.hostContextSensitive ? " (host)" : "";
      return `${badge(found.severity)}${suffix}`;
    }),
  ]);
  lines.push(renderTable(["Check", ...runnerHeaders], envRows));
  lines.push("");

  // 4. Behavioral Biometrics Matrix
  lines.push("## Layer 3: Behavioral Biometrics");
  const metricIds = scoredRuns[0]!.scorecard.behavioralMetrics.map((m) => ({
    id: m.id,
    label: m.label,
    ref: m.referenceRange,
  }));
  const behRows = metricIds.map(({ id, label, ref }) => [
    label,
    ref,
    ...scoredRuns.map((r) => {
      const found = r.scorecard.behavioralMetrics.find((m) => m.id === id);
      if (!found) return "n/a";
      return `${badge(found.severity)} (${formatMetricValue(found.value, found.unit)})`;
    }),
  ]);
  lines.push(renderTable(["Metric", "Reference", ...runnerHeaders], behRows));
  lines.push("");

  // 5. Observation Footprint Matrix
  lines.push("## Layer 4: Observation Footprint");
  const obsIds = scoredRuns[0]!.scorecard.observationFlags.map((f) => ({
    id: f.id,
    label: f.label,
  }));
  const obsRows = obsIds.map(({ id, label }) => [
    label,
    ...scoredRuns.map((r) => {
      const found = r.scorecard.observationFlags.find((f) => f.id === id);
      return found ? badge(found.severity) : "n/a";
    }),
  ]);
  lines.push(renderTable(["Check", ...runnerHeaders], obsRows));
  lines.push("");

  // 6. Detailed findings per runner (failed & warned items with exact evidence)
  lines.push("## Detailed Findings by Runner");
  for (const run of scoredRuns) {
    const sc = run.scorecard;
    lines.push(`\n### ${run.runnerName} — ${sc.verdict} (behavioral ${sc.behavioralScore}/100)`);
    const issues = [
      ...sc.hardTells
        .filter((h) => h.severity !== "pass")
        .map((h) => `[HARD ${badge(h.severity)}] ${h.label}: ${h.evidence}`),
      ...sc.environmentFlags
        .filter((e) => e.severity !== "pass")
        .map((e) => `[ENV  ${badge(e.severity)}] ${e.label}: ${e.evidence}`),
      ...sc.behavioralMetrics
        .filter((m) => m.severity !== "pass")
        .map((m) => `[BEH  ${badge(m.severity)}] ${m.label} (-${m.penalty}): ${m.evidence}`),
      ...sc.observationFlags
        .filter((o) => o.severity !== "pass")
        .map((o) => `[OBS  ${badge(o.severity)}] ${o.label}: ${o.evidence}`),
    ];
    if (issues.length === 0) {
      lines.push("  No warnings or failures detected.");
    } else {
      for (const line of issues) lines.push(`  - ${line}`);
    }
  }

  return lines.join("\n");
}
