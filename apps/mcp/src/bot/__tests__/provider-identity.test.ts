import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openSession,
  type OperatorRpcTransport,
  type ProfileProviderIdentities,
} from "../../client.js";
import { ReplToolRuntime } from "../../tools/repl.js";
import { brokerAccountBindingPath } from "../broker/account-binding.js";
import { OperatorBroker } from "../broker/operator.js";
import { BROKER_CAPABILITIES, type BrokerRpcResponse } from "../broker/protocol.js";
import {
  asDocumentGeneration,
  asOpaqueContextId,
  asOpaquePageId,
  type OpaquePageInfo,
  type SquirewrightDriver,
} from "../driver/index.js";
import {
  buildProfileProviderIdentities,
  discoverGoogleAccounts,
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

    // Explicit pin overrides latest-signed-in tie-breaker.
    const pinned = buildProfileProviderIdentities({
      profile: "work",
      ephemeral: false,
      googleAccounts: accounts,
      githubUsernames: ["lunchboxfortwo"],
      preferredGoogleEmail: "first@gmail.com",
    });
    expect(pinned.defaultGoogleEmail).toBe("first@gmail.com");
    expect(pinned.google[0]?.isDefault).toBe(true);
    expect(pinned.google[1]?.isDefault).toBe(false);
  });

  it("extracts active GitHub username from non-secret dotcom_user cookie only", () => {
    const now = 2_000_000_000;
    expect(
      extractGitHubUsernameFromCookies(
        [
          { name: "user_session", value: "secret_token", domain: ".github.com", expires: now + 60 },
          { name: "dotcom_user", value: "expired-user", domain: ".github.com", expires: now - 10 },
          { name: "dotcom_user", value: "evil-user", domain: "notgithub.com", expires: now + 60 },
          {
            name: "dotcom_user",
            value: "lunchboxfortwo",
            domain: ".github.com",
            expires: now + 60,
          },
        ],
        now,
      ),
    ).toBe("lunchboxfortwo");
    expect(
      extractGitHubUsernameFromCookies([
        { name: "dotcom_user", value: "bad user/value", domain: ".github.com" },
      ]),
    ).toBeNull();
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
    // Verify record persistence preserves defaults across subsequent updates.
    await recordProfileSignIn(workDir, { signedInAt: "2026-12-11T13:00:00.000Z" });
    expect((await readProfileSignInRecord(workDir))?.defaultGoogleEmail).toBe("work@company.com");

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

  it("exposes browser.identities over rpcV1, @trusty-squire/mcp/client, and sandboxed REPL with latest-signed-in profile selection and ephemeral isolation", async () => {
    const root = makeTempDir("ts-broker-identities-");
    const defaultDir = join(root, "chrome-profile");
    const profilesRoot = join(root, "profiles");
    const personalDir = join(profilesRoot, "personal");
    const workDir = join(profilesRoot, "work");
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    await recordProfileSignIn(personalDir, { signedInAt: "2026-12-11T09:00:00.000Z" });
    await recordProfileSignIn(workDir, { signedInAt: "2026-12-11T11:00:00.000Z" });

    const openedProfileDirs: Array<string | undefined> = [];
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
                  { email: "old@gmail.com", authUserIndex: 0 },
                  { email: "work@company.com", authUserIndex: 1 },
                ],
                github: ["work-handle"],
              }
            : {
                google: [{ email: "personal@gmail.com", authUserIndex: 0 }],
                github: ["personal-handle"],
              },
        readGmailVerification: async () => ({ status: "unavailable" }),
      } as unknown as SquirewrightDriver;
    };

    const broker = new OperatorBroker({
      registryBaseUrl: "https://registry.test",
      defaultProfileDir: defaultDir,
      profilesRootDir: profilesRoot,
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
      // 1. Omitted `profile` routes to latest signed-in profile (`work`) and picks latest Google slot (`/u/1/`).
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
          { email: "old@gmail.com", authUserIndex: 0, isDefault: false },
          { email: "work@company.com", authUserIndex: 1, isDefault: true },
        ],
        defaultGoogleEmail: "work@company.com",
        github: [{ username: "work-handle", isDefault: true }],
        defaultGitHubUsername: "work-handle",
        profiles: [
          { name: "work", signedInAt: "2026-12-11T11:00:00.000Z", isDefault: true },
          { name: "personal", signedInAt: "2026-12-11T09:00:00.000Z", isDefault: false },
          { name: null, signedInAt: null, isDefault: false },
        ],
      } satisfies ProfileProviderIdentities);
      // Verify no filesystem paths leak in profile summaries.
      expect(JSON.stringify(idReply.result)).not.toContain(root);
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
      expect(explicitIds.result?.defaultGoogleEmail).toBe("personal@gmail.com");
      expect(explicitIds.result?.defaultGitHubUsername).toBe("personal-handle");
      await explicit.close();

      // 3. Ephemeral session never leaks persistent profile identities.
      const ephemeral = await openSession({
        url: "https://example.test/login",
        ephemeral: true,
        transport,
      });
      const ephIds = await ephemeral.identities();
      expect(ephIds.ok).toBe(true);
      expect(ephIds.result?.ephemeral).toBe(true);
      expect(ephIds.result?.google).toEqual([]);
      expect(ephIds.result?.defaultGoogleEmail).toBeNull();
      expect(ephIds.result?.github).toEqual([]);
      expect(ephIds.result?.defaultGitHubUsername).toBeNull();
      await ephemeral.close();

      // 4. Sandboxed REPL worker can call `await browser.identities()`.
      const runtime = new ReplToolRuntime(transport);
      try {
        const turn = await runtime.execute({
          url: "https://example.test/login",
          code: "return await browser.identities();",
          close: true,
        });
        expect(turn.ok).toBe(true);
        expect((turn.value as ProfileProviderIdentities).defaultGoogleEmail).toBe(
          "work@company.com",
        );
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
