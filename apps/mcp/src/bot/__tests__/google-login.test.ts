// Covers deterministic Google-login helpers and lifecycle boundaries.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { type ChildProcess } from "node:child_process";
import {
  childProcessIsRunning,
  closeLocalBrowserLaunch,
  launchCancellablePersistentContext,
  resolvePersistentFallbackIdentity,
  resolveAttachedProfileChildIdentity,
  terminateTrackedProfileChild,
  withChromeStartupLock,
} from "../browser-process-runtime.js";
import {
  acquireProfileOperationGuard,
  launchWithProfileGate,
  ProfileBusyError,
} from "../profile.js";
import {
  classifyGoogleAuthState,
  extractGoogleHumanChallenge,
  extractGoogleAccountEmail,
  extractGoogleNumberMatch,
  extractOAuthScopes,
  hasDisplay,
  scopesAreBasic,
  scrapeGoogleScopePhrases,
} from "../google-login.js";

describe("canonical profile operation guard", () => {
  it("treats symlink aliases for an absent profile as one guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-google-profile-alias-"));
    const profiles = join(dir, "profiles");
    const alias = join(dir, "profiles-alias");
    mkdirSync(profiles);
    symlinkSync(profiles, alias, "dir");
    const lease = acquireProfileOperationGuard(join(profiles, "not-created"));
    try {
      expect(() => acquireProfileOperationGuard(join(alias, "not-created"))).toThrow(
        ProfileBusyError,
      );
    } finally {
      lease.release();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("interactive login display detection", () => {
  it("accepts native desktop windowing and Linux desktop displays", () => {
    expect(hasDisplay("darwin", {})).toBe(true);
    expect(hasDisplay("win32", {})).toBe(true);
    expect(hasDisplay("linux", { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" })).toBe(true);
    expect(hasDisplay("linux", { DISPLAY: ":1", XDG_SESSION_TYPE: "wayland" })).toBe(true);
  });

  it("rejects inherited displays in SSH and TTY sessions", () => {
    expect(
      hasDisplay("linux", {
        DISPLAY: ":99",
        SSH_CONNECTION: "203.0.113.1 12345 203.0.113.2 22",
      }),
    ).toBe(false);
    expect(hasDisplay("linux", { DISPLAY: ":99", SSH_TTY: "/dev/pts/2" })).toBe(false);
    expect(hasDisplay("linux", { DISPLAY: ":99", XDG_SESSION_TYPE: "tty" })).toBe(false);
  });

  it("rejects Linux sessions without a display", () => {
    expect(hasDisplay("linux", {})).toBe(false);
    expect(hasDisplay("linux", { DISPLAY: "  " })).toBe(false);
  });
});

function fakeProcess(name: string): ChildProcess {
  return Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: { destroy: vi.fn() },
    stderr: { destroy: vi.fn() },
    unref: vi.fn(),
    spawnargs: [name],
    kill: vi.fn(),
  }) as unknown as ChildProcess;
}

describe("login browser lifecycle guards", () => {
  it("keeps cleaning a wedged persistent launch through its spawn window", async () => {
    vi.useFakeTimers();
    let cancel: (() => void) | undefined;
    let finishLaunch: ((value: string) => void) | undefined;
    const cancellation = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    const launch = new Promise<string>((resolve) => {
      finishLaunch = resolve;
    });

    const cleanupCancelled = vi.fn(async () => "closed" as const);
    let profileHolderPresent = false;
    const cleanupRejected = vi.fn(async () => {
      if (!profileHolderPresent) return "closed" as const;
      profileHolderPresent = false;
      return "closed" as const;
    });
    const launchImpl = vi.fn((options: { headless: boolean; timeout: number }): Promise<string> => {
      expect(options).toEqual({ headless: true, timeout: 25 });
      return launch;
    });
    const result = launchCancellablePersistentContext({
      launch: launchImpl,
      options: { headless: true },
      cancellation,
      cleanupCancelled,
      cleanupRejected,
      launchTimeoutMs: 25,
      cancellationSettleMs: 25,
      cancellationPollMs: 5,
    });
    await Promise.resolve();
    cancel?.();
    await vi.advanceTimersByTimeAsync(10);
    profileHolderPresent = true;
    await vi.advanceTimersByTimeAsync(40);
    await expect(result).resolves.toEqual({ status: "cancelled", closeState: "unknown" });
    expect(cleanupRejected.mock.calls.length).toBeGreaterThan(1);
    expect(profileHolderPresent).toBe(false);

    finishLaunch?.("late browser");
    await Promise.resolve();
    await Promise.resolve();
    expect(cleanupCancelled).toHaveBeenCalledWith("late browser");
  });

  it("bounds persistent fallback identity proof when a live holder stays unreadable", async () => {
    vi.useFakeTimers();
    const profileDir = "/unused/profile";
    const readIdentity = vi.fn(() => null);
    const resolving = resolvePersistentFallbackIdentity({
      profileDir,
      platform: "linux",
      timeoutMs: 100,
      pollMs: 25,
      currentHolderPid: () => 424_244,
      readIdentity,
    });

    await vi.advanceTimersByTimeAsync(100);
    await expect(resolving).resolves.toEqual({ state: "unknown" });
    expect(readIdentity).toHaveBeenCalled();
  });

  it("treats signal-terminated Chrome as closed", () => {
    const child = fakeProcess("chrome");
    expect(childProcessIsRunning(child)).toBe(true);
    Object.assign(child, { signalCode: "SIGKILL" });
    expect(childProcessIsRunning(child)).toBe(false);
  });

  it("fails immediately when another login owns the startup lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "ts-startup-lock-"));
    const lockDir = join(root, "lock");
    mkdirSync(lockDir);
    try {
      await expect(
        withChromeStartupLock(async () => undefined, { deadlineMs: 0, lockDir }),
      ).rejects.toThrow(
        "another Trusty Squire session is already using the browser — close it first",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps a persistent-profile launch race to the contention error", async () => {
    await expect(
      launchWithProfileGate(
        "/tmp/unused-profile",
        async () => {
          throw new Error("Failed to create a ProcessSingleton for SingletonLock");
        },
        { failFast: true },
      ),
    ).rejects.toThrow(
      "another Trusty Squire session is already using the browser — close it first",
    );
  });
});

describe("bot Chrome launch consistency", () => {
  it("uses exact-marker cleanup without the original login leader identity", async () => {
    const events: string[] = [];

    await expect(
      closeLocalBrowserLaunch("v1:1:surviving-login-renderer", "/isolated-profile", {
        markTerminal: () => {
          events.push("terminal");
        },
        terminate: async () => {
          events.push("terminate-marker");
          return true;
        },
        untrack: () => {
          events.push("untrack-marker");
        },
      }),
    ).resolves.toBeUndefined();
    expect(events).toEqual(["terminal", "terminate-marker", "untrack-marker"]);
  });
});

describe("login Chrome child custody", () => {
  it("allows a non-Linux attachment to continue with unknown identity", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ts-nonlinux-chrome-"));
    const child = fakeProcess("chrome");
    Object.assign(child, { pid: 424_241 });
    const readIdentity = vi.fn(() => null);
    const terminate = vi.fn(() => true);
    try {
      await expect(
        resolveAttachedProfileChildIdentity(child, profileDir, null, {
          platform: "darwin",
          readIdentity,
        }),
      ).resolves.toBeNull();
      await expect(
        terminateTrackedProfileChild(child, profileDir, {
          platform: "darwin",
          readIdentity,
          terminate,
        }),
      ).resolves.toBeNull();
      expect(readIdentity).not.toHaveBeenCalled();
      expect(terminate).not.toHaveBeenCalled();
      expect(childProcessIsRunning(child)).toBe(true);
    } finally {
      Object.assign(child, { exitCode: 0 });
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("retains the child until exact profile identity becomes observable", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ts-cancelled-chrome-"));
    const child = fakeProcess("chrome");
    Object.assign(child, { pid: 424_242 });
    const identity = {
      host: hostname(),
      pid: 424_242,
      start_time: "birth",
      user_data_dir: profileDir,
    };
    let probes = 0;
    const terminate = vi.fn(() => {
      Object.assign(child, { exitCode: 0 });
      return true;
    });
    try {
      await terminateTrackedProfileChild(child, profileDir, {
        readIdentity: () => (++probes === 1 ? null : identity),
        terminate,
      });

      expect(probes).toBe(2);
      expect(terminate).toHaveBeenCalledWith(identity, profileDir);
      expect(childProcessIsRunning(child)).toBe(false);
    } finally {
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("waits for exact Linux login-child identity before attachment", async () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ts-login-chrome-identity-"));
    const child = fakeProcess("chrome");
    Object.assign(child, { pid: 424_243 });
    const identity = {
      host: hostname(),
      pid: 424_243,
      start_time: "birth",
      user_data_dir: profileDir,
    };
    let probes = 0;
    try {
      await expect(
        resolveAttachedProfileChildIdentity(child, profileDir, null, {
          platform: "linux",
          readIdentity: () => (++probes === 1 ? null : identity),
        }),
      ).resolves.toEqual(identity);
      expect(probes).toBe(2);
      expect(childProcessIsRunning(child)).toBe(true);
    } finally {
      Object.assign(child, { exitCode: 0 });
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("bounds Linux login-child identity proof without signaling an unknown process", async () => {
    vi.useFakeTimers();
    const profileDir = mkdtempSync(join(tmpdir(), "ts-login-chrome-unknown-"));
    const child = fakeProcess("chrome");
    Object.assign(child, { pid: 424_245 });
    const readIdentity = vi.fn(() => null);
    const terminate = vi.fn(() => true);
    try {
      const resolving = resolveAttachedProfileChildIdentity(child, profileDir, null, {
        platform: "linux",
        readIdentity,
        identityTimeoutMs: 100,
        identityPollMs: 25,
      });
      await vi.advanceTimersByTimeAsync(100);
      await expect(resolving).resolves.toBeNull();

      const terminating = terminateTrackedProfileChild(child, profileDir, {
        platform: "linux",
        readIdentity,
        terminate,
        identityTimeoutMs: 100,
        identityPollMs: 25,
      });
      await vi.advanceTimersByTimeAsync(100);
      await expect(terminating).resolves.toBeNull();
      expect(terminate).not.toHaveBeenCalled();
      expect(childProcessIsRunning(child)).toBe(true);
    } finally {
      Object.assign(child, { exitCode: 0 });
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});

describe("extractGoogleAccountEmail (PR3 capture-at-login)", () => {
  it("prefers the OneGoogle account-chip aria-label", () => {
    const text = "Google Account: Ada Lovelace (ada.lovelace@example.com)\nInbox\nads@notme.com";
    expect(extractGoogleAccountEmail(text)).toBe("ada.lovelace@example.com");
  });

  it("rejects email text outside the active account chip", () => {
    expect(extractGoogleAccountEmail("Signed in as user@gmail.com — Manage")).toBeNull();
  });

  it("returns null when there is no email in the text", () => {
    expect(extractGoogleAccountEmail("My Account · Security · Privacy")).toBeNull();
  });
});

describe("classifyGoogleAuthState (T5)", () => {
  it("distinguishes the signed-in account chooser from a credentials page", () => {
    expect(
      classifyGoogleAuthState(
        "https://accounts.google.com/v3/signin/accountchooser?continue=x",
        "Choose an account to continue",
      ),
    ).toBe("chooser");
  });
  it("detects the OAuth consent screen", () => {
    expect(
      classifyGoogleAuthState(
        "https://accounts.google.com/signin/oauth/consent?client_id=x",
        "Render wants access to your Google Account",
      ),
    ).toBe("consent");
  });

  it("classifies a Google login page as needs_login", () => {
    expect(
      classifyGoogleAuthState(
        "https://accounts.google.com/v3/signin/identifier?continue=x",
        "Sign in — Use your Google Account. Email or phone",
      ),
    ).toBe("needs_login");
  });

  it("classifies the password step as needs_login, not challenge", () => {
    expect(
      classifyGoogleAuthState(
        "https://accounts.google.com/v3/signin/challenge/pwd?x",
        "Welcome — Enter your password",
      ),
    ).toBe("needs_login");
  });

  it("detects a 2FA challenge", () => {
    expect(
      classifyGoogleAuthState(
        "https://accounts.google.com/v3/signin/challenge/totp?x",
        "2-Step Verification — Enter the code",
      ),
    ).toBe("challenge");
  });

  it("returns not_google off a Google host or on a bad URL", () => {
    expect(classifyGoogleAuthState("https://dashboard.render.com/", "Welcome")).toBe("not_google");
    expect(classifyGoogleAuthState("not-a-url", "")).toBe("not_google");
  });

  it("defaults an unrecognized accounts.google.com page to needs_login", () => {
    expect(classifyGoogleAuthState("https://accounts.google.com/odd/page", "")).toBe("needs_login");
  });
});

describe("extractGoogleNumberMatch", () => {
  it("reads the number from the 'tap N on your phone' phrasing", () => {
    expect(extractGoogleNumberMatch("Verify it's you — Tap 28 on your phone to sign in")).toBe(
      "28",
    );
  });

  it("reads the number from the '<N> on your other device' phrasing", () => {
    expect(
      extractGoogleNumberMatch(
        "Match the number — 47 on your other device. Google wants to make sure it's really you",
      ),
    ).toBe("47");
  });

  it("falls back to a 2-digit number on a recognized challenge page", () => {
    expect(
      extractGoogleNumberMatch("Match the number  Google wants to make sure it's really you  89"),
    ).toBe("89");
  });

  it("returns null on unrelated pages", () => {
    expect(extractGoogleNumberMatch("Sign in with your password")).toBeNull();
    expect(extractGoogleNumberMatch("")).toBeNull();
  });
});

describe("extractGoogleHumanChallenge", () => {
  it("returns attempt/document-owned metadata without retaining page text", () => {
    const challenge = extractGoogleHumanChallenge({
      attemptId: "attempt-1",
      challengeRevision: "revision-1",
      documentId: "document-1",
      url: "https://accounts.google.com/v3/signin/challenge/dp",
      bodyText: "Verify it's you — Tap 28 on your phone to sign in",
      observedAt: new Date("2026-09-10T12:00:00.000Z"),
    });

    expect(challenge).toEqual({
      provider: "google",
      kind: "number_match",
      attempt_id: "attempt-1",
      challenge_revision: "revision-1",
      document_id: "document-1",
      number: "28",
      observed_at: "2026-09-10T12:00:00.000Z",
      expires_at: null,
    });
    expect(challenge).not.toHaveProperty("bodyText");
  });

  it("reports an unreadable verification prompt and ignores non-challenges", () => {
    expect(
      extractGoogleHumanChallenge({
        attemptId: "attempt-1",
        challengeRevision: "revision-1",
        documentId: "document-1",
        url: "https://accounts.google.com/v3/signin/challenge/totp",
        bodyText: "2-Step Verification",
        observedAt: new Date("2026-09-10T12:00:00.000Z"),
      }),
    ).toMatchObject({ kind: "verification", number: null });
    expect(
      extractGoogleHumanChallenge({
        attemptId: "attempt-1",
        challengeRevision: "revision-1",
        documentId: "document-1",
        url: "https://accounts.google.com/signin/oauth/consent",
        bodyText: "Continue",
        observedAt: new Date("2026-09-10T12:00:00.000Z"),
      }),
    ).toBeNull();
  });
});

describe("scrapeGoogleScopePhrases", () => {
  it("flags a Drive read scope", () => {
    const phrases = scrapeGoogleScopePhrases(
      "Vercel will get to: See and download all your Google Drive files. Continue",
    );
    expect(phrases.length).toBeGreaterThan(0);
    expect(phrases[0]).toMatch(/see and download/i);
  });

  it("flags a contacts manage scope", () => {
    const phrases = scrapeGoogleScopePhrases("App will be able to: Manage your contacts. Allow");
    expect(phrases.length).toBeGreaterThan(0);
    expect(phrases[0]).toMatch(/manage your contacts/i);
  });

  it("flags a send-mail-as-you scope", () => {
    const phrases = scrapeGoogleScopePhrases("Send email on your behalf to anyone you choose");
    expect(phrases.length).toBeGreaterThan(0);
  });

  it("returns empty on a basic-only consent / chooser / confirmation page", () => {
    expect(
      scrapeGoogleScopePhrases(
        "Continue to Vercel. Vercel wants access to your Google Account. Allow",
      ),
    ).toEqual([]);
    expect(scrapeGoogleScopePhrases("Choose an account to continue to Vercel")).toEqual([]);
    expect(scrapeGoogleScopePhrases("")).toEqual([]);
  });
});

describe("extractOAuthScopes (T7)", () => {
  it("reads space-separated scopes off the consent URL", () => {
    expect(
      extractOAuthScopes(
        "https://accounts.google.com/signin/oauth/consent?scope=openid%20email%20profile",
      ),
    ).toEqual(["openid", "email", "profile"]);
  });

  it("tolerates '+' as the scope separator", () => {
    expect(
      extractOAuthScopes("https://accounts.google.com/o/oauth2/v2/auth?scope=openid+email"),
    ).toEqual(["openid", "email"]);
  });

  it("finds scopes nested inside a `continue` param", () => {
    const inner = encodeURIComponent(
      "https://accounts.google.com/o/oauth2/v2/auth?client_id=x&scope=openid%20email",
    );
    expect(
      extractOAuthScopes(`https://accounts.google.com/signin/oauth/consent?continue=${inner}`),
    ).toEqual(["openid", "email"]);
  });

  it("returns null when no scope param is present anywhere", () => {
    expect(
      extractOAuthScopes("https://accounts.google.com/signin/oauth/consent?client_id=x"),
    ).toBeNull();
    expect(extractOAuthScopes("not-a-url")).toBeNull();
  });
});

describe("scopesAreBasic (T7)", () => {
  it("accepts only the basic-identity allowlist", () => {
    expect(scopesAreBasic(["openid", "email", "profile"])).toBe(true);
    expect(scopesAreBasic(["openid", "https://www.googleapis.com/auth/userinfo.email"])).toBe(true);
  });

  it("rejects any broader scope", () => {
    expect(scopesAreBasic(["openid", "https://www.googleapis.com/auth/gmail.readonly"])).toBe(
      false,
    );
    expect(scopesAreBasic(["https://www.googleapis.com/auth/drive"])).toBe(false);
  });

  it("rejects an empty scope list — absence is not confirmation", () => {
    expect(scopesAreBasic([])).toBe(false);
  });
});
