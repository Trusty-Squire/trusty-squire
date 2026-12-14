// Setup CLI — connect / settings / logout subcommands.
//
// `connect` is the ONE onboarding AND re-auth pathway. There is no separate
// `login` command: a second command that could seed a provider session
// independently of the account claim is exactly how an install ended up
// "connected" with no live Google session.
//
//   npx @trusty-squire/mcp connect --target=claude-code
//     Issues a machine token, then opens the trustysquire install-
//     confirm page in the bot's own Chrome. The user signs in there
//     once with Google — that single sign-in does TWO things:
//       (a) trustysquire claims the install and binds the machine to
//           the user's account, and
//       (b) the bot's Chrome profile gains a provider session it can
//           ride on future signups (Resend, Postmark, etc.).
//     One Google login, both jobs done. The completed in-profile ceremony
//     establishes the Google session without a second profile probe.
//
//   npx @trusty-squire/mcp connect --force-relogin[=google|github]
//     Re-auth. Clears the selected provider (or the whole profile) and
//     re-runs the same ceremony. This replaces `login --provider=…`.
//
//   npx @trusty-squire/mcp logout
//
// Flags are parsed for each command below. The API base for development is
// configured through TRUSTY_SQUIRE_API_BASE, not a user-facing CLI option.
//
// Pure module — `runCli()` is invoked by bin.ts. No shebang, no
// entrypoint guard, no top-level execution.

import process from "node:process";
import {
  namedProfilesRootDir,
  resolveNamedProfileDir,
  validateNamedProfileSlug,
} from "../bot/profile-path.js";
import { readProfileSignInRecord, resolveDefaultDurableProfile } from "../bot/provider-identity.js";
import { hasNamedProfileBinding, readBrokerAccountBinding } from "../bot/broker/account-binding.js";
import { cpSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadHarvesterEnvFile } from "../operator-env.js";
import { installInitiate, installPoll, issueMachineToken } from "../api-client.js";
import {
  cleanPendingPreferences,
  reconcilePendingAgainstSnapshot,
  refreshAgentSkill,
  syncAccountPreferences,
  writeAgentConfig,
  writeCeremonyAgentConfigs,
  type AgentConfigPlan,
  type InstallClaim,
  type SyncAccountPreferencesResult,
} from "./ceremony-finalize.js";
import { openSessionStorage, type SessionData } from "../session.js";
import { AGENTS, detectInstalledAgents, type AgentDefinition, type AgentTarget } from "./agents.js";
import { detectAsn } from "../bot/index.js";
import {
  detectProviderSessionsFromProfile,
  confirmLiveGoogleProviderSnapshot,
  probeGoogleSessionInBroker,
  hasDisplay,
  probeProviderSessionsAfterCeremony,
  requestBrokerCeremony,
  sharedBrowserDisclosureWarning,
} from "../bot/google-login.js";
import { prepareCeremonyRelogin, type CeremonyView } from "../bot/broker/ceremony.js";
import { namedTunnelConfig, printRemoteSignInBanner } from "../bot/xvfb-display.js";
import { type OAuthProviderId } from "../bot/oauth-providers.js";
import {
  CHROME_PROFILE_DIR,
  currentProfileHolderPid,
  PROFILE_BUSY_MESSAGE,
  ProfileBusyError,
  profilePathIdentity,
} from "../bot/profile.js";
import {
  isBrowserContentionRefusal,
  liveUnixSocket,
  resolveBrokerSocket,
} from "../bot/broker/discovery.js";
import { BrokerRefusal } from "../bot/broker/refusal.js";
import { ensureLatestVersion, VersionUpdateRequiredError } from "./version-check.js";
import * as ui from "./ui.js";
import { runSettingsSetup, showOutro } from "./interactive.js";
import chalk from "chalk";
import {
  alreadyConnectedMessage,
  beginConnectRun,
  buildConnectReport,
  connectIncompleteMessage,
  decideConnectComplete,
  decideConnectPreflight,
  emitConnectReport,
  emitConnectUsageError,
  providersConnectMustAwait,
  snapshotConnectHolder,
  type ConnectBrowserLocation,
  type ConnectOutcome,
} from "./connect-report.js";
import { installBrokerService } from "./broker-service.js";
import { PAIRING_TOKEN_TTL_MS } from "../pairing-ttl.js";
import { PROFILE_ENV_VAR, resolveProfileFromEnv } from "../profile-env.js";

const DEFAULT_API_BASE = process.env.TRUSTY_SQUIRE_API_BASE ?? "https://trusty-squire-api.fly.dev";

type ProviderArg = "google" | "github";

type Argv = {
  // Explicit "default" is visible to the caller but never sent as a named profile.
  explicitProfileName?: string;
  profileName?: string;
  newProfile?: boolean;
  command: string;
  target?: AgentTarget;
  apiBase: string;
  // --account=<id>: sessions are stored one per account, so `logout` needs to
  // say WHICH account it is clearing. Defaults to the most recently connected.
  account?: string;
  // Skill registry is product-owned infrastructure. Advanced setup controls
  // whether this install participates; registry ON is also the user's consent
  // to contribute successful non-personal signup recipes back to the registry.
  noRegistry: boolean;
  // --skip-browser:
  // don't launch the bot's Chrome at the confirm URL. Print the URL
  // for the user to open in their own browser, then poll for claim.
  // If that ceremony leaves no live provider session in the bot's Chrome,
  // connect reports the install as incomplete (see decideConnectComplete)
  // rather than pretending an OAuth-capable install exists.
  skipBrowser: boolean;
  // --force-relogin: skip the install preflight that short-circuits
  // when an existing session + bot Google login are already valid.
  // Use this to switch the bound Google account or recover a
  // suspect-stale session.
  forceRelogin: boolean;
  // Optional scoped form: --force-relogin=google|github. Bare
  // --force-relogin remains the full-profile account-switch escape hatch.
  forceReloginProvider?: ProviderArg;
  // The machine report and external-browser paths skip the clack picker.
  noInteractive: boolean;
  // --no-wait: print the sign-in link and exit immediately without waiting in an
  // interactive TTY for the broker ceremony to settle.
  noWait?: boolean;
  // --json: print the typed connect report on stdout. Human copy stays
  // on stderr. Additive — an interactive run without this flag is unchanged.
  json?: boolean;
  advancedConfigured?: boolean;
  consentOperatorInboxOtp?: boolean;
};

interface InstallConsent {
  skillifyTelemetry: boolean;
  operatorInboxOtp: boolean;
}

// The ONE rule for which subcommand an argv runs. The machine-channel report
// gate asks the same question the parser does, so it must not answer it twice.
// Default (no positional) → `connect` because the most common invocation is
// `npx @trusty-squire/mcp` with no args, and that should kick off setup.
function commandFromArgv(argv: readonly string[]): string {
  return argv[0] !== undefined && !argv[0].startsWith("-") ? argv[0] : "connect";
}

const VALID_FLAGS = {
  profiles: ["--json", "--help", "-h"],
  connect: [
    "--profile-name",
    "--profile",
    "--new-profile",
    "--target",
    "--force-relogin",
    "--skip-browser",
    "--no-wait",
    "--json",
    "--help",
    "-h",
  ],
  settings: ["--target", "--help", "-h"],
  logout: ["--account", "--help", "-h"],
  help: ["--help", "-h"],
} as const;

function validFlagsFor(command: keyof typeof VALID_FLAGS): string {
  return VALID_FLAGS[command].join(", ");
}

