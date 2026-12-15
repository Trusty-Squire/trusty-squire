<p align="center">
  <a href="https://trustysquire.ai" target="_blank" rel="noopener noreferrer">
    <img width="84" height="84" src="https://trustysquire.ai/logo.svg" alt="Trusty Squire shield" />
  </a>
</p>

<h1 align="center">Trusty Squire</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@trusty-squire/mcp"><img src="https://img.shields.io/npm/v/@trusty-squire/mcp?logo=npm&color=cb3837" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/@trusty-squire/mcp"><img src="https://img.shields.io/npm/dm/@trusty-squire/mcp?color=cb3837" alt="npm downloads" /></a>
  <a href="https://github.com/Trusty-Squire/trusty-squire/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Trusty-Squire/trusty-squire/ci.yml?branch=main&label=CI&logo=github" alt="CI status" /></a>
  <a href="https://github.com/Trusty-Squire/trusty-squire/stargazers"><img src="https://img.shields.io/github/stars/Trusty-Squire/trusty-squire?logo=github&color=eac54f" alt="GitHub stars" /></a>
  <a href="https://github.com/Trusty-Squire/trusty-squire/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="license" /></a>
</p>

<p align="center"><strong>Empower agents with auth and payments.</strong></p>
<p align="center">MCP tools to automate auth and pay with vault-backed keys and approved card entry.</p>

Trusty Squire is an **MCP server that lets Claude Code, Codex, Cursor, OpenCode, Goose, and other coding agents sign up, provision, and purchase on your behalf**. It opens a real browser, works through signup, sign-in, setup, and checkout flows one step at a time, clears the bot-detection and email-verification steps that make operator tools stall, and hands the job back to a person only when one is actually required. That covers wiring up OAuth and API keys for the app you're building as much as it covers paying a checkout, sending a gift, or booking something — the same operator primitives drive all of it.

