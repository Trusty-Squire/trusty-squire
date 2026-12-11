import type { Browser, BrowserContext } from "playwright";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ChildProcess } from "node:child_process";
import {
  closeProfileWithProof,
  OPERATOR_BROWSER_MARKER_FLAG,
  ProfileBusyError,
  PROFILE_BUSY_MESSAGE,
  readLockHolder,
  currentProfileHolderPid,
  profileProcessIdentity,
  profileProcessIdentityState,
  profileProcessMatches,
  signalProfileHolderIfOwned,
  type ProfileCloseState,
  type ProfileProcessIdentity,
} from "./profile.js";
import {
  createOperatorBrowserMarker,
  OPERATOR_BROWSER_MARKER_ENV,
} from "./browser-launch-marker.js";
import {
  markOwnerBrowserLaunchTerminal,
  terminateOwnerBrowserLaunch,
  untrackOwnerBrowserLaunch,
} from "./owner-process-reaper.js";
import {
  activeStealthProfileValue,
  BASE_OPERATOR_LAUNCH_ARGS,
  bindOwnerBrowserLaunchBounded,
  buildBackgroundBrowserLaunchArgs,
  buildBackgroundBrowserSpawnOptions,
  buildPersistentContextIgnoreDefaultArgs,
  canSelfLaunchWithProxy,
  captureOwnedChromeProcessTreeProof,
  chromeScopeLauncherExecutable,
  closeBrowserContextWithin,
  detectChromiumChannel,
  DEVTOOLS_ACTIVE_PORT_FILE,
  getChromium,
  launchCancellablePersistentContext,
  OPERATOR_BROWSER_HEADLESS,
  ownedChromeProcessTreeState,
  parseEgressGeo,
  PERSISTENT_CONTEXT_CANCELLATION_SETTLE_MS,
  persistentProxyOptions,
  PROFILE_IDENTITY_POLL_MS,
  PROFILE_IDENTITY_PROOF_TIMEOUT_MS,
  quitBrowserGracefully,
  registerLocalBrowserLaunch,
  registerSelfManagedChrome,
  releaseOwnedChromeProcessTree,
  resolveAttachedProfileChildIdentity,
  resolveExplicitProxy,
  resolvePersistentFallbackIdentity,
  resolveSelfLaunchBinary,
  selfManagedChromes,
  signalOwnedChromeProcessTree,
  spawnLocalBrowser,
  terminateTrackedProfileChild,
  trackOwnedChromeProcessTree,
  waitForOwnedDevtoolsEndpoint,
  type EgressGeo,
  type OwnedChromeProcessTreeProof,
  type PersistentFallbackIdentityProof,
  type ProxySettings,
  type StealthProfile,
} from "./browser-process-runtime.js";
import type { RemoteLoginRig } from "./remote-login-display.js";
import type { PageDriver } from "./page-driver.js";
import { hostDisplayAcceptsConnections } from "./display-env.js";
import { prepareBrowserProtocolPolicy } from "./browser-protocol-policy.js";
import {
  stopBrowserScope,
  browserScopeIsEmpty,
  browserScopeUnit,
  linuxBrowserUsesScope,
  linuxBrowserHasSetpriv,
} from "./browser-scope.js";

const OPERATOR_BROWSER_WINDOW_SIZE = { width: 1280, height: 1024 };

/** Exclusive Chrome custody. Page setup is awaited at the original startup boundary. */
export class BrowserProcessOwner {
  // A persistent browser context backed by the user's real Chrome profile.
  context: BrowserContext | null = null;

  // Self-launch path (Turnstile-safe; see launchSelfManagedContext). When we spawn
  // Chrome ourselves and attach over CDP, these hold the child process and
  // the connected Browser so close() can tear both down.
  private childChrome: ChildProcess | null = null;

  private childChromeIdentity: ProfileProcessIdentity | null = null;

  private childChromeProcessGroup = false;

  private ownedDisplayRig: RemoteLoginRig | null = null;

  private ownedChromeProcessTreeProof: OwnedChromeProcessTreeProof | null = null;

  private operatorProcessMarker: string | null = null;

  private onChromeSpawned: ((identity: ProfileProcessIdentity) => Promise<void> | void) | null =
    null;

  private ownerLaunchTracked = false;

  private cdpBrowser: Browser | null = null;

  // True once a local browser context launched this session.
  private launchedContext = false;

  private launchedProfileHolderIdentity: ProfileProcessIdentity | null = null;

  private startPromise: Promise<void> | null = null;

  private closePromise: Promise<ProfileCloseState> | null = null;

  private startCancellationRequested = false;

  private startLaunchCommitted = false;

  private startSettled = false;

  private persistentFallbackLaunchInFlight = false;

  private persistentFallbackOwnershipMonitor: Promise<void> | null = null;

  private persistentFallbackCancellationState: ProfileCloseState | null = null;

  private resolveStartCancellation: (() => void) | null = null;

  private readonly startCancellation = new Promise<void>((resolveCancellation) => {
    this.resolveStartCancellation = resolveCancellation;
  });

  private cancelledStartReaper: Promise<void> | null = null;

  // Records the browser channel that .start() actually launched. Set
  // post-launch so telemetry can surface "this run
  // used real Chrome" vs "this run used bundled Chromium." Useful for
  // separating fingerprint regressions from network regressions when
  // a service starts failing.
  private launchedChannel: string | null = null;

  // The proxy server this run egressed through, or null for a direct
  // connection. Set by .start(); surfaced via the `proxied` getter —
  // a captcha failure behind a residential proxy is materially
  // different signal from the same failure on a raw datacenter IP.
  private proxyServer: string | null = null;

  private readonly profileDir: string;

  // Per-instance CDP endpoint override. When set, takes precedence over
  // process.env.BOT_CDP_ENDPOINT so concurrent embedded callers never mutate
  // shared process environment state.
  // Live CDP WebSocket endpoint when Chrome was self-launched or attached over
  // remote CDP, allowing Squirewright REPL sessions on the same profile to join
  // the running browser without launching a second Chrome.
  private activeCdpEndpoint: string | null = null;
  private readonly cdpEndpointOverride: string | null;

  // Per-launch egress override. null means direct egress. Explicit overrides
  // are never subject to host-network classification.
  private readonly proxyOverride: string | null;

  // When true, launch Chrome silently in the background without stealing OS
  // foreground window focus across macOS, Linux, and Windows.
  private readonly backgroundLaunch: boolean;

