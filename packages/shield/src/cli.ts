import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatComparativeScorecard } from "./format.js";
import {
  DEFAULT_RUNNERS,
  normalizeRunnerId,
  runTargetById,
  type SupportedRunnerId,
} from "./runners.js";
import { loadHumanBaseline } from "./score.js";
import { buildHostContext, startShieldServer } from "./server.js";
import type { ComparativeReport, HumanBaseline, ShieldMode } from "./types.js";

export interface ParsedCliArgs {
  command: ShieldMode;
  port: number;
  outPath: string | null;
  baselinePath: string | null;
  runners: SupportedRunnerId[];
  jsonOutput: boolean;
  help: boolean;
}

export const DEFAULT_BASELINE_FILENAME = ".shield-human-baseline.json";

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let command: ShieldMode = "run";
  let port = 0;
  let outPath: string | null = null;
  let baselinePath: string | null = null;
  let runners: SupportedRunnerId[] = [...DEFAULT_RUNNERS];
  let jsonOutput = false;
  let help = false;

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      jsonOutput = true;
      continue;
    }
    if (arg === "--port" || arg === "-p") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--port requires a numeric value");
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${next}`);
      }
      port = parsed;
      continue;
    }
    if (arg === "--out" || arg === "-o") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--out requires a file path");
      outPath = next;
      continue;
    }
    if (arg === "--baseline" || arg === "-b") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--baseline requires a file path");
      baselinePath = next;
      continue;
    }
    if (arg === "--runners" || arg === "-r") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--runners requires a comma-separated list");
      const parts = next
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length === 0) throw new Error("--runners list cannot be empty");
      const validated: SupportedRunnerId[] = [];
      for (const p of parts) {
        const normalized = normalizeRunnerId(p);
        if (normalized === null) {
          throw new Error(
            `Unknown runner "${p}". Supported: ${DEFAULT_RUNNERS.join(", ")}`,
          );
        }
        validated.push(normalized);
      }
      runners = validated;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    positional.push(arg);
  }

  if (positional.length > 0) {
    const cmd = positional[0]!;
    if (cmd === "run" || cmd === "human" || cmd === "serve") {
      command = cmd;
    } else {
      throw new Error(`Unknown command "${cmd}". Expected: run | human | serve`);
    }
  }

  return {
    command,
    port,
    outPath,
    baselinePath,
    runners,
    jsonOutput,
    help,
  };
}

export function renderUsage(): string {
  return [
    "Trusty Squire Shield — Local Automation Detection Harness",
    "",
    "Usage:",
    "  shield [run|human|serve] [options]",
    "",
    "Commands:",
    "  run     Start local probe server, run browser targets, print comparative scorecard (default)",
    "  human   Start local probe server for one manual submission in stock Chrome; saves anonymous baseline JSON",
    "  serve   Keep the local probe server running on 127.0.0.1 for interactive inspection",
    "",
    "Options:",
    "  -p, --port <port>          Loopback port on 127.0.0.1 (default: 0 = ephemeral)",
    `  -r, --runners <list>       Comma-separated runners: ${DEFAULT_RUNNERS.join(",")}`,
    "  -b, --baseline <path>      Human baseline JSON path to load (run) or save (human)",
    "  -o, --out <path>           Write full comparative JSON report to file",
    "      --json                 Print raw JSON report to stdout instead of formatted table",
    "  -h, --help                 Show this help",
  ].join("\n");
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.help) {
    process.stdout.write(`${renderUsage()}\n`);
    return 0;
  }

  if (args.command === "serve") {
    const server = await startShieldServer({
      mode: "serve",
      port: args.port,
    });
    process.stdout.write(
      `Shield probe server listening at ${server.url} (127.0.0.1 loopback only)\n` +
        `Press Ctrl+C to stop.\n`,
    );
    await new Promise<void>((resolveStop) => {
      const stop = (): void => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        resolveStop();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    await server.close();
    return 0;
  }

  if (args.command === "human") {
    const savePath = resolve(args.baselinePath ?? DEFAULT_BASELINE_FILENAME);
    const server = await startShieldServer({
      mode: "human",
      port: args.port,
      baselineSavePath: savePath,
    });
    process.stdout.write(
      `Human baseline capture ready at ${server.url}\n` +
        `Open that URL in stock Chrome, complete the local fake form once, and click submit.\n` +
        `Only anonymous numeric timing/trajectory statistics will be saved to: ${savePath}\n`,
    );
    try {
      const record = await server.waitForBaseline(300_000);
      process.stdout.write(
        `\nCaptured anonymous human baseline -> ${record.savedPath ?? savePath}\n` +
          `Hard tells passed: ${record.baseline.hardTellsPassed}\n`,
      );
      return 0;
    } finally {
      await server.close();
    }
  }

  // Default: "run"
  let baseline: HumanBaseline | undefined;
  let resolvedBaselinePath: string | null = null;
  if (args.baselinePath !== null) {
    resolvedBaselinePath = resolve(args.baselinePath);
    baseline = await loadHumanBaseline(resolvedBaselinePath);
    process.stderr.write(`[shield] loaded human baseline from ${resolvedBaselinePath}\n`);
  } else {
    const defaultPath = resolve(DEFAULT_BASELINE_FILENAME);
    if (await fileExists(defaultPath)) {
      try {
        baseline = await loadHumanBaseline(defaultPath);
        resolvedBaselinePath = defaultPath;
        process.stderr.write(
          `[shield] auto-loaded human baseline from ${defaultPath}\n`,
        );
      } catch (err) {
        process.stderr.write(
          `[shield] warning: ignoring invalid/tainted auto-discovered baseline at ${defaultPath}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  const server = await startShieldServer({
    mode: "run",
    port: args.port,
    ...(baseline !== undefined ? { baseline } : {}),
  });

  const host = buildHostContext({ runnerName: "host" });
  const runs = [];
  try {
    for (const runner of args.runners) {
      process.stderr.write(`[shield] running target: ${runner} against ${server.url}\n`);
      const result = await runTargetById(server, runner);
      runs.push(result);
    }
  } finally {
    await server.close();
  }

  const report: ComparativeReport = {
    generatedAt: new Date().toISOString(),
    host: {
      platform: host.platform,
      arch: host.arch,
      nodeVersion: host.nodeVersion,
      display: host.display,
      hasDisplay: host.hasDisplay,
    },
    baselineSource: baseline !== undefined ? "human-baseline" : "built-in-reference",
    baselinePath: resolvedBaselinePath,
    runs,
    ...(baseline !== undefined ? { humanBaseline: baseline } : {}),
  };

  if (args.outPath !== null) {
    const outResolved = resolve(args.outPath);
    await mkdir(dirname(outResolved), { recursive: true });
    await writeFile(outResolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stderr.write(`[shield] wrote JSON report to ${outResolved}\n`);
  }

  if (args.jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatComparativeScorecard(report)}\n`);
  }

  const hadRunnerError = runs.some((r) => r.error !== undefined);
  return hadRunnerError ? 1 : 0;
}

const isMainModule =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(`[shield] fatal error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
