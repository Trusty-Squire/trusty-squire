// What a claimed install sign-in leaves behind on this machine: the account's
// session file, the broker profile's account binding, each requesting host
// agent's MCP config, and the optional 2Captcha key in the vault.
//
// The broker daemon runs this the moment `/status` delivers the claim, so it
// lands even when the `connect` that asked for the sign-in has long since
// exited. `connect`'s own no-ceremony paths (already connected, settings)
// reuse the same config writer.

import path from "node:path";
import { z } from "zod";
import { normalizeProfileSelection, validateNamedProfileSlug } from "../bot/profile-path.js";
import { recordProfileSignIn } from "../bot/provider-identity.js";
import { openSessionStorage, type PendingLocalPreferences, type SessionData } from "../session.js";
import { AGENTS, writeAgentSkill, writeClaudeCodePermissions, type AgentTarget } from "./agents.js";
import { rebindBrokerProfileAccount } from "./broker-service.js";
import {
  currentCeremonyWriteSignal,
  getSessionWriteSignal,
  throwIfWriteAborted,
} from "./ceremony-write-signal.js";
import * as ui from "./ui.js";

// Managed skill-registry URL. Advanced setup decides whether this is written
// into the MCP config; the URL itself is product-owned and not user-editable.
const DEFAULT_REGISTRY_URL = "https://registry.trustysquire.ai";

const agentTargets = Object.keys(AGENTS) as [AgentTarget, ...AgentTarget[]];

/** One host agent whose MCP config a claim should (re)write. */
export const agentConfigPlanSchema = z
  .object({
    target: z.enum(agentTargets),
    configPath: z.string().min(1).optional(),
    skillPath: z.string().min(1).optional(),
    agentIdentity: z.string().min(1).optional(),
    profileDir: z.string().min(1).optional(),
    profileName: z.string().transform(validateNamedProfileSlug).optional(),
    // Auto-detected harnesses preserve any pre-existing explicit binding to a
    // different account/profile rather than silently rewriting it.
    preserveExistingBinding: z.boolean().optional(),
  })
  .strict();
export type AgentConfigPlan = z.infer<typeof agentConfigPlanSchema>;

export const ceremonyFinalizePlanSchema = z
  .object({
    baseSession: z
      .object({
        api_base_url: z.string().min(1),
        saved_at: z.string().min(1),
        machine_token: z.string().min(1).optional(),
        consent_skillify_telemetry: z.boolean().optional(),
        consent_operator_inbox_otp: z.boolean().optional(),
      })
      .strict(),
    // The non-interactive path lets the wizard's stored choices win; an
    // interactive connect just asked the person, so its answers stand.
    applyServerPrefs: z.boolean(),
    // Empty for the embedded signup kit's ceremony, which configures no host agent.
    agentConfigs: z.array(agentConfigPlanSchema),
    twoCaptchaKey: z.string().min(1).optional(),
  })
  .strict();
export type CeremonyFinalizePlan = z.infer<typeof ceremonyFinalizePlanSchema>;

export interface InstallClaim {
  token: string;
  account_id: string;
  google_email?: string;
  preferences?: {
    registry_enabled?: boolean;
    consent_operator_inbox_otp?: boolean;
    revision?: number;
  };
}

// Overlay the server's stored install_preferences onto the local session. Only
// when `applyServerPrefs` (the non-interactive path): in the interactive flow the
// user just answered these questions, so baseSession is authoritative and applying
// stale server prefs would silently discard a fresh consent choice.
export function applyInstallPreferences(
  baseSession: SessionData,
  preferences: InstallClaim["preferences"] | undefined,
  applyServerPrefs: boolean,
): SessionData {
  if (!applyServerPrefs || preferences === undefined) return baseSession;
  return {
    ...baseSession,
    consent_skillify_telemetry: preferences.registry_enabled === true,
    consent_operator_inbox_otp: preferences.consent_operator_inbox_otp !== false,
  };
}

export function resolveServerLaunch(): { command: string; args: string[] } {
  return { command: "npx", args: ["-y", "@trusty-squire/mcp@latest", "server"] };
}

export interface AgentConfigWriteOptions {
  quiet?: boolean;
}