  // Surfaced in the run trail so operators can distinguish local headed,
  // remote, and headless launches.
  launchedMode: "headed" | "headless" | "remote" | "unknown" = "unknown";
  constructor(
    opts: { profileDir?: string; cdpEndpoint?: string; proxyUrl?: string; background?: boolean },
    private readonly pages: PageDriver,
    private readonly initializePages: (
      context: BrowserContext,
      hardened: boolean,
      remoteMode: boolean,
    ) => Promise<void>,
  ) {
    this.profileDir = opts.profileDir ?? "";
    this.cdpEndpointOverride =
      opts.cdpEndpoint !== undefined && opts.cdpEndpoint.trim().length > 0
        ? opts.cdpEndpoint.trim()
        : null;
    this.proxyOverride =
      opts.proxyUrl !== undefined && opts.proxyUrl.trim().length > 0 ? opts.proxyUrl.trim() : null;
    this.backgroundLaunch = opts.background === true;
  }

  /** Underlying Playwright/Patchright Browser handle when connected, for spawning isolated ephemeral contexts. */
  get browser(): Browser | null {
    return this.cdpBrowser ?? this.context?.browser() ?? null;
  }

  /** Live CDP WebSocket endpoint for this running browser when available. */
  get cdpEndpoint(): string | null {
    const endpoint = this.activeCdpEndpoint ?? this.cdpEndpointOverride;
    if (endpoint === null) return null;
    try {
      return this.isConnected() ? endpoint : null;
    } catch {
      return null;
    }
  }

  /** Register a hook invoked as soon as local Chrome is spawned (before CDP/page readiness). */
  setOnChromeSpawned(
    listener: ((identity: ProfileProcessIdentity) => Promise<void> | void) | null,
  ): void {
    this.onChromeSpawned = listener;
  }

  /** Verified local Chrome process identity owned by this controller, when known. */
  ownedProcessIdentity(): ProfileProcessIdentity | null {
    const base =
      this.childChromeIdentity ??
      this.launchedProfileHolderIdentity ??
      (() => {
        if (this.profileDir.length === 0) return null;
        const pid = this.childChrome?.pid ?? currentProfileHolderPid(this.profileDir);
        if (pid === null) return null;
        return profileProcessIdentity(pid, this.profileDir);
      })();
    if (base === null) return null;
    return this.operatorProcessMarker !== null && typeof base.process_group_id === "number"
      ? { ...base, process_marker: this.operatorProcessMarker }
      : base;
  }

  private resolveRemoteCdpEndpoint(): string {
    return this.cdpEndpointOverride ?? (process.env.BOT_CDP_ENDPOINT ?? "").trim();
  }

  operatorBrowserMarker(): string {
    this.operatorProcessMarker ??= createOperatorBrowserMarker();
    return this.operatorProcessMarker;
  }

  private async ownedHeadedBrowserEnvironment(): Promise<NodeJS.ProcessEnv> {
    // Real screen wins: Xvfb exists for headless hosts only. The display is
    // verified live — this daemon outlives the X session that handed it a
    // DISPLAY, and a dead one must fall back to a rig, not fail every launch.
    if (await hostDisplayAcceptsConnections()) return { ...process.env };
    if (this.ownedDisplayRig === null) {
      const { createXvfbDisplayRig, startRemoteLoginDisplay } =
        await import("./remote-login-display.js");
      const rig = createXvfbDisplayRig(OPERATOR_BROWSER_WINDOW_SIZE);
      this.ownedDisplayRig = rig;
      // Display helpers are direct children with a Linux parent-death signal.
      await startRemoteLoginDisplay(rig);
    }
    const { remoteLoginEnvironment } = await import("./remote-login-display.js");
    const rig = this.ownedDisplayRig;
    if (rig === null) throw new Error("headed operator display did not start");
    return remoteLoginEnvironment(rig, process.env);
  }

  private async teardownOwnedDisplay(): Promise<void> {
    const rig = this.ownedDisplayRig;
    this.ownedDisplayRig = null;
    if (rig === null) return;
    const { teardownRemoteLoginRig } = await import("./remote-login-display.js");
    await teardownRemoteLoginRig(rig);
  }

  private adoptOwnedChromeProcessTree(
    identity: ProfileProcessIdentity,
    processGroup: boolean,
  ): OwnedChromeProcessTreeProof | null {
    if (linuxBrowserUsesScope()) return null;
    if (
      this.ownedChromeProcessTreeProof?.identity.pid === identity.pid &&
      this.ownedChromeProcessTreeProof.identity.start_time === identity.start_time
    ) {
      return this.ownedChromeProcessTreeProof;
    }
    const tracked = selfManagedChromes.get(identity.pid);
    const proof =
      tracked?.identity.start_time === identity.start_time
        ? tracked.proof
        : trackOwnedChromeProcessTree(identity, processGroup);
    if (proof !== null && this.ownerLaunchTracked) {
      if (!bindOwnerBrowserLaunchBounded(this.operatorBrowserMarker(), proof)) {
        releaseOwnedChromeProcessTree(proof);
        throw new Error("local browser launch identity could not be bound to owner custody");
      }
    }
    if (proof !== null) this.ownedChromeProcessTreeProof = proof;
    return proof;
  }

  private signalCurrentSelfManagedChrome(
    identity: ProfileProcessIdentity,
    signal: NodeJS.Signals,
  ): boolean {
    return signalOwnedChromeProcessTree(identity, this.childChromeProcessGroup, signal, {
      ...(this.ownedChromeProcessTreeProof === null
        ? {}
        : { proof: this.ownedChromeProcessTreeProof }),
    });
  }

  // Required health gate for a live session browser. BrowserContext alone is not a
  // sufficient signal: a dead CDP transport can leave stale JS objects behind.
  isConnected(): boolean {
    const browser = this.cdpBrowser ?? this.context?.browser() ?? null;
    return browser?.isConnected() === true;
  }

  // Which browser channel the most recent .start() actually used.
  // `null` means bundled Chromium; a string like "chrome" means a
  // real installed browser of that channel. Throws if .start() hasn't
  // been called yet — there's no sensible default to return.
  get channel(): string | null {
    if (this.context === null) {
      throw new Error("BrowserController.channel read before .start()");
    }
    return this.launchedChannel;
  }

  // The proxy server the most recent .start() routed egress through,
  // or null for a direct connection. Useful telemetry alongside
  // `channel`. Throws if .start() hasn't run — same reason as channel.
  get proxied(): string | null {
    if (this.context === null) {
      throw new Error("BrowserController.proxied read before .start()");
    }
    return this.proxyServer;
  }

  // The stealth profile the most recent .start() launched under:
  // "cdp_hardened" when the patchright launcher actually loaded
  // (BOT_CDP_HARDENED set + patchright present), else "baseline". Surfaced
  // for the CaptchaEvent A/B tag. Throws before .start() — same reason
  // as channel/proxied.
  get stealthProfile(): StealthProfile {
    if (this.context === null) {
      throw new Error("BrowserController.stealthProfile read before .start()");
    }
    return activeStealthProfileValue();
  }

  get launchMode(): "headed" | "headless" | "remote" | "unknown" {
    return this.launchedMode;
  }

