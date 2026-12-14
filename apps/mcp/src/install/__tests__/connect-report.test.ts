// Pure classifier for connect's machine-readable report. Every reachable
// state is a typed value; human sentences render from the same object.

import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, symlinkSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { acquireProfileOperationGuard } from "../../bot/profile.js";
import {
  alreadyConnectedMessage,
  beginConnectRun,
  buildConnectReport,
  connectIncompleteMessage,
  decideConnectComplete,
  emitConnectReport,
  snapshotConnectHolder,
  type ConnectHolder,
  type ConnectReportInput,
} from "../connect-report.js";

const noneHolder: ConnectHolder = { kind: "none" };
const otherHolder: ConnectHolder = { kind: "other", code: "singleton_lock", pid: 4242 };
const noBrowser = { kind: "none" as const };

it("includes the profile only on named reports", () => {
  const input = {
    outcome: { kind: "starting" as const },
    holder: noneHolder,
    browser_location: noBrowser,
  };
  expect(buildConnectReport({ ...input, profileName: "work" })).toEqual({
    ...buildConnectReport(input),
    profile_name: "work",
  });
});

function classify(
  partial: Omit<ConnectReportInput, "holder" | "browser_location"> & {
    holder?: ConnectHolder;
    browser_location?: ConnectReportInput["browser_location"];
  },
) {
  return buildConnectReport({
    holder: partial.holder ?? noneHolder,
    browser_location: partial.browser_location ?? noBrowser,
    outcome: partial.outcome,
  });
}