function parseArgs(argv: string[]): Argv {
  const command = commandFromArgv(argv);
  if (command === "install") {
    rejectDeprecatedCli("`install` has been removed. Use `npx @trusty-squire/mcp connect`.");
  }
  if (command === "login") {
    // ONE pathway. `login` seeded a provider session independently of the
    // account claim (so an install could look connected with no live Google
    // session) and drove Google's OAuth through CDP, which Google rejects.
    rejectDeprecatedCli(
      "`login` has been removed. Use `npx @trusty-squire/mcp connect` — " +
        "add `--force-relogin=google` or `--force-relogin=github` to refresh one provider session.",
    );
  }
  if (!Object.hasOwn(VALID_FLAGS, command)) {
    rejectUsage(
      `unknown command '${command}'. Valid commands: connect, profiles, settings, logout, help`,
    );
  }
  const parsedCommand = command as keyof typeof VALID_FLAGS;
  const tokens = command === argv[0] ? argv.slice(1) : argv;
  let target: AgentTarget | undefined;
  let skipBrowser = false;
  let noWait = false;
  let forceRelogin = false;
  let forceReloginProvider: ProviderArg | undefined;
  let json = false;
  let account: string | undefined;
  let profileName: string | undefined;
  let showHelp = false;
  const seen = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const arg = tokens[i]!;
    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const attached = equals === -1 ? undefined : arg.slice(equals + 1);
    if (flag === "--registry-url") {
      rejectDeprecatedCli(
        "`--registry-url` has been removed. Trusty Squire uses the managed skill registry.",
      );
    } else if (flag === "--registry") {
      rejectDeprecatedCli(
        "`--registry` has been removed because the managed registry is enabled by default.",
      );
    } else if (flag === "--provider") {
      rejectDeprecatedCli(
        "`--provider` has been removed with `login`. Use `connect --force-relogin=google|github`.",
      );
    } else if (flag === "--profile-dir") {
      rejectDeprecatedCli(
        "`--profile-dir` has been removed with `login`. `connect` always uses the bot's Chrome profile.",
      );
    } else if (flag === "--skip-login") {
      rejectDeprecatedCli("`--skip-login` has been removed. Use `--skip-browser`.");
    } else if (flag === "--skip-secondary") {
      rejectDeprecatedCli("`--skip-secondary` has been removed; connect is single-stage.");
    } else if (flag === "--api-base") {
      rejectDeprecatedCli("`--api-base` has been removed. Set TRUSTY_SQUIRE_API_BASE instead.");
    } else if (flag === "--no-registry") {
      rejectDeprecatedCli(
        "`--no-registry` has been removed. Run `settings` to disable registry participation.",
      );
    } else if (flag === "--no-interactive") {
      rejectDeprecatedCli(
        "`--no-interactive` has been removed. Use `--json` for scripted connect runs.",
      );
    }

    if (!(VALID_FLAGS[parsedCommand] as readonly string[]).includes(flag)) {
      rejectUsage(
        `unknown flag '${flag}' for ${parsedCommand}. Valid flags: ${validFlagsFor(parsedCommand)}`,
      );
    }
    if (seen.has(flag))
      rejectUsage(`duplicate ${flag}. Valid flags: ${validFlagsFor(parsedCommand)}`);
    seen.add(flag);
    const requiredValue = (): string => {
      const value = attached ?? tokens[++i];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        rejectUsage(
          `${flag} requires a value. Valid values: ${flag === "--target" ? Object.keys(AGENTS).join(", ") : "a non-empty account id"}`,
        );
      }
      return value;
    };
    switch (flag) {
      case "--new-profile":
      case "--profile":
      case "--profile-name": {
        if (profileName !== undefined) {
          if (seen.has("--new-profile")) {
            rejectUsage("--new-profile cannot be combined with --profile-name or --profile.");
          }
          rejectUsage("Specify a profile only once.");
        }
        const value = attached ?? tokens[++i];
        if (flag === "--new-profile" && (!value || value.startsWith("-"))) {
          rejectUsage("--new-profile requires a name. Use --new-profile=<name>.");
        }
        try {
          profileName = validateNamedProfileSlug(value);
        } catch {
          rejectUsage(
            "Invalid profile name. Use lowercase letters, digits, underscores or hyphens, starting with a letter or digit (1–48 characters).",
          );
        }
        break;
      }
      case "--target": {
        const value = requiredValue();
        if (!isAgentTarget(value)) {
          rejectUsage(
            `invalid --target '${value}'. Valid values: ${Object.keys(AGENTS).join(", ")}`,
          );
        }
        target = value;
        break;
      }
      case "--account":
        account = requiredValue().trim();
        if (account.length === 0)
          rejectUsage("--account requires a value. Valid values: a non-empty account id");
        break;
      case "--force-relogin": {
        forceRelogin = true;
        const next = tokens[i + 1];
        const value =
          attached ?? (next !== undefined && !next.startsWith("-") ? tokens[++i] : undefined);
        if (value !== undefined && value !== "google" && value !== "github") {
          rejectUsage(
            `invalid --force-relogin '${value}'. Valid values: google, github (or omit for full relogin)`,
          );
        }
        forceReloginProvider = value;
        break;
      }
      case "--skip-browser":
      case "--no-wait":
      case "--json":
      case "--help":
      case "-h":
        if (attached !== undefined)
          rejectUsage(`${flag} does not take a value. Valid form: ${flag}`);
        if (flag === "--skip-browser") skipBrowser = true;
        if (flag === "--no-wait") noWait = true;
        if (flag === "--json") json = true;
        if (flag === "--help" || flag === "-h") showHelp = true;
        break;
    }
  }
  // TRUSTY_SQUIRE_PROFILE selects the profile when no profile flag was given,
  // exactly like --profile-name=<name>. Unset, blank or "default" leaves the
  // default profile.
  if (parsedCommand === "connect" && profileName === undefined) {
    try {
      profileName = resolveProfileFromEnv();
    } catch {
      rejectUsage(
        `Invalid ${PROFILE_ENV_VAR}. Use lowercase letters, digits, underscores or hyphens, starting with a letter or digit (1–48 characters).`,
      );
    }
  }
  if (seen.has("--new-profile") && profileName === "default") {
    rejectUsage('The name "default" is reserved. Use --profile-name=default to connect it.');
  }
  const args: Argv = {
    ...(profileName ? { explicitProfileName: profileName } : {}),
    ...(profileName && profileName !== "default" ? { profileName } : {}),
    ...(seen.has("--new-profile") ? { newProfile: true } : {}),
    command: showHelp ? "help" : parsedCommand,
    apiBase: DEFAULT_API_BASE,
    skipBrowser,
    forceRelogin,
    ...(forceReloginProvider !== undefined ? { forceReloginProvider } : {}),
    noRegistry: false,
    // The picker draws on stdout, which is the machine channel under --json.
    noInteractive: json,
    ...(noWait ? { noWait } : {}),
    ...(json ? { json } : {}),
  };
  if (target !== undefined) args.target = target;
  if (account !== undefined) args.account = account;
  return args;
}

// Usage failures throw so the caller can still report on the machine channel
// before the process ends; `runCli` keeps the exit code they have always used.
export class CliUsageError extends Error {}

function rejectUsage(message: string): never {
  ui.fail(message);
  throw new CliUsageError(message);
}

function rejectDeprecatedCli(message: string): never {
  rejectUsage(message);
}

function isAgentTarget(s: string): s is AgentTarget {
  // Source of truth is AGENTS — adding/removing a target there auto-
  // propagates here, so a new agent (or a removed one) can't drift the
  // accept-list out of sync.
  return Object.hasOwn(AGENTS, s);
}

/**
 * Copy an npx-style node_modules tree to a stable location.
 *
 * Exported for testing. npx caches frequently contain dangling .bin/*
 * symlinks (e.g. `node_modules/.bin/yaml` → `../yaml/bin/yaml.js` where
 * the target is created lazily by a postinstall script that didn't run
 * in the cache). Default cpSync follows symlinks, stats the target,
 * sees ENOENT, throws.
 *
 * `verbatimSymlinks: true` copies symlinks as symlinks (no target stat)
 * — node's runtime resolver dereferences .bin lazily anyway, so the
 * resulting tree still works for MCP-server launches.
 *
 * On re-install, the destination's `.bin/` already contains symlinks
 * pointing at the PREVIOUS npx cache hash (a different dir for every
 * new install). Node's cpSync with `force: true` doesn't unlink an
 * existing symlink before writing a new one at the same name — it
 * throws EEXIST instead. Wipe the destination first so the copy
 * always lands cleanly. This costs ~1s on disk but the alternative is
 * the install silently leaves users on the ephemeral cache path,
 * which breaks days later when npx GCs the cache.
 */
export function copyNpxNodeModules(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  cpSync(src, dest, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
  });
}

// Historical fallback for GitHub-release tarball installs. The normal install
// path no longer calls this because RCs are published to npm and host configs
// must not pin npx cache paths. Kept exported for the regression tests around
// copying broken npx symlink trees.
function resolveCopiedNpxServerLaunch(binPath: string): { command: string; args: string[] } {
  // Copy the package PLUS the
  // ephemeral cache's entire `node_modules` to a stable location.
  //
  // We need both because the package imports @modelcontextprotocol/sdk,
  // playwright, etc. at runtime. Node's resolver walks up the directory
  // tree looking for `node_modules/<dep>`; if we copy only the package
  // dir, the resolver finds nothing and fails ERR_MODULE_NOT_FOUND on
  // the first import. Mirroring the cache's `node_modules` structure
  // means the same walk-up resolution works from the stable location.
  //
  // npx cache layout we depend on:
  //   <cache>/
  //     node_modules/
  //       @trusty-squire/mcp/dist/bin.js   ← binPath
  //       @modelcontextprotocol/sdk/...    ← peer at the same level
  //       ...                              ← every other transitive dep
  //
  // We copy the whole `<cache>/node_modules` tree to
  // `~/.trusty-squire/lib/node_modules`, then launch
  // `node .../node_modules/@trusty-squire/mcp/dist/bin.js server`.
  const stableLib = join(homedir(), ".trusty-squire", "lib");
  const stableNodeModules = join(stableLib, "node_modules");
  const pkgRoot = dirname(dirname(binPath)); // dist/bin.js → @trusty-squire/mcp/
  const cacheNodeModules = dirname(dirname(pkgRoot)); // → node_modules/
  const stableBin = join(stableNodeModules, "@trusty-squire", "mcp", "dist", "bin.js");
  try {
    copyNpxNodeModules(cacheNodeModules, stableNodeModules);
  } catch (err) {
    // Defence in depth: if the copy still fails (e.g. EACCES on $HOME),
    // fall back to the in-cache absolute path. Works until npx clears
    // the cache (days-to-weeks later), at which point the MCP server
    // breaks silently mid-session. Surface the warning so users know.
    ui.warn(
      `Couldn't copy node_modules to ~/.trusty-squire/lib ` +
        `(${err instanceof Error ? err.message : String(err)}); using cache path. ` +
        `Re-run install if the MCP server stops working.`,
    );
    return { command: process.execPath, args: [binPath, "server"] };
  }
  return { command: process.execPath, args: [stableBin, "server"] };
}