// Tokens themselves are NOT in the env — the MCP server reads them from the
// account's 0600 JSON session file, which keeps them out of any child-process
// listing or shell history.
export async function writeAgentConfig(
  plan: AgentConfigPlan,
  session: SessionData,
  noRegistry: boolean,
  { quiet }: AgentConfigWriteOptions = {},
): Promise<void> {
  const signal = currentCeremonyWriteSignal() ?? getSessionWriteSignal(session);
  throwIfWriteAborted(signal);
  const agent = AGENTS[plan.target];
  const env: Record<string, string> = {
    TRUSTY_SQUIRE_AGENT_IDENTITY: plan.agentIdentity ?? plan.target,
  };
  if (plan.profileDir !== undefined) env.TRUSTY_SQUIRE_PROFILE_DIR = plan.profileDir;
  if (plan.profileName !== undefined) env.TRUSTY_SQUIRE_PROFILE = plan.profileName;
  // Retain the account ID for connect's existing harness configuration metadata.
  // MCP calls resolve the selected profile's on-disk binding.
  const boundAccount = session.account_id;
  if (boundAccount !== undefined && boundAccount.length > 0) {
    env.TRUSTY_SQUIRE_ACCOUNT_ID = boundAccount;
  }
  // Registry participation is also the user's consent to contribute successful
  // non-personal signup recipes.
  if (!noRegistry) env.TRUSTY_SQUIRE_REGISTRY_URL = DEFAULT_REGISTRY_URL;
  const launch = resolveServerLaunch();
  await agent.writeConfig({
    command: launch.command,
    args: launch.args,
    env,
    ...(plan.configPath !== undefined ? { configPath: plan.configPath } : {}),
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!quiet) {
    ui.success(
      `Wrote ${agent.display_name} MCP config at ${ui.code(plan.configPath ?? agent.config_path())}`,
    );
  }
  throwIfWriteAborted(signal);
  // Claude Code: also pre-allow the safe credential tools so the agent
  // isn't prompted on every use_credential / list / poll / store call.
  if (plan.target === "claude-code") {
    try {
      const settingsPath = await writeClaudeCodePermissions(signal);
      if (!quiet) ui.hint(`  Pre-allowed credential tools in ${ui.code(settingsPath)}`);
    } catch (error) {
      if (signal?.aborted) throw error;
      ui.hint("  Couldn't write .claude/settings.json permissions (non-fatal)");
    }
  }
  await refreshAgentSkill(plan, signal, quiet === undefined ? {} : { quiet });
}

// Install or refresh SKILL.md for one harness. Account- and profile-agnostic,
// so it also runs for harnesses whose MCP binding `connect` preserves. Skip
// when a caller redirected only configPath away from the harness's default
// location (e.g. an isolated test override without HOME) unless skillPath was
// explicitly provided. Failures other than an abort are non-fatal.
export async function refreshAgentSkill(
  plan: Pick<AgentConfigPlan, "target" | "configPath" | "skillPath">,
  signal?: AbortSignal,
  { quiet }: AgentConfigWriteOptions = {},
): Promise<void> {
  throwIfWriteAborted(signal);
  const agent = AGENTS[plan.target];
  const shouldWriteSkill =
    plan.skillPath !== undefined ||
    plan.configPath === undefined ||
    path.resolve(plan.configPath) === path.resolve(agent.config_path());
  if (!shouldWriteSkill) return;
  try {
    const installedSkillPath = await writeAgentSkill(plan.target, plan.skillPath, signal);
    if (!quiet) ui.hint(`  Installed Trusty Squire skill at ${ui.code(installedSkillPath)}`);
  } catch (error) {
    if (signal?.aborted) throw error;
    ui.hint(`  Couldn't install Trusty Squire skill for ${agent.display_name} (non-fatal)`);
  }
}

// Store the user-supplied 2Captcha key in the vault (encrypted, never written
// to the MCP config). Best-effort: a failure here must never fail the install —
// the bot just won't have the Tier-3 solver. Returns whether it was stored.
export async function storeTwoCaptchaKey(key: string, session: SessionData): Promise<boolean> {
  if (session.agent_session_token === undefined) {
    ui.warn("Couldn't vault the 2Captcha key — no active session yet. Re-run connect to retry.");
    return false;
  }
  try {
    const res = await fetch(`${session.api_base_url}/v1/vault/credentials`, {
      method: "POST",
      signal: AbortSignal.timeout(3_000),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.agent_session_token}`,
      },
      body: JSON.stringify({
        service: "2captcha",
        label: "default",
        value: key,
        type: "api_key",
        // 2Captcha authenticates with the key as the `key` query param
        // (in.php/res.php). The bot's runtime use_credential calls place the
        // ${SECRET} explicitly; this records the canonical shape for the vault.
        auth_shape: "query:key",
        observed_hosts: ["2captcha.com", "api.2captcha.com"],
        env_var_suggestion: "TWOCAPTCHA_API_KEY",
      }),
    });
    if (res.ok) {
      ui.success("2Captcha key vaulted — the bot spends it through the injecting proxy.");
      return true;
    }
    ui.warn(`Couldn't vault the 2Captcha key (HTTP ${res.status}). Re-run connect to retry.`);
  } catch (err) {
    ui.warn(`Couldn't vault the 2Captcha key: ${err instanceof Error ? err.message : String(err)}`);
  }
  return false;
}

/** Write each host agent's config for a session that is already on disk. */
export async function writeCeremonyAgentConfigs(
  configs: readonly AgentConfigPlan[],
  session: SessionData,
  options?: AgentConfigWriteOptions,
): Promise<void> {
  const signal = currentCeremonyWriteSignal() ?? getSessionWriteSignal(session);
  for (const config of configs) {
    throwIfWriteAborted(signal);
    if (config.preserveExistingBinding === true) {
      const agent = AGENTS[config.target];
      const existing = (await agent.readConfigEnv().catch(() => null)) ?? {};
      throwIfWriteAborted(signal);
      const existingAccount = existing.TRUSTY_SQUIRE_ACCOUNT_ID?.trim();
      const existingProfile = existing.TRUSTY_SQUIRE_PROFILE_DIR?.trim();
      const accountConflict =
        existingAccount !== undefined &&
        existingAccount.length > 0 &&
        session.account_id !== undefined &&
        session.account_id.length > 0 &&
        existingAccount !== session.account_id;
      const profileConflict =
        existingProfile !== undefined &&
        existingProfile.length > 0 &&
        config.profileDir !== undefined &&
        config.profileDir.length > 0 &&
        existingProfile !== config.profileDir;
      const existingName = normalizeProfileSelection(existing.TRUSTY_SQUIRE_PROFILE);
      const namedProfileConflict =
        existingName !== undefined && existingName !== "default" && existingName !== config.profileName;
      if (accountConflict || profileConflict || namedProfileConflict) {
        ui.info(
          `Preserving existing ${agent.display_name} binding; pass --target=${config.target} to reconfigure it.`,
        );
        // The bundled SKILL.md carries no account or profile, so refresh it
        // even though the MCP binding stays untouched.
        await refreshAgentSkill(config, signal, options);
        continue;
      }
    }
    await writeAgentConfig(config, session, session.consent_skillify_telemetry !== true, options);
  }
}

export interface ServerPreferencesSnapshot {
  registry_enabled: boolean;
  consent_operator_inbox_otp: boolean;
  revision: number;
}

export type SyncAccountPreferencesResult =
  | { status: "synced"; revision?: number; preferences?: ServerPreferencesSnapshot }
  | { status: "conflict"; current: ServerPreferencesSnapshot }
  | { status: "failed" };

function parseServerPreferencesSnapshot(raw: unknown): ServerPreferencesSnapshot | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.registry_enabled !== "boolean" ||
    typeof obj.consent_operator_inbox_otp !== "boolean" ||
    typeof obj.revision !== "number" ||
    !Number.isInteger(obj.revision)
  ) {
    return undefined;
  }
  return {
    registry_enabled: obj.registry_enabled,
    consent_operator_inbox_otp: obj.consent_operator_inbox_otp,
    revision: obj.revision,
  };
}