describe("buildConnectReport", () => {
  it("reports broker startup before the long wait as a nonterminal line", () => {
    expect(classify({ outcome: { kind: "starting" } })).toEqual({
      state: "connecting",
      terminal: false,
      reason: null,
      sign_in_url: null,
      account: null,
      holder: noneHolder,
      browser_location: noBrowser,
    });
  });

  it("does not report the shared ceremony browser as a competing holder", () => {
    const browser_location = { kind: "virtual" as const, url: "https://example.test/novnc" };
    const open = classify({
      outcome: { kind: "sign_in_open", confirm_url: "https://example.test/install" },
      holder: otherHolder,
      browser_location,
    });
    expect(open.holder).toEqual(noneHolder);
    const complete = classify({
      outcome: { kind: "ceremony_complete", account_id: "acc_1", providers: ["google"] },
      holder: otherHolder,
      browser_location,
    });
    expect(complete.holder).toEqual(noneHolder);
    expect(
      classify({ outcome: { kind: "profile_busy" }, holder: otherHolder, browser_location }).holder,
    ).toEqual(otherHolder);
  });

  it("reports a provisioned bound install as connected with informational provider metadata", () => {
    const provisioned = classify({
      outcome: { kind: "provisioned", account_id: "acc_1", providers: ["google", "github"] },
    });
    expect(provisioned).toEqual({
      state: "connected",
      terminal: true,
      reason: null,
      sign_in_url: null,
      account: { id: "acc_1", providers: ["google", "github"] },
      holder: noneHolder,
      browser_location: noBrowser,
    });

    const nonGoogleProvisioned = classify({
      outcome: { kind: "provisioned", account_id: "acc_1", providers: [] },
    });
    expect(nonGoogleProvisioned).toEqual({
      state: "connected",
      terminal: true,
      reason: null,
      sign_in_url: null,
      account: { id: "acc_1", providers: [] },
      holder: noneHolder,
      browser_location: noBrowser,
    });

    const afterCeremony = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: ["google"],
      },
    });
    expect(afterCeremony.state).toBe("connected");
    expect(afterCeremony.reason).toBeNull();
    expect(afterCeremony.account).toEqual({ id: "acc_1", providers: ["google"] });
    expect(afterCeremony.sign_in_url).toBeNull();
  });

  it("reports an in-profile claim as connected without fabricating Google providers", () => {
    const report = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: null,
        in_profile_ceremony: true,
      },
      browser_location: { kind: "virtual", url: "https://example.test/s/tok/" },
    });
    expect(report.state).toBe("connected");
    expect(report.reason).toBeNull();
    expect(report.account).toEqual({ id: "acc_1", providers: null });
  });

  it("never reports connected from an unverified machine claim", () => {
    const report = classify({
      outcome: { kind: "unverified", account_id: null },
      holder: otherHolder,
    });
    expect(report.state).toBe("busy");
    expect(report.reason).toBe("profile_unverifiable");
    expect(report.account).toBeNull();
    expect(report.sign_in_url).toBeNull();
  });

  it("settles --skip-browser and non-Google claims as connected even when providers are null or empty", () => {
    expect(decideConnectComplete(null)).toEqual({ ok: true });
    expect(decideConnectComplete([])).toEqual({ ok: true });
    expect(decideConnectComplete(["github"])).toEqual({ ok: true });

    const nullProviders = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: null,
      },
      holder: otherHolder,
    });
    expect(nullProviders.state).toBe("connected");
    expect(nullProviders.reason).toBeNull();
    expect(nullProviders.account).toEqual({ id: "acc_1", providers: null });

    // An explicitly requested --force-relogin=<provider> still fails closed if the probe failed.
    expect(decideConnectComplete(null, "github")).toEqual({ ok: false, reason: "probe_failed" });
    const scopedProbeFail = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: null,
        requested_provider: "github",
      },
      holder: otherHolder,
    });
    expect(scopedProbeFail.state).toBe("busy");
    expect(scopedProbeFail.reason).toBe("profile_unverifiable");
    expect(scopedProbeFail.account).toEqual({ id: "acc_1", providers: null });
  });

  it("puts the still-live sign-in URL in its own field, never mixed with other links", () => {
    const url = "https://trustysquire.ai/install?token=setup_only";
    const report = classify({
      outcome: { kind: "install_unclaimed", confirm_url: url },
      browser_location: { kind: "host_screen", display: ":1" },
    });
    expect(report.state).toBe("needs-sign-in");
    expect(report.reason).toBeNull();
    expect(report.sign_in_url).toBe(url);
    expect(JSON.stringify(report).match(/https:\/\//g)).toHaveLength(1);
  });

  it("keeps the sign-in URL when the skip-browser wait ran out", () => {
    const url = "https://trustysquire.ai/install?token=skip";
    const report = classify({ outcome: { kind: "install_unclaimed", confirm_url: url } });
    expect(report.state).toBe("needs-sign-in");
    expect(report.sign_in_url).toBe(url);
    expect(report.browser_location).toEqual({ kind: "none" });
  });

  // A browser that opened on the user's screen and was then closed is not
  // "no browser": the pairing token is still pending, so the run still holds
  // the one URL that finishes the job.
  it("calls a closed-or-abandoned ceremony a sign-in, not a missing browser", () => {
    const url = "https://trustysquire.ai/install?token=closed";
    const report = classify({
      outcome: { kind: "install_unclaimed", confirm_url: url },
      browser_location: { kind: "host_screen", display: ":0" },
    });
    expect(report.state).toBe("needs-sign-in");
    expect(report.sign_in_url).toBe(url);
    expect(report.browser_location).toEqual({ kind: "host_screen", display: ":0" });
  });

  it("calls a ceremony nothing could show a missing browser, URL still in hand", () => {
    const url = "https://trustysquire.ai/install?token=unreachable";
    const report = classify({
      outcome: { kind: "install_unclaimed", confirm_url: url },
      browser_location: { kind: "unreachable", reason: "no discoverable display" },
    });
    expect(report.state).toBe("no-browser");
    expect(report.sign_in_url).toBe(url);
  });

  // The central promise: a caller never meets needs-sign-in with nowhere to go.
  it("never reports needs-sign-in without the URL, for any outcome", () => {
    const outcomes: ConnectReportInput["outcome"][] = [
      { kind: "provisioned", account_id: "a", providers: ["google"] },
      { kind: "unverified", account_id: null },
      { kind: "ceremony_complete", account_id: "a", providers: null },
      { kind: "ceremony_complete", account_id: "a", providers: [] },
      {
        kind: "ceremony_complete",
        account_id: "a",
        providers: ["google"],
        requested_provider: "github",
      },
      { kind: "profile_busy" },
      { kind: "install_unclaimed", confirm_url: "https://example.test/in" },
      { kind: "sign_in_handed_off", confirm_url: "https://example.test/in" },
      { kind: "install_expired" },
      { kind: "cookie_clear_failed" },
      { kind: "run_failed" },
    ];
    for (const outcome of outcomes) {
      for (const browser_location of [
        noBrowser,
        { kind: "host_screen" as const, display: ":0" },
        { kind: "unreachable" as const, reason: "nothing to show it on" },
      ]) {
        const report = classify({ outcome, browser_location });
        if (report.state === "needs-sign-in") {
          expect(typeof report.sign_in_url, `${outcome.kind}/${browser_location.kind}`).toBe(
            "string",
          );
        }
      }
    }
  });

  it("reports busy with a holder code, not a sentence", () => {
    const report = classify({ outcome: { kind: "profile_busy" }, holder: otherHolder });
    expect(report.state).toBe("busy");
    expect(report.reason).toBeNull();
    expect(report.holder).toEqual(otherHolder);
    expect(JSON.stringify(report.holder)).not.toMatch(/already using the browser/i);
  });

  // The holder is reported as READ. A profile Squire could not verify is not
  // evidence that something holds it, and telling a caller to wait for a
  // profile nothing holds is the wait that never ends.
  it("reports the holder it observed, never a guess, on every busy outcome", () => {
    for (const outcome of [
      { kind: "profile_busy" },
      { kind: "unverified", account_id: null },
      { kind: "cookie_clear_failed" },
    ] as const) {
      expect(classify({ outcome }).holder, outcome.kind).toEqual({ kind: "none" });
      expect(classify({ outcome, holder: otherHolder }).holder, outcome.kind).toEqual(otherHolder);
    }
  });

  // A lapsed pairing token has no live URL, so it is never a needs-sign-in
  // and never puts a dead URL in sign_in_url.
  it("reports an expired install as its own reason, with no URL", () => {
    const report = classify({
      outcome: { kind: "install_expired" },
      browser_location: { kind: "host_screen", display: ":0" },
    });
    expect(report.state).toBe("no-browser");
    expect(report.reason).toBe("install_expired");
    expect(report.sign_in_url).toBeNull();
  });

  it("reports a run that failed before it could settle as no-browser", () => {
    const report = classify({ outcome: { kind: "run_failed" } });
    expect(report.state).toBe("no-browser");
    expect(report.reason).toBe("run_failed");
    expect(report.sign_in_url).toBeNull();
    expect(report.browser_location).toEqual({ kind: "none" });
  });

  it("settles skip-browser and non-Google installs as connected without provider_session_missing", () => {
    const report = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: [],
      },
    });
    expect(report.state).toBe("connected");
    expect(report.reason).toBeNull();
    expect(report.account).toEqual({ id: "acc_1", providers: [] });
  });

  // The preflight could not read the profile, but the stored session names the
  // account this machine is bound to. Intent item 3 asks which account is
  // connected when one is; that is knowable here without claiming a session.
  it("keeps the bound account on an unverifiable preflight", () => {
    const report = classify({ outcome: { kind: "unverified", account_id: "acc_1" } });
    expect(report.state).toBe("busy");
    expect(report.reason).toBe("profile_unverifiable");
    expect(report.account).toEqual({ id: "acc_1", providers: null });
  });

  // `[]` and `null` are different answers: one says the profile was read and
  // held no provider session, the other says it could not be read. Collapsing
  // them tells a caller checking `providers.includes("google")` that a live
  // session is absent when the run never looked.
  it("distinguishes a probe that saw nothing from one that could not look", () => {
    const sawNothing = classify({
      outcome: { kind: "ceremony_complete", account_id: "acc_1", providers: [] },
    });
    const couldNotLook = classify({
      outcome: { kind: "ceremony_complete", account_id: "acc_1", providers: null },
    });
    expect(sawNothing.account?.providers).toEqual([]);
    expect(couldNotLook.account?.providers).toBeNull();
  });

  // This gate makes the run print a failure and exit 1. Answering `connected`
  // on the machine channel told a caller the opposite of the exit code, and a
  // caller that asked for GitHub precisely because it needs GitHub believed it.
  it("does not say connected when the scoped provider refresh missed", () => {
    const report = classify({
      outcome: {
        kind: "ceremony_complete",
        account_id: "acc_1",
        providers: ["google"],
        requested_provider: "github",
      },
    });
    expect(report.state).toBe("no-browser");
    expect(report.reason).toBe("requested_provider_missing");
    expect(report.sign_in_url).toBeNull();
    // The ceremony landed Google and the session was written: this run knows
    // exactly which account the machine is bound to, so it says so.
    expect(report.account).toEqual({ id: "acc_1", providers: ["google"] });
  });

  it("always emits the same seven fields", () => {
    const reports = [
      classify({ outcome: { kind: "provisioned", account_id: "a", providers: ["google"] } }),
      classify({
        outcome: { kind: "install_unclaimed", confirm_url: "https://example.test/in" },
      }),
      classify({ outcome: { kind: "profile_busy" }, holder: otherHolder }),
      classify({ outcome: { kind: "run_failed" } }),
    ];
    for (const report of reports) {
      expect(Object.keys(report).sort()).toEqual(
        [
          "account",
          "browser_location",
          "holder",
          "reason",
          "sign_in_url",
          "state",
          "terminal",
        ].sort(),
      );
    }
  });
});

