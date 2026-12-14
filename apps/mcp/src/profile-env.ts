// TRUSTY_SQUIRE_PROFILE=<name> pins a process (an agent harness, a background
// service) to one named profile and the account that profile is bound to.
//
// A pinned process must never act as the default profile or account: if the
// named profile is missing or carries no account binding, every caller here
// refuses instead of falling back to session.json's current account.

import { readBrokerAccountBinding } from "./bot/broker/account-binding.js";
import { BrokerRefusal } from "./bot/broker/refusal.js";
import { normalizeProfileSelection, resolveNamedProfileDir, validateNamedProfileSlug } from "./bot/profile-path.js";

export const PROFILE_ENV_VAR = "TRUSTY_SQUIRE_PROFILE";

/**
 * The named profile requested by TRUSTY_SQUIRE_PROFILE, or undefined when the
 * variable is unset, blank, or "default" (all three mean the default profile).
 * Throws BrokerRefusal("invalid_profile") for a malformed slug before any disk
 * access.
 */
export function resolveProfileFromEnv(
  env: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = normalizeProfileSelection(env[PROFILE_ENV_VAR]?.trim());
  if (raw === undefined || raw === "default") return undefined;
  try {
    return validateNamedProfileSlug(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new BrokerRefusal("invalid_profile", `${PROFILE_ENV_VAR}: ${detail}`);
  }
}

/**
 * The account id a named profile is bound to. Throws
 * BrokerRefusal("profile_unbound") when the profile does not exist or has no
 * account binding, so a pinned caller can never fall back to the default.
 */
export async function resolveProfileAccountId(
  profile: string,
  opts?: { profilesRootDir?: string; profileDir?: string },
): Promise<string> {
  const dir = opts?.profileDir ?? resolveNamedProfileDir(profile, opts);
  const accountId = await readBrokerAccountBinding(dir);
  if (accountId === null) {
    throw new BrokerRefusal(
      "profile_unbound",
      `Profile "${profile}" has no connected Trusty Squire account. ` +
        `Run \`npx @trusty-squire/mcp connect --new-profile=${profile}\` (or --profile-name=${profile} ` +
        `if it already exists) to connect it. Refusing to fall back to the default profile.`,
    );
  }
  return accountId;
}