export function cleanPendingPreferences(
  pending: PendingLocalPreferences | undefined,
): PendingLocalPreferences | undefined {
  if (pending === undefined) return undefined;
  const out: PendingLocalPreferences = {};
  if (pending.registry_enabled !== undefined) out.registry_enabled = { ...pending.registry_enabled };
  if (pending.consent_operator_inbox_otp !== undefined) {
    out.consent_operator_inbox_otp = { ...pending.consent_operator_inbox_otp };
  }
  return out.registry_enabled !== undefined || out.consent_operator_inbox_otp !== undefined
    ? out
    : undefined;
}

export function reconcilePendingAgainstSnapshot(
  pending: PendingLocalPreferences | undefined,
  snapshot: ServerPreferencesSnapshot,
): PendingLocalPreferences | undefined {
  if (pending === undefined) return undefined;
  const out: PendingLocalPreferences = {};
  if (
    pending.registry_enabled !== undefined &&
    snapshot.revision <= pending.registry_enabled.base_revision &&
    pending.registry_enabled.value !== snapshot.registry_enabled
  ) {
    out.registry_enabled = { ...pending.registry_enabled };
  }
  if (
    pending.consent_operator_inbox_otp !== undefined &&
    snapshot.revision <= pending.consent_operator_inbox_otp.base_revision &&
    pending.consent_operator_inbox_otp.value !== snapshot.consent_operator_inbox_otp
  ) {
    out.consent_operator_inbox_otp = { ...pending.consent_operator_inbox_otp };
  }
  return cleanPendingPreferences(out);
}

