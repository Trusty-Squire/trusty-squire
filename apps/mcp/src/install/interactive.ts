// Settings TUI — onboarding moved to web; `connect` runs with zero prompts.
// `settings` keeps a minimal picker for updating local OTP / registry prefs.

import { intro, outro, select, confirm, text, note, isCancel, cancel } from "@clack/prompts";
import chalk from "chalk";

import { detectInstalledAgents, AGENTS, type AgentTarget } from "./agents.js";
import type { ProxySettings } from "../bot/browser-process-runtime.js";
import { formatProxyForDisplay, validateProxyUrl } from "../bot/proxy-config.js";

export type ProxyUpdateAction =
  | { kind: "keep" }
  | { kind: "set"; url: string }
  | { kind: "clear" };

export interface InteractiveConfig {
  target: AgentTarget;
  registryEnabled: boolean;
  consentOperatorInboxOtp?: boolean;
  proxy?: ProxySettings | null;
  proxyUpdate?: ProxyUpdateAction;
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

function bailIfCancelled<T>(value: T | symbol): T {
  if (isCancel(value)) {
    cancel("Cancelled.");
    process.exit(130);
  }
  return value as T;
}

async function pickAgent(
  detected: Awaited<ReturnType<typeof detectInstalledAgents>>,
): Promise<AgentTarget> {
  if (detected.length === 1) {
    const only = detected[0]!;
    const yes = bailIfCancelled(
      await confirm({
        message: `Configure for ${chalk.bold(only.display_name)}?`,
        initialValue: true,
      }),
    );
    if (yes) return only.target;
  }
  const value = bailIfCancelled(
    await select({
      message: "Which coding agent should we configure?",
      options: Object.values(AGENTS).map((a) => {
        const hint = detected.some((d) => d.target === a.target) ? "installed" : "";
        return { value: a.target, label: a.display_name, hint };
      }),
    }),
  );
  return value as AgentTarget;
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
  if (config.proxy !== undefined && config.proxy !== null) {
    lines.push(`${chalk.dim("Browser proxy:")} ${formatProxyForDisplay(config.proxy)}`);
  } else {
    lines.push(`${chalk.dim("Browser proxy:")} ${chalk.dim("direct (none)")}`);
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

export async function runSettingsSetup(
  opts: {
    initialTarget?: AgentTarget;
    initialRegistryEnabled?: boolean;
    initialConsentOperatorInboxOtp?: boolean;
    initialProxy?: ProxySettings | null;
  } = {},
): Promise<InteractiveConfig> {
  intro("Trusty Squire settings");
  const detected = await detectInstalledAgents();
  const target = opts.initialTarget ?? (await pickAgent(detected));
  const registryEnabled = bailIfCancelled(
    await confirm({
      message: "Use the managed skill registry and contribute non-personal signup recipes?",
      initialValue: opts.initialRegistryEnabled ?? false,
    }),
  );
  const consentOperatorInboxOtp = bailIfCancelled(
    await confirm({
      message: "Let the squire read matching OTP/verification emails for requested services?",
      initialValue: opts.initialConsentOperatorInboxOtp ?? true,
    }),
  );
  const existingProxy = opts.initialProxy ?? null;
  const rawProxyInput = bailIfCancelled(
    await text({
      message:
        existingProxy !== null
          ? `Browser proxy URL (current: ${formatProxyForDisplay(existingProxy)}; Enter to keep, "none" to clear)`
          : "Browser proxy URL (optional, leave blank for direct)",
      placeholder:
        existingProxy !== null
          ? "Enter to keep, new URL to replace, or none to clear"
          : "socks5://host:1080 or http://user:pass@host:8080",
      validate: (value) => {
        const trimmed = (value ?? "").trim();
        if (trimmed.length === 0) return undefined;
        const lowered = trimmed.toLowerCase();
        if (lowered === "none" || lowered === "direct") return undefined;
        try {
          validateProxyUrl(trimmed);
          return undefined;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    }),
  );
  const trimmedProxy = rawProxyInput.trim();
  const loweredProxy = trimmedProxy.toLowerCase();
  let proxy: ProxySettings | null;
  let proxyUpdate: ProxyUpdateAction;
  if (trimmedProxy.length === 0) {
    proxy = existingProxy;
    proxyUpdate = { kind: "keep" };
  } else if (loweredProxy === "none" || loweredProxy === "direct") {
    proxy = null;
    proxyUpdate = { kind: "clear" };
  } else {
    proxy = validateProxyUrl(trimmedProxy);
    proxyUpdate = { kind: "set", url: trimmedProxy };
  }
  const config: InteractiveConfig = {
    target,
    registryEnabled,
    consentOperatorInboxOtp,
    proxy,
    proxyUpdate,
    advancedConfigured: true,
  };
  summarize(config);
  const proceed = bailIfCancelled(
    await confirm({
      message: "Save these settings?",
      initialValue: true,
    }),
  );
  if (!proceed) {
    cancel("Settings unchanged.");
    process.exit(0);
  }
  return config;
}

export function showOutro(message: string): void {
  outro(message);
}
