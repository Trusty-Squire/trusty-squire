// The broker daemon owns connect's sign-in ceremony end to end. These pin the
// completion contract on server-side facts only: `/status` delivering the
// claim writes the session, `/status` reporting Finish closes the window, and
// nothing about it depends on the connect that asked still running.

import { resolveNamedProfileDir } from "../profile-path.js";
import { promises as fsPromises } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse as yamlParse } from "yaml";
import { AGENTS } from "../../install/agents.js";
import { writeCeremonyAgentConfigs } from "../../install/ceremony-finalize.js";
import {
  BrokerCeremonyHost,
  exposeCeremonyDisplay,
  fetchInstallHandoff,
  fetchInstallHandoffThroughTab,
  HANDOFF_CAPABILITY_HEADER,
  operatorCeremonyTab,
  pollInstallStatus,
  type CeremonyFetchTextResult,
  type CeremonyHostDeps,
  type CeremonyStartRequest,
  type CeremonyTab,
  type InstallStatus,
} from "../broker/ceremony.js";
import { BrokerClient, listenBroker } from "../broker/transport.js";
import { logoutProvidersThroughSession } from "../google-login.js";
import { registerInstallShareUrl } from "../../api-client.js";
import type { SessionData } from "../../session.js";

const CONFIRM_URL = "https://trustysquire.ai/install?token=code-1";
const VNC_URL = "https://tunnel.invalid/#p=pw";

function startRequest(overrides: Partial<CeremonyStartRequest> = {}): CeremonyStartRequest {
  return {
    action: "start",
    confirmUrl: CONFIRM_URL,
    setupCode: "code-1",
    apiBase: "https://api.invalid",
    ttlMs: 600_000,
    callerHasDisplay: false,
    finalize: {
      baseSession: { api_base_url: "https://api.invalid", saved_at: "2026-11-22T00:00:00.000Z" },
      applyServerPrefs: true,
      agentConfigs: [{ target: "codex", agentIdentity: "codex" }],
    },
    ...overrides,
  };
}

const CLAIMED: InstallStatus = {
  status: "claimed",
  agent_session_token: "agent-token",
  account_id: "acct-1",
  finished: false,
};

interface Harness {
  host: BrokerCeremonyHost;
  deps: CeremonyHostDeps;
  tabs: {
    commands: { name: string; args: Record<string, unknown> }[];
    close: ReturnType<typeof vi.fn>;
  }[];
  stopExposure: ReturnType<typeof vi.fn>;
  finalize: ReturnType<typeof vi.fn>;
  writeAgentConfigs: ReturnType<typeof vi.fn>;
  statuses: InstallStatus[];
  setStatus: (status: InstallStatus | Error) => void;
  lines: string[];
  expired: { fire: (() => void) | null };
}

function harness(overrides: Partial<CeremonyHostDeps> = {}): Harness {
  let current: InstallStatus | Error = { status: "pending" };
  const statuses: InstallStatus[] = [];
  const tabs: Harness["tabs"] = [];
  const stopExposure = vi.fn(async () => undefined);
  const lines: string[] = [];
  const expired: Harness["expired"] = { fire: null };
  const session: SessionData = {
    api_base_url: "https://api.invalid",
    saved_at: "t",
    agent_session_token: "agent-token",
    account_id: "acct-1",
  };
  const finalize = vi.fn<CeremonyHostDeps["finalize"]>(async () => session);
  const writeAgentConfigs = vi.fn<CeremonyHostDeps["writeAgentConfigs"]>(async () => undefined);
  const deps: CeremonyHostDeps = {
    profileDir: "/profiles/fixture",
    openTab: async () => {
      const tab = {
        commands: [] as { name: string; args: Record<string, unknown> }[],
        close: vi.fn(async () => undefined),
      };
      tabs.push(tab);
      return {
        navigate: async (url) => {
          tab.commands.push({ name: "page.navigate", args: { url } });
        },
        observe: async () => {
          tab.commands.push({ name: "page.observe", args: {} });
          return [];
        },
        click: async (ref) => {
          tab.commands.push({ name: "page.click", args: { ref } });
        },
        fetchText: async (url) => {
          tab.commands.push({ name: "fetchText", args: { url } });
          return { status: 200, finalUrl: url, bodyText: "" };
        },
        close: tab.close,
      } satisfies CeremonyTab;
    },
    logoutProviders: vi.fn(async () => undefined),
    expose: async ({ onExpired }) => {
      expired.fire = onExpired;
      return { kind: "exposed", url: VNC_URL, stop: stopExposure };
    },
    pollStatus: async () => {
      if (current instanceof Error) throw current;
      statuses.push(current);
      // The token is delivered exactly once, like the real route.
      const answer = current;
      if (current.status === "claimed")
        current = { status: "delivered", finished: current.finished };
      return answer;
    },
    fetchHandoff: async () => ({ kind: "unavailable" }),
    registerShareUrl: async () => null,
    finalize,
    writeAgentConfigs,
    detectProviders: async () => ["google"],
    log: (line) => lines.push(line),
    sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
    ...overrides,
  };
  return {
    host: new BrokerCeremonyHost(deps),
    deps,
    tabs,
    stopExposure,
    finalize,
    writeAgentConfigs,
    statuses,
    setStatus: (status) => {
      current = status;
    },
    lines,
    expired,
  };
}