export async function runCli(argv: string[]): Promise<void> {
  let args: Argv;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      reportUnparsedConnect(argv, err.message);
      process.exit(64);
    }
    throw err;
  }
  loadHarvesterEnvFile();
  try {
    switch (args.command) {
      case "connect":
        await connect(args, argv);
        return;
      case "profiles":
        await listProfiles(args.json);
        return;
      case "logout":
        await logout(args);
        return;
      case "settings":
        await settings(args);
        return;
      case "help":
        printHelp();
        return;
      default:
        ui.fail(`unknown command: ${args.command}`);
        printHelp();
        process.exit(64);
    }
  } catch (err) {
    if (err instanceof TargetUnresolvedError) process.exit(2);
    if (err instanceof VersionUpdateRequiredError) process.exit(70);
    throw err;
  }
}

// A connect that dies inside argv validation never built an `Argv`, so the
// flag is read off the raw argv — the machine channel still owes an answer.
// It is NOT a connection report: nothing about a rejected flag says where a
// browser is or who holds the profile.
function reportUnparsedConnect(argv: readonly string[], message: string): void {
  if (commandFromArgv(argv) !== "connect" || !argv.includes("--json")) return;
  beginConnectRun();
  emitConnectUsageError(message, true);
}

async function settings(args: Argv): Promise<void> {
  const storage = await openSessionStorage();
  const session = await storage.read();
  if (session === null) {
    ui.fail(
      `No local Trusty Squire session found. Run ${ui.code("npx @trusty-squire/mcp connect")} first.`,
    );
    process.exit(1);
  }

  if (!args.noInteractive && process.stdin.isTTY === true) {
    const picker = await runSettingsSetup({
      ...(args.target !== undefined ? { initialTarget: args.target } : {}),
      initialRegistryEnabled: session.consent_skillify_telemetry === true,
      initialConsentOperatorInboxOtp: session.consent_operator_inbox_otp !== false,
    });
    args.target = picker.target;
    args.noRegistry = !picker.registryEnabled;
    args.advancedConfigured = true;
    args.consentOperatorInboxOtp = picker.consentOperatorInboxOtp === true;
  } else {
    if (args.target === undefined) {
      ui.fail(
        `Pass ${ui.code("--target=<agent>")} when running settings outside an interactive terminal.`,
      );
      process.exit(64);
    }
    args.noRegistry = session.consent_skillify_telemetry !== true;
    if (args.consentOperatorInboxOtp === undefined) {
      args.consentOperatorInboxOtp = session.consent_operator_inbox_otp !== false;
    }
  }

  const target = await resolveTarget(args.target);
  const agent = AGENTS[target];
  let desiredRegistry = !args.noRegistry;
  let desiredInboxOtp = args.consentOperatorInboxOtp !== false;
  const cachedRevision = session.preferences_revision ?? 0;
  const registryChanged = session.consent_skillify_telemetry !== desiredRegistry;
  const inboxChanged = session.consent_operator_inbox_otp !== desiredInboxOtp;
  const optOutPatch: { registry_enabled?: false; consent_operator_inbox_otp?: false } = {};
  if (
    desiredRegistry === false &&
    (registryChanged || session.pending_preferences?.registry_enabled?.value === false)
  ) {
    optOutPatch.registry_enabled = false;
  }
  if (
    desiredInboxOtp === false &&
    (inboxChanged || session.pending_preferences?.consent_operator_inbox_otp?.value === false)
  ) {
    optOutPatch.consent_operator_inbox_otp = false;
  }

  // Carry forward any pre-existing pending edits at their ORIGINAL base_revision
  // so a successful write of one field never falsely promotes an unchecked edit.
  const nextPending: NonNullable<SessionData["pending_preferences"]> = {
    ...(session.pending_preferences?.registry_enabled !== undefined
      ? { registry_enabled: { ...session.pending_preferences.registry_enabled } }
      : {}),
    ...(session.pending_preferences?.consent_operator_inbox_otp !== undefined
      ? {
          consent_operator_inbox_otp: { ...session.pending_preferences.consent_operator_inbox_otp },
        }
      : {}),
  };
  if (registryChanged) {
    nextPending.registry_enabled = { value: desiredRegistry, base_revision: cachedRevision };
  }
  if (inboxChanged) {
    nextPending.consent_operator_inbox_otp = {
      value: desiredInboxOtp,
      base_revision: cachedRevision,
    };
  }

  const optOutBaseRevisions: number[] = [];
  if (optOutPatch.registry_enabled === false && nextPending.registry_enabled !== undefined) {
    optOutBaseRevisions.push(nextPending.registry_enabled.base_revision);
  }
  if (
    optOutPatch.consent_operator_inbox_otp === false &&
    nextPending.consent_operator_inbox_otp !== undefined
  ) {
    optOutBaseRevisions.push(nextPending.consent_operator_inbox_otp.base_revision);
  }
  const syncExpectedRevision =
    optOutBaseRevisions.length > 0 ? Math.min(...optOutBaseRevisions) : cachedRevision;

  const syncResult: SyncAccountPreferencesResult =
    Object.keys(optOutPatch).length > 0
      ? await syncAccountPreferences(session, syncExpectedRevision, optOutPatch)
      : { status: "failed" };

  let nextRevision = cachedRevision;
  let finalPending: SessionData["pending_preferences"] = cleanPendingPreferences(nextPending);

  if (syncResult.status === "synced") {
    if (syncResult.revision !== undefined) nextRevision = syncResult.revision;
    if (optOutPatch.registry_enabled === false) delete nextPending.registry_enabled;
    if (optOutPatch.consent_operator_inbox_otp === false) {
      delete nextPending.consent_operator_inbox_otp;
    }
    if (syncResult.preferences !== undefined) {
      if (
        nextPending.registry_enabled !== undefined &&
        nextPending.registry_enabled.value === syncResult.preferences.registry_enabled
      ) {
        delete nextPending.registry_enabled;
      }
      if (
        nextPending.consent_operator_inbox_otp !== undefined &&
        nextPending.consent_operator_inbox_otp.value ===
          syncResult.preferences.consent_operator_inbox_otp
      ) {
        delete nextPending.consent_operator_inbox_otp;
      }
    }
    // Any unrelated pending edit keeps its original base_revision untouched.
    finalPending = cleanPendingPreferences(nextPending);
  } else if (syncResult.status === "conflict") {
    // Reconcile against the current authoritative server state rather than
    // overwriting a concurrent owner/other-machine preference change.
    const current = syncResult.current;
    nextRevision = current.revision;
    finalPending = reconcilePendingAgainstSnapshot(nextPending, current);
    desiredRegistry =
      finalPending?.registry_enabled !== undefined
        ? finalPending.registry_enabled.value
        : current.registry_enabled;
    desiredInboxOtp =
      finalPending?.consent_operator_inbox_otp !== undefined
        ? finalPending.consent_operator_inbox_otp.value
        : current.consent_operator_inbox_otp;
    ui.warn("Preferences were updated elsewhere; reconciled with the latest account settings.");
  }

  const updated: SessionData = {
    ...session,
    saved_at: new Date().toISOString(),
    consent_skillify_telemetry: desiredRegistry,
    consent_operator_inbox_otp: desiredInboxOtp,
    preferences_revision: nextRevision,
    ...(finalPending !== undefined ? { pending_preferences: finalPending } : {}),
  };
  if (finalPending === undefined) {
    delete updated.pending_preferences;
  }
  await storage.write(updated);
  await writeAgentConfig({ target }, updated, !desiredRegistry);
  ui.success(`${agent.display_name} settings saved.`);
}

function formatTargetsLabel(agents: readonly AgentDefinition[]): string {
  if (agents.length === 0) return "this machine";
  return agents.map((a) => a.display_name).join(", ");
}

async function resolveConnectTargets(
  explicit: AgentTarget | undefined,
): Promise<AgentDefinition[]> {
  if (explicit !== undefined) return [AGENTS[explicit]];
  return await detectInstalledAgents();
}

// A ceremony records provider sign-ins without necessarily pinning a default identity.
function latestSignIn(history?: Readonly<Record<string, string>>): string | null {
  const entries = Object.entries(history ?? {});
  entries.sort(([, a], [, b]) => Date.parse(b) - Date.parse(a));
  return entries[0]?.[0] ?? null;
}

async function profileSession(
  storage: Awaited<ReturnType<typeof openSessionStorage>>,
  binding: string | null,
  named: boolean,
  explicitAccountId?: string,
): Promise<SessionData | null> {
  if (named) return binding ? storage.readAccountFile(binding) : null;
  const session = await storage.read(binding ?? explicitAccountId);
  if (binding) return session?.account_id === binding ? session : null;
  // The legacy pointer follows the last sign-in, including named profiles.
  if (session?.account_id && (await hasNamedProfileBinding(session.account_id))) return null;
  return session;
}