describe("human copy renders from the same facts", () => {
  it("renders already-connected sentences with or without warm providers", () => {
    expect(alreadyConnectedMessage(["google", "github"], "Cursor")).toBe(
      "Already connected (google + github). Cursor config refreshed.",
    );
    expect(alreadyConnectedMessage([], "Cursor")).toBe(
      "Already connected. Cursor config refreshed.",
    );
    expect(alreadyConnectedMessage(null, "Cursor")).toBe(
      "Already connected. Cursor config refreshed.",
    );
  });

  it("keeps the incomplete-reason sentences for explicit --force-relogin requests", () => {
    expect(connectIncompleteMessage("requested_provider_missing", true, "github")).toContain(
      "--skip-browser",
    );
    expect(connectIncompleteMessage("probe_failed", true)).toContain("could not be verified");
  });
});

// Chrome's SingletonLock is a symlink named `<host>-<pid>`; a crashed or
describe("snapshotConnectHolder", () => {
  function lockedProfile(pid: number): string {
    const dir = mkdtempSync(join(tmpdir(), "ts-connect-holder-"));
    symlinkSync(`${hostname()}-${pid}`, join(dir, "SingletonLock"));
    return dir;
  }

  it("reports no holder for a lock whose process is gone", () => {
    const dead = spawnSync(process.execPath, ["-e", ""]).pid;
    expect(dead).toBeGreaterThan(0);
    expect(snapshotConnectHolder(lockedProfile(dead!))).toEqual({ kind: "none" });
  });

  it("reports no holder when the profile carries no lock at all", () => {
    expect(snapshotConnectHolder(mkdtempSync(join(tmpdir(), "ts-connect-holder-")))).toEqual({
      kind: "none",
    });
  });

  // The ceremony Chrome this run launched writes the same SingletonLock a
  // foreign browser would, and it is a CHILD process, so comparing against
  // `process.pid` never caught it. Naming it `other` told a caller the profile
  // was held by another session while this very run was showing it a sign-in.
  it("does not name the browser this run launched as another session", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
    try {
      const profileDir = lockedProfile(child.pid!);
      expect(snapshotConnectHolder(profileDir)).toEqual({
        kind: "other",
        code: "singleton_lock",
        pid: child.pid,
      });
      expect(snapshotConnectHolder(profileDir, child.pid!)).toEqual({ kind: "none" });
    } finally {
      child.kill("SIGKILL");
    }
  });
});

