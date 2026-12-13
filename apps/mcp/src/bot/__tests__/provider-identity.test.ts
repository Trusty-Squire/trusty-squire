import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSession,
  type OperatorRpcTransport,
  type ProfileProviderIdentities,
} from "../../client.js";
import { ReplToolRuntime } from "../../tools/repl.js";
import { brokerAccountBindingPath, readBrokerAccountBinding } from "../broker/account-binding.js";
import { BrokerCeremonyHost, operatorCeremonyTab, type CeremonyTab } from "../broker/ceremony.js";
import { finalizeCeremonyClaim } from "../../install/ceremony-finalize.js";
import { OperatorBroker } from "../broker/operator.js";
import { BROKER_CAPABILITIES, type BrokerRpcResponse } from "../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageInfo,
  SquirewrightDriver,
} from "../driver/index.js";
import type { GmailVerificationOptions } from "../gmail-verification.js";
import {
  buildProfileProviderIdentities,
  discoverGitHubAccounts,
  discoverGoogleAccounts,
  extractGitHubAccountsFromSwitcherHtml,
  extractGitHubUsernameFromCookies,
  readProfileSignInRecord,
  recordProfileSignIn,
  resolveDefaultDurableProfile,
} from "../provider-identity.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("provider identity discovery and latest-signed-in defaults", () => {
  it("discovers multiple signed-in Google slots across Gmail Atom and MyAccount fallback and stops on slot bounce", async () => {
    const fetched: string[] = [];
    const accounts = await discoverGoogleAccounts(async (url) => {
      fetched.push(url);
      if (url === "https://mail.google.com/mail/u/0/feed/atom") {
        return {
          status: 200,
          finalUrl: url,
          bodyText: "<feed><title>Gmail - Inbox for first@gmail.com</title></feed>",
        };
      }
      if (url === "https://mail.google.com/mail/u/1/feed/atom") {
        // Simulates Workspace/uninitialized Gmail refusing Atom while MyAccount works.
        return { status: 401, finalUrl: url, bodyText: "Unauthorized" };
      }
      if (url === "https://myaccount.google.com/u/1/personal-info?hl=en") {
        return {
          status: 200,
          finalUrl: "https://myaccount.google.com/u/1/personal-info",
          bodyText: '<a aria-label="Google Account: Second User (second@company.com)">Account</a>',
        };
      }
      if (url === "https://mail.google.com/mail/u/2/feed/atom") {
        // Out-of-range slot bounces back to /u/0/.
        return {
          status: 200,
          finalUrl: "https://mail.google.com/mail/u/0/feed/atom",
          bodyText: "<feed><title>Gmail - Inbox for first@gmail.com</title></feed>",
        };
      }
      return null;
    });

    expect(accounts).toEqual([
      { email: "first@gmail.com", authUserIndex: 0 },
      { email: "second@company.com", authUserIndex: 1 },
    ]);
    expect(fetched).toEqual([
      "https://mail.google.com/mail/u/0/feed/atom",
      "https://mail.google.com/mail/u/1/feed/atom",
      "https://myaccount.google.com/u/1/personal-info?hl=en",
      "https://mail.google.com/mail/u/2/feed/atom",
    ]);

    // Fallback for profiles predating googleSignIns metadata: highest slot wins.
    const identities = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: accounts,
      githubUsernames: ["lunchboxfortwo"],
    });
    expect(identities.defaultGoogleEmail).toBe("second@company.com");
    expect(identities.google).toEqual([
      { email: "first@gmail.com", authUserIndex: 0, isDefault: false },
      { email: "second@company.com", authUserIndex: 1, isDefault: true },
    ]);
    expect(identities.defaultGitHubUsername).toBe("lunchboxfortwo");

    // Per-identity Google recency overrides slot order (newer sign-in in lower slot /u/0/ wins).
    const lowerSlotNewer = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: accounts,
      githubUsernames: ["lunchboxfortwo"],
      googleSignIns: {
        "second@company.com": "2026-12-11T09:00:00.000Z",
        "first@gmail.com": "2026-12-11T12:00:00.000Z",
      },
    });
    expect(lowerSlotNewer.defaultGoogleEmail).toBe("first@gmail.com");
    expect(lowerSlotNewer.google).toEqual([
      { email: "first@gmail.com", authUserIndex: 0, isDefault: true },
      { email: "second@company.com", authUserIndex: 1, isDefault: false },
    ]);

    // Explicit pin overrides both recency and slot order.
    const pinned = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: accounts,
      githubUsernames: ["lunchboxfortwo"],
      googleSignIns: {
        "first@gmail.com": "2026-12-11T12:00:00.000Z",
      },
      preferredGoogleEmail: "second@company.com",
    });
    expect(pinned.defaultGoogleEmail).toBe("second@company.com");
    expect(pinned.google[0]?.isDefault).toBe(false);
    expect(pinned.google[1]?.isDefault).toBe(true);
  });

  it("continues probing past consecutive inconclusive Google slots using slot and signal bounds", async () => {
    const fetched: string[] = [];
    const accounts = await discoverGoogleAccounts(async (url) => {
      fetched.push(url);
      // 3 consecutive inconclusive slots (0, 1, 2) before healthy slot 3!
      if (url === "https://mail.google.com/mail/u/0/feed/atom") return null;
      if (url === "https://myaccount.google.com/u/0/personal-info?hl=en") {
        return { status: 503, finalUrl: url, bodyText: "Service Unavailable" };
      }
      if (url === "https://mail.google.com/mail/u/1/feed/atom") {
        return { status: 500, finalUrl: url, bodyText: "Error" };
      }
      if (url === "https://myaccount.google.com/u/1/personal-info?hl=en") return null;
      if (url === "https://mail.google.com/mail/u/2/feed/atom") {
        return { status: 401, finalUrl: url, bodyText: "Unauthorized" };
      }
      if (url === "https://myaccount.google.com/u/2/personal-info?hl=en") {
        // 200 without account chip -> "unknown" (inconclusive).
        return { status: 200, finalUrl: url, bodyText: "<html><body>Loading...</body></html>" };
      }
      if (url === "https://mail.google.com/mail/u/3/feed/atom") {
        return {
          status: 200,
          finalUrl: url,
          bodyText: "<feed><title>Gmail - Inbox for recovered-slot-3@gmail.com</title></feed>",
        };
      }
      if (url === "https://mail.google.com/mail/u/4/feed/atom") {
        return { status: 401, finalUrl: url, bodyText: "Unauthorized" };
      }
      if (url === "https://myaccount.google.com/u/4/personal-info?hl=en") {
        // Confirmed signed-out terminates discovery immediately.
        return {
          status: 200,
          finalUrl: "https://accounts.google.com/v3/signin/identifier",
          bodyText: "Sign in",
        };
      }
      return null;
    });

    expect(accounts).toEqual([{ email: "recovered-slot-3@gmail.com", authUserIndex: 3 }]);
    expect(fetched).toEqual([
      "https://mail.google.com/mail/u/0/feed/atom",
      "https://myaccount.google.com/u/0/personal-info?hl=en",
      "https://mail.google.com/mail/u/1/feed/atom",
      "https://myaccount.google.com/u/1/personal-info?hl=en",
      "https://mail.google.com/mail/u/2/feed/atom",
      "https://myaccount.google.com/u/2/personal-info?hl=en",
      "https://mail.google.com/mail/u/3/feed/atom",
      "https://mail.google.com/mail/u/4/feed/atom",
      "https://myaccount.google.com/u/4/personal-info?hl=en",
    ]);

    // Bounded by overall maxSlots and AbortSignal when all probes fail.
    const offlineFetched: string[] = [];
    const offline = await discoverGoogleAccounts(
      async (url) => {
        offlineFetched.push(url);
        return null;
      },
      { maxSlots: 3 },
    );
    expect(offline).toEqual([]);
    expect(offlineFetched.length).toBe(6);
  });

  it("discovers multiple switchable GitHub identities, excludes reauth-required entries, and continues past active-only pages", async () => {
    const now = 2_000_000_000;
    const cookies = [
      { name: "user_session", value: "secret_token", domain: ".github.com", expires: now + 60 },
      { name: "dotcom_user", value: "expired-user", domain: ".github.com", expires: now - 10 },
      { name: "dotcom_user", value: "evil-user", domain: "notgithub.com", expires: now + 60 },
      { name: "dotcom_user", value: "lunchboxfortwo", domain: ".github.com", expires: now + 60 },
    ];
    expect(extractGitHubUsernameFromCookies(cookies, now)).toBe("lunchboxfortwo");
    expect(
      extractGitHubUsernameFromCookies([
        { name: "dotcom_user", value: "bad user/value", domain: ".github.com" },
      ]),
    ).toBeNull();

    // Unconfirmed pages and /login redirects yield no accounts.
    expect(
      extractGitHubAccountsFromSwitcherHtml(
        200,
        "https://github.com/login",
        '<input name="login" value="ignored">',
      ),
    ).toEqual([]);
    expect(
      extractGitHubAccountsFromSwitcherHtml(
        200,
        "https://github.com/account_switcher",
        '<html><head><meta name="user-login" content="lunchboxfortwo"></head><body>Plain page</body></html>',
      ),
    ).toEqual([]);

    // First source only identifies active account -> must continue to `/login/device/select_account`.
    // Disabled / reauthentication-required entries must be excluded even if they have a newer timestamp.
    const switcherUrls: string[] = [];
    const discovered = await discoverGitHubAccounts(
      async (url) => {
        switcherUrls.push(url);
        if (url === "https://github.com/account_switcher") {
          return {
            status: 200,
            finalUrl: url,
            bodyText: `
              <div class="account_switcher">
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="lunchboxfortwo" />
                  <button type="submit">Current</button>
                </form>
              </div>
            `,
          };
        }
        if (url === "https://github.com/login/device/select_account") {
          return {
            status: 200,
            finalUrl: url,
            bodyText: `
              <div class="select_account">
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="methoxine-debug" />
                  <button type="submit" aria-label="Switch to methoxine-debug">Switch</button>
                </form>
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="expired-account" />
                  <button type="submit" disabled aria-label="Switch to expired-account">Sign in again</button>
                </form>
                <fieldset disabled>
                  <form action="/sessions/account_switcher">
                    <input type="hidden" name="login" value="fieldset-disabled-user" />
                    <button type="submit">fieldset-disabled-user</button>
                  </form>
                </fieldset>
                <div aria-disabled="true">
                  <form action="/sessions/account_switcher">
                    <input type="hidden" name="login" value="aria-disabled-user" />
                    <button type="submit">aria-disabled-user</button>
                  </form>
                </div>
                <template id="account-row-template">
                  <form action="/sessions/account_switcher">
                    <input type="hidden" name="login" value="template-placeholder-user" />
                    <button type="submit" aria-label="Switch to template-placeholder-user">Switch</button>
                  </form>
                </template>
                <li data-account-login="reauth-needed">Reauthenticate to use this account</li>
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="jellybean-beeline-test" />
                  <button type="submit" aria-label="Continue as jellybean-beeline-test">Continue</button>
                </form>
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="lunchboxfortwo" />
                  <button type="submit">Active</button>
                </form>
                <input type="hidden" name="login" value="not valid/handle" />
              </div>
            `,
          };
        }
        return null;
      },
      cookies,
      { nowSec: now },
    );

    expect(switcherUrls).toEqual([
      "https://github.com/account_switcher",
      "https://github.com/login/device/select_account",
    ]);
    expect(discovered).toEqual({
      usernames: ["lunchboxfortwo", "methoxine-debug", "jellybean-beeline-test"],
      activeUsername: "lunchboxfortwo",
    });

    // No network calls when no GitHub session cookies are present.
    let calledWhenSignedOut = false;
    const empty = await discoverGitHubAccounts(
      async () => {
        calledWhenSignedOut = true;
        return null;
      },
      [],
      { nowSec: now },
    );
    expect(empty).toEqual({ usernames: [], activeUsername: null });
    expect(calledWhenSignedOut).toBe(false);

    // Even if excluded disabled/wrapped/template accounts have newer stored timestamps, they are never selected;
    // the newest valid switchable account (`jellybean-beeline-test`) becomes default.
    const byRecency = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: [],
      githubUsernames: discovered.usernames,
      activeGitHubUsername: discovered.activeUsername,
      githubSignIns: {
        "expired-account": "2026-12-11T16:00:00.000Z",
        "fieldset-disabled-user": "2026-12-11T17:00:00.000Z",
        "aria-disabled-user": "2026-12-11T18:00:00.000Z",
        "template-placeholder-user": "2026-12-11T19:00:00.000Z",
        lunchboxfortwo: "2026-12-10T10:00:00.000Z",
        "jellybean-beeline-test": "2026-12-11T14:00:00.000Z",
        "methoxine-debug": "2026-12-11T09:00:00.000Z",
      },
    });
    expect(byRecency.defaultGitHubUsername).toBe("jellybean-beeline-test");
    expect(byRecency.github).toEqual([
      { username: "lunchboxfortwo", isDefault: false },
      { username: "methoxine-debug", isDefault: false },
      { username: "jellybean-beeline-test", isDefault: true },
    ]);

    // Fallback when no githubSignIns metadata exists: active dotcom_user wins.
    const fallback = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: [],
      githubUsernames: discovered.usernames,
      activeGitHubUsername: discovered.activeUsername,
    });
    expect(fallback.defaultGitHubUsername).toBe("lunchboxfortwo");
  });

  it("selects the latest signed-in compatible profile by default unless pinned or bound to another account", async () => {
    const root = makeTempDir("ts-profiles-default-");
    const defaultDir = join(root, "chrome-profile");
    const profilesRoot = join(root, "profiles");
    const personalDir = join(profilesRoot, "personal");
    const workDir = join(profilesRoot, "work");
    const otherAcctDir = join(profilesRoot, "other");
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(otherAcctDir, { recursive: true });

    // Without sign-in records, falls back to the default profile.
    const initial = await resolveDefaultDurableProfile({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesRoot,
    });
    expect(initial.profileDir).toBe(defaultDir);
    expect(initial.profile).toBeNull();

    // Record sign-ins: default (t1) < personal (t2) < work (t3) < other (t4, bound to another account).
    await recordProfileSignIn(defaultDir, {
      signedInAt: "2026-12-10T10:00:00.000Z",
      accountId: "acct_a",
    });
    await recordProfileSignIn(personalDir, {
      signedInAt: "2026-12-11T10:00:00.000Z",
      accountId: "acct_a",
      defaultGoogleEmail: "personal@gmail.com",
    });
    await recordProfileSignIn(workDir, {
      signedInAt: "2026-12-11T12:00:00.000Z",
      accountId: "acct_a",
      defaultGoogleEmail: "work@company.com",
      signedInGoogleEmail: "work@company.com",
      signedInGitHubUsername: "work-handle",
    });
    writeFileSync(
      brokerAccountBindingPath(otherAcctDir),
      JSON.stringify({ version: 1, accountId: "acct_b" }),
    );
    await recordProfileSignIn(otherAcctDir, {
      signedInAt: "2026-12-11T15:00:00.000Z",
      accountId: "acct_b",
    });

    const latest = await resolveDefaultDurableProfile({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesRoot,
      accountId: "acct_a",
    });
    expect(latest.profileDir).toBe(workDir);
    expect(latest.profile).toBe("work");
    expect(latest.profiles.map((p) => ({ name: p.name, isDefault: p.isDefault }))).toEqual([
      { name: "work", isDefault: true },
      { name: "personal", isDefault: false },
      { name: null, isDefault: false },
    ]);
    // Verify record persistence preserves pinned defaults and per-identity timestamps across updates.
    await recordProfileSignIn(workDir, {
      signedInAt: "2026-12-11T13:00:00.000Z",
      signedInGoogleEmail: "lower-slot@gmail.com",
    });
    const updated = await readProfileSignInRecord(workDir);
    expect(updated?.defaultGoogleEmail).toBe("work@company.com");
    expect(updated?.googleSignIns).toEqual({
      "work@company.com": "2026-12-11T12:00:00.000Z",
      "lower-slot@gmail.com": "2026-12-11T13:00:00.000Z",
    });
    expect(updated?.githubSignIns).toEqual({
      "work-handle": "2026-12-11T12:00:00.000Z",
    });

    // Explicit pin keeps defaultProfileDir even when a named profile is newer.
    const pinned = await resolveDefaultDurableProfile({
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesRoot,
      accountId: "acct_a",
      pinDefaultProfileDir: true,
    });
    expect(pinned.profileDir).toBe(defaultDir);
    expect(pinned.profile).toBeNull();
  });

  it("keeps connect ceremonies on the requested startup profile and carries authenticated Google identity through completion (even when the finish page shows no email)", async () => {
    const root = makeTempDir("ts-ceremony-same-profile-");
    const homeDir = join(root, "home");
    const startupProfile = join(homeDir, ".trusty-squire", "chrome-profile");
    const profilesRoot = join(homeDir, ".trusty-squire", "profiles");
    const newerNamedProfile = join(profilesRoot, "work");
    mkdirSync(startupProfile, { recursive: true });
    mkdirSync(newerNamedProfile, { recursive: true });
    vi.stubEnv("HOME", homeDir);
    vi.stubEnv("XDG_CONFIG_HOME", join(homeDir, ".config"));
    vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", startupProfile);
    vi.stubEnv("TRUSTY_SQUIRE_PROFILES_DIR", profilesRoot);

    // Seed an older higher-slot Google sign-in on startupProfile, AND a newer named profile `work`.
    await recordProfileSignIn(startupProfile, {
      signedInAt: "2026-12-10T10:00:00.000Z",
      signedInGoogleEmail: "higher-slot@gmail.com",
      signedInGitHubUsername: "older-gh",
    });
    await recordProfileSignIn(newerNamedProfile, {
      signedInAt: "2026-12-11T12:00:00.000Z",
      signedInGoogleEmail: "work@company.com",
    });

    const openedDirs: Array<string | undefined> = [];
    const seenGmailOptions: GmailVerificationOptions[] = [];
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.test",
      defaultProfileDir: startupProfile,
      profilesRootDir: profilesRoot,
      squirewrightDriverFactory: async (ctx) => {
        openedDirs.push(ctx.profileDir);
        const pageInfo: OpaquePageInfo = {
          handle: {
            contextId: asOpaqueContextId(`ctx_${openedDirs.length}`),
            pageId: asOpaquePageId(`page_${openedDirs.length}`),
            docGen: asDocumentGeneration(1),
          },
          url: ctx.serviceUrl,
          origin: "https://trustysquire.ai",
        };
        return {
          transportKind: "pipe",
          listPages: async () => [pageInfo],
          currentPage: async () => pageInfo,
          newPage: async () => pageInfo,
          closePage: async () => undefined,
          navigate: async () => undefined,
          click: async () => undefined,
          type: async () => undefined,
          select: async () => "",
          press: async () => undefined,
          scroll: async () => undefined,
          screenshot: async () => "",
          // Realistic finish page: NO email anywhere in the UI controls!
          observe: async () => ({
            root: { id: "m:1", tag: "body", visible: true, children: [] },
            elements: [
              {
                index: 0,
                tag: "button",
                type: "button",
                id: "finish",
                name: null,
                placeholder: null,
                ariaLabel: null,
                role: "button",
                labelText: null,
                visibleText: "Finish",
                selector: "#finish",
                visible: true,
                inViewport: true,
                inConsentWidget: false,
                ref: "r1",
              },
            ],
            url: pageInfo.url,
            origin: pageInfo.origin,
            title: "All set",
            mode: "ax",
            truncated: false,
          }),
          listFrames: async () => [],
          resolveFrameInfo: async () => null,
          evaluate: async () => null,
          evaluateInFrame: async () => null,
          fetchText: async (_handle: unknown, url: string) => {
            if (url === "https://api.invalid/v1/auth/whoami") {
              return {
                status: 200,
                finalUrl: url,
                bodyText: JSON.stringify({
                  signed_in: true,
                  // Distinct Trusty Squire account email vs Google OAuth email:
                  // ceremony recency must advance `google_email`, never `email`.
                  email: "squire-acct@company.com",
                  google_email: "lower-slot@gmail.com",
                  account_id: "acct_startup",
                }),
              };
            }
            return null;
          },
          attemptLocalCaptcha: async () => ({ status: "none" }),
          bindCeremonyGate: () => () => undefined,
          getPageOwnershipInfo: () => ({ targetId: "target_1", openerTargetId: null }),
          drainLineageEvents: () => ({ openedPages: [], closedPages: [] }),
          close: async () => undefined,
          readProviderIdentities: async () => ({
            google: [
              { email: "lower-slot@gmail.com", authUserIndex: 0 },
              { email: "higher-slot@gmail.com", authUserIndex: 1 },
            ],
            github: ["older-gh", "newer-gh"],
            activeGitHubUsername: "newer-gh",
          }),
          readGmailVerification: async (
            _kind: "code" | "link",
            _origin: string,
            options: GmailVerificationOptions,
          ) => {
            seenGmailOptions.push(options);
            return { status: "available", value: "https://trustysquire.ai/verify?ok=1" };
          },
        } as unknown as SquirewrightDriver;
      },
    });

    const nowMs = Date.parse("2026-12-11T15:30:00.000Z");
    const host = new BrokerCeremonyHost({
      profileDir: startupProfile,
      openTab: operatorCeremonyTab(broker),
      logoutProviders: async () => undefined,
      expose: async () => ({ kind: "already_visible", reason: "test" }),
      // Simulate older/fallback path without `google_email` on InstallStatus so whoami fallback runs too.
      pollStatus: async () => ({
        status: "claimed",
        agent_session_token: "tok_ceremony",
        account_id: "acct_startup",
        finished: true,
      }),
      finalize: finalizeCeremonyClaim,
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => ["google", "github"],
      log: () => undefined,
      now: () => nowMs,
      sleep: async () => undefined,
      pollIntervalMs: 1,
    });

    try {
      await host.start({
        action: "start",
        confirmUrl: "https://trustysquire.ai/install?token=abc",
        setupCode: "abc",
        apiBase: "https://api.invalid",
        ttlMs: 60_000,
        callerHasDisplay: true,
        finalize: {
          baseSession: {
            api_base_url: "https://api.invalid",
            saved_at: new Date(nowMs).toISOString(),
          },
          applyServerPrefs: false,
          agentConfigs: [],
        },
      });
      await vi.waitFor(() => expect(host.current()).toEqual({ state: "none" }));
      // current() clears as soon as shutdown starts. Wait for the identity write too.
      await host.shutdown();

      // 1. Browser tab, account binding, and recency record all targeted `startupProfile` (NOT `work`).
      expect(openedDirs[0]).toBe(startupProfile);
      expect(await readBrokerAccountBinding(startupProfile)).toBe("acct_startup");
      expect(await readBrokerAccountBinding(newerNamedProfile)).toBeNull();
      const record = await readProfileSignInRecord(startupProfile);
      expect(record?.googleSignIns?.["lower-slot@gmail.com"]).toBe("2026-12-11T15:30:00.000Z");
      expect(record?.googleSignIns?.["higher-slot@gmail.com"]).toBe("2026-12-10T10:00:00.000Z");
      expect(record?.googleSignIns?.["squire-acct@company.com"]).toBeUndefined();

      // 2. Subsequent SDK session & Gmail verification now pick `startupProfile` (newest sign-in)
      //    and choose the re-authenticated lower slot (`lower-slot@gmail.com`, slot 0) as default!
      const principal = { agentId: "after-ceremony", clientId: "c1" };
      const owned = new Set<string>();
      const transport: OperatorRpcTransport = {
        capabilities: async () => BROKER_CAPABILITIES,
        assertRpcV1: async () => undefined,
        hasSession: (id) => owned.has(id),
        defaultSessionId: () => [...owned][0],
        openReplSession: async (url, reqId, sig) => {
          const res = await broker.open(
            principal,
            { serviceUrl: url, repl: true },
            reqId ?? "open",
            sig,
          );
          if (res.sessionId) owned.add(res.sessionId);
          return res;
        },
        closeReplSession: async (sid, reqId) => {
          owned.delete(sid);
          return await broker.closeSession(principal, { sessionId: sid }, reqId ?? "close");
        },
        rpc: async (req, reqId, sig) =>
          await broker.rpc(principal, { rpcVersion: 1, ...req }, reqId ?? "rpc", sig),
        abortRpc: async (reqId) => {
          broker.abort(principal, reqId);
        },
        createRpcClient: async () => ({
          call: async (_m, p, id) => await broker.rpc(principal, p, id ?? "r"),
          abort: async (id) => {
            broker.abort(principal, id);
          },
        }),
      };

      const session = await openSession({ url: "https://trustysquire.ai/app", transport });
      expect(openedDirs[1]).toBe(startupProfile);
      const idReply = await session.identities();
      expect(idReply.result?.defaultGoogleEmail).toBe("lower-slot@gmail.com");
      expect(idReply.result?.google).toEqual([
        { email: "lower-slot@gmail.com", authUserIndex: 0, isDefault: true },
        { email: "higher-slot@gmail.com", authUserIndex: 1, isDefault: false },
      ]);
      const page = await session.currentPage();
      await session.vaultVerifyEmail({
        contextId: page.result!.contextId as never,
        pageId: page.result!.pageId as never,
        docGen: page.result!.docGen as never,
        topOrigin: "https://trustysquire.ai",
      });
      expect(seenGmailOptions[0]?.accounts?.[0]).toEqual({
        email: "lower-slot@gmail.com",
        authUserIndex: 0,
        isDefault: true,
      });
      await session.close();
    } finally {
      await broker.shutdown();
    }
  });

  it("records authenticated Google OAuth email directly when InstallStatus carries google_email (ignoring Trusty Squire account email)", async () => {
    const profileDir = makeTempDir("ts-ceremony-claim-email-");
    await recordProfileSignIn(profileDir, {
      signedInAt: "2026-12-10T10:00:00.000Z",
      signedInGoogleEmail: "higher-slot@gmail.com",
    });
    const tab: CeremonyTab = {
      navigate: async () => undefined,
      observe: async () => [{ ref: "r1", role: "button", label: "Finish" }],
      click: async () => undefined,
      fetchText: async () => ({
        status: 200,
        finalUrl: "https://api.invalid/v1/auth/whoami",
        bodyText: JSON.stringify({
          signed_in: true,
          email: "squire-acct@company.com",
          account_id: "acct_1",
        }),
      }),
      readIdentities: async () => ({
        google: [
          { email: "lower-slot@gmail.com", authUserIndex: 0 },
          { email: "higher-slot@gmail.com", authUserIndex: 1 },
        ],
        github: [],
        activeGitHubUsername: null,
      }),
      close: async () => undefined,
    };
    const nowMs = Date.parse("2026-12-11T16:00:00.000Z");
    const host = new BrokerCeremonyHost({
      profileDir,
      openTab: async () => tab,
      logoutProviders: async () => undefined,
      expose: async () => ({ kind: "already_visible", reason: "test" }),
      pollStatus: async () => ({
        status: "claimed",
        agent_session_token: "tok_claim_email",
        account_id: "acct_1",
        google_email: "lower-slot@gmail.com",
        finished: true,
      }),
      finalize: async (_plan, claim) => ({
        api_base_url: "https://api.invalid",
        saved_at: new Date(nowMs).toISOString(),
        agent_session_token: claim.token,
        account_id: claim.account_id,
      }),
      writeAgentConfigs: async () => undefined,
      detectProviders: async () => ["google"],
      log: () => undefined,
      now: () => nowMs,
      sleep: async () => undefined,
      pollIntervalMs: 1,
    });
    await host.start({
      action: "start",
      confirmUrl: "https://trustysquire.ai/install?token=abc",
      setupCode: "abc",
      apiBase: "https://api.invalid",
      ttlMs: 60_000,
      callerHasDisplay: true,
      finalize: {
        baseSession: {
          api_base_url: "https://api.invalid",
          saved_at: new Date(nowMs).toISOString(),
        },
        applyServerPrefs: false,
        agentConfigs: [],
      },
    });
    await vi.waitFor(() => expect(host.current()).toEqual({ state: "none" }));
    // current() clears as soon as shutdown starts. Wait for the identity write too.
    await host.shutdown();
    const record = await readProfileSignInRecord(profileDir);
    expect(record?.googleSignIns?.["lower-slot@gmail.com"]).toBe("2026-12-11T16:00:00.000Z");
    expect(record?.googleSignIns?.["higher-slot@gmail.com"]).toBe("2026-12-10T10:00:00.000Z");
    expect(record?.googleSignIns?.["squire-acct@company.com"]).toBeUndefined();
  });

  it("gives Google and GitHub independent probe budgets so a slow Google outage does not suppress GitHub discovery", async () => {
    let tabCounter = 0;
    const closedTabs: string[] = [];
    const requestedUrls: string[] = [];
    const fakeDriver = {
      newPage: async () => {
        tabCounter += 1;
        return {
          handle: { contextId: "ctx_default", pageId: `tab_${tabCounter}` },
        };
      },
      closePage: async (handle: { pageId: string }) => {
        closedTabs.push(handle.pageId);
      },
      client: {
        send: async (method: string) => {
          if (method === "Storage.getCookies") {
            return {
              cookies: [{ name: "dotcom_user", value: "octocat", domain: ".github.com" }],
            };
          }
          return {};
        },
      },
      fetchText: async (_handle: unknown, url: string, timeoutMs: number) => {
        requestedUrls.push(url);
        if (url.startsWith("https://google.slow.test")) {
          // Simulate consecutive slow/hanging Google errors that eat Google's full budget.
          await new Promise((resolve) => setTimeout(resolve, Math.min(timeoutMs, 150)));
          return { status: 503, finalUrl: url, bodyText: "Service Unavailable" };
        }
        if (url === "https://github.healthy.test/account_switcher") {
          return {
            status: 200,
            finalUrl: url,
            bodyText: `
              <div class="account_switcher">
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="octocat" />
                  <button type="submit">octocat</button>
                </form>
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="hubot" />
                  <button type="submit">hubot</button>
                </form>
              </div>
            `,
          };
        }
        return null;
      },
    };

    const result = await SquirewrightDriver.prototype.readProviderIdentities.call(
      fakeDriver as unknown as SquirewrightDriver,
      undefined,
      {
        gmailOrigin: "https://google.slow.test",
        myAccountOrigin: "https://google.slow.test",
        githubOrigin: "https://github.healthy.test",
        googleBudgetMs: 250,
        githubBudgetMs: 1_500,
        perRequestTimeoutMs: 120,
      },
    );

    expect(result.google).toEqual([]);
    expect(result.github).toEqual(["octocat", "hubot"]);
    expect(result.activeGitHubUsername).toBe("octocat");
    expect(requestedUrls.some((u) => u.startsWith("https://github.healthy.test"))).toBe(true);
    expect(closedTabs).toHaveLength(2);
  });

  it("preserves Google's 10s default discovery window after two slow slot failures while returning both providers", async () => {
    let tabCounter = 0;
    const closedTabs: string[] = [];
    const fakeDriver = {
      newPage: async () => {
        tabCounter += 1;
        return {
          handle: { contextId: "ctx_default", pageId: `tab_${tabCounter}` },
        };
      },
      closePage: async (handle: { pageId: string }) => {
        closedTabs.push(handle.pageId);
      },
      client: {
        send: async (method: string) => {
          if (method === "Storage.getCookies") {
            return {
              cookies: [{ name: "dotcom_user", value: "octocat", domain: ".github.com" }],
            };
          }
          return {};
        },
      },
      fetchText: async (_handle: unknown, url: string) => {
        // Two slow failing Google slots (4 requests * 1650ms = 6600ms > 6000ms)
        // followed by a healthy slot 2, plus a healthy GitHub fixture.
        if (
          url.includes("/mail/u/0/") ||
          url.includes("/u/0/personal-info") ||
          url.includes("/mail/u/1/") ||
          url.includes("/u/1/personal-info")
        ) {
          await new Promise((resolve) => setTimeout(resolve, 1_650));
          return { status: 503, finalUrl: url, bodyText: "Service Unavailable" };
        }
        if (url === "https://google.mixed.test/mail/u/2/feed/atom") {
          return {
            status: 200,
            finalUrl: url,
            bodyText: "<feed><title>Gmail - Inbox for reachable-slot2@gmail.com</title></feed>",
          };
        }
        if (url === "https://google.mixed.test/mail/u/3/feed/atom") {
          return {
            status: 200,
            finalUrl: "https://google.mixed.test/mail/u/0/feed/atom",
            bodyText: "<feed><title>Gmail - Inbox for bounced@gmail.com</title></feed>",
          };
        }
        if (url === "https://github.healthy.test/account_switcher") {
          return {
            status: 200,
            finalUrl: url,
            bodyText: `
              <div class="account_switcher">
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="octocat" />
                  <button type="submit">octocat</button>
                </form>
                <form action="/sessions/account_switcher">
                  <input type="hidden" name="login" value="hubot" />
                  <button type="submit">hubot</button>
                </form>
              </div>
            `,
          };
        }
        return null;
      },
    };

    // Omit googleBudgetMs/githubBudgetMs so this exercises the real default budgets.
    const result = await SquirewrightDriver.prototype.readProviderIdentities.call(
      fakeDriver as unknown as SquirewrightDriver,
      undefined,
      {
        gmailOrigin: "https://google.mixed.test",
        myAccountOrigin: "https://google.mixed.test",
        githubOrigin: "https://github.healthy.test",
      },
    );

    expect(result.google).toEqual([{ email: "reachable-slot2@gmail.com", authUserIndex: 2 }]);
    expect(result.github).toEqual(["octocat", "hubot"]);
    expect(result.activeGitHubUsername).toBe("octocat");
    expect(closedTabs).toHaveLength(2);
  }, 15_000);

  it("exposes browser.identities over rpcV1, @trusty-squire/mcp/client, and REPL with startup env support, lower-slot recency in Gmail, and strict ephemeral isolation", async () => {
    const root = makeTempDir("ts-broker-identities-");
    const defaultDir = join(root, "chrome-profile");
    const profilesRoot = join(root, "profiles");
    const personalDir = join(profilesRoot, "personal");
    const workDir = join(profilesRoot, "work");
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    // Simulate normal broker startup env (`TRUSTY_SQUIRE_PROFILE_DIR` set by broker-service / on-demand).
    vi.stubEnv("TRUSTY_SQUIRE_PROFILE_DIR", defaultDir);
    vi.stubEnv("TRUSTY_SQUIRE_PROFILES_DIR", profilesRoot);

    await recordProfileSignIn(personalDir, {
      signedInAt: "2026-12-11T09:00:00.000Z",
      defaultGoogleEmail: "pinned-personal@gmail.com",
    });
    await recordProfileSignIn(workDir, {
      signedInAt: "2026-12-11T10:00:00.000Z",
      signedInGoogleEmail: "higher-slot@company.com",
      signedInGitHubUsername: "older-gh",
    });
    // Newer sign-in on lower slot `/u/0/` (`lower-slot@gmail.com`) and newer GitHub account (`newer-gh`).
    await recordProfileSignIn(workDir, {
      signedInAt: "2026-12-11T12:00:00.000Z",
      signedInGoogleEmail: "lower-slot@gmail.com",
      signedInGitHubUsername: "newer-gh",
    });

    const openedProfileDirs: Array<string | undefined> = [];
    const seenGmailOptions: GmailVerificationOptions[] = [];
    const createStubDriver = (profileDir?: string): SquirewrightDriver => {
      const ctxId = asOpaqueContextId(`ctx_${openedProfileDirs.length}`);
      const pageId = asOpaquePageId(`page_${openedProfileDirs.length}`);
      const pageInfo: OpaquePageInfo = {
        handle: { contextId: ctxId, pageId, docGen: asDocumentGeneration(1) },
        url: "https://example.test/login",
        origin: "https://example.test",
      };
      return {
        transportKind: "pipe",
        listPages: async () => [pageInfo],
        currentPage: async () => pageInfo,
        newPage: async () => pageInfo,
        closePage: async () => undefined,
        navigate: async () => undefined,
        click: async () => undefined,
        type: async () => undefined,
        select: async () => "",
        press: async () => undefined,
        scroll: async () => undefined,
        screenshot: async () => "",
        observe: async () => ({
          root: { id: "m:1", tag: "body", visible: true, children: [] },
          elements: [],
          url: pageInfo.url,
          origin: pageInfo.origin,
          title: "Login",
          mode: "ax",
          truncated: false,
        }),
        listFrames: async () => [],
        resolveFrameInfo: async () => null,
        evaluate: async () => null,
        evaluateInFrame: async () => null,
        attemptLocalCaptcha: async () => ({ status: "none" }),
        bindCeremonyGate: () => () => undefined,
        getPageOwnershipInfo: () => ({ targetId: "target_1", openerTargetId: null }),
        drainLineageEvents: () => ({ openedPages: [], closedPages: [] }),
        close: async () => undefined,
        readProviderIdentities: async () =>
          profileDir === workDir
            ? {
                google: [
                  { email: "lower-slot@gmail.com", authUserIndex: 0 },
                  { email: "higher-slot@company.com", authUserIndex: 1 },
                ],
                github: ["older-gh", "newer-gh"],
                activeGitHubUsername: "older-gh",
              }
            : {
                google: [{ email: "pinned-personal@gmail.com", authUserIndex: 0 }],
                github: ["personal-handle"],
                activeGitHubUsername: "personal-handle",
              },
        readGmailVerification: async (
          _kind: "code" | "link",
          _origin: string,
          options: GmailVerificationOptions,
        ) => {
          seenGmailOptions.push(options);
          return { status: "available", value: "https://example.test/verify?token=ok" };
        },
      } as unknown as SquirewrightDriver;
    };

    // Note: omit `defaultProfileDir` and `profilesRootDir` so OperatorBroker reads
    // `TRUSTY_SQUIRE_PROFILE_DIR` + `TRUSTY_SQUIRE_PROFILES_DIR` just like normal broker startup!
    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.test",
      squirewrightDriverFactory: async (ctx) => {
        openedProfileDirs.push(ctx.profileDir);
        return createStubDriver(ctx.profileDir);
      },
    });

    const principal = { agentId: "test-agent", clientId: "client-1" };
    const ownedSessions = new Set<string>();
    const transport: OperatorRpcTransport = {
      capabilities: async () => BROKER_CAPABILITIES,
      assertRpcV1: async () => undefined,
      hasSession: (id) => ownedSessions.has(id),
      defaultSessionId: () => [...ownedSessions][0],
      openReplSession: async (url, requestId, signal, _notifyUser, options) => {
        const res = await broker.open(
          principal,
          {
            serviceUrl: url,
            repl: true,
            ...(options?.profile !== undefined ? { profile: options.profile } : {}),
            ...(options?.ephemeral !== undefined ? { ephemeral: options.ephemeral } : {}),
            ...(options?.background !== undefined ? { background: options.background } : {}),
            ...(options?.captureDestination !== undefined
              ? { captureDestination: options.captureDestination }
              : {}),
            ...(options?.restrictedObserve !== undefined
              ? { restrictedObserve: options.restrictedObserve }
              : {}),
          },
          requestId ?? "open-req",
          signal,
        );
        if (res.sessionId !== undefined) ownedSessions.add(res.sessionId);
        return res;
      },
      closeReplSession: async (sessionId, requestId) => {
        ownedSessions.delete(sessionId);
        return await broker.closeSession(principal, { sessionId }, requestId ?? "close-req");
      },
      rpc: async (req, requestId, signal): Promise<BrokerRpcResponse> =>
        await broker.rpc(principal, { rpcVersion: 1, ...req }, requestId ?? "rpc-req", signal),
      abortRpc: async (requestId) => {
        broker.abort(principal, requestId);
      },
      createRpcClient: async () => ({
        call: async (method: string, params: Record<string, unknown>, id?: string) => {
          if (method === "rpc") {
            return await broker.rpc(principal, params, id ?? "repl-call");
          }
          throw new Error(`Unexpected wire call: ${method}`);
        },
        abort: async (requestId: string) => {
          broker.abort(principal, requestId);
        },
      }),
    };

    try {
      // 1. Even with TRUSTY_SQUIRE_PROFILE_DIR set (normal broker startup), omitted `profile`
      //    routes to latest signed-in profile (`work`), and lower-slot recency wins for BOTH
      //    browser.identities() AND Gmail verification!
      const session = await openSession({
        url: "https://example.test/login",
        transport,
      });
      expect(openedProfileDirs[0]).toBe(workDir);
      const idReply = await session.identities();
      expect(idReply.ok).toBe(true);
      expect(idReply.result).toEqual({
        profile: "work",
        ephemeral: false,
        google: [
          { email: "lower-slot@gmail.com", authUserIndex: 0, isDefault: true },
          { email: "higher-slot@company.com", authUserIndex: 1, isDefault: false },
        ],
        defaultGoogleEmail: "lower-slot@gmail.com",
        github: [
          { username: "older-gh", isDefault: false },
          { username: "newer-gh", isDefault: true },
        ],
        defaultGitHubUsername: "newer-gh",
        profiles: [
          { name: "work", signedInAt: "2026-12-11T12:00:00.000Z", isDefault: true },
          {
            name: "personal",
            signedInAt: "2026-12-11T09:00:00.000Z",
            isDefault: false,
            defaultGoogleEmail: "pinned-personal@gmail.com",
          },
          { name: null, signedInAt: null, isDefault: false },
        ],
      } satisfies ProfileProviderIdentities);
      expect(JSON.stringify(idReply.result)).not.toContain(root);

      // Gmail verification uses the exact same per-identity recency default (slot 0 wins over slot 1).
      const page = await session.currentPage();
      const verifyReply = await session.vaultVerifyEmail({
        contextId: page.result!.contextId as never,
        pageId: page.result!.pageId as never,
        docGen: page.result!.docGen as never,
        topOrigin: "https://example.test",
      });
      expect(verifyReply.ok).toBe(true);
      expect(seenGmailOptions[0]?.accounts).toEqual([
        { email: "lower-slot@gmail.com", authUserIndex: 0, isDefault: true },
        { email: "higher-slot@company.com", authUserIndex: 1, isDefault: false },
      ]);
      await session.close();

      // 2. Explicit `profile: "personal"` overrides the latest-signed-in default.
      const explicit = await openSession({
        url: "https://example.test/login",
        profile: "personal",
        transport,
      });
      expect(openedProfileDirs[1]).toBe(personalDir);
      const explicitIds = await explicit.identities();
      expect(explicitIds.result?.profile).toBe("personal");
      expect(explicitIds.result?.defaultGoogleEmail).toBe("pinned-personal@gmail.com");
      expect(explicitIds.result?.defaultGitHubUsername).toBe("personal-handle");
      await explicit.close();

      // 3. Ephemeral session returns strictly isolated response with zero durable profile metadata.
      const ephemeral = await openSession({
        url: "https://example.test/login",
        ephemeral: true,
        transport,
      });
      const ephIds = await ephemeral.identities();
      expect(ephIds.ok).toBe(true);
      expect(ephIds.result).toEqual({
        profile: null,
        ephemeral: true,
        google: [],
        defaultGoogleEmail: null,
        github: [],
        defaultGitHubUsername: null,
      });
      expect("profiles" in (ephIds.result as unknown as Record<string, unknown>)).toBe(false);
      expect(JSON.stringify(ephIds.result)).not.toContain("pinned-personal@gmail.com");
      await ephemeral.close();

      // 4. Explicit TRUSTY_SQUIRE_PIN_PROFILE=1 pins the startup default profile.
      vi.stubEnv("TRUSTY_SQUIRE_PIN_PROFILE", "1");
      const pinned = await openSession({
        url: "https://example.test/login",
        transport,
      });
      expect(openedProfileDirs[3]).toBe(defaultDir);
      await pinned.close();
      vi.stubEnv("TRUSTY_SQUIRE_PIN_PROFILE", "");

      // 5. Sandboxed REPL worker can call `await browser.identities()`.
      const runtime = new ReplToolRuntime(transport);
      try {
        const turn = await runtime.execute({
          url: "https://example.test/login",
          code: "return await browser.identities();",
          close: true,
        });
        expect(turn.ok).toBe(true);
        expect((turn.value as ProfileProviderIdentities).defaultGoogleEmail).toBe(
          "lower-slot@gmail.com",
        );
        expect((turn.value as ProfileProviderIdentities).defaultGitHubUsername).toBe("newer-gh");
        expect((turn.value as ProfileProviderIdentities).profile).toBe("work");
        expect(
          turn.receipts.some((r) => r.method === "browser.identities" && r.status === "ok"),
        ).toBe(true);
      } finally {
        await runtime.closeAll();
      }
    } finally {
      await broker.shutdown();
    }
  });
});