async function listProfiles(json = false): Promise<void> {
  const storage = await openSessionStorage();
  const local = await resolveDefaultDurableProfile({ defaultProfileDir: CHROME_PROFILE_DIR });
  const profiles = await Promise.all(
    local.profiles
      .filter((p) => p.name !== "default")
      .map(async (p) => {
        const dir = p.name ? resolveNamedProfileDir(p.name) : CHROME_PROFILE_DIR;
        const [binding, metadata] = await Promise.all([
          readBrokerAccountBinding(dir),
          readProfileSignInRecord(dir),
        ]);
        const session = await profileSession(
          storage,
          binding,
          Boolean(p.name),
          process.env.TRUSTY_SQUIRE_ACCOUNT_ID,
        ).catch(() => null);
        const account = binding ?? session?.account_id ?? null;
        const record = metadata?.accountId && metadata.accountId !== account ? null : metadata;
        return {
          name: p.name ?? "default",
          is_default: p.isDefault,
          connected: Boolean(
            session?.machine_token && session.agent_session_token && session.account_id === account,
          ),
          account_id: account,
          google_email: record?.defaultGoogleEmail ?? latestSignIn(record?.googleSignIns),
          github_username: record?.defaultGitHubUsername ?? latestSignIn(record?.githubSignIns),
          signed_in_at: record?.signedInAt ?? null,
        };
      }),
  );
  profiles.sort((a, b) =>
    a.name === "default" ? -1 : b.name === "default" ? 1 : a.name.localeCompare(b.name),
  );
  if (json) {
    console.log(JSON.stringify({ profiles }));
    return;
  }
  console.log("Trusty Squire\n");
  if (!profiles.some((p) => p.connected)) {
    console.log("No profiles connected yet. Run npx @trusty-squire/mcp connect.");
    return;
  }
  const rows = profiles.map((p) => ({
    name: (p.is_default ? "* " : "  ") + p.name,
    identity: p.connected
      ? (p.google_email ?? (p.github_username ? "@" + p.github_username : p.account_id!))
      : "",
  }));
  const width = ui.termWidth();
  const nameWidth = Math.max(...rows.map((row) => row.name.length)) + 2;
  const identityWidth = Math.max(...rows.map((row) => row.identity.length)) + 3;
  for (const row of rows) {
    const status = row.identity ? "connected" : "not connected";
    const line =
      row.name.padEnd(nameWidth) +
      (row.identity ? row.identity.padEnd(identityWidth) : "") +
      status;
    if (line.length <= width) console.log(line);
    else console.log([row.name, row.identity, status].filter(Boolean).join("\n    "));
  }
}

function reserveProfile(name: string): string {
  const dir = resolveNamedProfileDir(name);
  mkdirSync(namedProfilesRootDir(), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Profile "${name}" already exists. Use --profile-name=${name} to connect it.`);
  }
}

async function connect(args: Argv, argv: readonly string[] = []): Promise<void> {
  beginConnectRun();
  let reportProfileDir = CHROME_PROFILE_DIR;
  const placed: BrowserPlacementSlot = { value: null, ownBrowserPid: null };
  const release = () => {
    if (!placed.reservedProfileDir) return;
    try {
      rmdirSync(placed.reservedProfileDir);
    } catch {
      // Only an empty, unclaimed reservation is safe to remove.
    }
    delete placed.reservedProfileDir;
  };
  try {
    await ensureLatestVersion(argv);
    if (args.newProfile && args.profileName) {
      placed.reservedProfileDir = reserveProfile(args.profileName);
      process.once("exit", release);
    }
    const { agents, wantInteractive } = await prepareConnect(args);
    const explicitTarget = args.target !== undefined;
    let context: ConnectTargetContext;
    let targetAgents: AgentDefinition[] = agents;
    // Auto-detected harnesses whose MCP binding connect leaves alone. Their
    // SKILL.md is still refreshed once connect settles or hands off.
    const preservedAgents: AgentDefinition[] = [];
    if (explicitTarget && agents[0] !== undefined) {
      context = await resolveConnectTargetContext(agents[0].target, agents[0]);
    } else {
      const callerProfile = contextValue(
        process.env,
        "TRUSTY_SQUIRE_PROFILE_DIR",
        "caller environment",
      );
      const callerAccount = contextValue(
        process.env,
        "TRUSTY_SQUIRE_ACCOUNT_ID",
        "caller environment",
      );
      const callerIdentity = contextValue(
        process.env,
        "TRUSTY_SQUIRE_AGENT_IDENTITY",
        "caller environment",
      );

      const inspected = await Promise.all(
        agents.map(async (agent) => {
          const env = (await agent.readConfigEnv().catch(() => null)) ?? {};
          const rawProfile = contextValue(
            env,
            "TRUSTY_SQUIRE_PROFILE_DIR",
            `${agent.display_name} config`,
          );
          const rawAccount = contextValue(
            env,
            "TRUSTY_SQUIRE_ACCOUNT_ID",
            `${agent.display_name} config`,
          );
          const rawIdentity = contextValue(
            env,
            "TRUSTY_SQUIRE_AGENT_IDENTITY",
            `${agent.display_name} config`,
          );
          return {
            agent,
            profileDir: rawProfile !== undefined ? profilePathIdentity(rawProfile) : undefined,
            accountId: rawAccount,
            agentIdentity: rawIdentity,
          };
        }),
      );

      const distinctAccounts = new Set(
        inspected.map((i) => i.accountId).filter((v): v is string => v !== undefined),
      );
      const distinctProfiles = new Set(
        inspected.map((i) => i.profileDir).filter((v): v is string => v !== undefined),
      );
      const hasConflictingBindings = distinctAccounts.size > 1 || distinctProfiles.size > 1;

      const chosenProfile =
        callerProfile !== undefined
          ? profilePathIdentity(callerProfile)
          : !hasConflictingBindings && distinctProfiles.size === 1
            ? [...distinctProfiles][0]!
            : profilePathIdentity(CHROME_PROFILE_DIR);
      const chosenAccount =
        callerAccount !== undefined
          ? callerAccount
          : !hasConflictingBindings && distinctAccounts.size === 1
            ? [...distinctAccounts][0]
            : undefined;
      const chosenIdentity =
        callerIdentity ??
        (agents.length === 1 ? (inspected[0]?.agentIdentity ?? agents[0]!.target) : "squire");

      context = {
        profileDir: chosenProfile,
        ...(chosenAccount !== undefined ? { accountId: chosenAccount } : {}),
        agentIdentity: chosenIdentity,
      };

      // Preserve any harness explicitly bound to a different account/profile
      // (or any bound harness when detected harnesses disagree) so auto-detect
      // never rewrites another harness's account binding.
      targetAgents = [];
      for (const entry of inspected) {
        if (args.profileName && (entry.accountId || entry.profileDir)) {
          preservedAgents.push(entry.agent);
          continue;
        }
        const accountDiffers =
          entry.accountId !== undefined &&
          (chosenAccount === undefined || entry.accountId !== chosenAccount);
        const profileDiffers = entry.profileDir !== undefined && entry.profileDir !== chosenProfile;
        if (accountDiffers || profileDiffers) {
          ui.info(
            `Preserving existing ${entry.agent.display_name} binding; pass --target=${entry.agent.target} to reconfigure it.`,
          );
          preservedAgents.push(entry.agent);
          continue;
        }
        targetAgents.push(entry.agent);
      }
    }
    const brokerProfileDir = profilePathIdentity(
      args.explicitProfileName ? CHROME_PROFILE_DIR : context.profileDir,
    );
    const canonicalProfileDir = args.profileName
      ? resolveNamedProfileDir(args.profileName)
      : brokerProfileDir;
    const binding = await readBrokerAccountBinding(canonicalProfileDir);
    if (binding) context.accountId = binding;
    else if (args.profileName) delete context.accountId;
    reportProfileDir = canonicalProfileDir;
    const agentConfigs: AgentConfigPlan[] = targetAgents.map((agent) => ({
      target: agent.target,
      configPath: agent.config_path(),
      skillPath: agent.skill_path(),
      profileDir: brokerProfileDir,
      agentIdentity: targetAgents.length === 1 ? context.agentIdentity : agent.target,
      ...(!explicitTarget ? { preserveExistingBinding: true } : {}),
    }));
    const targetsLabel = formatTargetsLabel(targetAgents);
    const configuredTargetsLabel = targetAgents.length > 0 ? targetsLabel : undefined;
    await withConnectTargetEnvironment(
      {
        profileDir: brokerProfileDir,
        ...(context.accountId !== undefined ? { accountId: context.accountId } : {}),
        agentIdentity: context.agentIdentity,
      },
      async () => {
        emitConnectStatus(args, {
          outcome: { kind: "starting" },
          profileDir: canonicalProfileDir,
          browser_location: { kind: "none" },
        });
        const settle = () =>
          settleAlreadyConnected(
            args,
            agentConfigs,
            preservedAgents,
            targetsLabel,
            canonicalProfileDir,
            context.accountId,
          );
        // A paired named profile needs no service startup or new browser.
        // Default connect retains its existing live-ceremony join priority.
        if (args.profileName && (await settle())) return;
        let live: Extract<CeremonyView, { state: "live" }> | null;
        const brokerSpinner = ui.startTransientSpinner("Starting sign-in…", {
          disabled: args.json === true,
        });
        try {
          await installBrokerService(brokerProfileDir);
          live = args.forceRelogin
            ? null
            : await liveBrokerCeremony(brokerProfileDir, agentConfigs, args);
        } finally {
          brokerSpinner.stop();
        }
        if (live !== null) {
          await refreshPreservedAgentSkills(preservedAgents);
          await reportCeremonyHandedOff(
            args,
            canonicalProfileDir,
            live,
            placed,
            configuredTargetsLabel,
          );
          return;
        }
        if (!args.profileName && (await settle())) return;
        await runConnectInstall(
          args,
          agentConfigs,
          preservedAgents,
          targetsLabel,
          configuredTargetsLabel,
          canonicalProfileDir,
          context.agentIdentity,
          wantInteractive,
          placed,
        );
      },
    );
  } catch (err) {
    release();
    if (err instanceof ProfileBusyError || err instanceof BrokerRefusal) {
      const contended = err instanceof ProfileBusyError || isBrowserContentionRefusal(err);
      emitConnectStatus(args, {
        outcome: contended
          ? { kind: "profile_busy" }
          : err instanceof BrokerRefusal && err.code === "cookie_clear_failed"
            ? { kind: "cookie_clear_failed" }
            : { kind: "run_failed" },
        profileDir: reportProfileDir,
        browser_location: placed.value ?? { kind: "none" },
        ownBrowserPid: placed.ownBrowserPid,
      });
      ui.fail(
        err instanceof ProfileBusyError
          ? PROFILE_BUSY_MESSAGE
          : `Couldn't open the confirm page: ${err.message}`,
      );
      process.exit(1);
    }
    emitConnectStatus(args, {
      outcome: { kind: "run_failed" },
      profileDir: reportProfileDir,
      browser_location: placed.value ?? { kind: "none" },
      ownBrowserPid: placed.ownBrowserPid,
    });
    throw err;
  } finally {
    process.off("exit", release);
  }
}