Provider secrets and payment cards are write-only through the agent's credential tools: those tools return references and authenticated results, never stored plaintext. Normal operator observations mask released card values; the separate [live-share contract](docs/operate-live-share.md) defines the raw view's bearer URL boundary. When a task genuinely needs credential plaintext somewhere the agent controls, `fetch_credential` releases it — for one credential, once, and only after you sign that exact request with your passkey. Backend access is a host-scoped, rate-limited, independently revocable grant, so a leaked token is killed without rotating the provider key — and you connect Google or GitHub yourself in a real browser, so the agent never types your password. Full [threat model below](#security-and-threat-model).

## Direct payment observation

The agent drives the live checkout from ordinary browser evidence via the `repl`
MCP tool (or the `@trusty-squire/mcp/client` SDK). It reads the amount,
currency, DCC choice, card controls, validation errors, requests, and rendered
state with `page.observe()` and `page.screenshot()`, then uses `page.click()`,
`page.type()`, `page.select()`, `page.press()`, and `page.scroll()` to advance
the purchase. A spinner is evidence; the operator does not translate it into a
payment stage.

When card fields and the final checkout submit control are ready:

1. List saved cards with `list_payment_cards` (or `vault.cards()` inside `repl`)
   to pick the `cardId` / `card_ref`.
2. Request a Vouchflow payment approval via `vault.grant({ kind: "payment", ... })`
   (or `session.vaultGrant(...)`), binding the page handle, origin, card, and
   purchase terms. If approval has not been granted yet, `vault.grant` returns
   `status: "approval_pending"` with an `approvalId` and `approvalUrl` (and the
   server watches the decision to emit `notifications/approval_decided`). After
   the cardholder signs with their passkey, resume by calling `vault.grant`
   again with that `approvalId`; the broker records the approved, page-bound
   grant in its durable ceremony WAL.
3. Call `vault.pay({ approvalId, submitIntentId, cardId, ..., fields: { panTarget, cvvTarget, expiryTarget?, expMonthTarget?, expYearTarget?, holderTarget?, submitTarget } })`
   (or `session.vaultPay(...)`). `vault.pay` requires the WAL-recorded approval
   from `vault.grant`, registers the released PAN/CVV in the session output
   mask, fills the named card fields inside the privileged broker (supporting
   sibling PCI iframes sharing `recipientFrameOrigin`, combined `MM/YY`
   `expiryTarget`, and main-frame `submitTarget` pinned to `topOrigin`/`docGen`),
   consumes the approval atomically with `submitIntentId` to prevent duplicate
   charges, and dispatches the bound `submitTarget`. Do not click Place Order separately.

After `vault.pay` dispatches submit, keep observing the live page with
`page.observe()` and `page.screenshot()` for merchant confirmation, validation
errors, or a 3-D Secure challenge. `vault.pay` never searches for a provider,
chooses a saved-card UI, rereads the total, clears fields, or diagnoses the
checkout outcome.

Hosted-field providers can render decoy autofill or focus-helper inputs beside
the actual field (notably Braintree and Stripe). Choose the ref for the visible
card control, not a helper input. Before placing the order, re-observe and
confirm that no competing merchant-saved-card radio or option remains selected.
If a 3-D Secure challenge appears, the operator detects it on the next
observation or action result, notifies the cardholder once through the purchase
notification path, and reports `three_ds` with state `challenge_detected`; keep
observing the live checkout while the cardholder completes it. `three_ds` can
also carry state `sdk_error_retryable`: no challenge rendered and nothing
notified, because the processor's own SDK failed to launch its challenge UI
(e.g. `THREEDS_CARDINAL_SDK_ERROR` in the page's error telemetry). That failure
is transient — the checkout re-arms, and resubmitting the payment is expected
to launch the challenge. It is advisory only: nothing is gated, and a detected
challenge always takes precedence. Once a challenge has rendered in the
session, the advisory is never reported again, so a resubmit prompt can never
ride a checkout that already completed one.

Before the first card write, the operator installs a session-lifetime output
mask for that released PAN and security code. Normal DOM/AX observations, raw
attribute/subtree reads, network headers and bodies, errors, console evidence,
and screenshots replace or cover complete values and ordinary PAN prefixes of
at least eight digits. Merchant last4, brand, name, expiry, billing address,
amounts, currency/DCC, HTTP errors, API keys, and 3-D Secure controls remain
visible. The agent fills non-card checkout fields, selects currency/shipping, obtains
the payment approval via `vault.grant`, invokes `vault.pay` with the card
fields and bound `submitTarget`, and follows post-submit confirmation or 3-D
Secure from the same generic observation stream. There is no operator-owned
payment-outcome state machine.

This is a narrow ordinary-checkout boundary, not hostile-page information-flow
containment. It is designed for ordinary forms and reachable hosted fields;
provider-specific behavior still has to be verified from the returned field
results and fresh observations. A hostile page can split, encode, or
canvas-render a card value so it no longer matches the released value; the
operator does not add a broad secret scanner or claim to defeat that page.

## Install

```bash
npx @trusty-squire/mcp connect
```

`connect` signs you in with Google or GitHub, detects your coding agent, and merges the `squire` MCP server into its existing configuration. By default, sign-in opens a tab in Trusty Squire's shared browser — the broker's browser, which is the only browser this product launches — so one sign-in binds this machine and warms the bot profile. When that browser is on the machine's own screen and you are running `connect` there, you finish sign-in in the window in front of you — no URL and no virtual display. Otherwise — the shared browser started without a screen on a private Linux Xvfb display (`-nolisten tcp`), or you are running `connect` over SSH or a TTY with no screen of your own — the ceremony prints a single-use `ShareGateway` live-share URL; open that URL on any device. `ShareGateway` streams and forwards input for only the ceremony tab over a single WebSocket (zero `x11vnc`, `websockify`, or noVNC processes, and no sibling tabs or host desktop exposed). macOS and Windows draw their windows natively, so a local desktop `connect` uses the window in front of you there while remote/SSH callers receive a `ShareGateway` link. If the ceremony cannot be shown, `connect` stops with an explanation instead of waiting indefinitely. Pass `--skip-browser` for link-only sign-in in your own browser; claimed installs settle `connected` without requiring a Google cookie in the bot profile, and any site that later needs browser auth prompts lazily via authenticated live-share.

The browser service owns sign-in after `connect` returns; ending the command does not interrupt it. Press Finish in the wizard to close the sign-in window. If Finish cannot be acknowledged, the wizard stays open and offers a retry. See the [broker ceremony contract](browser-broker.md) for completion, expiry, and exposure cleanup. Operators may set both `TS_LOGIN_PUBLIC_HOSTNAME` and `TS_LOGIN_LOCAL_PORT` to reuse an externally managed named tunnel, which Trusty Squire never creates or stops. If that fixed local port is busy, login reports it and uses a one-off quick tunnel instead. Restart the agent and ask for the finished website outcome. Trusty Squire is free to start.

`connect` is also the only way to sign in again: `--force-relogin` switches the bound account and `--force-relogin=google` or `--force-relogin=github` refreshes one provider session. A sign-in that needs a ceremony runs in the browser service after the command exits; run `connect` again after Finish to read the outcome. Use `--force-relogin` to refresh a stale session. The detailed [provider-probe and ceremony contract](browser-broker.md) describes identity checks, completion, and failure handling.

Local state is kept separately for each connected account, and `connect` pins
that account in the agent's MCP configuration; connecting another account does
not replace the first account's state. To remove just one account, run
`npx @trusty-squire/mcp logout --account=<id>`; without `--account`, `logout`
removes the most recently connected account. `--account` requires a nonempty
account ID.

To choose a target explicitly:

```bash
npx @trusty-squire/mcp connect --target=codex
```

`connect` accepts `--target <agent>`, `--force-relogin` (optionally with
`google` or `github`), `--skip-browser`, and `--json`. `settings` accepts
`--target <agent>`; `logout` accepts `--account <id>`. Value options accept
both `--flag value` and `--flag=value`. Unknown flags, missing values, and
invalid choices stop with a usage error (exit 64) before setup or logout
starts. Set `TRUSTY_SQUIRE_API_BASE` in the process environment to use a
development API. Change registry participation in interactive `settings`.

Callers that must not parse English can pass `--json`. Connect then writes **newline-delimited JSON** to stdout: one complete, self-sufficient report per line, written whenever the run's answer changes, and the last line carries `"terminal": true`. Read lines, not prose — the line that names the live sign-in URL goes out as soon as the link exists. In the default (in-browser) path connect then hands the sign-in to the browser service and exits; only `--skip-browser` waits on a human. Human output stays on stderr, and `--json` skips setup prompts so the picker never draws on the machine channel. A first-time install has no MCP session yet, so this flag is the machine contract — not a server tool.

```bash
npx @trusty-squire/mcp connect --json --target=codex
```

Every exit path answers, including a run that fails before it resolves a target, so the machine channel is never empty and always ends. Each line is a connect report (it carries `state`) unless connect refused the arguments, in which case the one line is `{"error":"usage","message":"…"}` and the exit code is 64 — a rejected flag is not a connection state.

Each report carries seven fields:

- `terminal` — `false` while the run is still going, `true` on the line that ends it. Exactly one line per run is terminal, and it is the last one.

- `state` — one of five:
  - `connecting` — startup is in progress. This non-terminal line is written before the browser-service wait so a caller gets an immediate answer; `sign_in_url` and `account` are `null`.
  - `connected` — this machine is bound to your Trusty Squire account with a valid session token. `account` is set, and `account.providers` carries informational metadata about warm provider sessions observed in the bot profile (non-Google and `--skip-browser` installs settle `connected` with `reason: null` rather than failing for a missing Google cookie). `reason: "cached_cookie_evidence"` is reported only when the fast path read local cookie evidence without running a live probe.
  - `needs-sign-in` — a sign-in is outstanding **and Squire holds its live URL**. `sign_in_url` is always a string here; this is the only state that promises one. Non-terminal lines in this state are how a caller gets that URL, and the browser's placement, while both still reach something. A terminal `needs-sign-in` with a placed `browser_location` means the browser service now holds the sign-in: it completes the [broker ceremony](browser-broker.md) with no connect process running. Run connect again afterwards to read the outcome; a connect while that sign-in is still open returns the same URL and window instead of starting another.
  - `busy` — Squire could not read or use the bot profile to answer, including a ceremony refused because another session holds the browser (the profile gate's refusal, or a resident broker declining to yield). `holder` says who has it. A broker that died mid-ceremony is not this — that is the run failing, and it reports `no-browser` with `reason: "run_failed"`.
  - `no-browser` — connect could not complete the requested sign-in. `reason` names the cause: an explicit scoped provider refresh (`--force-relogin=google` or `--force-relogin=github`) did not land (`requested_provider_missing`), the sign-in returned a different account (`account_mismatch`), the link lapsed (`install_expired`), or the run failed before it could settle (`run_failed`). The one cause with `reason: null` — "nothing here could be shown the page" — is named by `browser_location: {kind:"unreachable"}` instead.
- `sign_in_url` — the one sign-in URL, or `null`. Always a string when `state` is `needs-sign-in`; a `no-browser` run may also carry one when the install is still open but nothing here could show it.
- `account` — `{ id, providers }` whenever the run proved which account this machine is bound to, which is not only when it ends `connected`: a `no-browser` run whose scoped refresh missed, and a `busy` run whose stored session names an account, both carry it. `null` when the run never proved a binding. `account.providers` is informational metadata listing warm provider sessions observed in the bot profile or established during the ceremony. `[]` means no warm provider cookies were found (sites needing auth will prompt lazily via live-share), and `null` means the profile was not checked — treat `null` as "not checked", never as a sign-in failure.
- `holder` — who holds the bot profile, as read: `{kind:"none"}`, `{kind:"other",code:"singleton_lock"|"operation_lease",pid}`, or `{kind:"unknown",reason:"cross_host"}`. `singleton_lock` is a live Chrome on the profile that this run did not launch — its own ceremony window is never reported as a holder; `operation_lease` is another Squire run that claimed it for work (a `--force-relogin` wipe holds the lease with no browser running). A lock left behind by a dead process is `none`, not a holder, and `busy` with `holder:{kind:"none"}` means nothing holds the profile — Squire just could not verify it (see `reason`).
- `browser_location` — where the ceremony browser actually opened, reported by the code that placed it: `{kind:"host_screen",display?}` (the screen you are at), `{kind:"virtual",url}` (a single-tab `ShareGateway` live-share URL, reported on a non-terminal line the moment the tunnel is up), `{kind:"unreachable",reason}` (nothing here could be shown the page — also the answer when a ceremony ran but no path ever reported a placement, with `reason` naming the failure), `{kind:"none"}` (no browser was opened, including `--skip-browser` link-only sign-in), or `{kind:"unknown",reason}` (a browser opened that Squire did not place). Squire decides this; callers do not detect screens.
- `reason` — only what the five fields above cannot say: `requested_provider_missing`, `account_mismatch`, `profile_unverifiable`, `install_expired`, `cached_cookie_evidence`, `run_failed`. `null` otherwise.

The [broker ceremony contract](browser-broker.md) defines the sign-in lifetime and cleanup. A `sign_in_url` connect hands back is still open. A `--skip-browser` wait that reached that deadline, or a link the server reported lapsed, is `no-browser` with `reason: "install_expired"` and no URL at all.

Supported targets: `claude-code`, `cursor`, `codex`, `opencode`, `goose`, `cline`, `continue`, and `hermes`.

On Linux, connect registers and starts a systemd user service; on macOS, a launchd user agent. When neither manager exists, connect and `mcp server` start one on-demand broker (no supervisor, at most one start per call). MCP clients connect to that broker and report "broker not running" after bounded retries if it is stopped, or the broker's own start error if an on-demand start fails. Installer-written client entries use `@trusty-squire/mcp@latest`. The interactive setup also offers an optional 2Captcha key, stored in your vault.

| Command or option | Purpose |
| --- | --- |
| `connect` | Set up this machine; the default when no command is given. |
| `settings` | Edit registry and email verification choices. |
| `logout [--account=<id>]` | Clear one local account session. |
| `help`, `--help`, `-h` | Show CLI help. |
| `--target <agent>` | Choose a coding agent for `connect` or `settings` instead of detecting one. |
| `--account <id>` | Select the local account session to clear with `logout`. |
| `--force-relogin[=google\|github]` | Reopen sign-in for the account or one provider. |
| `--skip-browser` | Link-only sign-in in your own browser; settles `connected` without warming the bot profile (sites prompt lazily via live-share). |
| `--json` | Stream machine-readable connect reports and skip setup prompts. |

The Squirewright browser runtime drives stock Chrome directly over CDP (with zero
Playwright/Patchright dependency) through the shared local broker.

## What happens

1. Your coding agent names the website and the outcome it needs: an account,
   authenticated setup, app publishing, a purchase, a gift, or a booking.
2. Trusty Squire works through the service flow in the shared broker browser
   using `repl` (or `@trusty-squire/mcp/client`), with optional named durable
   profiles (`profile`) or disposable isolated browser contexts (`ephemeral: true`).
   Saved logins and OTPs are injected inside the broker through `vault.login`
   and `vault.otp`; Google OAuth sign-in is serialized on the shared profile.
3. If the flow produces an API key or client secret, Trusty Squire captures it
   into the vault without returning the raw value through its credential tools.
4. The agent can make an authenticated request, create a host-scoped app grant,
   or use a saved card for a supported checkout after you approve the purchase.
5. Eligible successful flows can become signed registry skills, so later runs can replay verified steps instead of rediscovering every click.

If a site requires phone verification, a hard CAPTCHA, an unresolved 3-D Secure
challenge, an unsupported payment method, or another human decision, the run
hands control back and tells you. It does not guess or pretend the task completed.

## Supported services

Discovery pages are generated only for services with an active skill in the Trusty Squire registry. The first five detailed pages cover Braintrust, Cerebras, Clerk, DeepInfra, and Zilliz Cloud. Each sample has explicit signup evidence in its active registry record and a provider request checked against official API documentation. The service hub also lists every active registry entry; the remaining detail pages stay unpublished until their workflow and unique content pass review.

Browse the [active service catalog](https://trustysquire.ai/services). Maintainers can detect registry drift before merging with:

```bash
pnpm seo:verify-services
```

The registry controls which service pages exist. An external list is never used to claim support.

## Keep provider keys out of agent context

Ask the agent to create a scoped backend grant:

```text
Grant this backend access to Clerk through Trusty Squire with a limit of 100 requests per hour.
```

Before minting the grant, make `api.clerk.com` the credential's primary allowed host in the Vault. The egress proxy refuses every other upstream host. This explicit policy step is required when the signup host and provider API host differ.

The agent calls the real MCP tool with the service and requested limit:

```text
grant_app_access({
  service: "clerk",
  rate_limit_per_hour: 100
})
```

Rate limits are opt-in. Omitting `rate_limit_per_hour` creates an unlimited
grant; host scoping, auditing, and revocation still apply. When a grant reaches
an explicit hourly limit, the proxy returns `429 rate_limited` with
`scope: "grant"`, `Retry-After`, and window/reset metadata.

The proxy passes the provider's response through as it arrives and forwards the
upstream response headers (cookies, hop-by-hop headers, and the upstream
content-length removed), so a streaming completion — `stream: true`,
`text/event-stream` — reaches the app event by event rather than in one block
once generation has finished. The body is not buffered and carries no size cap.

The result contains a host-scoped egress `base_url` and a `token`, not the Clerk secret key. The token is returned once through the MCP result and remains valid until revoked. That means the scoped grant token can enter agent context; it is not the provider key. Move it directly into backend-only deployment secret storage, never browser code, logs, or source control. If you need zero grant-token exposure to the model, use `use_credential` for agent-initiated requests instead. Trusty Squire removes the grant authorization at the boundary and injects the vaulted provider credential into the upstream request.

## Security and threat model

- Provider credentials are encrypted in the vault and are write-only to agent credential tools. Those tools return references or authenticated results, not stored plaintext. `fetch_credential` is the single exception and it is not the agent's to take: it returns the raw value only after you approve that specific fetch with your passkey, once per approval, with the reveal recorded in the audit ledger.
- The raw provider key is injected only into the outbound provider request. It does not need to land in chat, generated code, the consuming app, or the project's `.env` file.
- App grants are host-scoped, auditable, rate-limitable, and independently revocable. A leaked grant can be revoked without rotating the provider key.
- You connect Google or GitHub in a real browser. Trusty Squire does not ask the coding agent to type those passwords.
- Saved cards are encrypted in your browser with a passkey-derived key. For a
  purchase, your phone releases the card only after approving the exact purchase
  details shown on the approval page via `vault.grant({ kind: "payment", ... })`.
  Once approved, `vault.pay` fills the card fields and dispatches the bound
  `submitTarget` action under the WAL payment journal, and the caller then
  observes the resulting page state (for confirmation, merchant errors, or a
  3-D Secure challenge) through `page.observe()` / `page.screenshot()`. The API
  temporarily relays only operator-sealed card ciphertext and its signed mandate.
  Trusty Squire's API never receives plaintext PAN or CVV. The normal operator
  read path masks the released PAN (including ordinary formatted spellings and
  prefixes of at least eight digits) and security code before model-facing
  output; hostile transformed page output is outside that narrow boundary. See the
  [security model](https://github.com/trusty-squire/trusty-squire/blob/main/SECURITY.md#client-encrypted-card-data)
  for the signed mandate's binding contract.
- Browser screenshots and diagnostics remain verbatim except for the released
  card's narrow PAN/security-code mask. Treat all other rendered values as
  potentially sensitive.
- Trusty Squire does not bypass phone verification, hard CAPTCHAs, 3-D Secure,
  payment authorization, or decisions that belong to a person. It stops for
  human input.

See the [security model](https://github.com/trusty-squire/trusty-squire/blob/main/SECURITY.md)
for the card and credential trust boundaries, and
[architecture](https://github.com/trusty-squire/trusty-squire/blob/main/docs/ARCHITECTURE.md)
for the system and data flows.

## MCP tools

Discover the installed tool inventory and schemas with `tools/list`. Trusty
Squire v2.0 exposes one browser tool — `repl` — alongside the vault, payment
card, app-access, and audit tools. The maintainer-only
`list_extract_failures` → `get_extract_failure` DOM-diagnostics pair is excluded
from the default surface; set `TRUSTY_SQUIRE_DIAGNOSTICS=1` in the MCP server
environment to opt into the diagnostics profile.

- Rejected tool calls return a JSON `error` envelope with a stable `code` and
  message. Malformed and unknown calls fail only that request; they do not stop
  the stdio relay or discard the broker-owned session.
  `server_unavailable` includes `retry.max_attempts: 1`: retry once, and never
  kill or restart the shared broker process.
- `repl` executes an async JavaScript body inside an unprivileged, OS-confined
  worker over the broker's versioned `rpcV1` channel, exposing only `browser`,
  `page`, and `vault` globals (plus bounded `console` and timers) with zero
  direct filesystem, network, environment, or secret access:
  - **Session lifecycle:** pass `url` (plus optional `profile` for a named
    durable profile or `ephemeral: true` for a disposable isolated
    `BrowserContext`) to open a new browser session, `sessionId` to continue an
    existing session across turns, or omit both for sessionless `vault.*` calls.
    Pass `close: true` to close the worker and browser session when finished.
  - **`browser` primitives:** `browser.pages()`, `browser.currentPage()`,
    `browser.newPage({ url? })`, `browser.closePage(pageId)`,
    `browser.newContext({ ephemeral?, url? })`, `browser.identities()` (returns
    signed-in Google/GitHub identities and default selection — latest signed-in
    profile/account when ambiguous unless explicitly specified).
  - **`page` primitives:** `page.handle()`, `page.navigate(url)`,
    `page.observe(opts?)`, `page.frames()`, `page.click(target)`,
    `page.type(target, text)`,
    `page.fillIdentity(target, field, { value?, account?, select? })` (types
    `first_name` / `last_name` / `full_name` / `birthday` / `country` from the
    signed-in Google account's profile inside the broker and returns only
    `{ status: "filled", field, source }` or
    `{ status: "needs_value", field, reason }`; a caller `value` wins, and
    country comes only from an explicit home address),
    `page.select(target, option?)`,
    `page.press(key)`, `page.scroll(dir)`, `page.screenshot(opts?)`,
    `page.evaluate(expr)` (same-origin only; cross-origin `frame(ref).evaluate()`
    is hard-refused), `page.share({ pageId?, reason? })`, and
    `page.stopShare({ pageId? })`.
  - **`vault` primitives:** `vault.list(filter?)`, `vault.cards()`,
    `vault.login(params)` (automated, zero Vouchflow), `vault.otp(params)`
    and `vault.verifyEmail(params)` (both automated, zero Vouchflow), `vault.capture(params)` (broker
    ceremony-fenced, zero Vouchflow, secret-scrubbed), `vault.pay(params)`
    (Vouchflow biometric approval required), `vault.fetch(params)`,
    `vault.grant(params)`, `vault.revoke(params)`, and `vault.reveal(params)`
    (Vouchflow biometric approval required).
    To use the signed-in Gmail inbox for a signup, pass `gmail: { since, recipient }`
    to `vault.otp` in place of vault selectors while keeping your input
    `target` or `targets`. Call `vault.verifyEmail` with the signup page's
    `contextId`, `pageId`, `docGen`, `topOrigin` and the same optional Gmail
    fields to open a verification link in that tab. Set `since` to the Unix
    time in milliseconds when you requested the email, and `recipient` to
    the signup address if you need to distinguish aliases. Both actions look
    for recent mail from the signup site's domain. They return action
    status and keep the code and link in the broker.
  - **Observation and masking:** `page.observe()` returns bounded DOM/AX
    controls and refs; stale or cross-page refs fail closed so the caller
    re-observes before acting. `page.screenshot()` returns real pixels with
    released PAN/security-code values covered by the narrow card-value output
    mask. When a 3-D Secure challenge renders after a card release, the broker
    notifies the cardholder once and surfaces `three_ds` without blocking or
    gating the session.
  - **Shared broker & egress:** Browser requests need no host declarations;
    broker sessions automatically share the
    [browser broker](docs/browser-broker.md) for the active Chrome profile.
    Identity-dependent actions check the live profile at their operation
    boundary; opening a session does not require Google sign-in. For proxy
    configuration and shared-browser operation, see the
    [broker configuration guide](docs/browser-broker.md#configuration-and-operation).
- **Migrating from v1.x `operate_*` / `inject_card` / `./signup`:** The legacy
  `operate_*` flat tools, `operate_drive`, `inject_card`, and the
  `@trusty-squire/mcp/signup` subpath were removed in v2.0. Move existing
  workflows onto `repl` (for MCP hosts) or `@trusty-squire/mcp/client` (for
  embedded Node callers):

  | Retired v1 surface | v2.0 `repl` equivalent | v2.0 `@trusty-squire/mcp/client` equivalent |
  | --- | --- | --- |
  | `operate_start` / `operate_finish` | `repl({ url, code })` / `repl({ sessionId, code, close: true })` | `openSession({ url, ... })` / `session.close()` |
  | `operate_observe` / `operate_screenshot` | `await page.observe()` / `await page.screenshot()` | `await session.observe()` / `await session.screenshot()` |
  | `operate_navigate` / `operate_click` / `operate_type` / `operate_select` / `operate_press` / `operate_scroll` | `await page.navigate(url)` / `click` / `type` / `select` / `press` / `scroll` | `await session.navigate(url)` / `click` / `type` / `select` / `press` / `scroll` |
  | `operate_share` / `operate_dialog` | `await page.share()` / `stopShare()` | `await session.share()` / `stopShare()` / `dialogs()` / `answerDialog()` |
  | `operate_login` / `operate_read_inbox` | `await vault.login(...)` / `await vault.otp(...)` or `await vault.verifyEmail(...)` | `await session.vaultLogin(...)` / `await session.vaultOtp(...)` or `await session.vaultVerifyEmail(...)` |
  | `operate_extract` / `operate_drive` + `./signup` | `await vault.capture(...)` | `openSession({ captureDestination: { kind: "caller_sink", sink } })` + `await session.vaultCaptureFromPage(...)` |
  | `inject_card` | `await vault.grant({ kind: "payment", ... })` (resume with `approvalId`) → `await vault.pay({ approvalId, submitIntentId, fields: { ..., submitTarget } })` | `await session.vaultGrant(...)` → `await session.vaultPay(...)` |

- `list_payment_cards` returns saved-card labels and opaque references (`card_ref`),
  and `edit_payment_card` updates non-secret card metadata with passkey approval.
  Inside `repl` or `@trusty-squire/mcp/client`, request and resume the single
  Vouchflow payment approval via `vault.grant` / `session.vaultGrant`, then pass
  the approved `approvalId`, `submitIntentId`, card reference, card field
  targets, and bound `submitTarget` to `vault.pay` / `session.vaultPay`. It
  fills the named card fields, dispatches the bound submit action, and never
  returns plaintext PAN/CVV.
- `list_credentials` and `use_credential` find saved credentials and make authenticated API calls without returning raw values.
  Before provisioning, call `list_credentials` with
  `{"service":["exa","groq","cartesia"],"fields":"summary"}` to check for
  existing keys without returning the whole inventory. `service` accepts one
  string or a nonempty array and matches exact service names after trimming
  whitespace and ignoring case. `fields: "summary"` selects compact metadata;
  calling with `{}` preserves the full metadata inventory. Discover the exact
  projection and inputs through the installed server's `tools/list` description
  and schema.
- `fetch_credential` returns a credential's raw value to the agent — the one path that does. It first returns an approval link and no value; you open it and sign with your passkey; the agent resumes with the returned `approval_id` and receives the value once. The agent may pass a short `reason`; the page asks the reveal as a question naming the credential, shows which agent is asking, quotes that stated reason, and says when the approval expires. Denial or expiry releases nothing, and a mutation or payment approval cannot be used here. Reach for it only when the key must land somewhere the agent controls (a GitHub Actions secret, a `.env`) with no server-side injection path — `use_credential` is the right tool for calling an API.
- `edit_credential` changes only an existing credential's non-secret name,
  `allowed_hosts`, or `login_hosts`; `delete_credential` soft-deletes one. Each
  first returns a Telegram/passkey approval link bound to the operation, exact
  credential reference, and edit before→after. Neither tool can read or alter
  the secret value. Rotate an existing secret explicitly in the web vault (or
  pass a distinct `label` to `store_credential` to create a separate entry for
  the same service without overwriting the existing one).
- `grant_app_access` and `revoke_app_access` create and remove scoped backend access.
- `audit_log` reports credential activity without exposing credential values. It
  defaults to a shaped security ledger: lifecycle events and anomalies (non-2xx,
  429, rejected calls) as rows, routine proxied egress collapsed into per
  credential/host/burst rollups with per-grant running totals. Pass a rollup's
  `id` as `expand` for its individual calls, or `view: "raw"` for the flat
  per-request stream.

## One README for GitHub and npm

The root `README.md` is the canonical short README. The npm pack lifecycle copies it into `@trusty-squire/mcp` byte-for-byte, then removes the generated package-local copy after packing. GitHub and npm therefore publish the same short README, and this file holds the full reference.

## Development

```bash
git clone https://github.com/Trusty-Squire/trusty-squire.git
cd trusty-squire
./scripts/bootstrap.sh
```

After bootstrap, `pnpm typecheck` and `pnpm test` should pass. Stop local services with `docker compose -f docker-compose.dev.yml down`; add `-v` to reset their data.

Requirements: Node 20.11.0 (`.nvmrc`), pnpm 8.15+, Docker, and Docker Compose.

Repository map:

```text
trusty-squire/
├── apps/
│   ├── api/        Accounts, OAuth, machine tokens, proxy, inbox, vault, and billing
│   ├── mcp/        MCP server, browser operation tools, and credential tools
│   ├── registry/   Signed website skills and verification service
│   └── web/        Marketing site and vault UI
└── packages/
    ├── vault/         Encrypted credential storage and audit log
    ├── skill-schema/  Shared schema for replayable website skills
    └── recipe-schema/ Shared wire schema for operator replay recipes
```

Product and public-web changes should follow [PRODUCT.md](https://github.com/trusty-squire/trusty-squire/blob/main/docs/PRODUCT.md) and [DESIGN.md](https://github.com/trusty-squire/trusty-squire/blob/main/docs/DESIGN.md).

## License

[MIT](https://github.com/trusty-squire/trusty-squire/blob/main/LICENSE) © Trusty Squire
