import { readFileSync } from "node:fs";
import process from "node:process";
import type { Writable } from "node:stream";
import { brokerSocketPath, isUnavailable } from "../bot/broker/discovery.js";
import { brokerOwnerApprovalTokenPath } from "../bot/broker/operator.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { BrokerClient } from "../bot/broker/transport.js";
import { currentProfileDir, profilePathIdentity } from "../bot/profile.js";
import type { AmbiguousOtpCandidate } from "../bot/otp/types.js";
import {
  CLI_EXIT_BROKER_UNAVAILABLE,
  CLI_EXIT_OK,
  CLI_EXIT_RUNTIME_ERROR,
  CLI_EXIT_USAGE_ERROR,
} from "./repl-cli.js";

export interface OtpCliIo {
  stdout?: Writable;
  stderr?: Writable;
  env?: NodeJS.ProcessEnv;
}

interface PendingOtpRow {
  readonly approvalId: string;
  readonly topOrigin: string;
  readonly recipientFrameOrigin: string;
  readonly challengeStart: number;
  readonly recipientFieldKey: string;
  readonly candidates: readonly AmbiguousOtpCandidate[];
  readonly status: "pending" | "approved" | "denied";
  readonly createdAtMs: number;
}

const USAGE_TEXT = `Usage:
  mcp otp pending [--socket <path>] [--token-file <path>] [--json]
  mcp otp approve <approvalId> <messageId> [--socket <path>] [--token-file <path>] [--json]
  mcp otp deny <approvalId> [--reason <text>] [--socket <path>] [--token-file <path>] [--json]

Owner-only CLI for inspecting and deciding pending OTP candidate selections
over the local Trusty Squire broker daemon Unix socket.
`;