// The report is best-effort output. A caller that closed the pipe it was
// reading (EPIPE), or a full non-blocking one (EAGAIN), must not turn a
// finished run into a crash or replace the run's real error with a write
// error — `writeSync` throws where the stream write it replaced did not.
describe("emitConnectReport", () => {
  it("does not throw when the machine channel is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "ts-connect-emit-"));
    const closed = openSync(join(dir, "sink"), "w");
    closeSync(closed);
    const original = process.stdout.fd;
    Object.defineProperty(process.stdout, "fd", {
      value: closed,
      configurable: true,
      writable: true,
    });
    beginConnectRun();
    try {
      expect(() =>
        emitConnectReport(
          buildConnectReport({
            outcome: { kind: "run_failed" },
            holder: { kind: "none" },
            browser_location: { kind: "none" },
          }),
          true,
        ),
      ).not.toThrow();
    } finally {
      Object.defineProperty(process.stdout, "fd", {
        value: original,
        configurable: true,
        writable: true,
      });
    }
  });
});

// A virtual display is only useful with the address that reaches it, and the
// line carrying it goes out while that tunnel is up.
describe("a virtual placement", () => {
  it("carries the address that reaches it", () => {
    const report = classify({
      outcome: { kind: "install_expired" },
      browser_location: { kind: "virtual", url: "https://tunnel.invalid/#p=secret" },
    });
    expect(report.browser_location).toEqual({
      kind: "virtual",
      url: "https://tunnel.invalid/#p=secret",
    });
  });
});