describe("broker-owned connect ceremony", () => {
  it("refuses a reserved default profile in a named connect request before opening a tab", async () => {
    const h = harness();
    await expect(h.host.call(startRequest({ profile: "default", reservedProfile: true })))
      .rejects.toMatchObject({ code: "invalid_profile", message: expect.stringContaining("reserved") });
    expect(h.tabs).toEqual([]);
  });

  it("writes the session on the claim and closes the window only on Finish", async () => {
    const h = harness();
    const view = await h.host.call(startRequest());
    expect(view).toEqual({
      state: "live",
      confirm_url: CONFIRM_URL,
      browser_location: { kind: "virtual", url: VNC_URL },
      reused: false,
    });
    expect(h.tabs).toHaveLength(1);

    h.setStatus(CLAIMED);
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledTimes(1));
    expect(h.finalize).toHaveBeenCalledWith(
      startRequest().finalize,
      { token: "agent-token", account_id: "acct-1" },
      "/profiles/fixture",
    );
    // Claimed, not finished: the person may still be on the optional GitHub
    // step, so the window stays up.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.stopExposure).not.toHaveBeenCalled();
    expect(h.tabs[0]!.close).not.toHaveBeenCalled();
    expect(h.host.current()).toMatchObject({ state: "live" });

    h.setStatus({ status: "delivered", finished: true });
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledTimes(1));
    expect(h.stopExposure).toHaveBeenCalledTimes(1);
    // Helpers go before the tab: they are the daemon's own children.
    expect(h.stopExposure.mock.invocationCallOrder[0]).toBeLessThan(
      h.tabs[0]!.close.mock.invocationCallOrder[0]!,
    );
    expect(h.finalize).toHaveBeenCalledTimes(1);
    expect(h.host.current()).toEqual({ state: "none" });
  });

  it("completes when Finish was pressed before the first poll delivered the token", async () => {
    const h = harness();
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest());
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(h.finalize).toHaveBeenCalledTimes(1);
  });

  it("retains an early Finish claim until its failed finalization succeeds", async () => {
    let release!: () => void;
    const retry = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness();
    h.finalize.mockRejectedValueOnce(new Error("disk unavailable"));
    h.finalize.mockImplementationOnce(async () => {
      await retry;
      return { api_base_url: "https://api.invalid", saved_at: "t", account_id: "acct-1" };
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest());
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledTimes(2));
    expect(h.tabs[0]!.close).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(h.statuses.filter((status) => status.status === "claimed")).toHaveLength(1);
  });

  it("lands config plans joining during finalization and config draining", async () => {
    let release!: () => void;
    let releaseWrite!: () => void;
    const finalizing = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writing = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const h = harness();
    h.finalize.mockImplementationOnce(async () => {
      await finalizing;
      return { api_base_url: "https://api.invalid", saved_at: "t", account_id: "acct-1" };
    });
    h.writeAgentConfigs.mockImplementationOnce(async () => {
      await writing;
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest());
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledOnce());
    const hermes = { target: "hermes", configPath: "/custom/hermes.yaml" } as const;
    await h.host.call({ action: "join", agentConfigs: [hermes] });
    release();
    await vi.waitFor(() => expect(h.writeAgentConfigs).toHaveBeenCalledOnce());
    const codex = { target: "codex", configPath: "/custom/codex.toml" } as const;
    await h.host.call({ action: "join", agentConfigs: [codex] });
    expect(h.tabs[0]!.close).not.toHaveBeenCalled();
    releaseWrite();
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(h.writeAgentConfigs.mock.calls.map(([configs]) => configs)).toEqual([[hermes], [codex]]);
  });

  it("retains a delayed single-use claim without overlapping polls", async () => {
    vi.useFakeTimers();
    let delayed: Harness | undefined;
    try {
      let deliver!: (status: InstallStatus) => void;
      const response = new Promise<InstallStatus>((resolve) => {
        deliver = resolve;
      });
      const pollStatus = vi.fn(async () => await response);
      delayed = harness({ pollStatus });
      await delayed.host.call(startRequest());
      await vi.advanceTimersByTimeAsync(15_001);
      expect(pollStatus).toHaveBeenCalledOnce();
      expect(delayed.finalize).not.toHaveBeenCalled();
      deliver({ ...CLAIMED, finished: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(delayed.tabs[0]!.close).toHaveBeenCalledOnce();
      expect(pollStatus).toHaveBeenCalledOnce();
      expect(delayed.finalize).toHaveBeenCalledWith(
        expect.anything(),
        {
          token: "agent-token",
          account_id: "acct-1",
        },
        "/profiles/fixture",
      );
    } finally {
      await delayed?.host.shutdown();
      vi.useRealTimers();
    }
  });

  it("closes at expiry even while the only status poll is stalled", async () => {
    const pollStatus = vi.fn(() => new Promise<InstallStatus>(() => undefined));
    const h = harness({ pollStatus });
    await h.host.call(startRequest({ ttlMs: 30 }));
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(pollStatus).toHaveBeenCalledOnce();
    expect(h.finalize).not.toHaveBeenCalled();
  });

  it("serializes reconnects behind both helper and tab teardown", async () => {
    let releaseHelpers!: () => void;
    let releaseTab!: () => void;
    const helpers = new Promise<void>((resolve) => {
      releaseHelpers = resolve;
    });
    const tab = new Promise<void>((resolve) => {
      releaseTab = resolve;
    });
    const h = harness();
    await h.host.call(startRequest());
    h.stopExposure.mockImplementationOnce(async () => {
      await helpers;
    });
    h.tabs[0]!.close.mockImplementationOnce(async () => {
      await tab;
    });
    h.setStatus({ status: "expired" });
    await vi.waitFor(() => expect(h.stopExposure).toHaveBeenCalledOnce());
    expect(h.host.current()).toEqual({ state: "none" });
    const join = h.host.call({ action: "join", agentConfigs: [{ target: "hermes" }] });
    await Promise.resolve();
    const first = h.host.call(startRequest({ setupCode: "next-code" }));
    const second = h.host.call(startRequest({ setupCode: "concurrent-code" }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.tabs).toHaveLength(1);
    releaseHelpers();
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(h.tabs).toHaveLength(1);
    h.setStatus({ status: "pending" });
    releaseTab();
    await expect(join).resolves.toEqual({ state: "none", brokerRelogin: true });
    const [opened, reused] = await Promise.all([first, second]);
    expect(opened).toMatchObject({ state: "live", reused: false });
    expect(reused).toMatchObject({ state: "live", reused: true });
    expect(h.tabs).toHaveLength(2);
    await h.host.shutdown();
  });

  it("only joins the live profile and finalizes its own directory", async () => {
    const h = harness();
    const openTab = vi.spyOn(h.deps, "openTab");
    await h.host.call({ action: "probe_google", profile: "work" });
    expect(openTab).toHaveBeenCalledWith("about:blank", { profile: "work" });
    const request = startRequest({ profile: "work" });
    await h.host.call(request);
    try {
      expect(openTab).toHaveBeenLastCalledWith(
        CONFIRM_URL,
        expect.objectContaining({ profile: "work" }),
      );
      await expect(h.host.call({ action: "join", agentConfigs: [] })).resolves.toEqual({
        state: "none",
        brokerRelogin: true,
      });
      await expect(
        h.host.call({ action: "join", profile: "work", agentConfigs: [] }),
      ).resolves.toMatchObject({ reused: true });
      await expect(h.host.call(startRequest())).rejects.toMatchObject({ code: "ceremony_active" });
      await expect(
        h.host.call({ action: "join", profile: "work", forceRelogin: "google", agentConfigs: [] }),
      ).rejects.toMatchObject({ code: "ceremony_active" });
      for (const profile of ["work", "staging"]) {
        await expect(
          h.host.call(startRequest({ profile, forceRelogin: "all" })),
        ).rejects.toMatchObject({
          code: "ceremony_active",
        });
      }
      expect(h.deps.logoutProviders).not.toHaveBeenCalled();
      h.setStatus(CLAIMED);
      await vi.waitFor(() =>
        expect(h.finalize).toHaveBeenCalledWith(
          request.finalize,
          expect.anything(),
          expect.stringMatching(/profiles[/]work$/),
        ),
      );
    } finally {
      await h.host.shutdown();
    }
  });

  it.each(["start", "join"])("takes over a racing creator's reservation on %s", async (action) => {
    const h = harness();
    const profile = "reserved-work";
    const dir = resolveNamedProfileDir(profile);
    await fsPromises.mkdir(dir, { recursive: true });
    try {
      await h.host.call(startRequest({ profile }));
      const creator =
        action === "start"
          ? startRequest({ profile, reservedProfile: true })
          : { action, profile, reservedProfile: true, agentConfigs: [] };
      await expect(h.host.call(creator)).resolves.toMatchObject({
        reused: true,
        reservedProfile: true,
      });
      h.setStatus({ status: "expired" });
      await vi.waitFor(async () => {
        await expect(fsPromises.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
      });
    } finally {
      await h.host.shutdown();
    }
  });

  it("hands a second connect the same window instead of opening a competing tab", async () => {
    const h = harness();
    const first = await h.host.call(startRequest());
    const second = await h.host.call(
      startRequest({
        confirmUrl: "https://trustysquire.ai/install?token=code-2",
        setupCode: "code-2",
        finalize: {
          ...startRequest().finalize,
          agentConfigs: [{ target: "claude-code" }],
        },
      }),
    );
    expect(h.tabs).toHaveLength(1);
    expect(second).toEqual({ ...first, reused: true });
    expect(await h.host.call({ action: "get" })).toEqual(first);

    // The joined host agent's config is written with the same claim.
    h.setStatus(CLAIMED);
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalled());
    const [plan] = h.finalize.mock.calls[0] as unknown as [CeremonyStartRequest["finalize"]];
    expect(plan.agentConfigs.map((config) => config.target)).toEqual(["codex", "claude-code"]);
  });

  it("writes a late joiner's config at once when the claim already landed", async () => {
    const h = harness();
    await h.host.call(startRequest());
    h.setStatus(CLAIMED);
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalled());
    await h.host.call(
      startRequest({
        finalize: { ...startRequest().finalize, agentConfigs: [{ target: "goose" }] },
      }),
    );
    expect(h.writeAgentConfigs).toHaveBeenCalledWith(
      [{ target: "goose" }],
      expect.objectContaining({ account_id: "acct-1" }),
    );
  });

  it("opens one tab for two connects that start at the same moment", async () => {
    const h = harness();
    const [a, b] = await Promise.all([
      h.host.call(startRequest()),
      h.host.call(startRequest({ setupCode: "code-2" })),
    ]);
    expect(h.tabs).toHaveLength(1);
    expect(a).toMatchObject({ state: "live", confirm_url: CONFIRM_URL });
    expect(b).toMatchObject({ state: "live", confirm_url: CONFIRM_URL, reused: true });
  });

  it("keeps polling through a failed status request", async () => {
    const h = harness();
    h.setStatus(new Error("network down"));
    await h.host.call(startRequest());
    await vi.waitFor(() =>
      expect(h.lines.some((line) => line.includes("network down"))).toBe(true),
    );
    h.setStatus({ ...CLAIMED, finished: true });
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(h.finalize).toHaveBeenCalledTimes(1);
  });

  it("retries landing a delivered claim whose first write failed", async () => {
    const h = harness();
    h.finalize.mockRejectedValueOnce(new Error("disk full"));
    await h.host.call(startRequest());
    h.setStatus(CLAIMED);
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledTimes(2));
    expect(h.lines.some((line) => line.includes("disk full"))).toBe(true);
    // The retry used the claim from the single delivery.
    expect(h.statuses.filter((status) => status.status === "claimed")).toHaveLength(1);
  });

  it("closes the window when the install link expires unclaimed", async () => {
    const h = harness();
    await h.host.call(startRequest());
    h.setStatus({ status: "expired" });
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(h.finalize).not.toHaveBeenCalled();
    expect(h.lines.at(-1)).toMatch(/expired.*no session was written/);
  });

  it("closes the window at the pairing deadline even without Finish", async () => {
    let now = 1_000;
    const h = harness({ now: () => now });
    await h.host.call(startRequest({ ttlMs: 50 }));
    h.setStatus(CLAIMED);
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalled());
    now += 51;
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(h.host.current()).toEqual({ state: "none" });
  });

  it("keeps a GitHub refresh open after Finish until the session reaches the profile", async () => {
    let providers: string[] = ["google"];
    const h = harness({ detectProviders: async () => providers as ("google" | "github")[] });
    await h.host.call(startRequest({ requestedProvider: "github" }));
    h.setStatus({ ...CLAIMED, finished: true });
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.tabs[0]!.close).not.toHaveBeenCalled();
    providers = ["google", "github"];
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
  });

  it("signs old providers out in the ceremony tab before exposing it", async () => {
    const logoutProviders = vi.fn(async () => undefined);
    const h = harness({ logoutProviders });
    await h.host.call(startRequest({ forceReloginProviders: ["google", "github"] }));
    expect(logoutProviders).toHaveBeenCalledWith(expect.anything(), CONFIRM_URL, [
      "google",
      "github",
    ]);
  });

  it("reports a tab nothing can show as unshowable and closes it", async () => {
    const h = harness({
      expose: async () => ({ kind: "unshowable", reason: "no x11vnc on PATH" }),
    });
    await expect(h.host.call(startRequest())).resolves.toEqual({
      state: "unshowable",
      confirm_url: CONFIRM_URL,
      reason: "no x11vnc on PATH",
    });
    expect(h.tabs[0]!.close).toHaveBeenCalled();
    expect(h.host.current()).toEqual({ state: "none" });
  });

  it("reports a tab on the caller's own screen as host_screen", async () => {
    const h = harness({
      expose: async () => ({ kind: "already_visible", reason: "own screen" }),
    });
    await expect(h.host.call(startRequest({ callerHasDisplay: true }))).resolves.toMatchObject({
      state: "live",
      browser_location: { kind: "host_screen" },
    });
  });

  // The rig runs in the daemon, but the tunnel is the one named in the
  // environment of the connect the person ran.
  it("exposes the display through connect's own named tunnel", async () => {
    const expose = vi.fn<CeremonyHostDeps["expose"]>(async () => ({
      kind: "exposed",
      url: "https://login.example.test/#p=pw",
      stop: async () => undefined,
    }));
    const h = harness({ expose });
    await h.host.call(
      startRequest({ namedTunnel: { hostname: "login.example.test", port: 6080 } }),
    );
    expect(expose.mock.calls[0]![0]).toMatchObject({
      namedTunnel: { hostname: "login.example.test", port: 6080 },
      callerHasDisplay: false,
    });
  });

  it("ends the ceremony when the rig's own lifetime backstop fires", async () => {
    const h = harness();
    await h.host.call(startRequest());
    h.expired.fire?.();
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(h.host.current()).toEqual({ state: "none" });
  });

  it("closes a live window when the broker shuts down", async () => {
    const h = harness();
    await h.host.call(startRequest());
    await h.host.shutdown();
    expect(h.stopExposure).toHaveBeenCalled();
    expect(h.tabs[0]!.close).toHaveBeenCalled();
  });

  it("fetches handoff_url with the install-scoped broker capability and sends zero-URL ShareGateway handoff before closing", async () => {
    const sendHandoff = vi.fn(() => true);
    const stop = vi.fn(async () => undefined);
    const fetchHandoff = vi.fn(async () => ({
      kind: "ok" as const,
      handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_share_1",
    }));
    const h = harness({
      handoffGraceMs: 0,
      fetchHandoff,
      expose: async () => ({
        kind: "exposed",
        url: VNC_URL,
        sendHandoff,
        stop,
      }),
    });
    await h.host.call(startRequest({ handoffCapability: "cap_share_1" }));
    h.setStatus({
      ...CLAIMED,
      finished: true,
    });
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(fetchHandoff).toHaveBeenCalledWith(
      "https://api.invalid",
      "code-1",
      "cap_share_1",
      expect.objectContaining({
        confirmUrl: CONFIRM_URL,
        timeoutMs: expect.any(Number),
      }),
    );
    expect(sendHandoff).toHaveBeenCalledWith(
      "https://trustysquire.ai/install/channels?handoff=hf_share_1",
    );
    expect(sendHandoff.mock.invocationCallOrder[0]!).toBeLessThan(
      stop.mock.invocationCallOrder[0]!,
    );
  });

  it("opens handoff_url in the OS default browser after a local host_screen ceremony finishes", async () => {
    const openExternalUrl = vi.fn(async () => undefined);
    const fetchHandoff = vi.fn(async () => ({
      kind: "ok" as const,
      handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_local_1",
    }));
    const h = harness({
      handoffGraceMs: 0,
      openExternalUrl,
      fetchHandoff,
      expose: async () => ({ kind: "already_visible", reason: "own screen" }),
    });
    await h.host.call(startRequest({ callerHasDisplay: true, handoffCapability: "cap_local_1" }));
    h.setStatus({
      ...CLAIMED,
      finished: true,
    });
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalled());
    expect(fetchHandoff).toHaveBeenCalledWith(
      "https://api.invalid",
      "code-1",
      "cap_local_1",
      expect.objectContaining({
        confirmUrl: CONFIRM_URL,
        timeoutMs: expect.any(Number),
      }),
    );
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://trustysquire.ai/install/channels?handoff=hf_local_1",
    );
  });

  it("completes a link-only skipBrowser ceremony in the background without opening a browser", async () => {
    const expose = vi.fn();
    const h = harness({ expose });
    const view = await h.host.call(startRequest({ skipBrowser: true }));
    expect(view).toEqual({
      state: "live",
      confirm_url: "https://trustysquire.ai/install?token=code-1",
      browser_location: { kind: "none" },
      reused: false,
    });
    expect(h.tabs).toHaveLength(0);
    expect(expose).not.toHaveBeenCalled();

    // Claim lands asynchronously after connect has already returned.
    h.setStatus({ ...CLAIMED, finished: true });
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(h.host.current()).toEqual({ state: "none" }));
  });

  it("rejects a malformed request before opening anything", async () => {
    const h = harness();
    await expect(h.host.call({ action: "start", confirmUrl: "not a url" })).rejects.toThrow();
    expect(h.tabs).toHaveLength(0);
  });

  it("retries transient handoff fetch failures within the install window before sending ShareGateway handoff and tearing down", async () => {
    const published: Array<string | undefined> = [];
    let handoffAttempts = 0;
    const h = harness({
      expose: async ({ onExpired }) => {
        h.expired.fire = onExpired;
        return {
          kind: "exposed",
          url: VNC_URL,
          stop: h.stopExposure,
          sendHandoff: (url) => {
            published.push(url);
            return true;
          },
        };
      },
      fetchHandoff: async (_apiBase, _setupCode, capability) => {
        expect(capability).toBe("cap-secret-1");
        handoffAttempts += 1;
        if (handoffAttempts === 1) {
          return { kind: "retryable", detail: "HTTP 503" };
        }
        return {
          kind: "ok",
          handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_retried",
        };
      },
      handoffGraceMs: 0,
      handoffRetryIntervalMs: 1,
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest({ handoffCapability: "cap-secret-1" }));
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(handoffAttempts).toBe(2);
    expect(published).toEqual(["https://trustysquire.ai/install/channels?handoff=hf_retried"]);
    expect(h.stopExposure).toHaveBeenCalledOnce();
  });

  it("does not retry permanent handoff refusals and closes cleanly", async () => {
    const published: Array<string | undefined> = [];
    const fetchHandoff = vi.fn(async () => ({ kind: "unavailable" as const }));
    const h = harness({
      expose: async ({ onExpired }) => {
        h.expired.fire = onExpired;
        return {
          kind: "exposed",
          url: VNC_URL,
          stop: h.stopExposure,
          sendHandoff: (url) => {
            published.push(url);
            return true;
          },
        };
      },
      fetchHandoff,
      handoffGraceMs: 0,
      handoffRetryIntervalMs: 1,
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest({ handoffCapability: "cap-secret-2" }));
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(fetchHandoff).toHaveBeenCalledOnce();
    expect(published).toEqual([undefined]);
  });

  it("aborts a stalled first handoff attempt bounded by remaining install time and succeeds on retry", async () => {
    const published: Array<string | undefined> = [];
    const seenTimeouts: number[] = [];
    let abortedFirst = false;
    let attempts = 0;
    const h = harness({
      expose: async ({ onExpired }) => {
        h.expired.fire = onExpired;
        return {
          kind: "exposed",
          url: VNC_URL,
          stop: h.stopExposure,
          sendHandoff: (url) => {
            published.push(url);
            return true;
          },
        };
      },
      fetchHandoff: async (_apiBase, _setupCode, _capability, ctx) => {
        attempts += 1;
        seenTimeouts.push(ctx!.timeoutMs);
        if (attempts === 1) {
          // Stall indefinitely until aborted by the per-attempt timeout bound.
          return await new Promise((_resolve) => {
            ctx!.signal.addEventListener("abort", () => {
              abortedFirst = true;
            });
          });
        }
        return {
          kind: "ok",
          handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_after_stall",
        };
      },
      handoffGraceMs: 0,
      handoffRetryIntervalMs: 1,
      handoffAttemptTimeoutMs: 25,
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest({ handoffCapability: "cap-stalled-1", ttlMs: 5_000 }));
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(attempts).toBe(2);
    expect(abortedFirst).toBe(true);
    expect(seenTimeouts[0]).toBeLessThanOrEqual(25);
    expect(published).toEqual(["https://trustysquire.ai/install/channels?handoff=hf_after_stall"]);
  });

  it("caps each handoff attempt timeout to the remaining install window", async () => {
    const seenTimeouts: number[] = [];
    const h = harness({
      fetchHandoff: async (_apiBase, _setupCode, _capability, ctx) => {
        seenTimeouts.push(ctx!.timeoutMs);
        return { kind: "unavailable" };
      },
      handoffGraceMs: 0,
      handoffAttemptTimeoutMs: 60_000,
    });
    h.setStatus({ ...CLAIMED, finished: true });
    await h.host.call(startRequest({ handoffCapability: "cap-bounded", ttlMs: 400 }));
    await vi.waitFor(() => expect(h.tabs[0]!.close).toHaveBeenCalledOnce());
    expect(seenTimeouts).toHaveLength(1);
    expect(seenTimeouts[0]!).toBeLessThanOrEqual(400);
  });
});

describe("fetchInstallHandoffThroughTab", () => {
  it("posts inside the ceremony tab to confirmUrl origin with x-handoff-capability and bounded timeout", async () => {
    const postJson = vi.fn(async () => ({
      status: 200,
      bodyText: JSON.stringify({
        handoff_url: "https://trustysquire.ai/install/channels?handoff=hf_tab_1",
      }),
    }));
    const tab = { postJson } as unknown as CeremonyTab;
    const res = await fetchInstallHandoffThroughTab(
      tab,
      "https://trustysquire.ai/install?token=code-1",
      "code-1",
      "cap-tab-1",
      2_500,
    );
    expect(res).toEqual({
      kind: "ok",
      handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_tab_1",
    });
    expect(postJson).toHaveBeenCalledWith(
      "https://trustysquire.ai/v1/mcp/install/code-1/handoff",
      {
        [HANDOFF_CAPABILITY_HEADER]: "cap-tab-1",
        Accept: "application/json",
      },
      2_500,
    );

    postJson.mockResolvedValueOnce({ status: 0, bodyText: "" });
    await expect(
      fetchInstallHandoffThroughTab(tab, CONFIRM_URL, "code-1", "cap-tab-1", 1_000),
    ).resolves.toMatchObject({ kind: "retryable" });

    postJson.mockResolvedValueOnce({ status: 401, bodyText: '{"error":"unauthorized"}' });
    await expect(
      fetchInstallHandoffThroughTab(tab, CONFIRM_URL, "code-1", "cap-tab-1", 1_000),
    ).resolves.toEqual({ kind: "unavailable" });
  });
});

describe("fetchInstallHandoff", () => {
  it("authenticates with x-handoff-capability and distinguishes retryable vs permanent failures", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const okFetch = (async (_url: string, init?: RequestInit) => {
      seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
      return new Response(
        JSON.stringify({ handoff_url: "https://trustysquire.ai/install/channels?handoff=hf_ok" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    await expect(
      fetchInstallHandoff("https://api.invalid", "code-1", "cap-token-xyz", okFetch),
    ).resolves.toEqual({
      kind: "ok",
      handoffUrl: "https://trustysquire.ai/install/channels?handoff=hf_ok",
    });
    expect(seenHeaders[0]).toMatchObject({ [HANDOFF_CAPABILITY_HEADER]: "cap-token-xyz" });
    expect(seenHeaders[0]).not.toHaveProperty("Authorization");

    const outageFetch = (async () =>
      new Response('{"error":"outage"}', { status: 503 })) as unknown as typeof fetch;
    await expect(
      fetchInstallHandoff("https://api.invalid", "code-1", "cap-token-xyz", outageFetch),
    ).resolves.toEqual({ kind: "retryable", detail: "HTTP 503" });

    const networkErrFetch = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(
      fetchInstallHandoff("https://api.invalid", "code-1", "cap-token-xyz", networkErrFetch),
    ).resolves.toEqual({ kind: "retryable", detail: "ECONNRESET" });

    const forbiddenFetch = (async () =>
      new Response('{"error":"invalid_handoff_capability"}', {
        status: 403,
      })) as unknown as typeof fetch;
    await expect(
      fetchInstallHandoff("https://api.invalid", "code-1", "cap-token-xyz", forbiddenFetch),
    ).resolves.toEqual({ kind: "unavailable" });
  });
});

describe("pollInstallStatus", () => {
  const respond = (status: number, body: unknown): typeof fetch =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;

  it("reads the claim, its preferences and Finish", async () => {
    await expect(
      pollInstallStatus(
        "https://api.invalid",
        "c",
        respond(200, {
          status: "claimed",
          agent_session_token: "tok",
          account_id: "acct",
          install_preferences: { registry_enabled: true },
          finished: true,
        }),
      ),
    ).resolves.toEqual({
      status: "claimed",
      agent_session_token: "tok",
      account_id: "acct",
      install_preferences: { registry_enabled: true },
      finished: true,
    });
  });

  it("reads a delivered record's Finish and a 410 as expired", async () => {
    await expect(
      pollInstallStatus(
        "https://api.invalid",
        "c",
        respond(200, { status: "delivered", finished: false }),
      ),
    ).resolves.toEqual({ status: "delivered", finished: false });
    await expect(
      pollInstallStatus("https://api.invalid", "c", respond(410, { status: "expired" })),
    ).resolves.toEqual({ status: "expired" });
    await expect(
      pollInstallStatus("https://api.invalid", "c", respond(200, { status: "pending" })),
    ).resolves.toEqual({ status: "pending" });
  });

  it("throws on a server error so the ceremony retries", async () => {
    await expect(pollInstallStatus("https://api.invalid", "c", respond(503, {}))).rejects.toThrow(
      /HTTP 503/,
    );
  });
});

describe("operatorCeremonyTab", () => {
  function fakeOperator(opened: { sessionId?: string; observation?: unknown }) {
    return {
      open: vi.fn(async () => ({ observation: {}, ...opened })),
      rpc: vi.fn(async (_p, req: { method: string }) =>
        req.method === "page.observe"
          ? {
              rpcVersion: 1,
              ok: true,
              result: {
                elements: [{ ref: "el_1", tag: "button", role: "button", visibleText: "Sign out" }],
              },
              receipt: {},
            }
          : { rpcVersion: 1, ok: true, result: { url: CONFIRM_URL }, receipt: {} },
      ),
      ceremonyFetchText: vi.fn(async () => ({
        status: 200,
        finalUrl: "https://mail.google.com/mail/u/0/feed/atom",
        bodyText: "<title>Gmail - Inbox for user@example.com</title>",
      })),
      closeSession: vi.fn(async () => ({ closed: true })),
      disconnect: vi.fn(async () => undefined),
    };
  }

  it.each([{}, { profile: "work" }])(
    "opens the confirm page as a ceremony session and drives it via rpcV1 (%j)",
    async (options) => {
      const operator = fakeOperator({ sessionId: "s-1" });
      const tab = await operatorCeremonyTab(operator as never)(CONFIRM_URL, {
        background: false,
        ...options,
      });
      expect(operator.open).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "connect-ceremony" }),
        { serviceUrl: CONFIRM_URL, ceremony: true, repl: true, background: false, ...options },
        expect.any(String),
      );
      await expect(tab.observe()).resolves.toEqual([
        { ref: "el_1", role: "button", label: "Sign out" },
      ]);
      expect(operator.rpc).toHaveBeenCalledWith(
        expect.anything(),
        { rpcVersion: 1, sessionId: "s-1", method: "page.observe", params: { mode: "ax" } },
        expect.any(String),
      );
      await tab.close();
      expect(operator.closeSession).toHaveBeenCalledWith(
        expect.anything(),
        { sessionId: "s-1" },
        expect.any(String),
      );
      expect(operator.disconnect).toHaveBeenCalledWith(expect.anything(), true);
    },
  );

  it("fails at once, in the broker's own words, when no live session was minted", async () => {
    const operator = fakeOperator({
      observation: { session_id: "obs", guidance: "No live Google session — sign in first" },
    });
    const error = await operatorCeremonyTab(operator as never)(CONFIRM_URL).catch(
      (err: unknown) => err as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("opened no ceremony tab");
    expect((error as Error).message).toContain("No live Google session — sign in first");
    expect((error as Error).message).toContain("broker.log");
    expect(operator.disconnect).toHaveBeenCalled();
  });
});

describe("probe_google broker wire boundary", () => {
  it("checks Google session evidence inside the broker without sending private text over IPC", async () => {
    const privateMessageText = "CONFIDENTIAL_WIRE_EMAIL_BODY_9918273645";
    const privateSubject = "Private Bank Reset Code 884422";
    const privateEmail = "owner.private@example.com";
    let nextFeed: CeremonyFetchTextResult | null = {
      status: 200,
      finalUrl: "https://mail.google.com/mail/u/0/feed/atom",
      bodyText:
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<feed xmlns="http://www.w3.org/2005/Atom">` +
        `<title>Gmail - Inbox for ${privateEmail}</title>` +
        `<entry><title>${privateSubject}</title><summary>${privateMessageText}</summary></entry>` +
        `</feed>`,
    };
    const accountUrl = "https://myaccount.google.com/personal-info?hl=en";
    let nextAccount: CeremonyFetchTextResult | null = null;
    const { host } = harness({
      openTab: async () => ({
        navigate: async () => undefined,
        observe: async () => [],
        click: async () => undefined,
        fetchText: async (url) => (url === accountUrl ? nextAccount : nextFeed),
        close: async () => undefined,
      }),
    });

    const dir = await mkdtemp(join(tmpdir(), "ts-probe-wire-"));
    const socket = join(dir, "broker.sock");
    const listener = await listenBroker(socket, {
      connected: async () => undefined,
      call: async (_principal, method, params) => {
        if (method === "ceremony") return await host.call(params);
        throw new Error(`unexpected method ${method}`);
      },
      disconnect: async () => undefined,
    });
    const client = await BrokerClient.connect(socket);
    try {
      const signedIn = await client.call("ceremony", { action: "probe_google" });
      expect(signedIn).toEqual({ state: "signed_in" });
      const serialized = JSON.stringify(signedIn);
      expect(serialized).not.toContain(privateMessageText);
      expect(serialized).not.toContain(privateSubject);
      expect(serialized).not.toContain(privateEmail);
      expect(serialized).not.toContain("body_text");

      nextFeed = {
        status: 401,
        finalUrl: "https://mail.google.com/mail/u/0/feed/atom",
        bodyText: `Unauthorized ${privateMessageText}`,
      };
      nextAccount = {
        status: 200,
        finalUrl: accountUrl,
        bodyText: `<a aria-label="Google Account: Owner (${privateEmail})">${privateMessageText}</a>`,
      };
      const signedInWithoutFeed = await client.call("ceremony", { action: "probe_google" });
      expect(signedInWithoutFeed).toEqual({ state: "signed_in" });
      expect(JSON.stringify(signedInWithoutFeed)).not.toContain(privateEmail);

      nextAccount = {
        status: 200,
        finalUrl: accountUrl,
        bodyText: "<title>Google Account</title>",
      };
      expect(await client.call("ceremony", { action: "probe_google" })).toEqual({
        state: "unknown",
      });

      nextAccount = {
        status: 200,
        finalUrl: "https://accounts.google.com/v3/signin/identifier",
        bodyText: `<a aria-label="Google Account: Owner (${privateEmail})">Sign in again</a>`,
      };
      expect(await client.call("ceremony", { action: "probe_google" })).toEqual({
        state: "signed_out",
      });

      nextFeed = {
        status: 503,
        finalUrl: "https://mail.google.com/mail/u/0/feed/atom",
        bodyText: `Service Unavailable ${privateMessageText}`,
      };
      nextAccount = null;
      expect(await client.call("ceremony", { action: "probe_google" })).toEqual({
        state: "unknown",
      });
    } finally {
      await client.release().catch(() => undefined);
      await listener.close().catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

describe("logoutProvidersThroughSession", () => {
  it("drives the deferred --force-relogin logout through Squirewright ceremony tab verbs", async () => {
    const steps: { op: string; arg?: string }[] = [];
    await logoutProvidersThroughSession(
      {
        navigate: async (url) => {
          steps.push({ op: "navigate", arg: url });
        },
        observe: async () => {
          steps.push({ op: "observe" });
          return [{ ref: "ref_sign_out", role: "button", label: "Sign out" }];
        },
        click: async (ref) => {
          steps.push({ op: "click", arg: ref });
        },
      },
      CONFIRM_URL,
      ["google", "github"],
    );
    expect(steps).toEqual([
      { op: "navigate", arg: "https://accounts.google.com/Logout" },
      { op: "navigate", arg: "https://github.com/logout" },
      { op: "observe" },
      { op: "click", arg: "ref_sign_out" },
      { op: "navigate", arg: CONFIRM_URL },
    ]);
  });
});

describe("Model B Phase 3 — ceremony.ts exclusive ShareGateway exposure (legacy noVNC retired)", () => {
  function fakeCeremonyTab(startLiveShare?: CeremonyTab["startLiveShare"]): CeremonyTab {
    return {
      navigate: vi.fn(async () => undefined),
      observe: vi.fn(async () => []),
      click: vi.fn(async () => undefined),
      fetchText: vi.fn(async () => null),
      ...(startLiveShare !== undefined ? { startLiveShare } : {}),
      close: vi.fn(async () => undefined),
    };
  }

  it("uses ShareGateway (live-share.ts) exclusively even if TRUSTY_SQUIRE_LEGACY_NOVNC=1 is set in env", async () => {
    const stopShare = vi.fn(async () => undefined);
    const sendHandoff = vi.fn(() => true);
    const startLiveShare = vi.fn(async () => ({
      url: "https://share.test/s/tok-abc/",
      stop: stopShare,
      sendHandoff,
    }));

    const tab = fakeCeremonyTab(startLiveShare);
    vi.stubEnv("TRUSTY_SQUIRE_LEGACY_NOVNC", "1");
    try {
      const exposure = await exposeCeremonyDisplay(
        {
          profileDir: "/profiles/test",
          callerHasDisplay: false,
          confirmUrl: CONFIRM_URL,
          ttlMs: 300_000,
          tab,
          onExpired: vi.fn(),
        },
        {
          platform: "linux",
          checkAlreadyVisible: () => ({ visible: false }),
        },
      );

      expect(startLiveShare).toHaveBeenCalledWith(
        expect.objectContaining({
          handoffBaseUrl: "https://trustysquire.ai",
          ttlMs: 300_000,
        }),
      );
      expect(exposure).toMatchObject({
        kind: "exposed",
        url: "https://share.test/s/tok-abc/",
        transport: "live_share",
      });
      if (exposure.kind === "exposed") {
        expect(exposure.sendHandoff?.()).toBe(true);
        expect(sendHandoff).toHaveBeenCalledTimes(1);
        await exposure.stop();
        expect(stopShare).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("exposes remotely via ShareGateway on macOS/Windows SSH (callerHasDisplay=false) instead of already_visible", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      const startLiveShare = vi.fn(async () => ({
        url: `https://share.test/s/${platform}-ssh/`,
        stop: vi.fn(async () => undefined),
        sendHandoff: vi.fn(() => true),
      }));
      const tab = fakeCeremonyTab(startLiveShare);
      const exposure = await exposeCeremonyDisplay(
        {
          profileDir: "/profiles/test",
          callerHasDisplay: false,
          confirmUrl: CONFIRM_URL,
          tab,
          onExpired: vi.fn(),
        },
        { platform },
      );
      expect(exposure.kind).toBe("exposed");
      expect(startLiveShare).toHaveBeenCalledTimes(1);
    }

    // Local desktop (callerHasDisplay=true) on darwin/win32 stays already_visible.
    const tab = fakeCeremonyTab(vi.fn());
    const localExposure = await exposeCeremonyDisplay(
      {
        profileDir: "/profiles/test",
        callerHasDisplay: true,
        confirmUrl: CONFIRM_URL,
        tab,
        onExpired: vi.fn(),
      },
      { platform: "darwin" },
    );
    expect(localExposure.kind).toBe("already_visible");
    expect(tab.startLiveShare).not.toHaveBeenCalled();
  });

  it("BrokerCeremonyHost fetches one-time handoff_url and passes it to ShareGateway sendHandoff on Finish, and skips it on expiry", async () => {
    const events: string[] = [];
    const oneTimeHandoff = "https://trustysquire.ai/install/channels?handoff=one-time-tok";
    const fetchHandoff = vi.fn(async () => ({
      kind: "ok" as const,
      handoffUrl: oneTimeHandoff,
    }));
    const sendHandoff = vi.fn((url?: string) => {
      events.push(`sendHandoff:${url ?? ""}`);
      return true;
    });
    const stopExposure = vi.fn(async () => {
      events.push("stopExposure");
    });

    let reachedChannels: (() => void) | undefined;
    let releasePoll!: () => void;
    const pollSleep = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const sleep = vi.fn(() => pollSleep);
    const h = harness({
      handoffGraceMs: 0,
      fetchHandoff,
      sleep,
      expose: async ({ onHandoffPageReached }) => {
        reachedChannels = onHandoffPageReached;
        return {
          kind: "exposed",
          url: "https://share.test/s/zero-url-handoff/",
          stop: stopExposure,
          sendHandoff,
          transport: "live_share",
        };
      },
    });

    const view = await h.host.start(startRequest({ handoffCapability: "cap-1" }));
    expect(view).toMatchObject({
      state: "live",
      browser_location: { kind: "virtual", url: "https://share.test/s/zero-url-handoff/" },
    });

    try {
      await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
      h.setStatus({ ...CLAIMED, finished: true });
      expect(reachedChannels).toBeTypeOf("function");
      reachedChannels?.();
      await vi.waitFor(() => expect(stopExposure).toHaveBeenCalledTimes(1));
    } finally {
      releasePoll();
      await h.host.shutdown();
    }
    expect(fetchHandoff).toHaveBeenCalledTimes(1);
    expect(sendHandoff).toHaveBeenCalledWith(oneTimeHandoff);
    expect(events).toEqual([`sendHandoff:${oneTimeHandoff}`, "stopExposure"]);

    // Expiry must NOT fire handoff.
    const expirySendHandoff = vi.fn(() => true);
    const expiryStop = vi.fn(async () => undefined);
    const h2 = harness({
      handoffGraceMs: 10,
      expose: async () => ({
        kind: "exposed",
        url: "https://share.test/s/expired/",
        stop: expiryStop,
        sendHandoff: expirySendHandoff,
        transport: "live_share",
      }),
    });
    h2.setStatus({ status: "expired" });
    await h2.host.start(startRequest());
    await vi.waitFor(() => expect(expiryStop).toHaveBeenCalledTimes(1));
    expect(expirySendHandoff).not.toHaveBeenCalled();
  });

  it("applies callerHasDisplay before opening the ceremony tab so an SSH caller never requests a foreground window from a desktop broker", async () => {
    const openCalls: Array<{
      url: string;
      options?: { background?: boolean; callerHasDisplay?: boolean };
    }> = [];
    const h = harness({
      openTab: async (url, options) => {
        openCalls.push({ url, ...(options !== undefined ? { options } : {}) });
        return fakeCeremonyTab();
      },
      expose: async () => ({
        kind: "exposed",
        url: "https://share.test/s/ssh-caller/",
        stop: vi.fn(async () => undefined),
        sendHandoff: vi.fn(() => true),
        transport: "live_share",
      }),
    });

    await h.host.start(startRequest({ callerHasDisplay: false }));
    expect(openCalls).toEqual([
      {
        url: CONFIRM_URL,
        options: { background: true, callerHasDisplay: false },
      },
    ]);
    await h.host.shutdown();

    openCalls.length = 0;
    const hDesktop = harness({
      openTab: async (url, options) => {
        openCalls.push({ url, ...(options !== undefined ? { options } : {}) });
        return fakeCeremonyTab();
      },
      expose: async () => ({ kind: "already_visible", reason: "local desktop" }),
    });
    await hDesktop.host.start(startRequest({ callerHasDisplay: true }));
    expect(openCalls).toEqual([
      {
        url: CONFIRM_URL,
        options: { background: false, callerHasDisplay: true },
      },
    ]);
    await hDesktop.host.shutdown();

    // Verify `operatorCeremonyTab` forwards both `background: true` and `callerHasDisplay: false`
    // into `operator.open` for an SSH caller talking to a desktop broker.
    const openSpy = vi.fn(async () => ({ sessionId: "ssh-sess-1", observation: {} }));
    const mockOp = {
      open: openSpy,
      rpc: vi.fn(async () => ({ rpcVersion: 1, ok: true, result: {}, receipt: {} })),
      ceremonyFetchText: vi.fn(async () => null),
      ceremonyReadProviderIdentities: vi.fn(async () => null),
      closeSession: vi.fn(async () => ({ closed: true })),
      disconnect: vi.fn(async () => undefined),
    };
    const sshTab = await operatorCeremonyTab(mockOp as never)(CONFIRM_URL, {
      background: true,
      callerHasDisplay: false,
    });
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "connect-ceremony" }),
      {
        serviceUrl: CONFIRM_URL,
        ceremony: true,
        repl: true,
        background: true,
        callerHasDisplay: false,
      },
      expect.any(String),
    );
    await sshTab.close();
  });

  it("registers short ceremony URL on start, refreshes on tunnel recovery, and falls back to raw exposure.url on API error", async () => {
    const rawUrl1 =
      "https://bundle-utah-libraries-porcelain.trycloudflare.com/s/xzQwvznvazBc5kR7_7MTHeMDAvLus12kCQbEHxsJdY4/";
    const rawUrl2 =
      "https://cobalt-river-lantern-maple.trycloudflare.com/s/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg/";
    const shortUrl = "https://trustysquire.ai/c/aB3dE5fG7h";

    let triggerRecovered: ((url: string) => void) | undefined;
    const registeredCalls: Array<{
      apiBase: string;
      setupCode: string;
      capability: string;
      upstreamUrl: string;
    }> = [];
    const h = harness({
      expose: async ({ onTunnelRecovered }) => {
        triggerRecovered = onTunnelRecovered;
        return { kind: "exposed", url: rawUrl1, stop: vi.fn(async () => undefined) };
      },
      registerShareUrl: async (apiBase, setupCode, capability, upstreamUrl) => {
        registeredCalls.push({ apiBase, setupCode, capability, upstreamUrl });
        return shortUrl;
      },
    });

    const view = await h.host.start(startRequest({ handoffCapability: "cap-secret-1" }));
    expect(view).toMatchObject({
      state: "live",
      browser_location: { kind: "virtual", url: shortUrl },
    });
    expect(registeredCalls).toEqual([
      {
        apiBase: "https://api.invalid",
        setupCode: "code-1",
        capability: "cap-secret-1",
        upstreamUrl: rawUrl1,
      },
    ]);

    // Tunnel recovery re-registers the new upstream URL under the same short URL.
    expect(triggerRecovered).toBeDefined();
    triggerRecovered!(rawUrl2);
    await vi.waitFor(() => expect(registeredCalls).toHaveLength(2));
    expect(registeredCalls[1]).toEqual({
      apiBase: "https://api.invalid",
      setupCode: "code-1",
      capability: "cap-secret-1",
      upstreamUrl: rawUrl2,
    });
    expect(h.host.current()).toMatchObject({
      state: "live",
      browser_location: { kind: "virtual", url: shortUrl },
    });
    await h.host.shutdown();

    // Older API / transient error falls back cleanly to raw exposure.url.
    const hFallback = harness({
      expose: async () => ({ kind: "exposed", url: rawUrl1, stop: vi.fn(async () => undefined) }),
      registerShareUrl: async () => {
        throw new Error("HTTP 404");
      },
    });
    const fallbackView = await hFallback.host.start(
      startRequest({ handoffCapability: "cap-secret-2" }),
    );
    expect(fallbackView).toMatchObject({
      state: "live",
      browser_location: { kind: "virtual", url: rawUrl1 },
    });
    await hFallback.host.shutdown();
  });

  it("exposeCeremonyDisplay forwards onTunnelRecovered to tab.startLiveShare", async () => {
    const onTunnelRecovered = vi.fn();
    const startLiveShare = vi.fn(async () => ({
      url: "https://share.test/s/tok-abc/",
      stop: vi.fn(async () => undefined),
      sendHandoff: vi.fn(() => true),
    }));
    const tab = fakeCeremonyTab(startLiveShare);
    await exposeCeremonyDisplay(
      {
        profileDir: "/profiles/test",
        callerHasDisplay: false,
        confirmUrl: CONFIRM_URL,
        tab,
        onExpired: vi.fn(),
        onTunnelRecovered,
      },
      { platform: "linux", checkAlreadyVisible: () => ({ visible: false }) },
    );
    expect(startLiveShare).toHaveBeenCalledWith(
      expect.objectContaining({ onTunnelRecovered }),
    );
  });

  it("registerInstallShareUrl posts with X-Handoff-Capability and returns null on 404/5xx/network error", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), ...(init !== undefined ? { init } : {}) });
      return new Response(JSON.stringify({ short_url: "https://trustysquire.ai/c/AbCdEf1234" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const ok = await registerInstallShareUrl(
      "https://api.example.test/",
      "setup-1",
      "cap-1",
      "https://tunnel.trycloudflare.com/s/token1234567890abcdef/",
      okFetch,
    );
    expect(ok).toBe("https://trustysquire.ai/c/AbCdEf1234");
    expect(calls[0]?.url).toBe("https://api.example.test/v1/mcp/install/setup-1/share-url");
    expect(calls[0]?.init?.headers).toMatchObject({ "x-handoff-capability": "cap-1" });

    const notFound = await registerInstallShareUrl(
      "https://api.example.test",
      "setup-1",
      "cap-1",
      "https://tunnel.trycloudflare.com/s/token1234567890abcdef/",
      (async () => new Response("not found", { status: 404 })) as typeof fetch,
    );
    expect(notFound).toBeNull();

    const networkErr = await registerInstallShareUrl(
      "https://api.example.test",
      "setup-1",
      "cap-1",
      "https://tunnel.trycloudflare.com/s/token1234567890abcdef/",
      (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    );
    expect(networkErr).toBeNull();
  });

  it("queues tunnel recovery during initial registration, serializes updates, and retries transient refresh failures", async () => {
    const rawUrl1 =
      "https://one-alpha-beta-gamma.trycloudflare.com/s/1111111111111111111111111111111111111111111/";
    const rawUrl2 =
      "https://two-alpha-beta-gamma.trycloudflare.com/s/2222222222222222222222222222222222222222222/";
    const rawUrl3 =
      "https://three-alpha-beta-gamma.trycloudflare.com/s/3333333333333333333333333333333333333333333/";
    const rawUrl4 =
      "https://four-alpha-beta-gamma.trycloudflare.com/s/4444444444444444444444444444444444444444444/";
    const shortUrl = "https://trustysquire.ai/c/aB3dE5fG7h";

    let triggerRecovered: ((url: string) => void) | undefined;
    let releaseInitial!: () => void;
    const initialStarted = new Promise<void>((resolve) => {
      // resolved when first registerShareUrl call enters
      void resolve;
    });
    void initialStarted;
    let inFlight = 0;
    let maxConcurrent = 0;
    const attempts: string[] = [];
    let rawUrl3FailuresRemaining = 2;
    let resolveFirstEntered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      resolveFirstEntered = resolve;
    });

    const h = harness({
      shareRetryIntervalMs: 1,
      expose: async ({ onTunnelRecovered }) => {
        triggerRecovered = onTunnelRecovered;
        return { kind: "exposed", url: rawUrl1, stop: vi.fn(async () => undefined) };
      },
      registerShareUrl: async (_apiBase, _setupCode, _cap, upstreamUrl) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        attempts.push(upstreamUrl);
        try {
          if (attempts.length === 1) {
            resolveFirstEntered();
            await new Promise<void>((resolve) => {
              releaseInitial = resolve;
            });
            return shortUrl;
          }
          if (upstreamUrl === rawUrl3 && rawUrl3FailuresRemaining > 0) {
            rawUrl3FailuresRemaining -= 1;
            // While retry #1 is in flight, queue an even newer recovery (rawUrl4)
            if (rawUrl3FailuresRemaining === 0) {
              triggerRecovered!(rawUrl4);
            }
            return null;
          }
          return shortUrl;
        } finally {
          inFlight -= 1;
        }
      },
    });

    const startPromise = h.host.start(startRequest({ handoffCapability: "cap-secret-recovery" }));
    await firstEntered;
    // Tunnel recovers WHILE initial registration for rawUrl1 is still in flight (`live === null`).
    triggerRecovered!(rawUrl2);
    releaseInitial();

    const view = await startPromise;
    expect(view).toMatchObject({
      state: "live",
      browser_location: { kind: "virtual", url: shortUrl },
    });
    // Both rawUrl1 and startup-recovered rawUrl2 were registered in order before start resolved.
    expect(attempts).toEqual([rawUrl1, rawUrl2]);

    // Later recovery hits transient failures and a newer recovery supersedes it;
    // retries stay serialized and converge on rawUrl4.
    triggerRecovered!(rawUrl3);
    await vi.waitFor(() => expect(attempts.at(-1)).toBe(rawUrl4));
    expect(maxConcurrent).toBe(1);
    expect(attempts).toEqual([rawUrl1, rawUrl2, rawUrl3, rawUrl3, rawUrl4]);
    await h.host.shutdown();
  });

  it("reports per-ceremony terminal outcomes for completed, expired-after-claim, failed session write, and failed agent-config write", async () => {
    // 1. Completed: claim + session + agent config + Finish
    const hOk = harness();
    await hOk.host.start(startRequest());
    hOk.setStatus({ ...CLAIMED, finished: true });
    await vi.waitFor(() => expect(hOk.host.current()).toEqual({ state: "none" }));
    expect(await hOk.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "completed",
      reason: "finished",
    });

    // 2. Expired after claim without Finish (must NOT report completed)
    const hExpiredAfterClaim = harness();
    await hExpiredAfterClaim.host.start(startRequest());
    hExpiredAfterClaim.setStatus({ ...CLAIMED, finished: false });
    await vi.waitFor(() => expect(hExpiredAfterClaim.finalize).toHaveBeenCalledTimes(1));
    hExpiredAfterClaim.setStatus({ status: "expired" });
    await vi.waitFor(() => expect(hExpiredAfterClaim.host.current()).toEqual({ state: "none" }));
    expect(
      await hExpiredAfterClaim.host.call({ action: "get", confirmUrl: CONFIRM_URL }),
    ).toMatchObject({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "expired",
    });

    // 3. Failed session write before ceremony expires
    const hFailedSession = harness({
      finalize: vi.fn(async () => {
        throw new Error("EACCES session.json");
      }),
    });
    await hFailedSession.host.start(startRequest());
    hFailedSession.setStatus({ ...CLAIMED, finished: true });
    await vi.waitFor(() => expect(hFailedSession.deps.finalize).toHaveBeenCalled());
    hFailedSession.setStatus({ status: "expired" });
    await vi.waitFor(() => expect(hFailedSession.host.current()).toEqual({ state: "none" }));
    expect(await hFailedSession.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "failed",
      reason: "EACCES session.json",
    });

    // 4. Failed agent-config write for a late-joining agent before ceremony expires
    const writeAgentConfigs = vi.fn(async () => {
      throw new Error("EACCES claude.json");
    });
    const hFailedConfig = harness({ writeAgentConfigs });
    await hFailedConfig.host.start(startRequest());
    hFailedConfig.setStatus({ ...CLAIMED, finished: false });
    await vi.waitFor(() => expect(hFailedConfig.finalize).toHaveBeenCalledTimes(1));
    await expect(
      hFailedConfig.host.call({
        action: "join",
        agentConfigs: [{ target: "claude-code", agentIdentity: "claude-code" }],
      }),
    ).rejects.toThrow("EACCES claude.json");
    hFailedConfig.setStatus({ status: "delivered", finished: true });
    await vi.waitFor(() => expect(writeAgentConfigs.mock.calls.length).toBeGreaterThanOrEqual(2));
    // Ceremony must NOT settle as completed while the joined config write is failing.
    expect(hFailedConfig.host.current()).not.toEqual({ state: "none" });
    hFailedConfig.setStatus({ status: "expired" });
    await vi.waitFor(() => expect(hFailedConfig.host.current()).toEqual({ state: "none" }));
    expect(await hFailedConfig.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
      state: "settled",
      confirm_url: CONFIRM_URL,
      outcome: "failed",
      reason: "EACCES claude.json",
    });
  });

  it("keeps the ceremony visible to its waiter while Finish tab cleanup is held open", async () => {
    let cleanupEntered!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      cleanupEntered = resolve;
    });
    let releaseCleanup!: () => void;

    const h = harness({
      openTab: async () => ({
        navigate: async () => undefined,
        observe: async () => [],
        click: async () => undefined,
        fetchText: async () => null,
        close: async () => {
          cleanupEntered();
          await new Promise<void>((resolve) => {
            releaseCleanup = resolve;
          });
        },
      }),
    });

    await h.host.start(startRequest());
    h.setStatus({ ...CLAIMED, finished: true });
    await cleanupStarted;

    // While tab.close() is still pending, bare current() sees `none`, but a
    // waiter polling with confirmUrl MUST still see `live` (never a `none` gap).
    expect(h.host.current()).toEqual({ state: "none" });
    expect(await h.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toMatchObject({
      state: "live",
      confirm_url: CONFIRM_URL,
    });

    releaseCleanup();
    await vi.waitFor(async () => {
      expect(await h.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
        state: "settled",
        confirm_url: CONFIRM_URL,
        outcome: "completed",
        reason: "finished",
      });
    });
  });

  it("waits for a joiner's agent-config write started during handoff before recording final settlement", async () => {
    let handoffEntered!: () => void;
    const handoffStarted = new Promise<void>((resolve) => {
      handoffEntered = resolve;
    });
    let releaseHandoff!: () => void;
    let joinWriteEntered!: () => void;
    const joinWriteStarted = new Promise<void>((resolve) => {
      joinWriteEntered = resolve;
    });
    let releaseJoinWrite!: () => void;

    const writeAgentConfigs = vi.fn(async () => {
      joinWriteEntered();
      await new Promise<void>((resolve) => {
        releaseJoinWrite = resolve;
      });
    });

    const h = harness({
      handoffGraceMs: 0,
      writeAgentConfigs,
      fetchHandoff: async () => {
        handoffEntered();
        await new Promise<void>((resolve) => {
          releaseHandoff = resolve;
        });
        return { kind: "ok", handoffUrl: "https://trustysquire.ai/install/channels?handoff=ok" };
      },
    });

    await h.host.start(startRequest({ handoffCapability: "cap-join-during-handoff" }));
    h.setStatus({ ...CLAIMED, finished: true });
    await handoffStarted;

    // A second caller joins while handoff is pending; its config write stays in flight past handoff.
    const joinPromise = h.host.call({
      action: "join",
      agentConfigs: [{ target: "claude-code", agentIdentity: "claude-code" }],
    });
    await joinWriteStarted;

    // Handoff completes and enters end() while the joiner's write is still pending.
    releaseHandoff();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await h.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toMatchObject({
      state: "live",
      confirm_url: CONFIRM_URL,
    });

    // Now the joiner's config write succeeds after handoff — settlement MUST be completed.
    releaseJoinWrite();
    await joinPromise;
    await vi.waitFor(async () => {
      expect(await h.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
        state: "settled",
        confirm_url: CONFIRM_URL,
        outcome: "completed",
        reason: "finished",
      });
    });
  });

  it("publishes expired at the pairing deadline even when a joiner's agent-config write is still pending", async () => {
    const releasers: Array<() => void> = [];
    let joinWriteEntered!: () => void;
    const joinWriteStarted = new Promise<void>((resolve) => {
      joinWriteEntered = resolve;
    });
    let joinWriteReleased = false;

    const writeAgentConfigs = vi.fn(async () => {
      joinWriteEntered();
      await new Promise<void>((resolve) => {
        releasers.push(() => {
          joinWriteReleased = true;
          resolve();
        });
      });
    });

    const h = harness({
      handoffGraceMs: 0,
      writeAgentConfigs,
    });

    await h.host.start(startRequest({ ttlMs: 120 }));
    h.setStatus({ ...CLAIMED, finished: false });
    await vi.waitFor(() => expect(h.finalize).toHaveBeenCalledTimes(1));

    // A joining caller's config write hangs past the pairing deadline.
    const joinPromise = h.host.call({
      action: "join",
      agentConfigs: [{ target: "claude-code", agentIdentity: "claude-code" }],
    });
    await joinWriteStarted;

    // Without releasing the stalled write, the ceremony MUST publish `expired` once
    // the pairing deadline passes so the CLI waiter never hangs past expiry.
    await vi.waitFor(
      async () => {
        expect(await h.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
          state: "settled",
          confirm_url: CONFIRM_URL,
          outcome: "expired",
          reason: "the pairing window closed",
        });
      },
      { timeout: 2_000 },
    );
    expect(joinWriteReleased).toBe(false);
    expect(writeAgentConfigs).toHaveBeenCalledTimes(1);

    // Even the joining call unblocks once the pairing deadline passes.
    await joinPromise;
    expect(joinWriteReleased).toBe(false);

    for (const release of releasers) release();

    // Also verify the Finish path: if Finish enters teardown while a joiner's
    // config write is pending, teardown stops waiting at the pairing deadline
    // and publishes `expired` before the write is released.
    const finishReleasers: Array<() => void> = [];
    let finishJoinEntered!: () => void;
    const finishJoinStarted = new Promise<void>((resolve) => {
      finishJoinEntered = resolve;
    });
    let finishJoinReleased = false;
    let handoffEntered!: () => void;
    const handoffStarted = new Promise<void>((resolve) => {
      handoffEntered = resolve;
    });
    let releaseHandoff!: () => void;
    const handoffGate = new Promise<void>((resolve) => {
      releaseHandoff = resolve;
    });

    const hFinish = harness({
      handoffGraceMs: 0,
      fetchHandoff: vi.fn(async () => {
        handoffEntered();
        await handoffGate;
        return { kind: "ok" as const, handoffUrl: "https://trustysquire.ai/install/channels?handoff=ok" };
      }),
      writeAgentConfigs: vi.fn(async () => {
        finishJoinEntered();
        await new Promise<void>((resolve) => {
          finishReleasers.push(() => {
            finishJoinReleased = true;
            resolve();
          });
        });
      }),
    });

    await hFinish.host.start(
      startRequest({ ttlMs: 140, handoffCapability: "cap-expire-during-finish" }),
    );
    hFinish.setStatus({ ...CLAIMED, finished: true });
    await handoffStarted;

    const finishJoinPromise = hFinish.host.call({
      action: "join",
      agentConfigs: [{ target: "claude-code", agentIdentity: "claude-code" }],
    });
    await finishJoinStarted;
    releaseHandoff();

    await vi.waitFor(
      async () => {
        expect(await hFinish.host.call({ action: "get", confirmUrl: CONFIRM_URL })).toEqual({
          state: "settled",
          confirm_url: CONFIRM_URL,
          outcome: "expired",
          reason: "the pairing window closed",
        });
      },
      { timeout: 2_000 },
    );
    expect(finishJoinReleased).toBe(false);
    await finishJoinPromise;
    for (const release of finishReleasers) release();
  });

  it("rejects a stale Goose config write released after ceremony expiry so a newer account binding survives", async () => {
    const dir = await mkdtemp(join(tmpdir(), "squire-goose-stale-write-"));
    const gooseConfigPath = join(dir, "goose", "config.yaml");
    const gooseSkillPath = join(dir, "goose", "skills", "trusty-squire", "SKILL.md");
    const goosePlan = {
      target: "goose" as const,
      configPath: gooseConfigPath,
      skillPath: gooseSkillPath,
      agentIdentity: "goose",
    };

    try {
      // Sub-case 1: Held write inside writeAgentConfigs before writeCeremonyAgentConfigs commits.
      let firstWriteEntered!: () => void;
      const firstWriteStarted = new Promise<void>((resolve) => {
        firstWriteEntered = resolve;
      });
      let releaseFirstWrite!: () => void;
      const firstWriteGate = new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      });
      let firstWriteFinished!: () => void;
      const firstWriteDone = new Promise<void>((resolve) => {
        firstWriteFinished = resolve;
      });

      let heldFirst = false;
      const finalize = vi.fn<CeremonyHostDeps["finalize"]>(async (plan, claim) => {
        const session: SessionData = {
          api_base_url: plan.baseSession.api_base_url,
          saved_at: plan.baseSession.saved_at,
          agent_session_token: claim.token,
          account_id: claim.account_id,
        };
        await writeCeremonyAgentConfigs(plan.agentConfigs, session);
        return session;
      });
      const h = harness({
        handoffGraceMs: 0,
        finalize,
        writeAgentConfigs: vi.fn(async (configs, session) => {
          if (!heldFirst && session.account_id === "acct-old") {
            heldFirst = true;
            firstWriteEntered();
            await firstWriteGate;
            try {
              await writeCeremonyAgentConfigs(configs, session);
            } finally {
              firstWriteFinished();
            }
            return;
          }
          await writeCeremonyAgentConfigs(configs, session);
        }),
      });

      const confirmOld = "https://trustysquire.ai/install?token=goose-old-1";
      const confirmNew = "https://trustysquire.ai/install?token=goose-new-2";

      await h.host.start(
        startRequest({
          confirmUrl: confirmOld,
          setupCode: "goose-old-1",
          ttlMs: 120,
          finalize: {
            ...startRequest().finalize,
            agentConfigs: [],
          },
        }),
      );
      h.setStatus({
        status: "claimed",
        agent_session_token: "tok-old",
        account_id: "acct-old",
        finished: false,
      });
      await vi.waitFor(() => expect(finalize).toHaveBeenCalledTimes(1));

      const joinOldPromise = h.host.call({
        action: "join",
        agentConfigs: [goosePlan],
      });
      await firstWriteStarted;

      // First ceremony reports expired promptly while the Goose write is still held open.
      await vi.waitFor(
        async () => {
          expect(await h.host.call({ action: "get", confirmUrl: confirmOld })).toEqual({
            state: "settled",
            confirm_url: confirmOld,
            outcome: "expired",
            reason: "the pairing window closed",
          });
        },
        { timeout: 2_000 },
      );
      await joinOldPromise;

      // Second ceremony completes for a newer account and writes Goose config.
      h.setStatus({ status: "pending" });
      await h.host.start(
        startRequest({
          confirmUrl: confirmNew,
          setupCode: "goose-new-2",
          ttlMs: 5_000,
          finalize: {
            ...startRequest().finalize,
            agentConfigs: [goosePlan],
          },
        }),
      );
      h.setStatus({
        status: "claimed",
        agent_session_token: "tok-new",
        account_id: "acct-new",
        finished: true,
      });
      await vi.waitFor(
        async () => {
          expect(await h.host.call({ action: "get", confirmUrl: confirmNew })).toEqual({
            state: "settled",
            confirm_url: confirmNew,
            outcome: "completed",
            reason: "finished",
          });
        },
        { timeout: 2_000 },
      );

      const readGooseAccount = async (): Promise<string | undefined> => {
        const parsed = yamlParse(await readFile(gooseConfigPath, "utf8")) as {
          extensions?: { squire?: { envs?: Record<string, string> } };
        };
        return parsed.extensions?.squire?.envs?.TRUSTY_SQUIRE_ACCOUNT_ID;
      };
      expect(await readGooseAccount()).toBe("acct-new");

      // Release the stale write from the expired ceremony and confirm Goose stays
      // bound to the newer account.
      releaseFirstWrite();
      await firstWriteDone;
      expect(await readGooseAccount()).toBe("acct-new");

      // Sub-case 2: Direct AGENTS.goose.writeConfig with an already-aborted signal
      // rejects at commit time and leaves no temporary files behind.
      const aborted = new AbortController();
      aborted.abort(new Error("ceremony expired"));
      await expect(
        AGENTS.goose.writeConfig({
          configPath: gooseConfigPath,
          command: "npx",
          args: ["-y", "@trusty-squire/mcp@latest", "server"],
          env: { TRUSTY_SQUIRE_ACCOUNT_ID: "acct-stale" },
          signal: aborted.signal,
        }),
      ).rejects.toThrow("ceremony expired");
      expect(await readGooseAccount()).toBe("acct-new");
      const files = await readdir(join(dir, "goose"));
      expect(files.filter((name) => name.includes(".tmp-"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serializes atomic config renames so an in-flight expired Goose rename cannot overwrite a newer account binding", async () => {
    const dir = await mkdtemp(join(tmpdir(), "squire-goose-rename-race-"));
    const gooseConfigPath = join(dir, "goose", "config.yaml");
    const gooseSkillPath = join(dir, "goose", "skills", "trusty-squire", "SKILL.md");
    const goosePlan = {
      target: "goose" as const,
      configPath: gooseConfigPath,
      skillPath: gooseSkillPath,
      agentIdentity: "goose",
    };

    const origRename = fsPromises.rename.bind(fsPromises);
    let firstRenameEntered!: () => void;
    const firstRenameStarted = new Promise<void>((resolve) => {
      firstRenameEntered = resolve;
    });
    let releaseFirstRename!: () => void;
    const firstRenameGate = new Promise<void>((resolve) => {
      releaseFirstRename = resolve;
    });
    let firstRenameReleased = false;
    let gooseRenameCalls = 0;

    const renameSpy = vi.spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
      if (String(newPath) === gooseConfigPath) {
        gooseRenameCalls += 1;
        if (gooseRenameCalls === 1) {
          firstRenameEntered();
          await firstRenameGate;
        }
      }
      return await origRename(oldPath, newPath);
    });

    try {
      const finalize = vi.fn<CeremonyHostDeps["finalize"]>(async (plan, claim) => {
        const session: SessionData = {
          api_base_url: plan.baseSession.api_base_url,
          saved_at: plan.baseSession.saved_at,
          agent_session_token: claim.token,
          account_id: claim.account_id,
        };
        await writeCeremonyAgentConfigs(plan.agentConfigs, session);
        return session;
      });
      const h = harness({
        handoffGraceMs: 0,
        finalize,
        writeAgentConfigs: writeCeremonyAgentConfigs,
      });

      const confirmOld = "https://trustysquire.ai/install?token=rename-old-1";
      const confirmNew = "https://trustysquire.ai/install?token=rename-new-2";

      await h.host.start(
        startRequest({
          confirmUrl: confirmOld,
          setupCode: "rename-old-1",
          ttlMs: 120,
          finalize: {
            ...startRequest().finalize,
            agentConfigs: [],
          },
        }),
      );
      h.setStatus({
        status: "claimed",
        agent_session_token: "tok-old",
        account_id: "acct-old",
        finished: false,
      });
      await vi.waitFor(() => expect(finalize).toHaveBeenCalledTimes(1));

      const joinOldPromise = h.host.call({
        action: "join",
        agentConfigs: [goosePlan],
      });
      await firstRenameStarted;

      // Expiry reporting must not wait on the stalled rename queue.
      await vi.waitFor(
        async () => {
          expect(await h.host.call({ action: "get", confirmUrl: confirmOld })).toEqual({
            state: "settled",
            confirm_url: confirmOld,
            outcome: "expired",
            reason: "the pairing window closed",
          });
        },
        { timeout: 2_000 },
      );
      expect(firstRenameReleased).toBe(false);
      await joinOldPromise;

      // A queued cancelled write must abort promptly without waiting for the
      // stalled rename and must never invoke fs.rename after the slot clears.
      const queuedCancel = new AbortController();
      const cancelledWrite = AGENTS.goose.writeConfig({
        configPath: gooseConfigPath,
        command: "npx",
        args: ["-y", "@trusty-squire/mcp@latest", "server"],
        env: { TRUSTY_SQUIRE_ACCOUNT_ID: "acct-cancelled" },
        signal: queuedCancel.signal,
      });
      await vi.waitFor(async () => {
        const tmps = (await readdir(join(dir, "goose"))).filter((n) => n.includes(".tmp-"));
        expect(tmps.length).toBeGreaterThanOrEqual(2);
      });
      queuedCancel.abort(new Error("cancelled while queued"));
      await expect(cancelledWrite).rejects.toThrow("cancelled while queued");

      // Start the second ceremony for a newer account while the first rename is
      // still stalled; its rename queues behind the in-flight rename.
      h.setStatus({ status: "pending" });
      await h.host.start(
        startRequest({
          confirmUrl: confirmNew,
          setupCode: "rename-new-2",
          ttlMs: 5_000,
          finalize: {
            ...startRequest().finalize,
            agentConfigs: [goosePlan],
          },
        }),
      );
      h.setStatus({
        status: "claimed",
        agent_session_token: "tok-new",
        account_id: "acct-new",
        finished: true,
      });
      await vi.waitFor(() => expect(finalize).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => {
        const tmps = (await readdir(join(dir, "goose"))).filter((n) => n.includes(".tmp-"));
        expect(tmps.length).toBeGreaterThanOrEqual(2);
      });
      expect(gooseRenameCalls).toBe(1);

      // Release the stalled first rename; the newer ceremony's rename runs next
      // and wins.
      firstRenameReleased = true;
      releaseFirstRename();

      await vi.waitFor(
        async () => {
          expect(await h.host.call({ action: "get", confirmUrl: confirmNew })).toEqual({
            state: "settled",
            confirm_url: confirmNew,
            outcome: "completed",
            reason: "finished",
          });
        },
        { timeout: 2_000 },
      );

      expect(gooseRenameCalls).toBe(2);
      const parsed = yamlParse(await readFile(gooseConfigPath, "utf8")) as {
        extensions?: { squire?: { envs?: Record<string, string> } };
      };
      expect(parsed.extensions?.squire?.envs?.TRUSTY_SQUIRE_ACCOUNT_ID).toBe("acct-new");
      const leftover = (await readdir(join(dir, "goose"))).filter((n) => n.includes(".tmp-"));
      expect(leftover).toEqual([]);
    } finally {
      if (!firstRenameReleased) releaseFirstRename();
      renameSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