  // Launch Chrome ourselves and attach over CDP — the Turnstile-safe launch
  // (see the launchSelfManagedContext comment for the proof). The profile dir is the SAME shared
  // profile launchPersistentContext would use, so the OAuth session carries
  // over. Options that a default connectOverCDP context can't take at creation
  // are applied differently:
  //   • timezone  → TZ env on the child (more authentic than a CDP override)
  //   • proxy     → --proxy-server flag, with credentials applied post-connect
  //   • viewport  → --window-size (with viewport:null-equivalent: we never set
  //                 an emulated viewport on the connected context)
  //   • locale/geo/permissions → applied post-connect by start()
  private async launchSelfManagedContext(params: {
    binary: string;
    args: readonly string[];
    proxy: ProxySettings | null;
    env: NodeJS.ProcessEnv;
    window: { width: number; height: number };
  }): Promise<BrowserContext> {
    this.throwIfStartCancelled();
    // Remote-CDP attach: BOT_CDP_ENDPOINT points at a Chrome already running on
    // another host (e.g. a real-GPU Mac), reachable over Tailscale. We do NOT
    // spawn or own the binary — the remote host launched it with its own
    // profile, real GPU, and (residential) egress. Just attach over CDP. This
    // is the real-GPU path: software-WebGL output (llvmpipe) is what
    // hCaptcha-Enterprise-class anti-bot scores, and only real hardware fixes
    // the rendered-pixel fingerprint that JS spoofing can't.
    const remoteEndpoint = this.resolveRemoteCdpEndpoint();
    if (remoteEndpoint.length > 0) {
      const launcher = getChromium();
      const browser = await launcher.connectOverCDP(remoteEndpoint);
      this.cdpBrowser = browser;
      this.launchedMode = "remote";
      const ctx = browser.contexts()[0];
      if (ctx === undefined) {
        const sourceLabel =
          this.cdpEndpointOverride === null ? "BOT_CDP_ENDPOINT" : "cdpEndpoint";
        throw new Error(
          `remote Chrome (${sourceLabel}=${remoteEndpoint}) exposed no default browser context`,
        );
      }
      return ctx;
    }
    const endpoint = await (async () => {
      this.throwIfStartCancelled();
      rmSync(join(this.profileDir, DEVTOOLS_ACTIVE_PORT_FILE), { force: true });
      const dedupedExtraArgs = params.args.filter(
        (flag) =>
          flag !== "--no-first-run" &&
          flag !== "--no-default-browser-check" &&
          flag !== "--password-store=basic",
      );
      const argv = [
        "--remote-debugging-port=0",
        "--remote-debugging-address=127.0.0.1",
        `--user-data-dir=${this.profileDir}`,
        `${OPERATOR_BROWSER_MARKER_FLAG}${this.operatorBrowserMarker()}`,
        "--no-first-run",
        "--no-default-browser-check",
        ...(process.platform === "darwin" ? [] : ["--password-store=basic"]),
        ...(this.backgroundLaunch ? [] : ["--window-position=0,0"]),
        `--window-size=${params.window.width},${params.window.height}`,
        "--lang=en-US",
        ...dedupedExtraArgs,
        ...(params.proxy !== null ? [`--proxy-server=${params.proxy.server}`] : []),
        "about:blank",
      ];
      this.commitProfileLaunch();
      const spawnOpts = buildBackgroundBrowserSpawnOptions(process.platform);
      const child = spawnLocalBrowser(params.binary, argv, this.profileDir, {
        env: params.env,
        stdio: ["ignore", "ignore", "pipe"],
        // A dedicated process group gives the session a single, identity-
        // proven teardown target for Chrome plus every renderer/GPU helper.
        detached: spawnOpts.detached,
        windowsHide: spawnOpts.windowsHide,
        marker: this.operatorBrowserMarker(),
      });
      this.childChrome = child;
      this.childChromeProcessGroup =
        process.platform === "darwin" || (process.platform === "linux" && !linuxBrowserUsesScope());
      this.childChromeIdentity = linuxBrowserUsesScope()
        ? null
        : registerSelfManagedChrome(child, this.profileDir, this.childChromeProcessGroup);
      if (this.childChromeIdentity !== null) {
        this.adoptOwnedChromeProcessTree(this.childChromeIdentity, this.childChromeProcessGroup);
        await this.onChromeSpawned?.(
          typeof this.childChromeIdentity.process_group_id === "number"
            ? { ...this.childChromeIdentity, process_marker: this.operatorBrowserMarker() }
            : this.childChromeIdentity,
        );
      }
      let chromeStderr = "";
      let chromeExit = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        chromeStderr = (chromeStderr + chunk.toString("utf8")).slice(-4_000);
      });
      child.on("exit", (code, signal) => {
        chromeExit = ` exit=${code ?? "null"} signal=${signal ?? "none"}`;
      });
      if (this.startCancellationRequested) {
        await this.cancelSpawnedSelfManagedChrome(child);
        throw new Error("BrowserController start cancelled");
      }
      try {
        const endpoint = await waitForOwnedDevtoolsEndpoint(this.profileDir, 30_000, child);
        this.childChromeIdentity = linuxBrowserUsesScope()
          ? (() => {
              const pid = currentProfileHolderPid(this.profileDir);
              return pid === null ? null : profileProcessIdentity(pid, this.profileDir);
            })()
          : await resolveAttachedProfileChildIdentity(
              child,
              this.profileDir,
              this.childChromeIdentity,
              { processGroup: this.childChromeProcessGroup },
            );
        if (linuxBrowserUsesScope() && this.childChromeIdentity === null) {
          throw new Error("self-launched Chrome exited before identity was proven");
        }
        if (this.childChromeIdentity !== null) {
          this.adoptOwnedChromeProcessTree(this.childChromeIdentity, this.childChromeProcessGroup);
        }
        this.activeCdpEndpoint = endpoint;
        return endpoint;
      } catch (err) {
        if (linuxBrowserUsesScope()) {
          await stopBrowserScope(this.profileDir);
          this.childChrome = null;
          this.childChromeIdentity = null;
          throw err;
        }
        const alive =
          this.childChromeIdentity !== null &&
          profileProcessMatches(this.childChromeIdentity, this.profileDir);
        this.childChromeIdentity = await terminateTrackedProfileChild(child, this.profileDir, {
          identity: this.childChromeIdentity,
          terminate: (identity, profileDir) => {
            const signalled = signalOwnedChromeProcessTree(
              identity,
              this.childChromeProcessGroup,
              "SIGKILL",
              {
                ...(this.ownedChromeProcessTreeProof === null
                  ? {}
                  : { proof: this.ownedChromeProcessTreeProof }),
              },
            );
            signalProfileHolderIfOwned(profileDir, identity);
            return signalled;
          },
          processGroup: this.childChromeProcessGroup,
        });
        this.childChrome = null;
        this.childChromeIdentity = null;
        this.childChromeProcessGroup = false;
        const detail = chromeStderr.trim();
        throw new Error(
          `${err instanceof Error ? err.message : String(err)}; Chrome pid=${child.pid ?? "unknown"} alive=${alive ? 1 : 0}` +
            `${chromeExit}${detail.length > 0 ? `; Chrome stderr: ${detail}` : ""}`,
        );
      }
    })();
    // Use the patchright launcher's connectOverCDP — it's the exact path the
    // falsification experiment validated (its connect avoids Runtime.enable,
    // which a plain attach would emit). The anti-detection that matters here
    // is the LAUNCH (which we now own), not the connect.
    const launcher = getChromium();
    const browser = await launcher.connectOverCDP(endpoint);
    this.activeCdpEndpoint = endpoint;
    this.cdpBrowser = browser;
    const ctx = browser.contexts()[0];
    if (ctx === undefined) {
      throw new Error("self-launched Chrome exposed no default browser context");
    }
    return ctx;
  }

  private async cancelSpawnedSelfManagedChrome(child: ChildProcess): Promise<void> {
    if (linuxBrowserUsesScope()) {
      await stopBrowserScope(this.profileDir);
      if (this.childChrome === child) this.childChrome = null;
      return;
    }
    this.childChromeIdentity = await terminateTrackedProfileChild(child, this.profileDir, {
      identity: this.childChromeIdentity,
      terminate: (identity, profileDir) => {
        const signalled = signalOwnedChromeProcessTree(
          identity,
          this.childChromeProcessGroup,
          "SIGKILL",
          {
            ...(this.ownedChromeProcessTreeProof === null
              ? {}
              : { proof: this.ownedChromeProcessTreeProof }),
          },
        );
        signalProfileHolderIfOwned(profileDir, identity);
        return signalled;
      },
      processGroup: this.childChromeProcessGroup,
    });
    if (this.childChrome === child) this.childChrome = null;
    this.childChromeIdentity = null;
    this.childChromeProcessGroup = false;
  }

  async start(): Promise<void> {
    if (this.profileDir.length === 0 && this.resolveRemoteCdpEndpoint().length === 0) {
      throw new Error("BrowserController.start requires a per-session profile directory");
    }
    if (this.closePromise !== null) throw new Error("BrowserController is already closing");
    this.startPromise ??= this.startOnce();
    await this.startPromise;
  }

  private async startOnce(): Promise<void> {
    try {
      await this.startBrowser();
      if (this.startCancellationRequested) {
        await this.closeBrowser();
        throw new Error("BrowserController start cancelled");
      }
    } catch (err) {
      await this.teardownOwnedDisplay().catch(() => undefined);
      if (this.startCancellationRequested && this.persistentFallbackCancellationState === null) {
        await this.closeBrowser().catch(() => undefined);
      }
      throw err;
    } finally {
      this.startSettled = true;
    }
  }

  private throwIfStartCancelled(): void {
    if (this.startCancellationRequested) throw new Error("BrowserController start cancelled");
  }

  private commitProfileLaunch(): void {
    this.throwIfStartCancelled();
    this.startLaunchCommitted = true;
  }

  private async startBrowser(): Promise<void> {
    this.throwIfStartCancelled();
    const remoteEndpoint = this.resolveRemoteCdpEndpoint();
    const remoteMode = remoteEndpoint.length > 0;
    const channel = remoteMode ? null : await detectChromiumChannel();
    this.throwIfStartCancelled();
    this.launchedChannel = channel;
    const proxy = await this.resolveProxy();
    this.throwIfStartCancelled();
    this.proxyServer = proxy?.server ?? null;
    // Stderr so the MCP stdio transport's framing stays clean (the
    // module's existing logging convention).
    console.error(
      `[operator] launching browser channel=${channel ?? "bundled-chromium"} ` +
        `proxy=${proxy === null ? "direct" : "configured"}`,
    );
    // Remote-CDP mode (cdpEndpoint or BOT_CDP_ENDPOINT): the browser runs on a
    // REMOTE host (e.g. a Mac with a real GPU + residential egress) or an
    // embedding app's Chrome, and we attach over CDP. We do NOT spoof WebGL,
    // manage a local display, or probe egress-geo — the external browser's own
    // clock/IP/GPU are authoritative.
    if (remoteMode) {
      this.launchedMode = "remote";
      console.error(
        `[operator] REMOTE-CDP mode — attaching to ${remoteEndpoint} ` +
          `(real-host GPU + egress; local fingerprint spoof + display setup disabled)`,
      );
    }
    const browserEnv =
      remoteMode || this.backgroundLaunch
        ? { ...process.env }
        : await this.ownedHeadedBrowserEnvironment();
    if (!remoteMode && !linuxBrowserUsesScope() && !this.ownerLaunchTracked) {
      registerLocalBrowserLaunch(this.profileDir, browserEnv, this.operatorBrowserMarker());
      this.ownerLaunchTracked = true;
    }
    // T3.1: probe where this run's traffic actually exits so the
    // browser's declared timezone matches its egress IP (a US-timezone
    // browser on a foreign proxy IP is itself an anti-bot signal).
    // Done before the real launch: launchPersistentContext bakes the
    // timezone in at creation, with no way to set it afterward. Skipped in
    // remote mode — the remote host's own clock/IP are the authentic truth.
    const geo = remoteMode ? null : await this.probeEgressGeo(channel, proxy, browserEnv);
    this.throwIfStartCancelled();
    if (geo !== null) {
      console.error(
        `[operator] egress geo: timezone=${geo.timezoneId}` +
          (geo.geolocation !== undefined
            ? ` loc=${geo.geolocation.latitude},${geo.geolocation.longitude}`
            : ""),
      );
    }
    // Keep the operator browser headed on the legacy path (machine screen or
    // Xvfb), or silent headless-new when launched in background mode.
    if (!remoteMode) this.launchedMode = this.backgroundLaunch ? "headless" : "headed";

    // T3: a PERSISTENT context backed by this operator session's unique
    // profile. launchPersistentContext takes launch + context options in one
    // call.
    // Resolve the launcher first so activeStealthProfile is set before we
    // decide on executablePath below.
    const launcher = getChromium();
    const hardened = activeStealthProfileValue() === "cdp_hardened";
    // Both launchers drive real Chrome via `channel`: baseline through
    // playwright+stealth, hardened through patchright. patchright closes
    // the automation tells at the protocol layer and drives real Chrome
    // directly — so it no longer needs the bundled-chromium pin the old
    // rebrowser fork required (the pin is what crashed the OAuth flow and
    // confounded the A/B). One binary for both arms.
    this.launchedChannel = channel;
    // Launch args shared by BOTH paths (launchPersistentContext and the
    // self-launch). Background mode adds cross-platform non-focus-stealing
    // flags (`--headless=new`, muted audio, no notification popups).
    // NOTE we deliberately do NOT include Playwright's automation flags
    // (--enable-automation et al.) — on the self-launch path their ABSENCE is
    // the whole fix.
    const launchArgs: readonly string[] = this.backgroundLaunch
      ? buildBackgroundBrowserLaunchArgs({ platform: process.platform, mode: "background" })
      : BASE_OPERATOR_LAUNCH_ARGS;
    // Egress-matched geolocation permission at launch; clipboard permissions
    // are granted lazily per-origin before Copy capture or clipboard reads.
    const grantedPermissions: string[] = [
      ...(geo?.geolocation !== undefined ? ["geolocation"] : []),
    ];
    // The Turnstile-safe launch is not optional: the broker always launches
    // the binary itself and attaches over CDP when it can. The only remaining
    // fallbacks are the two the spawn genuinely cannot serve — no on-disk
    // binary for the channel, and a credentialed proxy the spawned Chrome
    // cannot authenticate — never a configuration choice.
    const selfLaunchBinary = remoteMode
      ? null
      : resolveSelfLaunchBinary(channel, () => launcher.executablePath());
    const useSelfLaunch =
      selfLaunchBinary !== null && existsSync(selfLaunchBinary) && canSelfLaunchWithProxy(proxy);
    let context: BrowserContext;
    this.throwIfStartCancelled();
    if (!remoteMode) {
      const holder = readLockHolder(this.profileDir);
      if (holder !== null && !holder.stale) throw new ProfileBusyError(PROFILE_BUSY_MESSAGE);
      await prepareBrowserProtocolPolicy(this.profileDir);
    }
    if (remoteMode || (useSelfLaunch && selfLaunchBinary !== null)) {
      if (!remoteMode) {
        console.error(
          `[operator] self-launch + connectOverCDP (Turnstile-safe launch) binary=${selfLaunchBinary}`,
        );
      }
      const selfEnv: NodeJS.ProcessEnv = {
        ...browserEnv,
        TZ: geo?.timezoneId ?? "America/New_York",
        [OPERATOR_BROWSER_MARKER_ENV]: this.operatorBrowserMarker(),
      };
      const launch = () => {
        this.throwIfStartCancelled();
        return this.launchSelfManagedContext({
          binary: selfLaunchBinary ?? "",
          args: launchArgs,
          proxy,
          env: selfEnv,
          window: OPERATOR_BROWSER_WINDOW_SIZE,
        });
      };
      context = await launch();
      try {
        if (grantedPermissions.length > 0) {
          await context.grantPermissions(grantedPermissions);
        }
        if (geo?.geolocation !== undefined) {
          await context.setGeolocation(geo.geolocation);
        }
      } catch (err) {
        console.error(
          `[operator] post-connect context setup partial: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } else {
      this.persistentFallbackLaunchInFlight = true;
      this.startPersistentFallbackOwnershipMonitor();
      const cleanupProfileHolder = async (): Promise<ProfileCloseState> => {
        if (linuxBrowserUsesScope()) {
          await stopBrowserScope(this.profileDir);
          return (await browserScopeIsEmpty(this.profileDir)) ? "closed" : "unknown";
        }
        const proof = await this.waitForPersistentFallbackIdentity();
        if (proof.state === "absent") return "closed";
        if (proof.state === "unknown") return "unknown";
        const { identity } = proof;
        const treeProof = this.adoptOwnedChromeProcessTree(identity, false);
        signalOwnedChromeProcessTree(identity, false, "SIGKILL", {
          ...(treeProof === null ? {} : { proof: treeProof }),
        });
        return (await this.waitForOwnedProfileExit(identity, treeProof)) ? "closed" : "unknown";
      };
      const cleanupCancelled = async (lateContext: BrowserContext): Promise<ProfileCloseState> => {
        if (linuxBrowserUsesScope()) {
          await closeBrowserContextWithin(lateContext, 1_000);
          await stopBrowserScope(this.profileDir);
          return (await browserScopeIsEmpty(this.profileDir)) ? "closed" : "unknown";
        }
        const proof = await this.waitForPersistentFallbackIdentity().catch(
          () => ({ state: "unknown" }) as const,
        );
        if (proof.state !== "owned") {
          await lateContext.close().catch(() => undefined);
          return proof.state === "absent" ? "closed" : "unknown";
        }
        const { identity } = proof;
        const treeProof = this.adoptOwnedChromeProcessTree(identity, false);
        const closeState = await closeProfileWithProof({
          profileDir: this.profileDir,
          identity,
          close: () => lateContext.close(),
          forceClose: () => {
            signalOwnedChromeProcessTree(identity, false, "SIGKILL", {
              ...(treeProof === null ? {} : { proof: treeProof }),
            });
            signalProfileHolderIfOwned(this.profileDir, identity);
          },
          ...(treeProof === null
            ? {}
            : { identityState: () => ownedChromeProcessTreeState(treeProof) }),
        });
        if (closeState === "closed") return closeState;
        return (await this.waitForOwnedProfileExit(identity, treeProof)) ? "closed" : "unknown";
      };
      const persistentIgnoreDefaultArgs = buildPersistentContextIgnoreDefaultArgs(process.platform);
      const outcome = await (async () => {
        try {
          return await launchCancellablePersistentContext({
            launch: (options) => launcher.launchPersistentContext(this.profileDir, options),
            options: {
              headless: this.backgroundLaunch ? true : OPERATOR_BROWSER_HEADLESS,
              env: {
                ...browserEnv,
                [OPERATOR_BROWSER_MARKER_ENV]: this.operatorBrowserMarker(),
                ...(process.platform === "linux"
                  ? {
                      TRUSTY_SQUIRE_CHROME_CONTAINMENT: linuxBrowserUsesScope()
                        ? "scope"
                        : "process_group",
                      TRUSTY_SQUIRE_CHROME_SET_PRIV: linuxBrowserHasSetpriv() ? "1" : "0",
                      TRUSTY_SQUIRE_CHROME_SCOPE_UNIT: browserScopeUnit(this.profileDir),
                      TRUSTY_SQUIRE_CHROME_BINARY: selfLaunchBinary ?? launcher.executablePath(),
                    }
                  : {}),
              },
              ...(process.platform === "linux"
                ? {
                    executablePath: chromeScopeLauncherExecutable(),
                  }
                : channel !== null
                  ? { channel }
                  : {}),
              ...persistentProxyOptions(proxy),
              ...(persistentIgnoreDefaultArgs !== undefined
                ? { ignoreDefaultArgs: persistentIgnoreDefaultArgs }
                : {}),
              args: [
                ...launchArgs,
                `${OPERATOR_BROWSER_MARKER_FLAG}${this.operatorBrowserMarker()}`,
              ],
              viewport: null,
              locale: "en-US",
              timezoneId: geo?.timezoneId ?? "America/New_York",
              ...(grantedPermissions.length > 0 ? { permissions: grantedPermissions } : {}),
              ...(geo?.geolocation !== undefined ? { geolocation: geo.geolocation } : {}),
            },
            cancellation: this.startCancellation,
            cleanupCancelled,
            cleanupRejected: cleanupProfileHolder,
          });
        } catch (error) {
          if (!this.startCancellationRequested) {
            this.persistentFallbackLaunchInFlight = false;
            throw error;
          }
          this.persistentFallbackCancellationState = await cleanupProfileHolder().catch(
            () => "unknown" as const,
          );
          this.persistentFallbackLaunchInFlight = false;
          throw new Error("BrowserController start cancelled");
        }
      })();
      if (outcome.status === "cancelled") {
        this.persistentFallbackCancellationState = outcome.closeState;
        this.persistentFallbackLaunchInFlight = false;
        throw new Error("BrowserController start cancelled");
      }
      context = outcome.value;
      if (this.startCancellationRequested) {
        this.persistentFallbackCancellationState = await cleanupCancelled(context).catch(
          () => "unknown" as const,
        );
        this.persistentFallbackLaunchInFlight = false;
        throw new Error("BrowserController start cancelled");
      }
      this.context = context;
      this.launchedContext = true;
      this.launchedProfileHolderIdentity = await this.requirePersistentFallbackOwnership(
        async () => {
          if (linuxBrowserUsesScope()) {
            await stopBrowserScope(this.profileDir);
            this.context = null;
            this.launchedContext = false;
            return;
          }
          markOwnerBrowserLaunchTerminal(this.operatorBrowserMarker());
          await Promise.race([
            context.close().catch(() => undefined),
            new Promise<void>((resolveWait) => {
              const timer = setTimeout(resolveWait, PERSISTENT_CONTEXT_CANCELLATION_SETTLE_MS);
              timer.unref();
            }),
          ]);
          const markerClosed = await terminateOwnerBrowserLaunch(
            this.operatorBrowserMarker(),
            this.profileDir,
          );
          if (markerClosed) {
            untrackOwnerBrowserLaunch(this.operatorBrowserMarker());
            this.ownerLaunchTracked = false;
          }
          this.context = null;
          this.launchedContext = false;
        },
      );
      this.commitProfileLaunch();
      this.persistentFallbackLaunchInFlight = false;
    }
    this.context = context;
    // We own the profile now — close() may reap a leaked Chrome.
    this.launchedContext = true;
    if (!remoteMode) {
      const holderPid = this.childChrome?.pid ?? currentProfileHolderPid(this.profileDir);
      this.launchedProfileHolderIdentity =
        this.childChromeIdentity ??
        (holderPid === null ? null : profileProcessIdentity(holderPid, this.profileDir));
      if (this.launchedProfileHolderIdentity !== null) {
        this.adoptOwnedChromeProcessTree(
          this.launchedProfileHolderIdentity,
          this.childChromeIdentity !== null && this.childChromeProcessGroup,
        );
      }
    }
    if (this.startCancellationRequested) {
      await this.closeBrowser();
      throw new Error("BrowserController start cancelled");
    }
    await this.initializePages(context, hardened, remoteMode);
  }

  // Probe the run's actual egress geo by loading ipinfo.io. Launches a
  // throwaway browser: the persistent context isn't up yet, and its
  // timezone has to be known before it is. The throwaway inherits the
  // same channel + proxy so it reports the real egress. Best-effort —
  // any failure returns null and start() keeps a default timezone.
  private async probeEgressGeo(
    channel: string | null,
    proxy: ProxySettings | null,
    browserEnv: NodeJS.ProcessEnv,
  ): Promise<EgressGeo | null> {
    if (proxy === null) {
      try {
        const resp = await fetch("https://ipinfo.io/json", { signal: AbortSignal.timeout(10_000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return parseEgressGeo(await resp.text());
      } catch (err) {
        console.error(
          `[operator] egress geo probe failed — using default ` +
            `timezone: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    }

    let probe: Browser | undefined;
    try {
      probe = await getChromium().launch({
        // Throwaway: it reads one JSON body and never needs a screen, so it
        // stays headless rather than flashing a window on the user's desktop.
        headless: true,
        env: browserEnv,
        ...(channel !== null ? { channel } : {}),
        ...(proxy !== null ? { proxy } : {}),
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const page = await probe.newPage();
      await page.goto("https://ipinfo.io/json", {
        timeout: 10000,
        waitUntil: "domcontentloaded",
      });
      const body = await page.evaluate(() => document.body.innerText);
      return parseEgressGeo(body);
    } catch (err) {
      console.error(
        `[operator] egress geo probe failed — using default ` +
          `timezone: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      if (probe !== undefined) await probe.close();
    }
  }

  // Resolve the deliberate per-session egress selection. A session proxy is
  // not an optimization hint: falling back to the host's IP could submit a
  // geo-gated flow from the wrong country, so malformed or unreachable values
  // abort startup rather than silently egressing directly.
  private async resolveProxy(): Promise<ProxySettings | null> {
    if (this.proxyOverride === null) return null;
    return resolveExplicitProxy(this.proxyOverride);
  }

  async close(options: { cancelStart?: boolean } = {}): Promise<ProfileCloseState> {
    if (options.cancelStart === true) {
      this.startCancellationRequested = true;
      this.resolveStartCancellation?.();
      this.resolveStartCancellation = null;
    }
    this.closePromise ??= this.closeAfterStart();
    return await this.closePromise;
  }

  async waitForCancelledStartQuiescence(): Promise<void> {
    if (!this.startCancellationRequested) return;
    await Promise.allSettled([
      this.startPromise ?? Promise.resolve(),
      this.reapCancelledStartProcess(),
    ]);
    await this.persistentFallbackOwnershipMonitor?.catch(() => undefined);
  }

  async forceCloseOwnedProcessTree(): Promise<ProfileCloseState> {
    if (linuxBrowserUsesScope()) {
      this.startCancellationRequested = true;
      this.resolveStartCancellation?.();
      const ownedScope = this.childChrome !== null || this.launchedContext;
      await stopBrowserScope(this.profileDir);
      await this.teardownOwnedDisplay().catch(() => undefined);
      return ownedScope && (await browserScopeIsEmpty(this.profileDir)) ? "closed" : "unknown";
    }
    this.startCancellationRequested = true;
    this.resolveStartCancellation?.();
    this.resolveStartCancellation = null;
    const marker = this.operatorBrowserMarker();
    if (this.ownerLaunchTracked) markOwnerBrowserLaunchTerminal(marker);
    const proof = this.ownedChromeProcessTreeProof;
    const identity = proof?.identity ?? this.currentOwnedProfileIdentity();
    if (identity !== null) {
      signalOwnedChromeProcessTree(identity, proof?.processGroup ?? false, "SIGKILL", {
        ...(proof === null ? {} : { proof }),
      });
      signalProfileHolderIfOwned(this.profileDir, identity);
    }
    const closed =
      identity === null
        ? this.startSettled && !this.launchedContext
        : await this.waitForOwnedProfileExit(identity, proof);
    if (closed && proof !== null) {
      releaseOwnedChromeProcessTree(proof);
      const tracked = selfManagedChromes.get(proof.identity.pid);
      if (tracked?.proof === proof) selfManagedChromes.delete(proof.identity.pid);
      if (this.ownedChromeProcessTreeProof === proof) this.ownedChromeProcessTreeProof = null;
    }
    const markerClosed =
      !this.ownerLaunchTracked || (await terminateOwnerBrowserLaunch(marker, this.profileDir));
    if (closed && markerClosed && this.ownerLaunchTracked) {
      untrackOwnerBrowserLaunch(marker);
      this.ownerLaunchTracked = false;
    }
    await this.teardownOwnedDisplay().catch(() => undefined);
    return closed && markerClosed ? "closed" : "unknown";
  }

  private async closeCancelledStart(): Promise<ProfileCloseState> {
    void this.reapCancelledStartProcess().catch(() => undefined);
    if (this.persistentFallbackCancellationState !== null) {
      return this.persistentFallbackCancellationState;
    }
    if (!this.startLaunchCommitted) {
      const closeState = await this.closeBrowser();
      return this.startSettled ? closeState : "unknown";
    }
    return await this.closeBrowser();
  }

  private async reapCancelledStartProcess(): Promise<void> {
    this.cancelledStartReaper ??= this.monitorCancelledStartProcess();
    await this.cancelledStartReaper;
  }

  private async monitorCancelledStartProcess(): Promise<void> {
    if (linuxBrowserUsesScope()) {
      await stopBrowserScope(this.profileDir);
      return;
    }
    while (!this.startSettled) {
      const identity = this.currentOwnedProfileIdentity();
      if (identity !== null) {
        this.signalCurrentSelfManagedChrome(identity, "SIGKILL");
        signalProfileHolderIfOwned(this.profileDir, identity);
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, 25);
        timer.unref();
      });
    }
  }

  private currentOwnedProfileIdentity(): ProfileProcessIdentity | null {
    const known =
      this.ownedChromeProcessTreeProof?.identity ??
      this.childChromeIdentity ??
      this.launchedProfileHolderIdentity;
    if (known !== null) return known;
    const holderPid = currentProfileHolderPid(this.profileDir);
    if (holderPid === null) return null;
    const identity = profileProcessIdentity(holderPid, this.profileDir);
    if (identity === null) return null;
    return identity;
  }

  private async waitForPersistentFallbackIdentity(): Promise<PersistentFallbackIdentityProof> {
    if (this.ownedChromeProcessTreeProof !== null) {
      return { state: "owned", identity: this.ownedChromeProcessTreeProof.identity };
    }
    const proof = await resolvePersistentFallbackIdentity({ profileDir: this.profileDir });
    if (proof.state === "owned") this.adoptOwnedChromeProcessTree(proof.identity, false);
    return proof;
  }

  private async requirePersistentFallbackOwnership(
    cleanupUnproven: () => Promise<void>,
  ): Promise<ProfileProcessIdentity> {
    try {
      const proof = await this.waitForPersistentFallbackIdentity();
      if (
        proof.state !== "owned" ||
        (!linuxBrowserUsesScope() && this.ownedChromeProcessTreeProof === null)
      ) {
        throw new Error("persistent browser launch identity could not be bound to owner custody");
      }
      return proof.identity;
    } catch (error) {
      await cleanupUnproven().catch(() => undefined);
      this.persistentFallbackLaunchInFlight = false;
      throw error;
    }
  }

  private startPersistentFallbackOwnershipMonitor(): void {
    if (this.persistentFallbackOwnershipMonitor !== null) return;
    this.persistentFallbackOwnershipMonitor = (async () => {
      while (this.persistentFallbackLaunchInFlight && this.ownedChromeProcessTreeProof === null) {
        const holderPid = currentProfileHolderPid(this.profileDir);
        const identity =
          holderPid === null ? null : profileProcessIdentity(holderPid, this.profileDir);
        const controllerOwnsIdentity = identity !== null;
        if (identity !== null && controllerOwnsIdentity) {
          this.launchedProfileHolderIdentity = identity;
          try {
            this.adoptOwnedChromeProcessTree(identity, false);
          } catch {}
          await Promise.resolve(
            this.onChromeSpawned?.(
              typeof identity.process_group_id === "number"
                ? { ...identity, process_marker: this.operatorBrowserMarker() }
                : identity,
            ),
          ).catch(() => undefined);
          return;
        }
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(resolveWait, PROFILE_IDENTITY_POLL_MS);
          timer.unref();
        });
      }
    })();
  }

  private async waitForOwnedProfileExit(
    identity: ProfileProcessIdentity,
    existingProof?: OwnedChromeProcessTreeProof | null,
  ): Promise<boolean> {
    const deadline = Date.now() + PROFILE_IDENTITY_PROOF_TIMEOUT_MS;
    const proof = existingProof ?? captureOwnedChromeProcessTreeProof(identity, false);
    let state =
      proof === null
        ? profileProcessIdentityState(identity, this.profileDir)
        : ownedChromeProcessTreeState(proof);
    while (state !== "stale" && Date.now() < deadline) {
      if (proof !== null) {
        signalOwnedChromeProcessTree(identity, false, "SIGKILL", { proof });
      } else if (profileProcessMatches(identity, this.profileDir)) {
        signalOwnedChromeProcessTree(identity, false, "SIGKILL");
      }
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(resolveWait, PROFILE_IDENTITY_POLL_MS);
        timer.unref();
      });
      state =
        proof === null
          ? profileProcessIdentityState(identity, this.profileDir)
          : ownedChromeProcessTreeState(proof);
    }
    if (state !== "stale") return false;
    signalProfileHolderIfOwned(this.profileDir, identity);
    return true;
  }

  private async closeAfterStart(): Promise<ProfileCloseState> {
    if (this.startPromise !== null && !this.startSettled) {
      await Promise.race([this.startPromise.catch(() => undefined), this.startCancellation]);
    }
    if (this.startCancellationRequested) return await this.closeCancelledStart();
    return await this.closeBrowser();
  }

  private async closeBrowser(): Promise<ProfileCloseState> {
    this.activeCdpEndpoint = null;
    this.pages.disposeRegistrations();
    if (this.pages.harnessAttachedPage) {
      this.pages.page = null;
      this.pages.primaryPage = null;
      this.pages.oauthProductPage = null;
      this.pages.oauthProviderPage = null;
      this.pages.oauthProviderPageClosed = false;
      this.context = null;
      return "closed";
    }
    if (this.launchedMode === "remote" || this.resolveRemoteCdpEndpoint().length > 0) {
      const page = this.pages.page;
      const cdp = this.cdpBrowser;
      this.pages.page = null;
      this.pages.primaryPage = null;
      this.pages.oauthProductPage = null;
      this.pages.oauthProviderPage = null;
      this.pages.oauthProviderPageClosed = false;
      this.context = null;
      this.cdpBrowser = null;
      this.launchedContext = false;
      if (page !== null) await closeBrowserContextWithin(page, 1_000);
      if (cdp !== null) await closeBrowserContextWithin(cdp, 1_000);
      return "closed";
    }
    if (linuxBrowserUsesScope()) {
      const page = this.pages.page;
      const context = this.context;
      const cdp = this.cdpBrowser;
      const ownsChrome = this.childChromeIdentity !== null;
      this.pages.page = null;
      this.pages.primaryPage = null;
      this.pages.oauthProductPage = null;
      this.pages.oauthProviderPage = null;
      this.context = null;
      this.cdpBrowser = null;
      this.childChrome = null;
      if (page !== null) await closeBrowserContextWithin(page, 1_000);
      if (ownsChrome && cdp !== null) {
        // Let Chrome flush its profile before the scope reaps surviving helpers.
        await closeBrowserContextWithin(
          {
            close: async () => {
              const session = await cdp.newBrowserCDPSession();
              await session.send("Browser.close");
            },
          },
          1_000,
        );
      }
      if (!ownsChrome && context !== null) await closeBrowserContextWithin(context, 1_000);
      await stopBrowserScope(this.profileDir);
      if (cdp !== null) await closeBrowserContextWithin(cdp, 1_000);
      await this.teardownOwnedDisplay().catch(() => undefined);
      return (await browserScopeIsEmpty(this.profileDir)) ? "closed" : "unknown";
    }
    const marker = this.operatorBrowserMarker();
    if (this.ownerLaunchTracked) markOwnerBrowserLaunchTerminal(marker);
    // Each step is best-effort and independent: a throw closing the page
    // or context must NOT skip the browser reap below, or an un-closed Chrome
    // keeps the profile's
    // SingletonLock held — bricking the next signup + `mcp connect`).
    //
    // EVERY close call is timeout-capped. On a wedged headed Chrome (e.g. a
    // run that crashed mid-captcha-click), BOTH page.close() AND
    // context.close() can hang INDEFINITELY — and an un-capped page.close()
    // blocked the reap below from ever running, so the browser leaked for
    // minutes and bricked the next 3 services (MEASURED 2026-06-09: supabase
    // crash → cockroachdb/weaviate/honeycomb all "profile held"). The cap
    // guarantees we always reach the SIGKILL reap.
    const page = this.pages.page;
    const context = this.context;
    const cdpBrowser = this.cdpBrowser;
    const childIdentity = this.childChromeIdentity;
    const childChromeProcessGroup = this.childChromeProcessGroup;
    const holderIdentity = this.launchedProfileHolderIdentity ?? this.currentOwnedProfileIdentity();
    const identity = this.ownedChromeProcessTreeProof?.identity ?? childIdentity ?? holderIdentity;
    const treeProof =
      identity === null
        ? null
        : (this.ownedChromeProcessTreeProof ??
          this.adoptOwnedChromeProcessTree(
            identity,
            childIdentity !== null ? childChromeProcessGroup : false,
          ));
    this.pages.page = null;
    this.pages.primaryPage = null;
    this.pages.oauthProductPage = null;
    this.pages.oauthProviderPage = null;
    this.pages.oauthProviderPageClosed = false;
    this.context = null;
    this.cdpBrowser = null;
    this.childChrome = null;
    this.childChromeIdentity = null;
    this.childChromeProcessGroup = false;
    this.launchedContext = false;
    this.launchedProfileHolderIdentity = null;
    const closeState = await closeProfileWithProof({
      profileDir: this.profileDir,
      identity,
      close: async () => {
        // Give Playwright a bounded chance to flush persistent contexts first.
        // A wedged page must not consume the budget for context close or SIGINT.
        if (page !== null) await closeBrowserContextWithin(page, 1_000);
        if (context !== null) await closeBrowserContextWithin(context, 1_000);
        const identityState = () =>
          treeProof !== null
            ? ownedChromeProcessTreeState(treeProof)
            : identity !== null
              ? profileProcessIdentityState(identity, this.profileDir)
              : "stale";
        // CDP context close may only detach. Never SIGTERM the surviving browser
        // before its cookie store has had the same grace period as plain login.
        if (identity !== null && identityState() !== "stale") {
          await quitBrowserGracefully({
            signalQuit: (signal) =>
              signalOwnedChromeProcessTree(
                identity,
                treeProof?.processGroup ??
                  (childIdentity !== null ? childChromeProcessGroup : false),
                signal,
                { ...(treeProof === null ? {} : { proof: treeProof }) },
              ),
            isRunning: () => identityState() !== "stale",
            finalize: async () => undefined,
          });
        }
        if (cdpBrowser !== null) await closeBrowserContextWithin(cdpBrowser);
      },
      forceClose: () => {
        if (identity !== null) {
          signalOwnedChromeProcessTree(
            identity,
            treeProof?.processGroup ?? (childIdentity !== null ? childChromeProcessGroup : false),
            "SIGKILL",
            { ...(treeProof === null ? {} : { proof: treeProof }) },
          );
        }
        signalProfileHolderIfOwned(this.profileDir, identity);
      },
      ...(treeProof === null
        ? {}
        : { identityState: () => ownedChromeProcessTreeState(treeProof) }),
    });
    // Only release the portable process-tree proof after exit is established.
    if (treeProof !== null && ownedChromeProcessTreeState(treeProof) === "stale") {
      releaseOwnedChromeProcessTree(treeProof);
      const tracked = selfManagedChromes.get(treeProof.identity.pid);
      if (tracked?.proof === treeProof) selfManagedChromes.delete(treeProof.identity.pid);
      if (this.ownedChromeProcessTreeProof === treeProof) {
        this.ownedChromeProcessTreeProof = null;
      }
    }
    const markerClosed =
      !this.ownerLaunchTracked || (await terminateOwnerBrowserLaunch(marker, this.profileDir));
    if (markerClosed && this.ownerLaunchTracked) {
      untrackOwnerBrowserLaunch(marker);
      this.ownerLaunchTracked = false;
    }
    await this.teardownOwnedDisplay().catch(() => undefined);
    return closeState === "closed" && !markerClosed ? "force_closed_unproven" : closeState;
  }
}