// The kernel lock identifies a live competing broker without a PID record.
describe("snapshotConnectHolder reads the kernel lock", () => {
  it("reports a live lock and releases it immediately", () => {
    const profileDir = mkdtempSync(join(tmpdir(), "ts-connect-lock-"));
    const lease = acquireProfileOperationGuard(profileDir);
    try {
      expect(snapshotConnectHolder(profileDir)).toEqual({
        kind: "other",
        code: "operation_lease",
      });
    } finally {
      lease.release();
    }
    expect(snapshotConnectHolder(profileDir)).toEqual({ kind: "none" });
  });
});

// Every line is complete on its own; `terminal` says whether another is coming.
describe("the non-terminal sign-in line", () => {
  it("carries the live link and is marked as not the last word", () => {
    const url = "https://trustysquire.ai/install?token=live";
    const report = classify({ outcome: { kind: "sign_in_open", confirm_url: url } });
    expect(report.state).toBe("needs-sign-in");
    expect(report.sign_in_url).toBe(url);
    expect(report.terminal).toBe(false);
  });

  // connect hands the sign-in to the broker daemon and exits: the link is still
  // live, the window is placed, and this line is the run's last word.
  it("ends a handed-off sign-in as a terminal needs-sign-in carrying the window", () => {
    const url = "https://trustysquire.ai/install?token=live";
    const browser_location = { kind: "virtual" as const, url: "https://example.test/novnc" };
    const report = classify({
      outcome: { kind: "sign_in_handed_off", confirm_url: url },
      holder: otherHolder,
      browser_location,
    });
    expect(report).toMatchObject({
      state: "needs-sign-in",
      terminal: true,
      sign_in_url: url,
      reason: null,
      browser_location,
    });
    // The broker's own Chrome serving this sign-in is not a competing holder.
    expect(report.holder).toEqual(noneHolder);
  });

  it("marks every settled outcome terminal", () => {
    const outcomes: ConnectReportInput["outcome"][] = [
      { kind: "provisioned", account_id: "a", providers: ["google"] },
      { kind: "unverified", account_id: null },
      { kind: "ceremony_complete", account_id: "a", providers: ["google"] },
      { kind: "profile_busy" },
      { kind: "install_unclaimed", confirm_url: "https://example.test/in" },
      { kind: "install_expired" },
      { kind: "cookie_clear_failed" },
      { kind: "run_failed" },
    ];
    for (const outcome of outcomes) {
      expect(classify({ outcome }).terminal, outcome.kind).toBe(true);
    }
  });
});