async function prepareConnect(
  args: Argv,
): Promise<{ agents: AgentDefinition[]; wantInteractive: boolean }> {
  ui.enableAutoWrap({ disabled: args.json === true });
  const agents = await resolveConnectTargets(args.target);
  ui.heading("Trusty Squire");
  return { agents, wantInteractive: false };
}

export interface ConnectTargetContext {
  profileDir: string;
  accountId?: string;
  agentIdentity: string;
}

function contextValue(
  source: Record<string, string | undefined>,
  key: string,
  label: string,
): string | undefined {
  const raw = source[key];
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (value.length === 0) throw new Error(`${label} has an empty ${key}`);
  return value;
}

/**
 * Resolve reconnect custody before any browser work. Explicit process env wins
 * over the target's recorded launch env; the recorded env wins over
 * first-connect defaults.
 */
export async function resolveConnectTargetContext(
  target: AgentTarget,
  agent: AgentDefinition = AGENTS[target],
  callerEnv: NodeJS.ProcessEnv = process.env,
): Promise<ConnectTargetContext> {
  const configured = (await agent.readConfigEnv()) ?? {};
  const profileDir =
    contextValue(callerEnv, "TRUSTY_SQUIRE_PROFILE_DIR", "caller environment") ??
    contextValue(configured, "TRUSTY_SQUIRE_PROFILE_DIR", `${agent.display_name} config`) ??
    CHROME_PROFILE_DIR;
  const accountId =
    contextValue(callerEnv, "TRUSTY_SQUIRE_ACCOUNT_ID", "caller environment") ??
    contextValue(configured, "TRUSTY_SQUIRE_ACCOUNT_ID", `${agent.display_name} config`);
  const agentIdentity =
    contextValue(callerEnv, "TRUSTY_SQUIRE_AGENT_IDENTITY", "caller environment") ??
    contextValue(configured, "TRUSTY_SQUIRE_AGENT_IDENTITY", `${agent.display_name} config`) ??
    target;
  return {
    profileDir,
    ...(accountId !== undefined ? { accountId } : {}),
    agentIdentity,
  };
}

function emitConnectStatus(
  args: Argv,
  input: {
    outcome: ConnectOutcome;
    profileDir: string;
    browser_location: ConnectBrowserLocation;
    ownBrowserPid?: number | null;
  },
): void {
  emitConnectReport(
    buildConnectReport({
      ...(args.explicitProfileName ? { profileName: args.explicitProfileName } : {}),
      outcome: input.outcome,
      holder: snapshotConnectHolder(input.profileDir, input.ownBrowserPid ?? null),
      browser_location: input.browser_location,
    }),
    args.json,
  );
}

