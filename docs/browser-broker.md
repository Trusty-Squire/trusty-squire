# Cross-process identity browser broker

The broker is the sole production path for MCP operator Chrome custody
and one MCP service per physical profile on the host. Agent-facing `mcp server` (and
`mcp relay`) is a lightweight stdio proxy onto that shared socket — there
is no per-agent operator server and no leftover compatibility path.
One broker owns one canonical profile, one Chrome,
and the existing operator handlers and payment state. Each session gets its
own tab, so agents run concurrently; only Google OAuth sign-in is serialized.
The profile lock elects the broker and never serializes sessions. A session
overrun closes its tab, leaving shared Chrome and sibling tabs available.
There is no direct-server
browser launch and no fallback anywhere in the product: the broker performs the
Turnstile-safe self-launch itself, once, and hands every tab out from it.

## Shared MCP socket and relay

The installer registers one resident broker user service per browser profile. The canonical default
profile (`~/.trusty-squire/chrome-profile`) listens for MCP at
`~/.trusty-squire/mcp.sock`. Any other profile listens at
`~/.trusty-squire/mcp-<digest>.sock`, where the digest comes from the same
profile device identity used for broker discovery (see
[Profile identity and the managed-broker marker](#profile-identity-and-the-managed-broker-marker)). Both sockets live
in the existing 0700 private Squire directory (socket mode 0600). The path is
under the host home, so an agent with `PrivateTmp` or a separate `/tmp` can
still reach it when that home path is
mounted into its sandbox. There is no HTTP endpoint or token. Reaching the
socket has the same local-user boundary as the existing broker connection.
The MCP socket has no server-instance record, heartbeat, stale-server sweep,
or idle exit. Its listener starts and stops with the elected broker.

For each agent MCP connection, `mcp server` (and the `relay` alias) sends one
line from `TRUSTY_SQUIRE_AGENT_IDENTITY` (or `unknown`), then relays MCP stdio
messages in both directions.
If the shared socket is down, the proxy waits with capped backoff. Initial
startup fails after ten seconds with a clear "broker not running" error and a
failed initialization/process. On a machine with a systemd user manager or
launchd GUI domain, MCP clients never start, stop, or replace a broker,
including when the user service is stopped, failed, absent, or inaccessible.
When no user service manager exists, a tool call or `connect` that finds no
broker starts it once, waits for it, and does not retry that attempt; a dead
broker is not restarted until the next call.
If the broker restarts, the proxy reconnects while the agent's pipe remains open,
replays initialization, and returns an error for calls lost in flight. The
connection owns the sessions it opened; dropping it closes those sessions after
a short grace for a socket blip. A reconnecting client starts fresh. The proxy
exits when its pipe or a termination signal closes.

The broker creates a separate MCP Server, API client, and broker principal for that
connection. Session IDs and tabs belong to that connection. Vault requests use
that connection's agent identity in `X-Squire-Agent-Identity`. As with stdio,
the label is self-declared and grants no authority. Operator tools call the
broker's existing ownership layer in process. Existing
`connect/open/command/close/status` wire clients still reach the same broker.

For a Beeline-style MCP configuration, point at the installed package's Node
entry directly so each agent starts only the small proxy and no `npm exec`
wrapper. Replace the path and identity with the host's values. This example
uses the default profile; for another profile, set the same
`TRUSTY_SQUIRE_PROFILE_DIR` in both the broker and `server` environments. The
proxy derives that profile's socket path itself:

```json
{
  "mcpServers": {
    "squire": {
      "command": "node",
      "args": ["/home/USER/.trusty-squire/lib/node_modules/@trusty-squire/mcp/dist/bin.js", "server"],
      "env": { "TRUSTY_SQUIRE_AGENT_IDENTITY": "beeline-agent-1" }
    }
  }
}
```

The installer writes `npx -y @trusty-squire/mcp@latest server` for all supported
agent configs, retaining profile, account, and agent identity environment. Manually
maintained development wrappers can keep their own entries.

## Configuration and operation

Build with `pnpm --filter @trusty-squire/mcp build`, then run
`node apps/mcp/dist/bin.js server` with the enrolled profile and account.
That process is the stdio proxy; it does not start a second operator stack.
No broker-specific environment is required. Discovery derives a private local
socket from the profile device identity and user ID, independent of cwd and
TMPDIR, and attaches to the service-owned broker. `TRUSTY_SQUIRE_BROKER_SOCKET`
optionally overrides that endpoint; its parent must exist, belong to the current
user, and have mode 0700. The default private parent is created automatically.

The broker holds one exclusive SQLite transaction on a stable file beside the
canonical profile. SQLite's OS byte-range lock is released by the kernel when
the broker dies, including on SIGKILL. It claims the lock before binding its
socket or launching Chrome. The next broker removes the old
socket path after claiming the lock, then binds its own listener; the socket
file itself is never an ownership record.

### Profile identity and the managed-broker marker

The operation lock file, the default broker socket, and the shared MCP socket
all key on the profile's **device identity**, never on the path string:
`<dev>:<ino>:<basename>` of the profile directory's canonical **parent** (its
nearest existing ancestor when the directory does not exist yet) plus the
profile directory's own name. The parent is the stable anchor, so a profile
directory replaced by `--force-relogin` keeps one identity, and two paths to
one physical profile (symlink, bind mount, `HOME`/`TRUSTY_SQUIRE_PROFILE_DIR`
override) collapse to one lock and one socket — one broker wins the election.
`profileDeviceIdentity` in `apps/mcp/src/bot/profile-path.ts` is the single
derivation; `profileOperationLockPath`, `defaultBrokerSocket`, and
`sharedMcpSocketPath` all consume it.

### User service installation and upgrades

`npx -y @trusty-squire/mcp@latest connect` resolves the target's canonical profile,
then registers and starts its service before preflight or enrollment. Linux uses
a working systemd user manager; macOS uses a launchd GUI user domain. When neither
manager exists, `connect` and `mcp server` start one on-demand broker (see
[Running without a service manager](#running-without-a-service-manager)). They
never register, restart, or alter a systemd/launchd unit on that path.

On Linux the single canonical unit per OS user is `trusty-squire-broker.service`
under `$XDG_CONFIG_HOME/systemd/user` (or `~/.config/systemd/user`). Installs
are serialized by a per-user installer lock. Before removing stale units, the
installer inventories all live and registered `trusty-squire-broker*.service`
units, selects the newest installed version (promoting a newer binary from a
stale unit rather than discarding it, and never downgrading below a newer
installed version), stops/disables/removes stale per-version or per-config-dir
units and verifies they are gone, then updates and restarts
`trusty-squire-broker.service` while preserving its existing profile, custom
socket, and extra environment settings. Up-to-date externally maintained units
retain their configuration; outdated ones are replaced with preserved settings.
New units use `Restart=on-failure`, `RestartSec=5`, a six-start limit within
60 seconds, `KillSignal=SIGINT`, and bounded graceful shutdown; fresh
registration runs `daemon-reload` then `enable --now`.

On macOS the corresponding canonical label is
`ai.trustysquire.trusty-squire-broker` under `~/Library/LaunchAgents`. The
installer inventories both loaded jobs (`launchctl list` + `launchctl print`)
and plist files, chooses the newest version before cleanup, boots out and
removes any stale `ai.trustysquire.trusty-squire-broker-*` jobs and verifies
they unloaded, and replaces an outdated canonical job via `bootout`,
`bootstrap`, `enable`, and `kickstart`. The plist sets `RunAtLoad`, `KeepAlive`
for unsuccessful exits, a five-second throttle, and a bounded exit timeout.
Both platforms carry the profile, HOME, PATH, intended display environment,
`TRUSTY_SQUIRE_BROKER_VERSION`, and `TRUSTY_SQUIRE_BROKER_UNIT=1`. The
installer independently probes both listeners AND verifies the serving broker's
MCP `initialize` version before reporting success. Manager stdout alone never
establishes readiness.
At startup, every broker acquires one canonical per-OS-user singleton lock
derived solely from `os.userInfo().homedir`
(`<pw_home>/.trusty-squire/broker-singleton`), ignoring `$HOME`, `$TMPDIR`,
`$XDG_CONFIG_HOME`, `$XDG_RUNTIME_DIR`, and any custom env overrides, and
failing closed (never falling back to `/tmp`) if that shared directory is
inaccessible. Separate OS users on one host each keep their own broker. If
another broker for the same OS user is already running, a strictly newer broker
supersedes it via graceful `SIGTERM` handover (with bounded `SIGKILL` fallback),
while an older or duplicate broker refuses before touching sockets or Chrome.
Legacy pre-singleton process scans strictly verify the executable, script
entrypoint (`@trusty-squire/mcp`), and `broker` subcommand (or `beeline
--squire-broker`) before signaling. Only a service-started or superseding broker
may stop a predecessor identified by the profile's SQLite write lock or broker
sockets; an orphaned Chrome is identified by that profile's `SingletonLock` and
receives a graceful `SIGINT` first.

Services execute a durable Node `dist/bin.js broker` entry. If connect runs from an
npx cache, it first preserves the whole package/dependency tree under
`~/.trusty-squire/broker/<version>/node_modules`; no service points into `_npx`.
Client versions use the latest tag; rerunning connect stages the durable entry
for installer-owned services and restarts/replaces the running broker on
upgrade (without downgrading if a newer broker is already installed). Existing
manually managed units retain their entry and configuration and require their
owner's service maintenance. Restarting creates fresh relay connections;
sessions and dispatched mutations are never restored or replayed.

`.github/workflows/broker-service-acceptance.yml` runs native systemd and launchd
acceptance on Linux and macOS using isolated homes/profiles. The harness installs
from two versioned package caches, removes each cache, checks the manager's PID
and registered entry, verifies that upgrading automatically restarts/replaces the
running broker onto the new version, cleans up stale per-config-dir units,
reconnects two connected stdio clients, refuses a competing second broker and
downgrades, and proves a stopped service produces no client-spawned broker.
It fails when the native manager is unavailable; it does not substitute mocks or
skip that acceptance.

### Running without a service manager

A container, cloud agent host, or other environment with no systemd user manager
and no launchd GUI domain has no supervisor for the broker. There is no
watchdog, timer, or restart policy in Squire.

When `mcp server` or `connect` finds no live broker:

1. One caller acquires a start lock; the others wait on that lock.
2. If a Chrome left over from a dead broker still holds this profile,
   that Chrome is signalled (`SIGINT`, then `SIGKILL` if needed). A live
   broker's Chrome is never touched, and other profiles are not.
3. The winner starts the broker once and waits for both sockets, at most ten
   seconds. It does not set `TRUSTY_SQUIRE_BROKER_UNIT` and does not write a
   unit marker.
4. If that start fails, the call returns the broker's own output and does not
   retry. Failed children are stopped so the attempt leaves no extra processes.
5. If the broker later dies, nothing restarts it until the next tool call or
   `connect`, which again starts it once.

A valid unit marker still means a managed unit owns the profile: clients join
or wait, and they do not start a competitor. Machines with systemd or launchd
are unchanged, including Beeline's `trusty-squire-broker.service`.

`connect` on these hosts still needs an account session on disk for operator
work. Sign-in uses the phone link (a separate path); this on-demand start only
replaces the missing service manager.

Discovery may call `systemctl --user show`. A missing or failing `systemctl` is
an unknown unit, not a client failure. Unknown plus a live or marked unit still
does not start a broker. Unknown plus no marker, and no working user manager,
is the on-demand case.

Chrome is detached from the broker. Killing only the node process and leaving
Chrome in the same container would previously make the next start refuse the
profile (`Profile lock does not identify Chrome for this profile`). The
on-demand start reaps that orphaned Chrome when its owning broker is gone.

[`docs/container-broker/`](container-broker/README.md) is that run. The image
has no systemd. The entrypoint does not start a broker. The first `mcp server`
tool call starts one. There is no container restart policy for the broker:
killing it leaves none running until the next client call. The entrypoint
writes a local fixture session so `list_credentials` can run. That fixture is
not a real account, and its API base is a loopback stub.

### Service endpoint markers

The installer writes a mode-0600 version-1 marker beside the canonical profile,
before service startup, so the daemon and clients agree on the socket and identity.
For `chrome-profile` it remains `.trusty-squire-broker-unit.json`; other names use
`.trusty-squire-broker-<name digest>-unit.json`, allowing sibling profiles their own
services. Existing non-default legacy markers are read when they describe that
profile. The JSON shape is:

```json
{
  "version": 1,
  "socket": "/abs/path/to/broker.sock",
  "profile": { "dev": 123, "ino": 456, "name": "chrome-profile" },
  "accountBinding": null
}
```

Joining verifies the profile anchor. Ordinary agent broker clients also verify
the declared account binding and refuse `account_mismatch` on disagreement.
Connect's sign-in ceremony skips that account comparison because the completed
claim determines the account; an in-profile completed connect replaces the
profile binding and the marker's declared account. A different profile still
refuses `profile_mismatch`. Invalid markers cannot permit startup. `systemctl`
failure remains unknown. A valid or invalid marker still does not permit a
client to start a broker. An absent marker on a machine with no user service
manager may start one on-demand broker. Removing a marker or uninstalling a
service on a systemd/launchd host leaves clients connection-only.

A marked daemon requires systemd's `INVOCATION_ID` or the explicit
`TRUSTY_SQUIRE_BROKER_UNIT=1` environment before touching the profile lock, sockets,
or Chrome. Tests may explicitly own foreground `node .../bin.js broker` processes,
setting that flag for marked profiles, and must stop and await them in cleanup.
No test client detaches a broker.

Session `open` (via `repl` or `@trusty-squire/mcp/client`'s `openSession`) accepts
`proxy` as an HTTP or HTTPS URL (optional credentials) or an unauthenticated
SOCKS5 URL. It configures the shared browser at launch,
not an individual tab family. Concurrent sessions must request compatible proxy
settings; incompatible settings are never applied to the live browser. When no
other session is active on the profile, a different proxy recycles the shared
Chrome in-band (close, relaunch) without restarting the
broker; with other active sessions it is refused with `incompatible_runtime`
until they finish. The recycle mechanics live in
[`browser-process-page-boundary.md`](browser-process-page-boundary.md). Omitting
it requests direct egress. The value is sensitive and is not returned in
session status, action traces, or saved recipes.

The broker stays resident between MCP connections. An explicit broker stop
closes both sockets after active sessions have drained.

**The broker requires no enrollment.** It is the machine's shared browser, and
the moment a machine most needs it is the moment it is being enrolled: the
ceremony has to run somewhere, and an account is exactly what it does not have
yet. Account identity is named by the calls that act as an account
(`open`/`rpc`/`close` carry an optional `account`); connecting takes
nothing, and getting a tab and driving it takes nothing. `connect` is an
ordinary broker client and holds no separate identity.

Only the OS user service manager starts the production broker.
Socket mode is 0600. No CDP endpoint or browser
handle crosses IPC. The agent label is self-declared and carries no account authority.

The client wire (`apps/mcp/src/bot/broker/protocol.ts`) exposes `connect`,
`open`, `rpc` (`rpcV1`), `handoff`, `ceremony`, `status`, and `close`. A
connection ends with `close{}` (the lease boundary, formerly `client_close`),
which releases that connection's claim without draining or restarting the shared
browser.

### Account identity is named by the call, never by the connection

The socket lives in a directory only its owner can reach, so reaching it
already proves the caller is that user; a credential on the wire protects
nothing there, and a machine being enrolled has none to present. `connect`
therefore takes nothing and the broker admits every local caller. An account is
named by the calls that act as one — `open`, `rpc`, and `close` each carry
an optional `account { accountId, agentSessionToken, apiBaseUrl }` — and the
broker builds (and caches per connection) the API client for it at that call.
Driving a tab names none. A ceremony open names none: enrollment CREATES an
account rather than acting as one, so it passes through.

The account is re-read per call by the forwarder, never cached on the
connection: a session that outlives a re-enrollment acts as the freshly
enrolled account on its next account-acting call. The profile's on-disk account
binding is written and checked from the account an open names (the first one
that acts as an account), so a profile can serve the enrollment ceremony before
any account exists and still refuse a second account afterwards.
`broker-only-path-acceptance.test.ts` proves both behaviours against a real
broker, real Chrome, and real MCP stdio servers.

Connect's already-provisioned preflight first reads the stored session and a
byte copy of the profile's cookie store (`detectProviderSessionsFromProfile`).
That read takes no profile SQLite lock. An absent Google marker goes straight
to the ceremony. A present marker is confirmed through the shared broker
using the profile browser's own cookie jar. A Gmail Atom feed title of
`Gmail - Inbox for <email>` confirms the session. If Gmail does not confirm it,
the broker checks the protected Google Account personal-info page for a
server-rendered account chip with an email address. Gmail can refuse feed
access before the inbox has established its own session. Both reads use the
same identity-neutral ceremony tab, and only the liveness state crosses IPC.
An unreadable snapshot or failed live check reports `unverified`; a rejected
Google session enters the ordinary Google refresh ceremony on plain `connect`.

The broker daemon owns the ceremony end to end
(`apps/mcp/src/bot/broker/ceremony.ts`): `connect` starts or joins a live
ceremony and returns once the daemon holds the sign-in. Joining also registers
the caller's host-agent config destination, including a custom
`OPENCODE_CONFIG`, for the same claim. The daemon polls the install `/status`,
retains its single-use claim, and retries session/config finalization after a
failure until the pairing deadline. Configs joined during finalization are
written before it completes. A successful in-profile Google claim establishes
the Google session; a post-claim cookie snapshot can still be empty while the
broker holds Chrome and must not override that evidence. No provider list is
persisted in the account session file. The optional 2Captcha vault write is best-effort with a
three-second timeout.

The wizard records Finish through the same-origin
`POST /v1/mcp/install/:code/finish`; it navigates to Connected only after an
acknowledgement. Each request has a five-second timeout, with up to three
attempts; a failure leaves a retryable Finish control. `/status` reports
`finished` even after the claim's token has been delivered. The daemon closes
the tab and noVNC exposure only after successful finalization and Finish; a
scoped GitHub refresh also requires that provider session. The pairing deadline
ends the ceremony regardless. Starts remain serialized with terminal cleanup,
so a new exposure cannot compete with helpers that are still closing. No
loopback callback and no tab observation take part. A broker started before
this ceremony existed answers `ceremony` with `unknown_method`; `connect`
reports that as an outdated service to restart.
With `--skip-browser`, the claim happens in a different browser, so
`probeProviderSessionsAfterCeremony` still checks the bot profile afterward.
It may poll committed-cookie snapshots for up to 45 seconds, awaiting Google
and any explicitly requested provider. An unreadable snapshot is unknown,
not proof of sign-out.

When an install does need the login ceremony, the daemon opens the confirm
page as a TAB in the shared broker browser — an ordinary operator session it
opens for itself, no drain, no second Chrome, and no touch of the broker SQLite
lock. **There is no fallback browser.** The broker is the only
thing in the product that launches one: with no resident broker the installer first starts its user service (which requires
no enrollment), whose browser hosts the tab. A host with a screen (`hasDisplay()` in
`apps/mcp/src/bot/display-env.ts`) launches that Chrome on the machine
display — no Xvfb, no noVNC. That decision is the daemon's, taken when it
launches its Chrome: a broker started without DISPLAY (over SSH, or from a
user service) cannot see the GUI session's display and parks its Chrome on a
private Xvfb. A later connect from a screened terminal keeps the noVNC
exposure for that Chrome rather than refusing — nothing here can move a live
Chrome between X displays, and the profile that Chrome holds is the one the
ceremony needs. Headless hosts likewise use the broker's private Xvfb and the
daemon exposes it over noVNC for the ceremony (the x11vnc + websockify + tunnel
helpers are the daemon's own children, reaped when the ceremony ends);
`connect` prints the URL — a tab no human can see is a tab no human can
complete.
The ceremony lands where the PERSON RUNNING CONNECT can see it, and the
broker's own environment never decides that: its Chrome may sit on the
machine's screen while connect runs over SSH, or on a private Xvfb while
connect runs at the desk. The tab counts as already visible only when the
holder is on the machine's own screen AND this connect has one (`hasDisplay()`
in `apps/mcp/src/bot/display-env.ts`, evaluated by `connect` and sent as
`callerHasDisplay`); every other named display — the
broker's Xvfb, or the host's screen seen from a screenless connect — is
exposed over noVNC. The noVNC URL therefore shows whatever that display is
carrying, the machine's own desktop included; the disclosure label says so.
Display discovery reads the live Chrome process tree: Chrome
can erase its main process environment while children retain DISPLAY/XAUTHORITY.
The holder's own evidence classifies its display: every rig this repo starts
sets DISPLAY and XAUTHORITY together, so a holder carrying DISPLAY without
XAUTHORITY is provably on the machine's screen (startx/xinit, WSLg and several
display managers do not export it). A display no evidence can name is
unshowable and stops the ceremony immediately — except where windows are drawn
natively (macOS, Windows), which has no X display to discover and no rig it
could be hiding on. A failed noVNC exposure stops it immediately too.
Cleanup removes the ceremony's helpers and tab, preserving the broker's browser
and display even on setup failure.
`shared-ceremony-exposure.test.ts`, `broker-ceremony.test.ts`, and
`broker-connect-attach.test.ts` pin these contracts.

The ceremony adopts the browser's current proxy identity instead of requesting
a conflicting bare browser. Its `ceremony` open bypasses account binding so
sign-in can create the Google session that ordinary account-acting sessions
require. Ordinary agent-facing `open` admission is unchanged.

Known property of that exposure, decided with the connect-browser-claim work:
the noVNC URL shows the WHOLE shared display, not just the ceremony tab. While
the ceremony runs (bounded by its deadline), anyone holding the URL can see —
and, x11vnc not being view-only, drive — every tab the shared browser is
running, including sibling operator sessions' tabs. The window is the
ceremony deadline, and the URL is single-use: a fresh VNC password is minted
per ceremony and the quick tunnel is torn down when the ceremony ends. Beyond
the daemon's own pairing deadline, `registerRemoteLoginRigCleanup` arms a
rig-owned lifetime — `LOGIN_RIG_OWNED_LIFETIME_MS` in
`apps/mcp/src/pairing-ttl.ts`, the pairing-token window plus a short grace, a
constant rather than an environment knob — when the rig is registered, so the
display is never published past that bound; it reaps the helpers and leaves the
daemon running. The
`isOwnedLoginRigXauthority` check keeps real user desktops out of scope —
this paragraph covers the broker's own rig only. This is a decision, not an
oversight: do not narrow it without the maintainer's word.

The exposure is warned about only where it is a real disclosure. The ceremony
prints the shared-browser warning only when the tab lands on a real
human-facing screen in the browser the person running connect is already using
— the same browser later Trusty Squire sessions keep opening tabs in, so agent
work then shares a browser with their own browsing. The headless noVNC
ceremony prints no warning at all: its tabs all belong to the same owner,
acting for the same account, on a link handed to themselves, so nothing is
disclosed. The noVNC banner still carries the URL and password.
`sharedBrowserDisclosureWarning` in `apps/mcp/src/bot/google-login.ts` is the
single place that decides it.

A deferred
`--force-relogin` cookie clear rides the same tab as ordinary logout navigation.

An operator action that needs Google identity checks that same live session at
the action boundary. If Google rejects it, Google OAuth and inbox reads return
`needs_user` with `wall: "google_session"` and `resume: "connect"`. Clients
should show a re-login prompt for that wall and retry the action after connect;
polling the blocked action cannot restore the session.

The ceremony's broker endpoint is derived from the profile the caller is about
to use, not from the launch-time default. `connect` resolves its target's
recorded profile and re-points `TRUSTY_SQUIRE_PROFILE_DIR` before any broker or
browser work, so every runtime resolution of "the profile" — the broker
endpoint, the election root, the profile lock — reads the environment live
(`currentProfileDir`). Resolving any of them from the frozen
`CHROME_PROFILE_DIR` addresses a different profile's broker and then collides
with the live broker that owns the real profile.

The Google OAuth hypothesis and live-validation evidence are owned by
[STATE.md](../STATE.md#connect-ceremony-on-the-shared-broker-browser--new-hypothesis-falsification-pending-2026-09-06-fmsquire-connect-browser-claim).
Do not infer live sign-in success from fixture acceptance.

There are no `hello`/`tool`/`cancel`/`resume` operations: a session call is
`rpc{sessionId,method,params}` (versioned `rpcV1` over `browser.*`, `page.*`,
and `vault.*`), `handoff{sessionId}` detaches a session with a single-use resume
token, and `close` either finishes a session or ends the connection. Cancelling
one in-flight RPC is the reserved `abort{requestId}` transport control frame,
not an operation: it aborts exactly that request and leaves the connection, its
lease, and its other sessions intact.

## Embedded client SDK (`@trusty-squire/mcp/client`)

`@trusty-squire/mcp/client` (`apps/mcp/src/client.ts`) replaces the retired v1
`@trusty-squire/mcp/signup` subpath and `operate_drive`. It is an ordinary
broker client over `rpcV1`: it owns no browser profile and launches no Chrome
of its own. Every session drives in the broker for the machine's profile (the
default profile, a validated named profile slug via `profile`, or a disposable
isolated `BrowserContext` via `ephemeral: true`) through `OperatorForwarder`
and `connectBroker`, so the launch and custody rules above apply unchanged. On
startup it negotiates `clientSdkV1` and fails fast against older brokers.

Credential capture custody is bound **exclusively at `openSession()`** via
`captureDestination` and is immutable for the session lifetime (never
overridable from planner or tool arguments):

- `{ kind: "vault", provider: "squire" | "onepassword" | "bitwarden", account? }`
  (default `{ kind: "vault", provider: "squire" }`) — stores captured
  credentials directly into the selected vault without exposing raw secrets in
  receipts, observations, or errors.
- `{ kind: "caller_sink", sinkId?, sink }` — delivers captured credentials
  directly to the caller's trusted in-process `CallerCaptureSink` (replacing v1
  `deliverCredentials` / `onCredentialCaptured` and `operate_extract` Copy
  reads) while scrubbing raw secret values from all returned receipts and
  observations.

The client SDK API:

- `openSession(options)` takes `url`, optional `profile`, `ephemeral`,
  `ephemeralIdleTtlMs`, `background`, `proxy`, `captureDestination`,
  `restrictedObserve`, `socketPath`, `transport`, `guard`, `account`, `signal`,
  and `onNotification`. It returns a `SquireClientSession`.
- Browser & page primitives on `SquireClientSession`: `pages()`,
  `currentPage()`, `newPage({ url? })`, `closePage(pageId)`, `navigate(url)`,
  `observe(params?)`, `click(target, params?)`, `type(target, text, params?)`,
  `select(target, optionMatcher?, params?)`, `press(key, params?)`,
  `scroll(direction, params?)`, `screenshot(params?)`, `frames(params?)`,
  `share(params?)`, `stopShare(params?)`, `shareStatus()`, `dialogs(params?)`,
  `answerDialog(action, params?)`, plus raw `rpc(method, params?, options?)`.
- Vault primitives on `SquireClientSession`: `vaultList(filter?)`,
  `vaultLogin(params)` (automated, zero Vouchflow), `vaultOtp(params)`
  (automated, zero Vouchflow), `vaultCaptureFromPage(params)` (ceremony-fenced,
  zero Vouchflow, routes strictly to the session-bound `captureDestination`),
  `vaultFetch(params)`, `vaultGrant(params)`, `vaultRevoke(approvalId, reason?)`,
  `vaultReveal(params)` (Vouchflow biometric approval required), and
  `vaultPay(params)` (Vouchflow biometric approval required).
- Lifecycle: `handoff()` detaches the session with a single-use resume token;
  `close()` closes the session and its broker transport.
- Profile sign-in continues to use the broker's `ceremony` RPC (`npx
  @trusty-squire/mcp connect`), and browser-busy / tab inspection helpers remain
  on `@trusty-squire/mcp/browser`.

`milestone6a-sdk-client.test.ts`, `milestone6a-real-browser.test.ts`, and
`apps/mcp/scripts/verify-packed-client.mjs` verify the client SDK end to end
against a real broker and stock Chrome over IPC.

## Ownership and contracts

- One profile-scoped kernel-released SQLite lock elects the broker, including when clients
  choose different socket paths. Its name derives from the profile device
  identity, so aliases of one physical profile share one lock. The lock file
  contains no owner record and is never unlinked. On first start the new daemon deletes the four legacy lease
  roots. The account binding is separate from ownership: the first
  account-acting open pins the account, while a ceremony open names none.
- Linux probes one disposable systemd user scope at broker start. When the
  user manager and `setpriv` work, Chrome launches inside a named scope before
  forking, while the broker stays outside it. A new broker drains any old scope
  with SIGINT, a bounded wait, and SIGKILL. Empty scope population proves
  Chrome is gone. Without a usable scope Chrome starts in its own process
  group; normal stop signals that group with SIGINT then SIGKILL after a bound.
  `setpriv` still gives Chrome parent-death SIGINT when installed. That fallback
  can leave reparented descendants after a broker crash, as on macOS/Windows.
  The broker logs its selected mode once. Broker SIGKILL may lose cookies
  written very recently; normal browser stops use SIGINT so they flush.
- A legacy `unauthorized` handshake is returned with an actionable service
  upgrade/restart instruction. Clients never identify and kill a resident broker
  or relaunch it; the service manager owns upgrades and lifecycle.
- Each session owns a target family and a serialized RPC queue. A service
  URL does not reserve a site; one authenticated client drives the shared profile.
  Several connections to the same profile attach at once, one per client process,
  and each connection owns the sessions it opened. The opaque session id is the
  only capability: a connection presenting another connection's session id is
  refused with `stale_lease`, and a dropped connection's sessions close after a
  five-second grace. A reconnecting client starts fresh and does not adopt them.
  `broker-forwarder.test.ts` pins `stale_lease` enforcement.
- Browser egress is unrestricted for all targets. Session cleanup closes only that owned
  family. A close that cannot be proven drains the Chrome scope or process
  group before another session can use it. Scope population is the strong
  physical-process custody proof where available.
- Per-session approval, charge dispatch fences, and post-submit outcome custody
  continue in the existing handlers. Approval notifications travel over the
  originating request's IPC connection to its MCP client before the tool completes;
  clients without notification support receive the approval link in the result.
  Observation output follows the [narrow released-card mask policy](observation-model.md#45-narrow-released-card-output-mask-final-owners-order-2026-09-12).
- A live socket is the connection lease: dropping it aborts that connection's
  in-flight starting sessions and queues no further work. There is no journal,
  no identity-based session sharing, and no `recover`/`reclaim`/`acknowledge` RPC. A
  lost connection surfaces `broker_lost` with an explicit do-not-replay warning;
  an in-flight request whose outcome is unknown is reported in that call's own
  error and blocks nothing later.
- Each connection retains a bounded in-memory map (the most recent 512 request
  ids) of request id to delivered result. A client that retries a request id it
  already sent on that connection receives the stored result instead of a
  re-execution, so a dispatched mutation is never replayed. Eviction past the
  bound drops only the oldest result and never refuses a call.
- A code-proven pre-dispatch stale-ref failure on a mutating `rpcV1` call
  (`page.click`, `page.type`, `page.select`, `vault.login`, `vault.otp`,
  `vault.pay`, `vault.captureFromPage`) is delivered as a retryable stale-ref
  not-dispatched failure: ref/generation validation precedes the dispatch
  boundary. Anything after the attempt stays unknown and is never replayed.
- When the shared Chrome dies, the next session `open` proves the old process
  closed through the scope, and relaunches on the same persistent profile. Live sessions end with it; cookies and enrollment survive on disk.
- Idle shutdown requires zero connected clients, zero live sessions, zero
  in-flight admissions, and zero pending graceful session closes for the
  configured minutes-scale bound. Graceful Chrome closure precedes SQLite lock release.
  A connection that declared itself a `status` probe is not a connected client
  for this purpose — see [Busy façade](#busy-façade).

`mcp server` is a stdio proxy: it exits when its pipe or a termination
signal closes, and it never keeps a server-instance record or idle timer.
The Linux dead-caller regression in
`apps/mcp/src/__tests__/bin-smoke.test.ts` covers this process-exit boundary.

Implementation entry points: `src/bot/broker/daemon.ts`, `discovery.ts`,
`authority.ts`, `runtime.ts`, `operator.ts`, `forwarder.ts`, `protocol.ts`, and
`transport.ts` under `apps/mcp`.
Linux real-Chrome crash and graceful-cookie regressions are
`apps/mcp/scripts/kernel-broker-chaos.mjs`,
`kernel-graceful-cookie.mjs`, and `kernel-no-systemd-browser.mjs`; build the
MCP package before running them.

## Busy façade

Browser availability depends on the broker SQLite lock and Chrome SingletonLock
(`profile.ts`) and custody (`custody.ts`); live tab families (`runtime.ts`)
share the browser. Connect holds an ordinary tab family, not a maintenance
window. A second consumer imports one fold from
`@trusty-squire/mcp/browser` (`apps/mcp/src/browser-busy.ts`):

```ts
import { openTab, browserBusy, BrowserBusy } from "@trusty-squire/mcp/browser";
```

`openTab({ profile, purpose })` is a broker client: it connects over the local
socket exactly as the operator forwarder does, `open`s a session, navigates
through `command`, and `close`s on `release()`. It reaches the browser from any
process, holds no in-process lease of its own, and throws `BrowserBusy` with
`.action()` when a layer genuinely refuses.

**The façade invents no deadline of its own — every instruction is the
caller's to cancel.** The acquire and `tab.page.goto` each take an optional
`signal` and dispatch under a request id that Contract B's reserved `abort`
control frame can reach, so cancelling one cancels exactly that broker request
and leaves the connection, its lease, and its other sessions untouched.
Nothing here sleeps.

Each layer already owns its own budget and says so in its own code, and a
façade bound below one of those budgets is worse than none: it fails healthy
work and then invites a retry the layer is not ready for. The acquire is
bounded by the broker (connect, Chrome start, the first observation, up to
`BOT_START_TIMEOUT_MS`) which raises `launch_timeout` itself. A navigate gets
60 s per attempt over three attempts in `PageDriver.goto`; aborting it cancels
the broker request but does **not** stop the navigate already in flight, and
the cancelled call keeps the session lease until it returns — so a caller who
wants a bound should pass `AbortSignal.timeout(ms)` knowing that, rather than
receive one it never asked for.

**The broker answers the busy question from its custody and profile state.**
`status` is a read-only Contract B operation returning `StatusResult`;
`brokerBusyStatus` (`broker/status.ts`) uses custody's drain state, the profile
lock holder, and whether the Chrome holding that lock is the broker's own.
The daemon supplies `maintenanceOwned: false`; the retained `maintenance`
refusal code still describes an identity cell that is draining.
Live tab families are not an input: the broker multiplexes them on one shared
Chrome, so no number of them can produce a busy answer. `browserBusy()` is a
thin client of that call. A client cannot fold this from outside — a live
socket says nothing about whose Chrome holds the lease or whether custody is
draining, so a listener alone cannot establish availability.

The result carries the refusal `code` the same condition would produce on
`open`, and the client maps code to layer; the wire deliberately carries no
second copy of that mapping to drift from. Only when **no** broker is resident
does the client read the profile lock itself, because then there is nothing
brokered to hold it. A resident broker is always askable: the probe presents no
credential, so a machine that is still being enrolled gets the broker's own
answer instead of a refusal about the account it does not have yet.

A status connection sets `probe: true` on `connect` and is kept out of the
broker's idle accounting (`BrokerClientRegistry` in `daemon.ts`). Probing is a
read, and a consumer following the probe-before-act pattern on any cadence
under the idle bound would otherwise pin the shared Chrome resident forever.

The profile layer reaches the client under `profile_busy` when Chrome's own
SingletonLock refuses a launch. `BrokerRuntime.acquire` converts that typed
error for the wire. A competing broker cannot bind or launch because it cannot
acquire the SQLite lock; clients attach to the elected listener.

A start the broker hands back (no live provider session in the bot profile —
the likeliest first run) is not a busy layer either: `openTab` throws
`BrowserNeedsUser`, whose `.action()` names reconnect.

Two permanent configuration failures are deliberately **not** busy layers,
because no retry can clear either and a busy `.action()` would be a lie. Each
still gets its own typed façade error carrying the action that IS true, so the
per-layer wire vocabulary never reaches the consumer:

- The broker serves exactly one physical profile. Naming another gets
  `UnservableProfileError`, which names the profile this installation serves.
- A broker pointed at an external Chrome (`BOT_CDP_ENDPOINT` set) refuses with
  the wire code `external_browser`, which the façade raises as
  `ExternalBrowserError` naming that variable. This is deliberately a separate
  code from `incompatible_runtime` — that one means "finish the sessions
  pinning this browser identity, then retry", which is a genuine not-now.

`browserBusy()` is the read-only fold over that one served profile, and
read-only is load-bearing: it probes for a live broker listener and reads the
profile's SingletonLock holder. It never reclaims a lock, signals a process,
or sleeps. A live broker owns the profile SQLite lock
and multiplexes tab families on one shared Chrome, so its own Chrome is
reported free rather than as a foreign process to close.

**Tab families are the layer that is never an answer.** A running session does
not make the browser unavailable — that is precisely the wrong-layer conclusion
this fold exists to prevent. `stale_lease` means "not yours, or gone": a
permanent failure a retry can never clear, so it stays unmapped beside
`cancelled` and `unauthorized`.

Wire codes stay unchanged — this is a mapping at the package boundary:

| Wire code              | Layer / reason |
| ---------------------- | -------------- |
| `profile_busy`         | profile        |
| `maintenance`          | maintenance    |
| `broker_unavailable`   | custody        |
| `incompatible_runtime` | custody        |
| `launch_timeout`       | custody        |

Other refusal codes are not "not now" and are not mapped onto a busy layer.
`external_browser` becomes `ExternalBrowserError`; the rest — `stale_lease`,
`cancelled`, `unauthorized` — propagate unchanged.

## Executed mechanical acceptance

Run the isolated Node/SDK harness from the worktree after building:

```bash
node --input-type=module <<'JS'
const { runFixtureAcceptance } = await import(process.cwd() + '/apps/mcp/scripts/broker-acceptance.mjs');
await runFixtureAcceptance(process.cwd(), true);
JS
```

The harness creates an isolated HOME, profile, caches, and temporary directory
inside `.broker-acceptance/`. It starts a broker and three
separate OS client processes. Three loopback origins require persistent HTTP-only
authentication cookies and a successful provisioning POST. It asserts distinct
session and target IDs, overlapping activity, exactly one physical Chrome root,
sibling authentication after one client's SIGKILL, cookie persistence after
browser close/reopen, and process inventory returning to baseline. It does not
bypass Google in production: its explicit `startHarnessProvisionSession` fixture
arm does not exercise Google admission at all.

The process inventory reads actual NUL-delimited `/proc` argv and also recognizes
Chrome's rewritten single-entry process title. It matches whole profile arguments,
excludes `--type` children from the root count, and includes both profile-bearing
processes and processes with the fixture's inherited environment in teardown
inventory. Parser behavior is covered in the required test tier.

Evidence and limitations are recorded in [the evidence ledger](evidence/browser-broker/ledger.md).

## Optional real-service acceptance

Real Google-auth acceptance is optional validation, never a runtime or release gate.
The shared evidence contract, including fresh-credential negative controls and
native-transport distinctions, is in
[operator-acceptance-runbook.md](operator-acceptance-runbook.md). This section
adds the broker-specific setup; it does not make a fixture-only run a real
qualification.

No enrolled real test Google profile or three authorized service drivers were
provided for this worktree. Existing harness profiles contain fixture cookies;
they are not real Google identities. Do not clone a live operator profile or copy
its cookies into the harness.

1. Create a dedicated test HOME, config directory, and profile **inside this
   worktree**. Run the normal `connect` flow with those HOME, XDG_CONFIG_HOME,
   TRUSTY_SQUIRE_PROFILE_DIR, and pinned TRUSTY_SQUIRE_ACCOUNT_ID values. A human
   must complete the account/passkey and real Google sign-in. Finish and close
   the ceremony browser before running the acceptance arm.
2. Supply three sessions across Resend and Neon: one of each runs concurrently
   with a duplicate provider. Reusing a provider, URL, account, and driver is
   expected; Xata is not a required live resource. Each driver exports
   `captureCredentialBaseline({ call, sessionId, initial, run })` and
   `provision({ call, sessionId, initial, run })`, using only MCP tool calls.
   The baseline returns `account_id`, `provider_credential_ids`, and an
   `initial_auth_state` of `authenticated`, `unauthenticated`, or `unknown`.
   `provision` returns only the run-bound provider credential identity and exact
   vault reference; it does not choose the probe or perform cleanup. For a
   `revoke` manifest, the driver additionally exports
   `revokeCredential({ call, sessionId, initial, run, providerCredential })`.
   The harness selects the reviewed provider GET, probes the old valid control,
   creates and probes the fresh exact vault reference, and only then invokes
   optional revocation. The checked-in
   `apps/mcp/scripts/bounded-credential-driver.mjs` is the supported reusable
   driver for all three sessions, so no per-session JavaScript module is needed.
   Specify evidence for the intended account, provider-side creation, and the
   exact vault identity. A dashboard title or an old valid credential is
   insufficient. Choose flows without unapproved purchases or destructive
   account changes.

   Credential creation runs through `repl` (`page.observe`, `page.click`,
   `page.type`, `page.evaluate`, and `vault.captureFromPage`). The final
   `repl({ sessionId, close: true })` result is validated against the broker's
   closure confirmation (`closed: true`, no `closeError`, and `receipts`); the
   acceptance harness does not persist separate closure truth.
   Its `driverEvidence.baseline` and `driverEvidence.provision` stages contain
   at most 12 ordered `repl` MCP calls; every call has an `id`, `tool: "repl"`,
   and `arguments` (`code`, optional `timeoutMs`), and may have
   `require_pattern` and `timeout_ms`. `$RUN_LABEL` and `$SESSION_ID` are
   substituted in arguments. A capture step may set `continue_on_error: true`
   to retain the metadata-only error result. Follow-up steps may bind prior
   outputs via `{ "$from": { "step": "capture-step", "path": "..." } }` and gate
   execution with `{ "when": { "step": "capture-step", "path": "...", "equals":
   "..." } }`. The scaffold never loops or repeats a mutation step. Evidence
   fields are either `{ "literal": ... }` or `{ "step": "step-id", "path":
   "value.path" }`; string evidence may additionally use a named
   `(?<value>...)` `pattern` (`as: "timestamp"` converts an observed ISO time).

   Before filling a live manifest, observe and record these facts from each
   provider page: the authenticated account identifier; the complete pre-run
   credential IDs including the old-control ID; the unique create-key control,
   name field, and final create control refs; the result path containing core's
   captured vault reference; and provider-rendered new key ID, exact run label,
   account ID, and creation timestamp. If any fact is absent or ambiguous, stop:
   a guessed selector, harness timestamp, or old key is not qualifying evidence.
   For `revoke`, add a bounded stage whose first calls re-observe the exact new
   provider ID, revokes that ID, and reads the resulting confirmation. Set
   `driverEvidence.revoke.evidence.provider_credential_id` and `.status` to
   observed step/path evidence (not literals); status must resolve to `revoked`
   and the ID must equal the supplied fresh credential. `$CREDENTIAL_ID` binds
   that credential in revoke-stage arguments and patterns. The driver returns
   the bound cleanup receipt only after confirmation; it runs after the probe.
   `apps/mcp/scripts/bounded-driver-evidence.example.json` is the copyable,
   executable schema; replace its `observed-*` refs and evidence patterns only
   after those values have been read from the live page. Use unique stable
   `@label` aliases for a reusable driver; `@e:` IDs belong to one session and
   must never be copied from a preparatory session into a fresh harness session.
   Alternatively, add a current-session query step and bind its returned ref
   through `$from`; verify uniqueness before authorizing the mutation.
   The manifest may inline that object as `driverEvidence` or point
   `driverEvidenceFile` at a per-session JSON copy beside the manifest, as the
   manifest example does.

3. Copy `apps/mcp/scripts/broker-live-acceptance.example.json` to an ignored
   worktree-local file. Fill in the exact release/native command, isolated
   profile and config paths, expected provider account identities, DOM evidence,
   and old valid provider/vault controls. An old credential proves the negative
   control works but cannot satisfy the fresh result.

   Add the `driverEvidence` object described above to each service. Provider probes are reviewed in
   `apps/mcp/scripts/fresh-credential-policy.mjs`; drivers cannot substitute an
   arbitrary request or self-assert harmlessness. The current probes are Resend
   `GET /domains` and Neon `GET /api/v2/projects`. The final manifest and probe
   catalog accept only these two providers.

   Installed-command initialization is only a packaging/stdio diagnostic. It
   does not prove that the configured native host selected or connected to that
   command. From the actual configured native host connection, record the
   initialize server version, host connection/session ID, a tools/list result
   containing `repl`, and one completed read-only `list_credentials`
   call in the shape shown by
   `apps/mcp/scripts/configured-native-evidence.example.json`. Save it beside
   the ignored manifest and set `configuredNativeEvidence` to its relative
   path. The combined harness rejects installed-command evidence in this slot.
4. Build and run the hermetic qualification tests before live acceptance:

```bash
pnpm --filter @trusty-squire/mcp build
pnpm --filter @trusty-squire/mcp exec vitest run \
  scripts/fresh-credential-policy.test.mjs \
  scripts/native-launch-diagnostics.test.mjs \
  scripts/bounded-credential-driver.test.mjs \
  scripts/broker-live-acceptance.test.mjs \
  src/__tests__/install-targets-e2e.test.ts \
  src/bot/__tests__/broker-shared-mcp.test.ts
```

5. Firstmate runs the SDK concurrency arm directly in Node, after recording
   actual configured-host evidence through that host's native MCP tools. This
   command may use the enrolled isolated profile and perform the manifest's
   authorized fresh provider mutations; it is not a native-host invocation.

```bash
node --input-type=module <<'JS'
import { runNativeAndConcurrencyAcceptance } from './apps/mcp/scripts/broker-live-acceptance.mjs';
console.log(await runNativeAndConcurrencyAcceptance('./.broker-acceptance/manifest.json'));
JS
```

`chrome-devtools-axi run` executes scripts against its browser `page` object;
it is not a Node module runner for the SDK harness. Obtain configured native MCP
proof from the actual host connection. Use `page.screenshot()` inside `repl` on
the relevant Squire session to record visual transitions. Preserve missing
provider account, key ID, creation-time, and native-host evidence as missing;
do not fill templates with inferred success.

The installed-command arm performs only MCP initialization and records the
selected command, expected and initialized versions, connection epoch, bounded
exit, and sanitized stderr classification. It must report `ready`. The separate
configured-host evidence must also validate; neither installed-command nor SDK
concurrency substitutes for the actual configured native host connection.

The concurrency arm launches three independent MCP stdio servers against one
production broker and one enrolled profile. All three sessions run concurrently
with distinct mutable page ownership.
The harness requires actual Google admission, validates old and new keys
with provider-specific read-only probes, checks overlap/isolation, and records
every closure receipt. Preserve its evidence file and run the broader reviewed
auth matrix. A fully successful run writes an inert profile-local evidence record
bound to that account and the three tested service hosts. The record is evidence
of that run only; it neither enables concurrency nor substitutes for the reviewed
real-auth matrix. A failed or interrupted run removes its in-progress record;
never create or copy this record manually.