function readNextFlag(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing value for ${flag}`);
  }
  return value;
}

function resolveOwnerTokenPath(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicit !== undefined && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const fromEnv = env.TRUSTY_SQUIRE_OTP_OWNER_TOKEN_PATH?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return brokerOwnerApprovalTokenPath(profilePathIdentity(currentProfileDir()));
}

function resolveSocketPath(explicit: string | undefined, env: NodeJS.ProcessEnv): string {
  if (explicit !== undefined && explicit.trim().length > 0) {
    return explicit.trim();
  }
  const fromEnv = env.TRUSTY_SQUIRE_BROKER_SOCKET?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return fromEnv;
  }
  return brokerSocketPath();
}

function formatAgeMs(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1_000));
  if (seconds < 60) return `${String(seconds)}s ago`;
  return `${String(Math.round(seconds / 60))}m ago`;
}

function formatPendingHuman(pending: readonly PendingOtpRow[]): string {
  if (pending.length === 0) {
    return "No pending OTP owner selections.\n";
  }
  const lines: string[] = [];
  for (const item of pending) {
    lines.push(
      `approvalId=${item.approvalId} status=${item.status} origin=${item.topOrigin} frame=${item.recipientFrameOrigin} challengeStart=${String(item.challengeStart)} target=${item.recipientFieldKey}`,
    );
    for (const candidate of item.candidates) {
      lines.push(
        `  - messageId=${candidate.messageId} sender=${candidate.senderLabel} (${formatAgeMs(candidate.relativeAgeMs)})`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Owner-facing CLI for inspecting and approving/denying pending OTP candidate
 * selections over the live broker daemon Unix socket.
 *
 * Authenticates exclusively with the daemon's mode-0600 owner token file and
 * never prints the token or plaintext OTP digits.
 */
export async function runOtpCli(
  argv: readonly string[],
  io: OtpCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;

  const subcommand = argv[0];
  if (
    subcommand === undefined ||
    subcommand === "-h" ||
    subcommand === "--help" ||
    subcommand === "help"
  ) {
    stdout.write(USAGE_TEXT);
    return CLI_EXIT_OK;
  }

  let socketFlag: string | undefined;
  let tokenFileFlag: string | undefined;
  let reasonFlag: string | undefined;
  let jsonOutput = false;
  const positionals: string[] = [];

  try {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") {
        stdout.write(USAGE_TEXT);
        return CLI_EXIT_OK;
      }
      if (arg === "--json") {
        jsonOutput = true;
      } else if (arg === "--socket") {
        socketFlag = readNextFlag(argv, i, "--socket");
        i += 1;
      } else if (arg === "--token-file") {
        tokenFileFlag = readNextFlag(argv, i, "--token-file");
        i += 1;
      } else if (arg === "--reason") {
        reasonFlag = readNextFlag(argv, i, "--reason");
        i += 1;
      } else if (arg.startsWith("-")) {
        throw new Error(`Unknown flag: ${arg}`);
      } else {
        positionals.push(arg);
      }
    }
  } catch (err) {
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE_TEXT}`);
    return CLI_EXIT_USAGE_ERROR;
  }

  const normalizedSub = subcommand === "list" ? "pending" : subcommand;
  if (normalizedSub !== "pending" && normalizedSub !== "approve" && normalizedSub !== "deny") {
    stderr.write(`Unknown otp subcommand "${subcommand}".\n${USAGE_TEXT}`);
    return CLI_EXIT_USAGE_ERROR;
  }
  if (normalizedSub === "pending" && positionals.length > 0) {
    stderr.write(`Unexpected arguments for "otp pending".\n${USAGE_TEXT}`);
    return CLI_EXIT_USAGE_ERROR;
  }
  if (normalizedSub === "approve" && positionals.length !== 2) {
    stderr.write(`Usage: mcp otp approve <approvalId> <messageId>\n`);
    return CLI_EXIT_USAGE_ERROR;
  }
  if (normalizedSub === "deny" && positionals.length !== 1) {
    stderr.write(`Usage: mcp otp deny <approvalId> [--reason <text>]\n`);
    return CLI_EXIT_USAGE_ERROR;
  }

  const tokenPath = resolveOwnerTokenPath(tokenFileFlag, env);
  let ownerToken: string;
  try {
    ownerToken = readFileSync(tokenPath, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "EACCES";
    stderr.write(`Failed to read broker owner approval token at ${tokenPath} (${code}).\n`);
    return CLI_EXIT_RUNTIME_ERROR;
  }
  if (ownerToken.length === 0) {
    stderr.write(`Broker owner approval token file at ${tokenPath} is empty.\n`);
    return CLI_EXIT_RUNTIME_ERROR;
  }

  const socketPath = resolveSocketPath(socketFlag, env);
  let client: BrokerClient | undefined;
  try {
    client = await BrokerClient.connect(socketPath, { probe: true });
    if (normalizedSub === "pending") {
      const response = (await client.call("otp_owner_pending", { ownerToken })) as {
        pending: PendingOtpRow[];
      };
      if (jsonOutput) {
        stdout.write(`${JSON.stringify(response)}\n`);
      } else {
        stdout.write(formatPendingHuman(response.pending));
      }
      return CLI_EXIT_OK;
    }

    if (normalizedSub === "approve") {
      const [approvalId, selectedMessageId] = positionals as [string, string];
      const response = (await client.call("otp_owner_decide", {
        ownerToken,
        approvalId,
        decision: "approve",
        selectedMessageId,
      })) as { approvalId: string; status: "approved"; selectedMessageId: string };
      if (jsonOutput) {
        stdout.write(`${JSON.stringify(response)}\n`);
      } else {
        stdout.write(
          `Approved OTP selection ${response.approvalId} for messageId=${response.selectedMessageId}.\n`,
        );
      }
      return CLI_EXIT_OK;
    }

    const [approvalId] = positionals as [string];
    const response = (await client.call("otp_owner_decide", {
      ownerToken,
      approvalId,
      decision: "deny",
      ...(reasonFlag !== undefined ? { reason: reasonFlag } : {}),
    })) as { approvalId: string; status: "denied" };
    if (jsonOutput) {
      stdout.write(`${JSON.stringify(response)}\n`);
    } else {
      stdout.write(`Denied OTP selection ${response.approvalId}.\n`);
    }
    return CLI_EXIT_OK;
  } catch (err) {
    if (isUnavailable(err)) {
      stderr.write(`Trusty Squire broker daemon is unavailable at ${socketPath}.\n`);
      return CLI_EXIT_BROKER_UNAVAILABLE;
    }
    if (err instanceof BrokerRefusal) {
      stderr.write(`${err.code}: ${err.message}\n`);
      return CLI_EXIT_RUNTIME_ERROR;
    }
    stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return CLI_EXIT_RUNTIME_ERROR;
  } finally {
    await client?.close().catch(() => undefined);
  }
}
