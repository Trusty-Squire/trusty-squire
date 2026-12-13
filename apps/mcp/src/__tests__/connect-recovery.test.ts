// Onboarding recovery fixes:
//  #1 — `connect` must not short-circuit on a present-but-EXPIRED agent
//       token (agent sessions have a 24h absolute cap). agentTokenStillValid
//       probes the server; only an auth rejection counts as invalid.

import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { agentTokenStillValid } from "../install/cli.js";
import { decideProvisioned } from "../install/connect-report.js";
import { clearBrowserProfile } from "../bot/login-state.js";
import { profilePathIdentity, withProfileOperationGuard } from "../bot/profile.js";
import type { SessionData } from "../session.js";

function fakeFetch(status: number): typeof fetch {
  return (async () => new Response(null, { status })) as unknown as typeof fetch;
}

const fullSession: SessionData = {
  api_base_url: "https://api.test",
  saved_at: "2026-05-30T00:00:00.000Z",
  machine_token: "mt",
  agent_session_token: "st",
  account_id: "acc_1",
};

describe("agentTokenStillValid (fix #1: expired-token detection)", () => {
  it("returns true on 200 (token live)", async () => {
    expect(await agentTokenStillValid("https://api.test", "tok", fakeFetch(200))).toBe(true);
  });

  it("returns false on 401 (expired/revoked → must re-pair, not short-circuit)", async () => {
    expect(await agentTokenStillValid("https://api.test", "tok", fakeFetch(401))).toBe(false);
  });

  it("returns false on 403", async () => {
    expect(await agentTokenStillValid("https://api.test", "tok", fakeFetch(403))).toBe(false);
  });

  it("treats a non-auth status (500) as 'probably fine' (don't force re-login on a server blip)", async () => {
    expect(await agentTokenStillValid("https://api.test", "tok", fakeFetch(500))).toBe(true);
  });

  it("treats a network error as 'probably fine'", async () => {
    const throwingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await agentTokenStillValid("https://api.test", "tok", throwingFetch)).toBe(true);
  });

  it("calls the agent-authed endpoint with the bearer token", async () => {
    let seen: { url?: string; auth?: string | undefined } = {};
    const spyFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = {
        url: typeof url === "string" ? url : url.toString(),
        auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      };
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await agentTokenStillValid("https://api.test", "mcp_session_abc", spyFetch);
    expect(seen.url).toBe("https://api.test/v1/vault/credentials");
    expect(seen.auth).toBe("Bearer mcp_session_abc");
  });
});

describe("decideProvisioned (fast-path gate: write config without a re-claim)", () => {
  it("settles connected with empty providers when the account token is valid and no warm provider cookies exist", () => {
    // Phase 3: account binding + valid token settles connected without a hard
    // Google cookie gate; provider sessions are informational metadata.
    expect(decideProvisioned(fullSession, true, [])).toEqual({
      providers: [],
    });
  });

  it("settles connected with only GitHub (non-Google) provider cookies", () => {
    expect(decideProvisioned(fullSession, true, ["github"])).toEqual({
      providers: ["github"],
    });
  });

  it("settles connected with null providers when the profile was not inspected", () => {
    expect(decideProvisioned(fullSession, true, null)).toEqual({
      providers: null,
    });
  });

  it("connected and carries the confirmed providers when Google is present", () => {
    expect(decideProvisioned(fullSession, true, ["google"])).toEqual({
      providers: ["google"],
    });
    expect(decideProvisioned(fullSession, true, ["google", "github"])).toEqual({
      providers: ["google", "github"],
    });
  });

  it("NOT provisioned when the agent token failed to validate (→ re-pair)", () => {
    expect(decideProvisioned(fullSession, false, ["google"])).toBeNull();
  });

  it("NOT provisioned when the session is null or missing a required field", () => {
    expect(decideProvisioned(null, true, ["google"])).toBeNull();
    const noAgentToken = { ...fullSession };
    delete noAgentToken.agent_session_token;
    expect(decideProvisioned(noAgentToken as SessionData, true, [])).toBeNull();
    const noAccount = { ...fullSession };
    delete noAccount.account_id;
    expect(decideProvisioned(noAccount as SessionData, true, [])).toBeNull();
  });
});

describe("connect profile identity", () => {
  it("canonicalizes a symlinked profile before touching it", async () => {
    // connect resolves the target profile's realpath identity BEFORE any
    // browser or lease work, so a reset through the alias clears the same
    // directory the guard and the browser see.
    const base = mkdtempSync(join(tmpdir(), "ts-connect-profile-"));
    const target = join(base, "profile");
    const alias = join(base, "profile-alias");
    mkdirSync(target);
    writeFileSync(join(target, "stale-state"), "stale");
    writeFileSync(join(target, "trusty-squire-session-state.json"), "portable-state");
    symlinkSync(target, alias, "dir");
    try {
      expect(profilePathIdentity(alias)).toBe(target);
      await withProfileOperationGuard(alias, async () => {
        clearBrowserProfile(alias);
        expect(realpathSync(alias)).toBe(target);
        expect(existsSync(join(target, "stale-state"))).toBe(false);
        expect(existsSync(join(target, "trusty-squire-session-state.json"))).toBe(false);
      });
      expect(lstatSync(alias).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
