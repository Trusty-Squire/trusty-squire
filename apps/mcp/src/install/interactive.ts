// Setup helpers — onboarding and settings live on the web console.

import { outro, note } from "@clack/prompts";
import chalk from "chalk";

import { detectInstalledAgents, AGENTS, type AgentTarget } from "./agents.js";

export interface InteractiveConfig {
  target: AgentTarget;
  registryEnabled: boolean;
  consentOperatorInboxOtp?: boolean;
  advancedConfigured: boolean;
}

export function shouldRunInteractive(opts: {
  hasTty: boolean;
  skipBrowser: boolean;
  forceRelogin: boolean;
}): boolean {
  // Web-first onboarding: `connect` never blocks on terminal Q&A prompts.
  void opts;
  return false;
}

export function summarize(config: InteractiveConfig): void {
  const lines: string[] = [];
  const agentLabel = AGENTS[config.target].display_name;
  lines.push(`${chalk.dim("Agent:        ")}${chalk.bold(agentLabel)}`);
  lines.push(`${chalk.dim("Registry:     ")}${config.registryEnabled ? "enabled" : "off"}`);
  if (config.consentOperatorInboxOtp === false) {
    lines.push(`${chalk.dim("Email OTP:    ")}off`);
  } else if (config.consentOperatorInboxOtp === true) {
    lines.push(`${chalk.dim("Email OTP:    ")}allowed`);
  } else {
    lines.push(`${chalk.dim("Email OTP:    ")}${chalk.dim("allowed (default)")}`);
  }
  note(lines.join("\n"), "Settings summary");
}

export async function runInteractiveSetup(opts: {
  initialTarget?: AgentTarget;
  initialRegistryEnabled?: boolean;
}): Promise<InteractiveConfig> {
  const detected = await detectInstalledAgents();
  const target = opts.initialTarget ?? detected[0]?.target ?? "claude-code";
  return {
    target,
    registryEnabled: opts.initialRegistryEnabled ?? true,
    advancedConfigured: false,
  };
}

export function showOutro(message: string): void {
  outro(message);
}
