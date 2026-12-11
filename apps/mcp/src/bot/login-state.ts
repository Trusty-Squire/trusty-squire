// login-state.ts — records which OAuth providers the bot holds a
// session for and provides profile/cookie clearing for `mcp connect --force-relogin`.

import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CHROME_PROFILE_DIR,
  currentProfileHolderPid,
  launchWithProfileGate,
  profileProcessIdentity,
  ProfileBusyError,
  withProfileOperationGuard,
} from "./profile.js";
import { type OAuthProviderId } from "./oauth-providers.js";
import {
  closeBrowserContextWithin,
  registerLocalBrowserLaunch,
} from "./browser-process-runtime.js";
import { launchSquirewrightChrome } from "./driver/squirewright/launcher.js";
import {
  bindOwnerBrowserLaunch,
  markOwnerBrowserLaunchTerminal,
  terminateOwnerBrowserLaunch,
  untrackOwnerBrowserLaunch,
} from "./owner-process-reaper.js";

export interface ProviderCookieContext {
  cookies(): Promise<Array<{ name: string; domain: string; path: string }>>;
  clearCookies(options: { name: string; domain: string; path: string }): Promise<void>;
  close(): Promise<void>;
}

function cookieBelongsToProvider(domain: string, provider: OAuthProviderId): boolean {
  const normalized = domain.replace(/^\./, "").toLowerCase();
  const root = provider === "google" ? "google.com" : "github.com";
  return normalized === root || normalized.endsWith(`.${root}`);
}

export async function clearProviderCookiesFromContext(
  context: ProviderCookieContext,
  provider?: OAuthProviderId,
): Promise<boolean> {
  const belongs = (domain: string): boolean =>
    provider === undefined
      ? cookieBelongsToProvider(domain, "google") || cookieBelongsToProvider(domain, "github")
      : cookieBelongsToProvider(domain, provider);
  const targets = (await context.cookies()).filter((cookie) => belongs(cookie.domain));
  for (const cookie of targets) {
    await context.clearCookies({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
    });
  }
  return !(await context.cookies()).some((cookie) => belongs(cookie.domain));
}

async function launchSquirewrightCookieContext(
  profileDir: string,
  ownership: { marker: string; env: NodeJS.ProcessEnv },
): Promise<ProviderCookieContext> {
  const launched = await launchSquirewrightChrome({
    profileDir,
    headless: true,
    background: true,
    launchMarker: ownership.marker,
    env: ownership.env,
    withProfileLease: (_dir, fn) => fn(),
  });
  return {
    async cookies() {
      const result = await launched.client.send<{
        cookies?: Array<{ name?: string; domain?: string; path?: string }>;
      }>("Storage.getCookies", {});
      return (result.cookies ?? [])
        .filter(
          (cookie): cookie is { name: string; domain: string; path: string } =>
            typeof cookie.name === "string" &&
            typeof cookie.domain === "string" &&
            typeof cookie.path === "string",
        )
        .map((cookie) => ({
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path,
        }));
    },
    async clearCookies(target) {
      const targetsResult = await launched.client.send<{
        targetInfos?: Array<{ targetId?: string; type?: string }>;
      }>("Target.getTargets", {});
      let pageTargetId = (targetsResult.targetInfos ?? []).find(
        (t) => t.type === "page" && typeof t.targetId === "string",
      )?.targetId;
      if (pageTargetId === undefined) {
        const created = await launched.client.send<{ targetId?: string }>("Target.createTarget", {
          url: "about:blank",
        });
        pageTargetId = created.targetId;
      }
      if (pageTargetId === undefined) {
        throw new Error("cookie-clear page target unavailable");
      }
      const attached = await launched.client.send<{ sessionId?: string }>(
        "Target.attachToTarget",
        { targetId: pageTargetId, flatten: true },
      );
      const sessionId = attached.sessionId;
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        throw new Error("cookie-clear target session unavailable");
      }
      try {
        await launched.client.send(
          "Network.deleteCookies",
          {
            name: target.name,
            domain: target.domain,
            path: target.path,
          },
          { sessionId },
        );
      } finally {
        await launched.client
          .send("Target.detachFromTarget", { sessionId })
          .catch(() => undefined);
      }
    },
    async close() {
      await launched.close();
    },
  };
}