async function withConnectTargetEnvironment<T>(
  context: ConnectTargetContext,
  operation: () => Promise<T>,
): Promise<T> {
  const keys = [
    "TRUSTY_SQUIRE_PROFILE_DIR",
    "TRUSTY_SQUIRE_ACCOUNT_ID",
    "TRUSTY_SQUIRE_AGENT_IDENTITY",
  ] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.TRUSTY_SQUIRE_PROFILE_DIR = context.profileDir;
  process.env.TRUSTY_SQUIRE_AGENT_IDENTITY = context.agentIdentity;
  if (context.accountId === undefined) delete process.env.TRUSTY_SQUIRE_ACCOUNT_ID;
  else process.env.TRUSTY_SQUIRE_ACCOUNT_ID = context.accountId;
  try {
    return await operation();
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * Settle a connect that needs no login ceremony, using only reads: the stored
 * session, the account-bound token check, and an informational cookie probe of
 * the profile on disk. Returns true when the connect is finished.
 *
 * A bound install with a valid agent token settles `connected` cleanly even
 * when Google cookies are absent, expired, or unreadable (`account.providers`
 * is informational metadata; sites needing browser auth prompt lazily via
 * live-share). Pass --force-relogin to re-run the browser sign-in.
 */
async function settleAlreadyConnected(
  args: Argv,
  agentConfigs: readonly AgentConfigPlan[],
  preservedAgents: readonly AgentDefinition[],
  targetsLabel: string,
  profileDir: string,
  accountId: string | undefined,
): Promise<boolean> {
  if (args.forceRelogin || args.newProfile || (args.profileName && !accountId)) return false;
  const preflight = await checkAlreadyProvisioned(profileDir, accountId, args.profileName);
  if (preflight.kind === "ceremony") return false;
  const settledAccount = preflight.session.account_id;
  await hydrateArgsFromStoredPreferences(args, settledAccount);
  await ensureConsentRecorded(
    consentFromArgs(args),
    args.advancedConfigured === true,
    settledAccount,
  );
  const providers = preflight.providers;
  await writeCeremonyAgentConfigs(agentConfigs, preflight.session, { quiet: true });
  await refreshPreservedAgentSkills(preservedAgents);
  emitConnectStatus(args, {
    outcome: {
      kind: "provisioned",
      account_id: preflight.session.account_id ?? "",
      providers,
    },
    profileDir,
    browser_location: { kind: "none" },
  });
  ui.success(
    args.explicitProfileName
      ? `Already connected (profile: ${args.explicitProfileName}).`
      : alreadyConnectedMessage(providers, targetsLabel),
  );
  printProviderState(providers);
  if (!args.profileName && (providers === null || !providers.includes("google"))) {
    ui.hint(
      `Sites needing Google sign-in will prompt lazily via live-share ` +
        `(or run ${ui.code("npx @trusty-squire/mcp connect --force-relogin")} to warm the bot browser).`,
    );
  }
  ui.hint(`Pass ${ui.code("--force-relogin")} to switch accounts.`);
  return true;
}

// Refresh SKILL.md for harnesses whose MCP binding connect preserved. Only the
// skill file is written; their MCP config keeps its account and profile.
async function refreshPreservedAgentSkills(agents: readonly AgentDefinition[]): Promise<void> {
  for (const agent of agents) {
    await refreshAgentSkill(
      { target: agent.target, configPath: agent.config_path(), skillPath: agent.skill_path() },
      undefined,
      { quiet: true },
    );
  }
}

async function runConnectInstall(
  args: Argv,
  agentConfigs: readonly AgentConfigPlan[],
  preservedAgents: readonly AgentDefinition[],
  targetsLabel: string,
  configuredTargetsLabel: string | undefined,
  profileDir: string,
  agentIdentity: string,
  wantInteractive: boolean,
  placed: BrowserPlacementSlot,
): Promise<void> {
  const consent = consentFromArgs(args);

  const signInSpinner = ui.startTransientSpinner("Starting sign-in…", {
    disabled: args.json === true,
  });
  let claim: InstallClaimResult;
  try {
    const brokerDir = args.profileName ? CHROME_PROFILE_DIR : profileDir;
    const relogin = args.forceRelogin ? await negotiateRelogin(brokerDir, args) : {};
    // Detect egress class so the asn rides along in the install payload
    // (API uses it to correlate captcha failures with network class).
    // Best-effort: a failure returns null and the install continues.
    const asn = await detectAsn().catch(() => null);

    // The machine token is the bot-internal credential the operator driver
    // uses for the LLM proxy and the operator inbox-OTP service. It
    // is NOT the user's auth — the agent_session_token (issued via the
    // browser confirm flow below) is. The MCP server reads both from the
    // session file.
    const machine = await issueMachineToken(args.apiBase, fetch, asn ?? undefined);

    // Browser confirm: bind this machine in the bot's real Chrome profile.
    // The user signs into trustysquire from inside the bot's persistent
    // Chrome profile on a visible display. That
    // single sign-in does TWO things at once: trustysquire claims the
    // install (sets agent_session_token), AND the provider session
    // lands in the bot's Chrome profile so future OAuth-based signups
    // can ride it.
    const baseSession: SessionData = {
      api_base_url: args.apiBase,
      saved_at: new Date().toISOString(),
      machine_token: machine.machine_token,
      consent_skillify_telemetry: consent.skillifyTelemetry,
      consent_operator_inbox_otp: consent.operatorInboxOtp,
    };
    claim = await runInstallClaim(args.apiBase, agentIdentity, baseSession, args.skipBrowser, {
      applyServerPrefs: true,
      profileDir: brokerDir,
      ...ceremonyTarget(args),
      ...relogin,
      agentConfigs: [...agentConfigs],
      placed,
      ...(args.forceReloginProvider === undefined
        ? {}
        : { requestedProvider: args.forceReloginProvider }),
      reportSignInOpen: (confirm_url, browser_location) =>
        emitConnectStatus(args, {
          outcome: { kind: "sign_in_open", confirm_url },
          profileDir,
          browser_location,
          ownBrowserPid: placed.ownBrowserPid,
        }),
    });
  } finally {
    signInSpinner.stop();
  }
  if (claim.kind === "handed_off") {
    await refreshPreservedAgentSkills(preservedAgents);
    await reportCeremonyHandedOff(args, profileDir, claim.ceremony, placed, configuredTargetsLabel);
    return;
  }
  if (claim.kind === "confirm_failed") {
    emitConnectStatus(args, {
      outcome: { kind: "install_unclaimed", confirm_url: claim.confirm_url },
      profileDir,
      browser_location: claim.browser_location,
      ownBrowserPid: placed.ownBrowserPid,
    });
    ui.fail(`Couldn't open the confirm page: ${claim.detail}`);
    process.exit(1);
  }
  if (claim.kind === "expired") {
    emitConnectStatus(args, {
      outcome: { kind: "install_expired" },
      profileDir,
      browser_location: claim.browser_location,
      ownBrowserPid: placed.ownBrowserPid,
    });
    ui.fail(
      `The sign-in window expired before the browser confirm finished. ` +
        `Start again: ${ui.code("npx @trusty-squire/mcp connect")}`,
    );
    process.exit(1);
  }
  if (claim.kind === "unclaimed") {
    emitConnectStatus(args, {
      outcome: { kind: "install_unclaimed", confirm_url: claim.confirm_url },
      profileDir,
      browser_location: claim.browser_location,
      ownBrowserPid: placed.ownBrowserPid,
    });
    ui.fail(
      `Install didn't complete — browser confirm never finished. ` +
        `Try again: ${ui.code("npx @trusty-squire/mcp connect")}`,
    );
    process.exit(1);
  }
  // Only --skip-browser claims here: the account was claimed in a different
  // browser, so the bot profile has to be inspected after the claim.
  const session = claim.session;
  const storage = await openSessionStorage();
  await storage.write(session);
  args.noRegistry = session.consent_skillify_telemetry !== true;
  args.consentOperatorInboxOtp = session.consent_operator_inbox_otp !== false;

  let providers: OAuthProviderId[] | null = null;
  try {
    const awaited = providersConnectMustAwait(args.forceReloginProvider);
    providers = await ui.withSpinner({
      start: "Checking provider sessions",
      done: "Provider sessions checked",
      fail: () => "Provider session check failed",
      task: () =>
        awaited.length > 0
          ? probeProviderSessionsAfterCeremony(profileDir, { awaitProviders: awaited })
          : detectProviderSessionsFromProfile(profileDir),
    });
    if (providers !== null) {
      providers = await confirmLiveGoogleProviderSnapshot(profileDir, providers);
    }
  } catch (err) {
    ui.warn(`Provider-session check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  printProviderState(providers);

  await writeCeremonyAgentConfigs(agentConfigs, session, { quiet: true });
  await refreshPreservedAgentSkills(preservedAgents);

  const complete = decideConnectComplete(providers, args.forceReloginProvider, false);
  emitConnectStatus(args, {
    outcome: {
      kind: "ceremony_complete",
      account_id: session.account_id ?? "",
      providers,
      in_profile_ceremony: false,
      ...(args.forceReloginProvider !== undefined
        ? { requested_provider: args.forceReloginProvider }
        : {}),
    },
    profileDir,
    browser_location: claim.browser_location,
    ownBrowserPid: placed.ownBrowserPid,
  });
  if (!complete.ok) {
    ui.fail(
      `Session saved (${storage.path}), but setup is incomplete. ${connectIncompleteMessage(
        complete.reason,
        true,
        args.forceReloginProvider,
      )}`,
    );
    process.exit(1);
  }
  ui.success(`Session saved (${storage.path})`);
  closeConnect(targetsLabel, wantInteractive);
}

async function negotiateRelogin(profileDir: string, args: Argv) {
  // Equal package versions can speak different ceremony protocols. An empty
  // join waits for pending starts without adding agent configs to a live sign-in.
  const view = await requestBrokerCeremony(profileDir, { action: "join", agentConfigs: [] });
  if (view.state !== "none") {
    throw new BrokerRefusal("ceremony_active", "Finish the open sign-in before forcing a new one.");
  }
  const force = args.forceReloginProvider ?? ("all" as const);
  if (view.brokerRelogin) return { forceRelogin: force };
  if (args.profileName) {
    throw new BrokerRefusal(
      "broker_outdated",
      "Restart the browser service before refreshing a named profile.",
    );
  }
  // Older brokers only understand provider logout through the sign-in tab.
  const providers = await prepareCeremonyRelogin(profileDir, force);
  if (providers.length && args.skipBrowser) {
    throw new BrokerRefusal("profile_busy", "Close Chrome or retry without --skip-browser.");
  }
  return providers.length ? { forceReloginProviders: providers } : {};
}

function ceremonyTarget(args: Argv) {
  return {
    ...(args.profileName ? { profile: args.profileName } : {}),
    ...(args.newProfile ? { reservedProfile: true as const } : {}),
  };
}

// The broker's live ceremony, if any. A broker from before the daemon owned
// the ceremony cannot be running one, so its refusal is "none", not a failure:
// an already-connected machine must still settle without it.
async function liveBrokerCeremony(
  profileDir: string,
  agentConfigs: readonly AgentConfigPlan[],
  args: Argv,
): Promise<Extract<CeremonyView, { state: "live" }> | null> {
  // No listening broker, no live ceremony: do not wait for one to start.
  if (!(await liveUnixSocket(resolveBrokerSocket(profileDir)))) return null;
  try {
    const view = await requestBrokerCeremony(profileDir, {
      action: "join",
      ...ceremonyTarget(args),
      agentConfigs: [...agentConfigs],
    });
    // From this connect's side, a ceremony that was already running is reused.
    return view.state === "live" ? { ...view, reused: true } : null;
  } catch (err) {
    if (err instanceof BrokerRefusal && err.code === "broker_outdated") return null;
    throw err;
  }
}

export type CeremonyWaitOutcome = "connected" | "detached" | "expired" | "failed";

export interface CeremonyWaitResult {
  outcome: CeremonyWaitOutcome;
  reason?: string;
}

const CEREMONY_WAIT_POLL_MS = 1_500;

export async function waitForBrokerCeremony(options: {
  profileName?: string;
  profileDir: string;
  ceremony: Extract<CeremonyView, { state: "live" }>;
  targetsLabel?: string;
  pollIntervalMs?: number;
  pollCeremony?: (signal: AbortSignal) => Promise<CeremonyView>;
}): Promise<CeremonyWaitResult> {
  const pollIntervalMs = options.pollIntervalMs ?? CEREMONY_WAIT_POLL_MS;
  const pollCeremony =
    options.pollCeremony ??
    ((signal: AbortSignal) =>
      requestBrokerCeremony(
        options.profileDir,
        { action: "get", confirmUrl: options.ceremony.confirm_url },
        { signal },
      ));

  ui.hint("Waiting for sign-in... (Ctrl-C to finish in background)");

  const abortController = new AbortController();
  let detached = false;
  let cancelSleep: (() => void) | null = null;
  let resolveAbort!: () => void;
  const abortPromise = new Promise<"aborted">((resolve) => {
    resolveAbort = () => resolve("aborted");
  });
  const onSigint = () => {
    detached = true;
    abortController.abort();
    cancelSleep?.();
    resolveAbort();
  };
  process.once("SIGINT", onSigint);

  const sleepInterruptible = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (detached) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        cancelSleep = null;
        resolve();
      }, ms);
      cancelSleep = () => {
        clearTimeout(timer);
        cancelSleep = null;
        resolve();
      };
    });

  let settledView: Extract<CeremonyView, { state: "settled" }> | null = null;
  let brokerError: string | null = null;
  try {
    while (!detached) {
      let pollResult: CeremonyView | "aborted";
      try {
        pollResult = await Promise.race([
          pollCeremony(abortController.signal),
          abortPromise,
        ]);
      } catch (err) {
        if (detached || abortController.signal.aborted) break;
        brokerError = err instanceof Error ? err.message : String(err);
        break;
      }
      if (detached || pollResult === "aborted") break;
      if (
        pollResult.state === "settled" &&
        pollResult.confirm_url === options.ceremony.confirm_url
      ) {
        settledView = pollResult;
        break;
      }
      if (
        pollResult.state !== "live" ||
        pollResult.confirm_url !== options.ceremony.confirm_url
      ) {
        break;
      }
      await sleepInterruptible(pollIntervalMs);
    }
  } finally {
    process.off("SIGINT", onSigint);
  }

  if (detached) {
    ui.info("Detached — sign-in stays active");
    return { outcome: "detached" };
  }
  if (brokerError !== null) {
    return { outcome: "failed", reason: brokerError };
  }
  if (settledView !== null) {
    if (settledView.outcome === "completed") {
      const configured = options.targetsLabel?.trim();
      ui.success(
        options.profileName
          ? `Connected — profile ${options.profileName}${configured ? ` (configured ${configured})` : ""}.`
          : configured !== undefined && configured.length > 0
            ? `Connected — configured ${configured}.`
            : "Connected.",
      );
      return { outcome: "connected" };
    }
    return { outcome: settledView.outcome, reason: settledView.reason };
  }
  // No terminal completion recorded for this specific ceremony (e.g. broker
  // restarted or ceremony vanished before settling) — never guess success.
  return { outcome: "expired", reason: "the sign-in window closed without finishing" };
}

// connect prints the sign-in link once the broker holds the ceremony. In an
// interactive TTY (without --json or --no-wait), stay attached until the broker
// finishes sign-in or the user detaches with Ctrl-C; scripts/non-TTY callers
// return immediately.
async function reportCeremonyHandedOff(
  args: Argv,
  profileDir: string,
  ceremony: Extract<CeremonyView, { state: "live" }>,
  placed: BrowserPlacementSlot,
  targetsLabel?: string,
): Promise<void> {
  // Once live, only the broker releases the reservation. By the time a waiter
  // observes expiry another caller may already have reused the name.
  if (placed.reservedProfileDir && ceremony.reused && !ceremony.reservedProfile) {
    throw new BrokerRefusal(
      "broker_outdated",
      "The broker did not accept the new profile reservation. Restart it and retry.",
    );
  }
  if (ceremony.reservedProfile) delete placed.reservedProfileDir;
  if (ceremony.deferredRelogin && args.forceRelogin) {
    ui.warn(
      "The bot profile is busy; old provider sessions will be signed out " +
        "through the browser sign-in instead.",
    );
  }
  placed.value = ceremony.browser_location;
  emitConnectStatus(args, {
    outcome: { kind: "sign_in_handed_off", confirm_url: ceremony.confirm_url },
    profileDir,
    browser_location: ceremony.browser_location,
    ownBrowserPid: placed.ownBrowserPid,
  });
  if (args.explicitProfileName) console.error(`Profile: ${args.explicitProfileName}\n`);
  if (ceremony.reused) ui.info("Sign-in already open:");
  if (ceremony.browser_location.kind === "virtual") {
    printRemoteSignInBanner(ceremony.browser_location.url);
  } else if (ceremony.browser_location.kind === "none") {
    printRemoteSignInBanner(ceremony.confirm_url);
  } else {
    if (args.explicitProfileName) printRemoteSignInBanner(ceremony.confirm_url);
    console.error("\nSign-in opened in your browser.\n");
    const warning = sharedBrowserDisclosureWarning(ceremony.browser_location);
    if (warning !== null) console.error(`${warning}\n`);
  }

  const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (args.json || args.noWait || !isInteractiveTty) {
    return;
  }

  const result = await waitForBrokerCeremony({
    profileDir: args.profileName ? CHROME_PROFILE_DIR : profileDir,
    ...(args.explicitProfileName ? { profileName: args.explicitProfileName } : {}),
    ceremony,
    ...(targetsLabel !== undefined ? { targetsLabel } : {}),
  });
  if (result.outcome === "expired") {
    ui.fail(`Sign-in expired. Run ${ui.code("npx @trusty-squire/mcp connect")} to try again.`);
    process.exit(1);
  }
  if (result.outcome === "failed") {
    const detail = result.reason !== undefined && result.reason.length > 0 ? `: ${result.reason}` : "";
    ui.fail(
      `Sign-in failed${detail}. Run ${ui.code("npx @trusty-squire/mcp connect")} to try again.`,
    );
    process.exit(1);
  }
}

function closeConnect(targetsLabel: string, wantInteractive: boolean): void {
  const closingLine =
    `Squire on duty for ${targetsLabel}. Restart your coding agent to pick up the new tools. ` +
    `Try it — ask your agent: ${ui.code(`"sign me up for Resend"`)}`;
  if (wantInteractive) {
    showOutro(closingLine);
  } else {
    ui.divider();
    ui.success(closingLine);
  }
}

async function hydrateArgsFromStoredPreferences(args: Argv, accountId?: string): Promise<void> {
  if (args.advancedConfigured === true) return;
  try {
    const session = await (await openSessionStorage()).read(accountId);
    if (session === null) return;
    args.noRegistry = session.consent_skillify_telemetry !== true;
    args.consentOperatorInboxOtp = session.consent_operator_inbox_otp !== false;
  } catch {
    // Best-effort. Missing inbox preference uses the default-on setting.
  }
}

function printProviderState(providers: OAuthProviderId[] | null): void {
  const have = new Set(providers ?? []);
  const google =
    providers === null ? "not checked" : have.has("google") ? "connected" : "not connected";
  const github =
    providers === null ? "not checked" : have.has("github") ? "connected" : "not connected";
  ui.hint(`  Provider sessions: Google ${google}; GitHub ${github}`);
}

// Runs the browser-based install confirm flow.
//
// Default path (`skipBrowser=false`): the broker daemon opens the trustysquire
// confirm URL in the bot's OWN persistent Chrome profile. The user signs in
// once — that single sign-in claims the install and establishes the bot's
// profile with a provider session for future OAuth signups. The daemon writes
// the session on the claim and closes the ceremony tab after the person
// presses Finish; connect returns once the daemon holds the sign-in.
//
// Fallback (`skipBrowser=true`): prints the URL, attempts a best-
// effort `open()` to the user's default browser, polls the API for
// claim. If that ceremony leaves no live provider session in the bot's Chrome,
// connect's success gate reports the install as incomplete rather than claiming
// an OAuth-capable install. This path is for CI / scripted installs that only
// need the config written.
// True when the local session + bot profile already carry everything
// connect would establish. Returns the list of confirmed provider sessions, or
// null when anything's missing. Best-effort: any read/probe error returns null
// and the caller proceeds with the normal browser flow.
// Probe whether the stored agent token still authenticates. Agent
// sessions have a 24h absolute cap, so a token can be PRESENT in the
// session file but already dead on the server. Treating present as
// provisioned makes `connect` rewrite the config, print "Already
// provisioned", and return — after which every MCP call 401s with no
// hint that a re-pair is needed (the bug that had connect short-circuit
// on an expired token). Only an explicit auth rejection counts as
// invalid; a transient network error is treated as "probably fine" so a
// blip doesn't force the full browser re-claim.
export async function agentTokenStillValid(
  apiBaseUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const res = await fetchImpl(`${apiBaseUrl}/v1/vault/credentials`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    return res.status !== 401 && res.status !== 403;
  } catch {
    return true;
  }
}

type CheckedConnectPreflight =
  | { kind: "ceremony" }
  | { kind: "provisioned"; providers: OAuthProviderId[] | null; session: SessionData };

async function checkAlreadyProvisioned(
  profileDir: string,
  accountId?: string,
  profileName?: string,
): Promise<CheckedConnectPreflight> {
  try {
    const storage = await openSessionStorage();
    const session = await profileSession(
      storage,
      await readBrokerAccountBinding(profileDir),
      Boolean(profileName),
      accountId,
    );
    if (
      session === null ||
      !session.machine_token ||
      !session.agent_session_token ||
      session.account_id === undefined
    ) {
      return { kind: "ceremony" };
    }
    // Don't short-circuit on a present-but-expired token — re-pair.
    const stillValid = await agentTokenStillValid(
      session.api_base_url,
      session.agent_session_token,
    );
    if (!stillValid) {
      return { kind: "ceremony" };
    }
    // Informational provider metadata: best-effort read of warm provider
    // sessions in the bot profile without blocking `connected` when Google
    // cookies are absent, stale, or unreadable.
    let providers: OAuthProviderId[] | null = null;
    try {
      const snapshot = await detectProviderSessionsFromProfile(profileDir);
      providers =
        profileName && currentProfileHolderPid(profileDir) === null
          ? snapshot
          : await confirmLiveGoogleProviderSnapshot(
              profileDir,
              snapshot,
              profileName
                ? () => probeGoogleSessionInBroker(CHROME_PROFILE_DIR, profileName)
                : undefined,
            );
    } catch {
      providers = null;
    }
    const preflight = decideConnectPreflight(session, stillValid, providers);
    return preflight.kind === "provisioned" ? { ...preflight, session } : preflight;
  } catch {
    return { kind: "ceremony" };
  }
}

function consentFromArgs(args: Argv): InstallConsent {
  return {
    skillifyTelemetry: !args.noRegistry,
    operatorInboxOtp: args.consentOperatorInboxOtp !== false,
  };
}

async function ensureConsentRecorded(
  consent: InstallConsent,
  overwrite: boolean,
  accountId?: string,
): Promise<void> {
  try {
    const storage = await openSessionStorage();
    const session = await storage.read(accountId);
    if (session === null) return;
    if (
      !overwrite &&
      session.consent_skillify_telemetry !== undefined &&
      session.consent_operator_inbox_otp !== undefined
    ) {
      return;
    }
    await storage.write({
      ...session,
      saved_at: new Date().toISOString(),
      consent_skillify_telemetry: consent.skillifyTelemetry,
      consent_operator_inbox_otp: consent.operatorInboxOtp,
    });
  } catch {
    // Best-effort. Missing preferences use the runtime default (inbox reads on).
  }
}

// What the ceremony settled on, with the two facts a machine caller needs
// when it did not claim: the sign-in URL that is still live, and where the
// browser actually went.
// One run's observed ceremony placement, shared with the handlers that report
// it. `value === null` means no ceremony was attempted, which is the only
// state in which "no browser was opened" is a fact rather than an assumption.
// `ownBrowserPid` is the Chrome this run launched, so the holder snapshot can
// tell its own ceremony window apart from another session's.
interface BrowserPlacementSlot {
  reservedProfileDir?: string;
  value: ConnectBrowserLocation | null;
  ownBrowserPid: number | null;
}

type InstallClaimResult =
  | {
      kind: "claimed";
      session: SessionData;
      browser_location: ConnectBrowserLocation;
    }
  // The broker daemon owns the sign-in from here: it writes the session when
  // the account is claimed and closes the window when the person presses
  // Finish. Nothing in this process waits for either.
  | { kind: "handed_off"; ceremony: Extract<CeremonyView, { state: "live" }> }
  | { kind: "unclaimed"; confirm_url: string; browser_location: ConnectBrowserLocation }
  | { kind: "expired"; browser_location: ConnectBrowserLocation }
  | {
      kind: "confirm_failed";
      detail: string;
      confirm_url: string;
      browser_location: ConnectBrowserLocation;
    };

async function runInstallClaim(
  apiBase: string,
  agentIdentity: string,
  baseSession: SessionData,
  skipBrowser: boolean,
  options: {
    applyServerPrefs: boolean;
    profile?: string;
    reservedProfile?: boolean;
    profileDir: string;
    agentConfigs: AgentConfigPlan[];
    requestedProvider?: OAuthProviderId;
    placed: BrowserPlacementSlot;
    reportSignInOpen: (confirm_url: string, browser_location: ConnectBrowserLocation) => void;
    forceRelogin?: "all" | OAuthProviderId;
    forceReloginProviders?: OAuthProviderId[];
  },
): Promise<InstallClaimResult> {
  const initiate = await installInitiate(apiBase, agentIdentity, baseSession.machine_token ?? null);
  // Waiting past the pairing token's life would hand back a URL that is
  // already dead. Counted as a DURATION from the moment the response arrived:
  // subtracting a local clock reading from the server's `expires_at` makes the
  // window depend on clock skew, which collapses or overshoots it silently.
  const ceremonyDeadline = Date.now() + PAIRING_TOKEN_TTL_MS;
  // The link is valid from here on. Say so now rather than at settle.
  options.reportSignInOpen(initiate.confirm_url, options.placed.value ?? { kind: "none" });

  const namedTunnel = skipBrowser ? null : namedTunnelConfig();
  const handoffCapability = (initiate as { handoff_capability?: unknown }).handoff_capability;
  // Both default and `--skip-browser` hand the ceremony off to the broker
  // daemon so `connect` never opens a browser under `--skip-browser` and never
  // blocks in the foreground waiting for a pending claim.
  const view = await requestBrokerCeremony(options.profileDir, {
    action: "start",
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.reservedProfile ? { reservedProfile: true as const } : {}),
    confirmUrl: initiate.confirm_url,
    setupCode: initiate.setup_code,
    ...(typeof handoffCapability === "string" && handoffCapability.length > 0 && !skipBrowser
      ? { handoffCapability }
      : {}),
    apiBase,
    ttlMs: Math.max(1, ceremonyDeadline - Date.now()),
    callerHasDisplay: skipBrowser ? false : hasDisplay(),
    ...(skipBrowser ? { skipBrowser: true } : {}),
    ...(namedTunnel !== null ? { namedTunnel } : {}),
    ...(options.requestedProvider === "github" ? { requestedProvider: "github" as const } : {}),
    ...(options.forceRelogin ? { forceRelogin: options.forceRelogin } : {}),
    ...(options.forceReloginProviders
      ? { forceReloginProviders: options.forceReloginProviders }
      : {}),
    finalize: {
      baseSession,
      applyServerPrefs: options.applyServerPrefs,
      agentConfigs: options.agentConfigs,
    },
  });
  if (view.state === "live") {
    options.placed.value = view.browser_location;
    return {
      kind: "handed_off",
      ceremony: options.forceReloginProviders ? { ...view, deferredRelogin: true } : view,
    };
  }
  // A tab no human can see is a tab no human can complete; when it provably
  // cannot be shown, waiting out the deadline would only burn it.
  const reason =
    view.state === "unshowable" ? view.reason : "the browser service opened no sign-in";
  const browser_location: ConnectBrowserLocation = { kind: "unreachable", reason };
  options.placed.value = browser_location;
  return {
    kind: "confirm_failed",
    detail:
      `the install page opened in the shared browser's private display, which nothing here ` +
      `can show: ${reason}. Recovery: install cloudflared — or set TS_LOGIN_PUBLIC_HOSTNAME ` +
      `and TS_LOGIN_LOCAL_PORT to use your own tunnel — and run connect again (or pass ` +
      `--skip-browser to sign in with your own browser instead)`,
    confirm_url: initiate.confirm_url,
    browser_location,
  };
}

// Thrown rather than exited so connect still reports before the process ends;
// `runCli` keeps the exit code the guidance above has always used.
class TargetUnresolvedError extends Error {}

async function resolveTarget(explicit: AgentTarget | undefined): Promise<AgentTarget> {
  if (explicit !== undefined) return explicit;
  const detected = await detectInstalledAgents();
  if (detected.length === 1) {
    ui.info(`Detected ${detected[0]!.display_name}. Configuring squire for it.`);
    return detected[0]!.target;
  }
  if (detected.length > 1) {
    ui.fail(
      `Multiple agents detected. Please pass --target=<agent>:\n` +
        detected.map((a) => `  --target=${a.target}  (${a.display_name})`).join("\n"),
    );
    throw new TargetUnresolvedError("multiple agents detected");
  }
  ui.fail(
    `No coding agents auto-detected. Pass --target= explicitly:\n` +
      Object.values(AGENTS)
        .map((a) => `  --target=${a.target}  (${a.display_name})`)
        .join("\n"),
  );
  throw new TargetUnresolvedError("no coding agents auto-detected");
}

// Logs out ONE account — the one most recently connected, or `--account=<id>`.
// Other accounts installed on this machine keep their sessions, and the servers
// serving them keep working.
async function logout(args: Argv): Promise<void> {
  const storage = await openSessionStorage();
  const target = args.account ?? (await storage.currentAccountId());
  if (target === null || (args.account !== undefined && (await storage.read(target)) === null)) {
    ui.success("No local session to clear.");
    return;
  }
  await storage.clear(target);
  const remaining = await storage.listAccounts();
  ui.success(
    `Cleared local session for account ${target} (${storage.path}).` +
      (remaining.length > 0 ? ` Still installed: ${remaining.join(", ")}.` : ""),
  );
}

function printHelp(): void {
  ui.heading("Trusty Squire");
  ui.hint("Connect a coding agent to your squire.");
  console.warn("");
  console.warn(`${chalk.bold("Commands")}`);
  console.warn(`  ${ui.code("connect")}                       set up this machine (default)`);
  console.warn("  profiles [--json]               list local browser profiles and accounts");
  console.warn(`  ${ui.code("settings")}                      edit registry and OTP choices`);
  console.warn(`  ${ui.code("logout [--account=<id>]")}       clear ONE account's local session`);
  console.warn(`  ${ui.code("help")}                          show this help`);
  console.warn("");
  console.warn(`${chalk.bold("Flags for connect")}`);
  console.warn(
    "  --profile-name=<name>          select a profile (alias --profile, default: default)",
  );
  console.warn("  --new-profile=<name>           create a profile with a unique name");
  console.warn(`  --target=<${Object.keys(AGENTS).join("|")}>`);
  console.warn(
    `  --skip-browser               sign in with your own browser instead of the bot's Chrome`,
  );
  console.warn(
    `  --no-wait                    print the sign-in link and exit immediately`,
  );
  console.warn(
    `  --force-relogin[=google|github] re-sign-in: switch the bound account or refresh one provider`,
  );
  console.warn(
    `  --json                       stream machine-readable connect reports on stdout ` +
      `(skips setup prompts)`,
  );
  console.warn(`  Values accept --flag=value or --flag value.`);
  console.warn(
    `  Use settings to change registry participation; TRUSTY_SQUIRE_API_BASE selects a development API.`,
  );
  console.warn("");
  console.warn(`${chalk.bold("Flags for logout")}`);
  console.warn(`  --account=<id>               select the local session for logout`);
  console.warn("");
  console.warn(`  --help, -h                   show this help`);
  console.warn("");
  console.warn(`${chalk.bold("Example")}`);
  console.warn(`  ${ui.code("npx @trusty-squire/mcp connect")}`);
  console.warn("");
}

async function pollForClaim(
  apiBase: string,
  setupCode: string,
  intervalMsOrOpts: number | { intervalMs?: number; timeoutMs?: number } = {},
  timeoutMsArg?: number,
): Promise<InstallClaim | "expired" | null> {
  const opts =
    typeof intervalMsOrOpts === "number"
      ? { intervalMs: intervalMsOrOpts, timeoutMs: timeoutMsArg }
      : intervalMsOrOpts;
  const intervalMs = opts.intervalMs ?? 1500;
  const timeoutMs = opts.timeoutMs ?? 5 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await installPoll(apiBase, setupCode);
    if (status.status === "claimed" && status.agent_session_token !== undefined) {
      return {
        token: status.agent_session_token,
        account_id: status.account_id ?? "",
        ...(status.install_preferences !== undefined
          ? { preferences: status.install_preferences }
          : {}),
      };
    }
    if (status.status === "expired") return "expired";
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

export { connect, logout, parseArgs, pollForClaim, resolveCopiedNpxServerLaunch, settings };