/**
 * Best-effort atomic sync of local opt-out preferences (`false` only) to the
 * API using optimistic concurrency (`expected_revision`). Ordinary agent
 * bearers may only attenuate permissions (opt out); enabling permissions
 * requires owner web authorization and is never sent here.
 */
export async function syncAccountPreferences(
  session: SessionData,
  expectedRevision: number,
  patch?: { registry_enabled?: boolean; consent_operator_inbox_otp?: boolean },
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
): Promise<SyncAccountPreferencesResult> {
  if (session.agent_session_token === undefined || session.agent_session_token.length === 0) {
    return { status: "failed" };
  }
  const sourceRegistry =
    patch !== undefined ? patch.registry_enabled : session.consent_skillify_telemetry;
  const sourceInboxOtp =
    patch !== undefined ? patch.consent_operator_inbox_otp : session.consent_operator_inbox_otp;
  const payload: {
    expected_revision: number;
    registry_enabled?: false;
    consent_operator_inbox_otp?: false;
  } = { expected_revision: expectedRevision };
  if (sourceRegistry === false) {
    payload.registry_enabled = false;
  }
  if (sourceInboxOtp === false) {
    payload.consent_operator_inbox_otp = false;
  }
  if (payload.registry_enabled === undefined && payload.consent_operator_inbox_otp === undefined) {
    return { status: "failed" };
  }
  try {
    const res = await fetchImpl(`${session.api_base_url}/v1/mcp/install/preferences`, {
      method: "PUT",
      signal: AbortSignal.timeout(3_000),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${session.agent_session_token}`,
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => null)) as {
      revision?: unknown;
      preferences?: unknown;
    } | null;
    if (res.status === 409) {
      const current = parseServerPreferencesSnapshot(body?.preferences);
      return current !== undefined ? { status: "conflict", current } : { status: "failed" };
    }
    if (!res.ok) return { status: "failed" };
    const preferences = parseServerPreferencesSnapshot(body?.preferences);
    const revision =
      preferences?.revision ??
      (typeof body?.revision === "number" && Number.isInteger(body.revision)
        ? body.revision
        : undefined);
    return {
      status: "synced",
      ...(revision !== undefined ? { revision } : {}),
      ...(preferences !== undefined ? { preferences } : {}),
    };
  } catch {
    return { status: "failed" };
  }
}

/** Land a delivered claim on this machine. */
export async function finalizeCeremonyClaim(
  plan: CeremonyFinalizePlan,
  claim: InstallClaim,
  profileDir: string,
  signedInIdentities?: {
    readonly googleEmails?: readonly string[];
    readonly githubUsernames?: readonly string[];
  },
): Promise<SessionData> {
  const { machine_token, consent_skillify_telemetry, consent_operator_inbox_otp } =
    plan.baseSession;
  const base: SessionData = {
    api_base_url: plan.baseSession.api_base_url,
    saved_at: plan.baseSession.saved_at,
    ...(machine_token !== undefined ? { machine_token } : {}),
    ...(consent_skillify_telemetry !== undefined ? { consent_skillify_telemetry } : {}),
    ...(consent_operator_inbox_otp !== undefined ? { consent_operator_inbox_otp } : {}),
  };
  const storage = await openSessionStorage();
  const prior = claim.account_id.length > 0 ? await storage.read(claim.account_id) : null;
  const resolved = applyInstallPreferences(base, claim.preferences, plan.applyServerPrefs);
  const serverRevision =
    typeof claim.preferences?.revision === "number" && Number.isInteger(claim.preferences.revision)
      ? claim.preferences.revision
      : 0;
  const pending = prior?.pending_preferences;
  // Reconcile each pending local edit independently against the server revision:
  // - Cached preferences (no pending edit) always yield to the server so a
  //   stale machine never overwrites a newer opt-out made on another machine.
  // - A pending local edit applies only when `serverRevision <= edit.base_revision`.
  const pendingRegistry =
    pending?.registry_enabled !== undefined && serverRevision <= pending.registry_enabled.base_revision
      ? pending.registry_enabled
      : undefined;
  const pendingInboxOtp =
    pending?.consent_operator_inbox_otp !== undefined &&
    serverRevision <= pending.consent_operator_inbox_otp.base_revision
      ? pending.consent_operator_inbox_otp
      : undefined;

  let effectiveRegistry =
    pendingRegistry !== undefined
      ? pendingRegistry.value
      : claim.preferences === undefined &&
          plan.applyServerPrefs &&
          prior?.consent_skillify_telemetry !== undefined
        ? prior.consent_skillify_telemetry
        : resolved.consent_skillify_telemetry;
  let effectiveInboxOtp =
    pendingInboxOtp !== undefined
      ? pendingInboxOtp.value
      : claim.preferences === undefined &&
          plan.applyServerPrefs &&
          prior?.consent_operator_inbox_otp !== undefined
        ? prior.consent_operator_inbox_otp
        : resolved.consent_operator_inbox_otp;

  let nextRevision = serverRevision;
  let remainingPending = cleanPendingPreferences({
    ...(pendingRegistry !== undefined ? { registry_enabled: pendingRegistry } : {}),
    ...(pendingInboxOtp !== undefined ? { consent_operator_inbox_otp: pendingInboxOtp } : {}),
  });
  const session: SessionData = {
    ...resolved,
    ...(effectiveRegistry !== undefined ? { consent_skillify_telemetry: effectiveRegistry } : {}),
    ...(effectiveInboxOtp !== undefined ? { consent_operator_inbox_otp: effectiveInboxOtp } : {}),
    preferences_revision: nextRevision,
    ...(remainingPending !== undefined ? { pending_preferences: remainingPending } : {}),
    api_base_url: plan.baseSession.api_base_url,
    saved_at: new Date().toISOString(),
    agent_session_token: claim.token,
    account_id: claim.account_id,
  };
  const signal = currentCeremonyWriteSignal();
  throwIfWriteAborted(signal);
  // Only the completed claim identifies the account for a connect. A busy
  // broker kept its old profile binding through a deferred provider logout;
  // replace it before new agent calls arrive.
  if (claim.account_id.length > 0) await rebindBrokerProfileAccount(profileDir, claim.account_id);
  throwIfWriteAborted(signal);
  const googleEmails = [
    ...(typeof claim.google_email === "string" && claim.google_email.trim().length > 0
      ? [claim.google_email.trim()]
      : []),
    ...(signedInIdentities?.googleEmails ?? []),
  ];
  await recordProfileSignIn(profileDir, {
    signedInAt: session.saved_at,
    ...(claim.account_id.length > 0 ? { accountId: claim.account_id } : {}),
    ...(googleEmails.length > 0 ? { signedInGoogleEmails: googleEmails } : {}),
    ...(signedInIdentities?.githubUsernames?.length
      ? { signedInGitHubUsernames: signedInIdentities.githubUsernames }
      : {}),
  }).catch(() => undefined);

  // If pending local opt-outs survived an offline `settings` run and no newer
  // server revision superseded them, push them atomically with expected_revision.
  // Never promote an unrelated unsynced pending edit onto the newer revision.
  if (remainingPending !== undefined) {
    const optOutPatch: { registry_enabled?: false; consent_operator_inbox_otp?: false } = {};
    if (remainingPending.registry_enabled?.value === false) optOutPatch.registry_enabled = false;
    if (remainingPending.consent_operator_inbox_otp?.value === false) {
      optOutPatch.consent_operator_inbox_otp = false;
    }
    if (Object.keys(optOutPatch).length > 0) {
      const optOutBaseRevisions: number[] = [];
      if (optOutPatch.registry_enabled === false && remainingPending.registry_enabled !== undefined) {
        optOutBaseRevisions.push(remainingPending.registry_enabled.base_revision);
      }
      if (
        optOutPatch.consent_operator_inbox_otp === false &&
        remainingPending.consent_operator_inbox_otp !== undefined
      ) {
        optOutBaseRevisions.push(remainingPending.consent_operator_inbox_otp.base_revision);
      }
      const syncExpectedRevision =
        claim.preferences !== undefined
          ? serverRevision
          : optOutBaseRevisions.length > 0
            ? Math.min(...optOutBaseRevisions)
            : serverRevision;
      const syncResult = await syncAccountPreferences(
        session,
        syncExpectedRevision,
        optOutPatch,
      ).catch((): SyncAccountPreferencesResult => ({ status: "failed" }));
      if (syncResult.status === "synced") {
        if (syncResult.revision !== undefined) nextRevision = syncResult.revision;
        const nextPendingCopy: PendingLocalPreferences = { ...remainingPending };
        if (optOutPatch.registry_enabled === false) delete nextPendingCopy.registry_enabled;
        if (optOutPatch.consent_operator_inbox_otp === false) {
          delete nextPendingCopy.consent_operator_inbox_otp;
        }
        // Leave any unrelated pending edit at its ORIGINAL base_revision; only
        // drop it if the returned server snapshot already matches its value.
        if (syncResult.preferences !== undefined) {
          if (
            nextPendingCopy.registry_enabled !== undefined &&
            nextPendingCopy.registry_enabled.value === syncResult.preferences.registry_enabled
          ) {
            delete nextPendingCopy.registry_enabled;
          }
          if (
            nextPendingCopy.consent_operator_inbox_otp !== undefined &&
            nextPendingCopy.consent_operator_inbox_otp.value ===
              syncResult.preferences.consent_operator_inbox_otp
          ) {
            delete nextPendingCopy.consent_operator_inbox_otp;
          }
        }
        remainingPending = cleanPendingPreferences(nextPendingCopy);
      } else if (syncResult.status === "conflict") {
        // Another writer updated the account before our write arrived:
        // reconcile immediately against the authoritative server snapshot.
        const current = syncResult.current;
        nextRevision = current.revision;
        remainingPending = reconcilePendingAgainstSnapshot(remainingPending, current);
        effectiveRegistry =
          remainingPending?.registry_enabled !== undefined
            ? remainingPending.registry_enabled.value
            : current.registry_enabled;
        effectiveInboxOtp =
          remainingPending?.consent_operator_inbox_otp !== undefined
            ? remainingPending.consent_operator_inbox_otp.value
            : current.consent_operator_inbox_otp;
      }
    }
  }

  const finalSession: SessionData = {
    ...session,
    ...(effectiveRegistry !== undefined ? { consent_skillify_telemetry: effectiveRegistry } : {}),
    ...(effectiveInboxOtp !== undefined ? { consent_operator_inbox_otp: effectiveInboxOtp } : {}),
    preferences_revision: nextRevision,
    ...(remainingPending !== undefined ? { pending_preferences: remainingPending } : {}),
  };
  if (remainingPending === undefined) {
    delete finalSession.pending_preferences;
  }
  throwIfWriteAborted(signal);
  await storage.write(finalSession);
  throwIfWriteAborted(signal);
  await writeCeremonyAgentConfigs(plan.agentConfigs, finalSession);
  throwIfWriteAborted(signal);
  if (plan.twoCaptchaKey !== undefined) await storeTwoCaptchaKey(plan.twoCaptchaKey, finalSession);
  ui.success(`Session saved (${storage.path})`);
  return finalSession;
}