// Wipe Google + GitHub cookies through a short-lived headless Chrome context
// over raw CDP. This uses Chrome's own cookie API, so it works on every
// supported Node version and verifies the targeted rows are actually gone.
export async function clearProviderCookies(
  profileDir: string = CHROME_PROFILE_DIR,
  provider?: OAuthProviderId,
  runtime: {
    launchContext?: (
      profileDir: string,
      ownership: { marker: string; env: NodeJS.ProcessEnv },
    ) => Promise<ProviderCookieContext>;
    registerLaunch?: typeof registerLocalBrowserLaunch;
    markTerminal?: typeof markOwnerBrowserLaunchTerminal;
    terminate?: typeof terminateOwnerBrowserLaunch;
    untrack?: typeof untrackOwnerBrowserLaunch;
    bindLaunch?: (marker: string, profileDir: string) => boolean;
    closeTimeoutMs?: number;
  } = {},
): Promise<boolean> {
  return await withProfileOperationGuard(profileDir, async () => {
    let context: ProviderCookieContext | null = null;
    let ownership: { marker: string; env: NodeJS.ProcessEnv } | null = null;
    let cleared = false;
    let lifecycleClosed = true;
    try {
      const launchContext = runtime.launchContext ?? launchSquirewrightCookieContext;
      context = await launchWithProfileGate(
        profileDir,
        () => {
          ownership = (runtime.registerLaunch ?? registerLocalBrowserLaunch)(profileDir);
          return launchContext(profileDir, ownership);
        },
        { failFast: true },
      );
      const registeredOwnership = ownership as {
        marker: string;
        env: NodeJS.ProcessEnv;
      } | null;
      const bindLaunch =
        runtime.bindLaunch ??
        ((marker: string, ownedProfileDir: string): boolean => {
          if (process.platform !== "linux") return true;
          const holderPid = currentProfileHolderPid(ownedProfileDir);
          const identity =
            holderPid === null ? null : profileProcessIdentity(holderPid, ownedProfileDir);
          return identity !== null && bindOwnerBrowserLaunch(marker, identity);
        });
      if (registeredOwnership === null || !bindLaunch(registeredOwnership.marker, profileDir)) {
        throw new Error("cookie-clear browser identity could not be bound to owner custody");
      }
      cleared = await clearProviderCookiesFromContext(context, provider);
      if (!cleared) return false;
    } catch (err) {
      if (err instanceof ProfileBusyError) throw err;
      cleared = false;
    } finally {
      const registeredOwnership = ownership as {
        marker: string;
        env: NodeJS.ProcessEnv;
      } | null;
      if (registeredOwnership === null) {
        if (context !== null) await closeBrowserContextWithin(context, runtime.closeTimeoutMs);
      } else {
        const marker = registeredOwnership.marker;
        (runtime.markTerminal ?? markOwnerBrowserLaunchTerminal)(marker);
        if (context !== null) await closeBrowserContextWithin(context, runtime.closeTimeoutMs);
        lifecycleClosed = await (runtime.terminate ?? terminateOwnerBrowserLaunch)(
          marker,
          profileDir,
        ).catch(() => false);
        if (lifecycleClosed) (runtime.untrack ?? untrackOwnerBrowserLaunch)(marker);
      }
    }
    return cleared && lifecycleClosed;
  });
}

// Wipe the whole bot Chrome profile. Used only for `connect --force-relogin`:
// switching accounts must clear provider cookies AND Trusty Squire's own app
// session, otherwise the confirm page can reuse the old account and skip the
// Google credential prompt.
export function clearBrowserProfile(profileDir: string = CHROME_PROFILE_DIR): void {
  try {
    mkdirSync(profileDir, { recursive: true });
    for (const entry of readdirSync(profileDir)) {
      rmSync(join(profileDir, entry), { recursive: true, force: true });
    }
  } catch {
    /* best-effort */
  }
}
