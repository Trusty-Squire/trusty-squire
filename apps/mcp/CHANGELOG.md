# Changelog — @trusty-squire/mcp

## 1.4.1-rc.15 (2026-12-16)

- Replace `*.trycloudflare.com` quick tunnels with the first-party `live.trustysquire.ai` WebSocket relay for setup sign-ins and CAPTCHA/login takeovers (#1339).
- Add Plaid-style co-equal app co-branding support across `/install` onboarding (#1338).
- Retire the playbook registry and `playbooks` MCP tool (#1337).
- Keep live takeover active across caller abort and raise default REPL wall timeout (#1336).

## 1.4.1-rc.14 (2026-12-14)

- Support split-iframe PCI card field pinning and combined expiry fields in `vault.pay`, and fix `vault.grant` payment-approval wakeup notifications (#1334).

## 1.4.1-rc.13 (2026-12-14)

- Make built-in website login 2FA zero-touch without Vouchflow prompts, add additive-only agent TOTP enrollment (`vault.enrollTotp`) across the REPL/SDK/broker, and update `SKILL.md` instructions (#1332).

## 1.4.1-rc.12 (2026-12-14)

- Refuse duplicate credential overwrites and require distinct labels (#1329).
- Open Telegram browser shares without login, preserve active takeovers, and surface CAPTCHA diagnostics (#1328).
- Add server-derived TOTP authenticator with Vouchflow 2FA gating (#1326).
- Surface broker `captchaVisionChallenge` onto MCP `repl` results as real MCP image blocks without base64 in text (#1330).
- Move playbook publishing and Gmail OTP settings to the web console (#1323).
- Refresh `SKILL.md` for harnesses whose MCP binding `connect` preserves (#1325).
- Accept observed refs and elements as REPL page targets (#1324).

## 1.4.1-rc.11 (2026-12-14)

- The main browser profile is the default: the name `default`, a blank name, and no name all resolve to it and its bound account; a sign-in on another profile never re-binds unnamed callers; creating a profile named `default` is refused, and a legacy `profiles/default` is migrated aside (#1320).
- Remove legacy v1 skill registry routes and stores (#1321).
- Fix MCP real-browser failures for live-share and popup lineage (#1319).
- Raise broker service lifecycle timeouts above the 30 s shutdown budget (#1318).

## 1.4.1-rc.10 (2026-12-14)

- Coalesce mobile live-share touch moves, add tap slop to prevent phantom slow-scrolling and missed button taps, remove the overlay paste bar, and paste directly from the clipboard into the active remote input (#1314).
- Add sandboxed REPL playbook lookup, sharing, and outcome reporting tools backed by the registry (#1315).
- Add `page.fillIdentity` in the REPL to fill signup identity fields from the signed-in Google profile without exposing values to the model (#1313).
- Compact `connect` output when refreshing already-connected harnesses and remove the legacy v1 skill-registry disabled notice (#1316).
- Keep the mobile live-share canvas full width during vertical keyboard resizes until the resized frame paints (#1312).

## 1.4.1-rc.9 (2026-12-14)

- Keep mobile live shares visible across viewport resizes and main-frame navigations without blanking to black, keep focused inputs scrolled above the mobile keyboard, and reject gestures or end mouse drags when a frame goes stale (#1310).

## 1.4.1-rc.8 (2026-12-13)

- Support `TRUSTY_SQUIRE_PROFILE=<name>` to pin a process (CLI, relay, MCP server, broker daemon, and client) to a named profile and its bound account, refusing to fall back to the default profile when unbound or missing (#1306).
- Fit live-share viewports before painting the first frame and hand off setup directly from `/install` into live share (#1305).
- Connect and list multiple named Chrome profiles and accounts (`connect --new-profile=<name>`, `--profile-name=<name>`, `profiles`) through one shared broker (#1302).

## 1.4.1-rc.7 (2026-12-13)

- Fix Linux systemd specifier and `%`-escaping handling in the broker service installer so upgrades and `connect --force-relogin` expand `%h` / `%t` / `%%` safely, self-heal units already corrupted with doubled `%` socket paths, and wait for an activating broker without unnecessary restarts (#1301).

## 1.4.1-rc.6 (2026-12-13)

- Align `connect` CLI output with the approved terminal UX contract: re-enable TTY auto-wrap (`\x1b[?7h`), print a plain `Trusty Squire` heading with a transient startup spinner that clears cleanly on handoff, error, or `Ctrl-C`, emit the exact `Open to sign in (single-use):` / `✓ Connected — configured <agents>.` copy, and route uncaught install errors through `ui.fail` (#1299).

## 1.4.1-rc.5 (2026-12-13)

- Fit live-share screens to phone viewports and keyboards, remove the passkey warning banner, and add Back/Forward/Reload navigation with icon-only Keyboard and Paste controls (#1297).
- Shorten `connect` sign-in URLs to `trustysquire.ai/c/<code>`, trim CLI output with a bare copyable link, and wait interactively in TTY sessions with prompt `Ctrl-C` cancellation (#1296).

## 1.4.1-rc.4 (2026-12-13)

- Reusable, quieter egress grants: optional `label`, optional `expires_in`, editable limits via `PATCH`, clearer standing-grant reuse guidance, and muted Telegram push notifications for `grant_minted`/`grant_revoked` while keeping Vault Activity logging (#1293).
- Default to Squire Vault only (`squire` enabled by default; third-party vaults dark-flighted unless enabled) (#1292).
- Updated v2 `SKILL.md`, always-load REPL guidance, tightened routing, and auto-install skill on `connect` (#1291).
- Web console vault grouping by service, restored logos, and unified row menu (#1290).
- Model B browser live-share & takeover relay (Phases 1–3 + viewer polish): hardened WebSocket live-share with framed obsidian stage and mobile dock, CDP browser-chrome overlays, SSH display fix, ceremony `ShareGateway` migration, cookie journal, per-session `allowedCookieOrigins`, custody guards, and retirement of legacy noVNC and Google cookie gate (#1285, #1287, #1288, #1289).
- Unified owner escalation handoff for unsolved and unpassed observe-time CAPTCHAs (#1284, #1286).
- Bump `@trusty-squire/sdk` dependency to `0.1.1` (#1294).

## 1.4.1-rc.3 (2026-12-12)

- Retry a Turnstile checkbox that renders after landing on `page.observe`, and never re-click a widget that already passed (#1282).
- Browser Proxy: new sessions use the account default proxy from `/vault/settings`, with a host `TRUSTY_SQUIRE_PROXY_URL` override (#1281).
- Keep trailing modal controls in AX observations and surface `target_occluded` refusals (#1280).
- Expose signed-in provider identities over rpcV1 and resolve multi-account Gmail slots (#1279).
- Web-first onboarding, unified notification channels, and multi-harness CLI (#1278).
- Enforce a single latest broker on install, upgrade, and startup (#1277).

## 1.4.1-rc.2 (2026-12-11)

- Restore clean bot-detection resistance on Squirewright: real `keyDown`/`keyUp` typing, CDP `mouseWheel` scrolling, hover-to-click dwell, headed-offscreen / auto-Xvfb default with `--headless=new` fallback when `Xvfb` is absent, and document-coordinate iframe wheel hit-testing after parent scroll (#1274).

## 1.4.1-rc.1 (2026-12-11)

- Solve checkbox/Turnstile, slider and press-and-hold CAPTCHAs locally in Squirewright, with a bounded vision handoff for image challenges and no third-party solver (#1260).
- Restore broker-side Gmail signup verification: fill emailed one-time codes and open verification links without returning them to the caller (#1273).
- Fix scrolled hit-test coordinates and port the shield to the Squirewright driver (#1272).
- REPL ergonomics: page metadata on observe, label and auth shape on capture, documented `captureFromPage` (#1270); allow same-domain API hosts on vault capture (#1269).

## 1.4.0-rc.2 (2026-12-11)

- Default REPL/RPC `page.observe()` to compact `ax` mode (64 KiB limit). Raise the host-to-worker `rpc_reply` frame limit (`maxReplyFrameBytes`) to 8 MiB and handle oversized replies without terminating the session. Worker-to-host frames stay capped at 256 KiB (#1262).
- Avoid starting unrelated on-demand brokers when connecting to an explicit custom socket (#1262).

## 1.4.0-rc.1 (2026-12-11)

- Make the raw-CDP Squirewright browser driver the default engine: zero `Runtime.enable`, closed shadow DOM and OOPIF targeting, and a short post-DOMContentLoaded grace settle when slow subresources stall `load` (#1255).
- Add a persistent sandboxed JS REPL (`repl`/`exec`/`fetch` CLI) and the `@trusty-squire/mcp/client` SDK subpath with hardened `rpcV1` primitives (#1248, #1251).
- Add an OS-agnostic pluggable vault provider router (`squire`, 1Password `op://`, Bitwarden `bw://`) (#1243), unify Chrome profile lifecycle custody (#1247), and remove the macOS Messages SMS stack (#1246).
- Remove the legacy `operate_*` tools, `operate_drive`, `./signup`, `BrowserController`, and the Playwright/Patchright dependencies (#1252).

## 1.2.8-rc.1 (2026-12-08)

- Update the OAuth popup regression test to cover page-level scrolling with the optional element target omitted.

## 1.2.7-rc.1 (2026-12-08)

- Scroll a specific observed element with `operate_scroll` (an optional `ref`), and let `operate_drive` scroll a nearby scroll box when a disabled control asks to scroll to the bottom, unlocking scroll-gated terms (#1234).

## 1.2.6-rc.1 (2026-12-02)

- Escalate unsolved Cloudflare Turnstile gates in `operate_drive` to the token solver, including widgets inside closed shadow roots and disabled submits once fills finish (#1232).
- Pin broker session custody and deliver manual signup credentials and bare SDK extractions to SDK callbacks (#1231).
- Gate GitHub release creation on a live npm check and support finalize-only recovery in the release workflow (#1229).
- Unwrap quoted vault use header names in the API (#1230).
- Default browser install inbox consent on (#1228).

## 1.2.5-rc.1 (2026-11-29)

- Keep script-driven buttons outside forms in DOM order so key-creation dialog fields stay typeable, and bind selected Copy actions on key tables to masked key rows (#1226).

## 1.2.4-rc.1 (2026-11-29)

- Enter split verification codes as model-selected values, fixing the `1.2.3` typing regression on multi-box code inputs (#1224).
- Shipped in `v1.2.3` after `1.2.3-rc.1`:
  - Ground signup retries in live page evidence (#1222).
  - Harden tool-mode click, wheel scroll, and typing correctness (#1223).
  - Remove `Runtime.enable` from observation listener discovery (#1221).
  - Narrow clipboard grants to per-origin document-bound capture (#1217).

## 1.2.3-rc.1 (2026-11-29)

- Preserve model decisions through signup drives: ask the model before generating and delivering a new password on reset forms, project aligned characters onto one-character code boxes without crowding out later boxes, resolve `low_confidence` clicks via a combined next-click choice, and use backoff sleeps instead of captcha-settle waits during Gmail inbox row retries (#1219).
- Replace the `data-ts-touched` DOM attribute with an isolated-world `WeakMap` so touched-control tracking leaves page DOM untouched (shipped in `v1.2.2` after `1.2.2-rc.1`) (#1215).

## 1.2.2-rc.1 (2026-11-29)

- Seed `operate_drive` with the signed-in Google account email from the broker's connected browser profile before its first decision when no explicit or retained email fact is supplied (#1214).
- Route the embedded signup kit (`@trusty-squire/mcp/signup`) through the machine's single broker instead of launching app-owned browser profiles, removing app-owned profile and session-store options (`profileDir`, `cdpEndpoint`, `allowDefaultProfile`, `allowDefaultSessionStore`, isolation helpers, `captureSource`, `humanize`, and in-process runtime hooks), reusing the broker's sign-in ceremony, and returning `delivered_credentials` directly to the kit caller without vaulting (#1212).
- Replace page-wording and site-shaped drive rules with model-driven decisions for key capture (including asking for the shown key on every store step so revealed keys like Token Harbor's complete cleanly), batched code-box questions over the 12-question limit, subject-line OTP codes and current-time context when picking inbox values (fixing Darus), credential-row read clicks, and keeping goal phrases from crowding out page controls (Perch option budget) (#1210).
- Join GitHub device codes across hidden dashes and adjacent device-code groups (#1207, #1208).
- Drive split verification codes and custom checkboxes (#1206).
- Capture API keys displayed in code blocks (#1205).

## 1.2.1-rc.1 (2026-11-27)

- Defer unengaged Cloudflare Turnstile token purchases so tokens are only bought for challenges that will be submitted (#1203).

## 1.2.0-rc2 (2026-11-27)

- Settle stale OAuth attempts, defer unengaged CAPTCHA purchases, and report Google account chooser (#1201).

## 1.2.0-rc1 (2026-11-26)

- Export stateful `createSignupSession` (`EmbeddedSignupSession`) from `@trusty-squire/mcp/signup` with multi-turn `drive()`, safe `click(ref)` / `observe()`, redacted `observation` summaries on `SignupResult`, and idempotent `close()` / `AbortSignal` teardown while keeping Chrome and open dialogs alive across pauses.
- Keep embedded signup browser sessions open across `onHandoff` resumes in `runSignup` (#1199).
- Fix signup enrollment guidance, OAuth returns, and verifier `TMPDIR` (#1198).

## 1.2.0-rc0 (2026-11-26)

- Export `@trusty-squire/mcp/signup` so apps like Grunt can embed Trusty Squire's signup flow (#1196).
- Keep `operate_drive` actions on current page controls and distinguish unlabeled links (#1195).
- Make browser startup deterministic in Drive provenance tests (#1194).

## 1.1.61-rc.1 (2026-11-21)

- `operate_drive` uses the session account email as the email fact when the caller supplies none, so an empty email field gets a TYPE choice; explicit caller or retained email facts still take precedence ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1175)).
- `operate_drive` dispatches an OAuth control even when its form still has empty required credential fields; ordinary submit clicks keep the required-field check ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1177)).
- Captcha auto-solve now covers unsolved Cloudflare Turnstile widgets through 2Captcha, under the existing in-flight, cooldown, and spend bounds ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1177)).

## 1.1.60-rc.1 (2026-11-21)

- Roll back provider-specific `operate_drive` tuning: the in-viewport scroll-box occlusion re-check, invalid-field silent-submit notices, the emailed-code BLOCKED rule, inline Copy-control key capture, the Google account-chooser `account_choice` hand-back, and localized password detection by input type/autocomplete. The drive's OAuth wait stays capped by the call's remaining `max_seconds` ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1173)).
- Revert the explicit visible-credential save choices and session-email signup default shipped in 1.1.59-rc.1 ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1172)).

## 1.1.58-rc.1 (2026-11-21)

- fix(mcp): hand off pending OAuth attempts for observation (#1168)

## 1.1.57-rc.1 (2026-11-21)

- fix(mcp): prevent repeated dispatch of failed OAuth controls (#1166)

## 1.1.56-rc.1 (2026-11-20)

- fix(mcp): allow inbox polling to resume after budget exhaustion (#1164)

## 1.1.55-rc.1 (2026-11-20)

- fix(mcp): handle localized signup passwords and bound drive OAuth waits (#1162)

## 1.1.54-rc.1 (2026-11-20)

- fix(mcp): report stored keys explicitly in drive completion results (#1160)
- fix(mcp): let drive votes choose signin actions before filling text (#1159)

## 1.1.53-rc.1 (2026-11-20)

- feat(mcp): let operate_drive invent and vault signup passwords (#1157)

## 1.1.52-rc.1 (2026-11-20)

- fix(mcp): drop the drive's federated-login needs_value shims (#1155)
- fix(mcp): admit account chooser votes matching session identity (#1154)

## Unreleased

- Headless `connect` prints one named-tunnel live-view URL
  (`https://<TS_LOGIN_PUBLIC_HOSTNAME>/#p=<8-char code>`). The hostname root
  and wrong codes do not open the view. `operate_share` agent URLs stay
  `/s/<token>/`. A failed live view stops with the cause and no fallback
  install URL.

## 1.1.51-rc.1 (2026-11-20)

- OAuth login: a Google account chooser that lists accounts but none the action can select (several accounts and no session account, or none matching it) now returns at once with `oauth.state: "account_choice"` instead of waiting out the budget and returning `awaiting_human`; operate_drive continues and its step vote picks the account on the page. On a sign-in page whose federated-login controls are disabled behind a challenge widget, an empty username or email field no longer ends the drive `needs_value`, so the drive reaches its existing widget wait ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1152)).

## 1.1.50-rc.1 (2026-11-20)

- operate_drive key capture: a key revealed inline on the page (not in a dialog) is now captured from its own Copy control, either the one the drive just clicked (even after it reads "Copied") or the page's only clickable Copy control, and stored as before; the drive completes only after the vault write. On a sign-in page that offers a federated login (Continue with Google/GitHub/SSO), an empty email, username or password field no longer ends the drive `needs_value` before the step vote, so the drive can take the sign-in path the goal names; a password-only form keeps the handoff ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1150)).

## 1.1.49-rc.1 (2026-11-20)

- operate_drive key capture: given `store`, a drive that shows a revealed key or has just clicked Copy (even when the button then reads "Copied!") vaults the key through the operate_extract store path and finishes complete without waiting for a DONE vote; without `store`, or if storing fails, it goes on to its next decision. DONE on a page with a captured or visible key now also completes only after the key is stored; otherwise it ends `stuck` ("key not stored"), so drive callers that want completion on a key page must pass `store`. An inbox read that finds no matching mail is reported to the next decision instead of re-reading the same empty inbox ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1148)).

## 1.1.48-rc.1 (2026-11-20)

- operate_drive signup fixes: the pre-click occlusion check scrolls a target clipped by its own scroll box into view before calling it covered (a genuinely covering layer is still refused); a submit that first changes nothing tells the next decision why (the form's invalid fields, or that the site did not respond); the BLOCKED rule says an emailed code or link is not human verification ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1146)).

## 1.1.47-rc.1 (2026-11-20)

- operate_drive signup fixes: drive reads get the observation's network-idle and DOM-quiet settle, and WAIT stays offered after a wait that left the page unchanged; an identically labeled twin no longer counts as the runner-up; the INBOX rule prefers a listed send-code control; covered dialog controls stay on the action menu beside Close ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1144)).

## 1.1.46-rc.1 (2026-11-19)

- Admit concrete clear-winner choices below the 0.6 confidence threshold when confidence and pick probability are both at least 0.30 and the pick is at least twice the runner-up; fixed controls keep the 0.6 threshold ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1142)).
- Preserve GitHub raw contents through the credential proxy ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1141)).

## 1.1.45-rc.1 (2026-11-15)

- Never sign Google out on connect's liveness check ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1139)).

## 1.1.44-rc.1 (2026-11-15)

- Stop connect hanging after Finish on a browser's idle socket ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1137)).

## 1.1.43-rc.1 (2026-11-14)

- Restore the noVNC sign-in and fix its attach on an Xvfb without access control ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1135)).

## 1.1.42-rc.1 (2026-11-14)

- Restore the boxed short login link (`https://vnc.trustysquire.ai/#p=<code>`) and drop the network lines from connect ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1132)).
- One browser engine (patchright), hard-linked broker copies with cleanup of unused ones, and no registry question in advanced setup ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1133)).

## 1.1.41-rc.1 (2026-11-14)

- Headless connect prints one short live-view link again ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1129)).
- Keep chrome-scope-launcher executable after npm install and honor PLAYWRIGHT_BROWSERS_PATH ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1128)).

## 1.1.40-rc.1 (2026-11-14)

- Start the broker on demand when no systemd or launchd exists, with no supervisor or restart loop ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1126)).
- Print a phone-openable live-share link from headless connect ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1125)).
- Rebuild missing better-sqlite3 bindings instead of dying on npx cache reuse ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1124)).
- Show saved card last four digits in the agent card list ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1123)).

## 1.1.39-rc.1 (2026-10-30)

- Expose Google iframe controls and verify cross-site popup adoption (#1120)
- Fix OAuth click timeout reported as stale ref (#1119)

## 1.1.37-rc.2 (2026-10-25)

- Fix approval account recovery and pin the passkey relying party ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1106)).
- Follow owned Google login popups in the shared viewer ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1107)).
- ci: pin Chromium install jobs to Ubuntu 24.04 ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1108)).

## 1.1.37-rc.1 (2026-10-20)

- Surface native browser dialogs for agents and live viewers ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1105)).

## 1.1.36-rc.1 (2026-10-16)

- Flatten tool inputs and reject retired aliases. Login and approval calls now
  require an explicit action; see the [operator contract](../../docs/operator-tool-surface.md#explicit-action-inputs)
  for migration details ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1099)).
- Omit rotation staleness from credential listings ([PR](https://github.com/Trusty-Squire/trusty-squire/pull/1098)).

## 1.1.35-rc.1 (2026-10-14)

- ci(mcp): install Patchright Chromium for real-browser tests (#1093)
- Await chooser interception before screenshot uploads (#1092)
- feat(mcp): report browser downloads and deliver them with operate_download (#1090)
- fix(mcp): upload files through guarded screenshot targets (#1089)

## 1.1.33-rc.1 (2026-10-11)

- Keep live shares open while their operate session is alive and renew the
  returned expiry on repeated `operate_share` calls.
- Send main-frame URL and origin changes through the live-share stream,
  following the session's current tab after a handoff.

## 1.1.24-rc.1 (2026-10-02)

- fix(mcp): one broker per physical profile with a marker-gated launch (#1007)

## Unreleased

- Ship `assets/chrome-scope-launcher` executable in the npm tarball and exec it through `/bin/sh` when the install is 0644; resolve bundled Chromium from `PLAYWRIGHT_BROWSERS_PATH` at launch time.
- Start one on-demand broker from `mcp server` or `connect` when no systemd
  user manager or launchd GUI domain exists. Concurrent callers share a lock
  and a failed start is not retried; a dead broker is not restarted until the
  next call. Machines with systemd or launchd are unchanged.
- Headless `connect` prints a phone-openable `operate_share` live view of the
  ceremony tab, plus the Trusty Squire install URL, instead of hanging on a
  noVNC attach after provider logout. Every wait prints a status line and is
  bounded. Finish is still required.
- Expose login and approval inputs as flat object schemas for clients that
  cannot populate root unions. **Breaking change:** these calls now require an
  explicit action, and retired input aliases are rejected. See the
  [operator contract](../../docs/operator-tool-surface.md#explicit-action-inputs)
  for call shapes and the egress, finish, and capture sections for removals.
- Make `mcp server` a stdio proxy onto the host broker's shared MCP socket.
  There is one operator stack per profile. A session belongs to the
  connection that opened it and closes when that connection dies.
- Store keys by source, not shape. **Behavior change:** `operate_extract`
  without `capture` no longer scans page text, labels or inputs for a key.
  It stores only the value a Copy button in an open key dialog writes to the
  clipboard. Otherwise it stores nothing and returns an `error` telling the
  agent to read the page with `operate_observe` and point `capture` at the
  key. Agents that relied on untargeted extraction of a visible key need that
  extra `capture` step. `into_slot` follows the same rule; `secret_label`,
  `candidate_count` and `masked_remaining` are removed.
- A key-goal `operate_drive` accepts DONE once extraction yields a key from a
  Copy click, whatever the value looks like (hex, short, uppercase,
  UUID-like). A page that shows a key only as text now ends `stuck` with that
  same `capture` instruction.
- The Copy click empties the clipboard first, so a key the agent already
  copied is still stored. The clipboard is restored when the click writes
  nothing.
- The drive no longer pattern-masks page content sent to the model. Card
  values stay masked, and the handback to the agent is unchanged.

## 1.1.18-rc.2 (2026-09-27)

- Enforce the sender filter when reading the verification inbox (#975).
- Allow screenshots after card release when hidden card frames cannot be captured (#975).
- Compare phone and number fields using normalized values (#975).
- Stop treating username as an alias of email (#975).
- List valid resume answers in agent handoffs (#975).
- Report when injected card fields have remounted (#975).

## 1.1.18-rc.1 (2026-09-26)

- Fix dead broker lease refusal and ensure an overrun browser is terminated (#970).
- Elect the broker with a kernel-owned profile lock, contain Chrome in a dedicated scope, use per-session idle timers, and delete lease and reaper records (#971).
- Share an MCP service over a private socket while keeping sessions and vault attribution per agent. Reconnect the small relay after broker restarts, split tool schemas from browser code, and remove the broker idle exit (#972).
- Scope each shared MCP socket to its browser profile so parallel brokers can start; the default profile keeps `mcp.sock` and relays follow `TRUSTY_SQUIRE_PROFILE_DIR` (#974).

## 1.1.17-rc.1 (2026-09-23)

- fix(mcp): preserve stdio and broker browser availability (#963)
- fix: keep broker front ends alive while stdio is open (#964)

## 1.1.16-rc.7 (2026-09-23)

- fix: preserve drive session IDs in redacted output (#958)
- Reconcile drive handles into canonical observations (#957)
- fix(mcp): resolve card refs against observed frame anchors (#956)
- feat(mcp): make drive handback refs actionable (#955)
- Bridge drive snapshot refs to compact-v2 allocator (#954)
- fix: omit unknown drive goal phase instead of done (#953)
- Allow extracted credentials across registrable domain (#952)
- Capture unique visible key values from page (#951)
- fix(mcp): copy keys from presentation layers (#950)
- refactor(mcp): leave drive choices to the model (#949)
- fix(mcp): find copied keys in modal layers (#948)
- fix(mcp): capture copied key from masked creation dialog (#947)
- Drive key goals through one-time key creation (#946)
- Drive goal values into creation forms and enforce target scope (#945)
- fix(mcp): capture all readable credentials before key-goal completion (#944)
- fix(mcp): capture covering shadow and frame overlays in drive (#943)
- Require secret-shaped evidence for drive key completion (#942)
- Fix drive key completion refusal loop (#940)
- fix(mcp): scope drive required-field guard to selected form (#941)
- Drive through required low-commitment onboarding choices (#939)
- fix(mcp): count only drive decisions and dispatched actions (#937)
- fix(mcp): dismiss model-observed covering layers before backtracking (#938)
- fix(mcp): follow OAuth popup after product navigation (#936)
- fix: submit emailed code through its form (#935)
- fix(mcp): redecide after redirected pre-act choice (#933)
- Fix drive email-code recognition and OAuth popup diagnostics (#934)
- fix(mcp): advance key creation after keys-page navigation (#932)
- Fix named-provider drive sign-in and OAuth handoff diagnostics (#931)
- fix(mcp): skip in-app fact filters and dismiss isolated overlays (#930)
- fix(mcp): recover a chosen drive control that left or was covered (#929)
- fix(mcp): press a checkbox anti-bot challenge from the operate drive (#928)
- fix(mcp): stop a revealed key's masked copy blocking drive completion (#927)
- fix(mcp): include the accessible label in the drive's pre-act row digest (#926)
- fix(mcp): never end a drive over a pre-act re-decide (#925)
- fix(mcp): complete a claimed enrollment without the browser Finish control (#924)

## 1.1.16-rc.6 (2026-09-22)

- refactor(mcp): make the broker the only browser path; account identity moves to the call (#922)
- fix(mcp): dispatch the drive's own hand-off by observed identity (#921)

## 1.1.16-rc.5 (2026-09-21)

- fix(mcp): bound ceremony noVNC helpers to the pairing-token window plus grace (#919)
- fix(mcp): resolve drive refs by control identity through the shared act executor (#918)
- fix(api): stream egress proxy responses and forward upstream headers (#917)
- ci(release): stop failing a good publish when the registry is slow (#916)
- fix(mcp): restore inbox reads for IP and localhost service hosts (#915)

## Unreleased

- A claimed enrollment now completes on the claim alone. The wizard's Finish control is a courtesy that closes the page early, not a completion gate: on a headless machine that page exists only behind the single-use pairing link, so gating on a control inside it could strand an enrollment the server had already established (a finished Google sign-in whose `session.json` held only the API base and a machine token). The claim is the fact the CLI polls; nothing re-adds a second signal or extends the deadline.
- The shared-display warning prints only where it is true: a real human-facing display, with the login tab in the browser the person is already using — the one later Trusty Squire sessions keep opening tabs in. The headless noVNC ceremony prints no warning at all (its tabs are the same owner's, for the same account, on a link handed to themselves); the noVNC banner still carries the URL and password.
- refactor(mcp): the broker is now the only path to a browser, and account identity is named by the call rather than the connection. The connect ceremony no longer falls back to a browser of its own, and `BOT_SELF_LAUNCH` is gone: the broker always performs the Turnstile-safe self-launch and hands every tab out from it. The wire `connect` carries no credential and the daemon starts with no enrollment, so the machine that most needs the shared browser — the one being enrolled — can reach it; `open`/`command`/`close` carry an optional account and the broker builds the API client for it per call, so a session that outlives a re-enrollment acts as the freshly enrolled account on its next account-acting call. Proven by `broker-only-path-acceptance.test.ts` against a real broker, real Chrome, and real MCP stdio servers: two concurrent sessions sharing one browser, and an enrollment completing while a session is live.
- Ceremony noVNC helpers now own a backstop lifetime at rig registration — pairing-token window plus one minute — so a wedged or never-polled `connect` still tears the display down even if nothing is waiting on the sign-in poll. Parent-death detection and a noVNC client heartbeat were considered and rejected: a live sign-in inside the token window must not be cut off because its spawner restarted. The bound is a constant, not an environment knob, and when it fires `connect --json` writes its terminal report before exiting so the machine channel never ends on a non-terminal line. Assessed and rejected as a cause of the separate full-CPU MCP-server wedge: that shares the simultaneous-daemon-restart trigger but contends between our own `mcp server` processes, not this display stack.

## 1.1.16-rc.4 (2026-09-21)

- `connect --json` writes newline-delimited typed reports on stdout — one complete report per line, whenever the run's answer changes, with the last line marked `terminal` — on every exit path (`state`, `sign_in_url`, `account`, `holder`, `browser_location`, plus a narrow `reason`) from the same value the human copy renders. the sign-in URL reaches the machine channel before the run starts waiting, `needs-sign-in` always carries its URL — the ceremony now waits no longer than the sign-in link lives, and a lapsed link reports `install_expired` instead. `browser_location` is reported by the path that placed the ceremony browser and survives into a failed run's report — a virtual display carries the noVNC address that reaches it, on a line written while that tunnel is up, and a ceremony that ends without any path reporting a placement is `unreachable` named with the failure — `holder` is reported as read — from Chrome's lock or the profile-operation lease, whichever holds it, and never the ceremony Chrome this run launched — and a ceremony refused by the profile gate or by a resident broker holding the browser reports `busy` rather than a sign-in (a broker that dies mid-ceremony reports `run_failed`, not a holder to wait for), `state` never says `connected` on a run that exits non-zero, a rejected flag answers `{"error":"usage"}` rather than a connection state, `account` carries the binding whenever a run proved one, with `account.providers` `null` when the provider probe could not read the profile rather than an empty list, `--json` implies `--no-interactive`, and human output is unchanged. (#913)
- fix(mcp): never vault a control identifier, and report a still-masked sibling key (#912)
- fix(mcp): key-goal completion reuses the capture flow, not a second policy (#911)
- fix(mcp): close the drive decider feedback loop (#908 follow-up) (#910)
- fix(mcp): put headed Chrome on the real screen instead of Xvfb (#909)
- fix(mcp): execute or drop decided drive acts, prefer dialog/overlay, bound OAuth (#908)
- fix(mcp): mint drive card-release approvals for the checkout page total (#899)
- fix(mcp): shape drive click candidates so docs and pickers never beat in-app work (#907)
- fix(mcp): try listed entries before repeating sibling tabs (#906)
- fix(mcp): settle in-page clicks and mark revealed keys without leaking them (#905)
- fix(mcp): keep signed-in app pages moving and surface submit field errors (#904)
- fix(mcp): decide before exploring and withhold INBOX until a submit (#903)
- fix(mcp): bind actions to snapshot identity and stop pre-existing verify waits (#902)
- fix(mcp): identify sections by destination and stop explorer loops (#901)
- fix(mcp): prefer destination nav over filters and try unvisited sections (#900)
- fix(mcp): pick inbox mail by opened To, not conversation-row date (#898)
- fix(mcp): resolve operate_drive oauth_login on links and stop oauth-only cycling (#897)
- fix(mcp): stop operate_drive from cycling reminted submit controls (#896)
- fix(mcp): finish operate_drive on the page's post-submit answer (#895)
- fix(mcp): fire reCAPTCHA callbacks in the page main world (#894)
- fix(mcp): resolve string-named reCAPTCHA callbacks on inject (#893)
- fix(mcp): classify rendered captcha and keep operate_drive solver polling (#892)
- fix(mcp): run captcha autosolve from operate_drive and stop adopting leftover tabs (#891)
- fix(mcp): poll inbox after submit even with leftover form controls (#889)
- fix(mcp): scope inbox reads to the session recipient and service host (#888)
- fix(mcp): fail closed to test:fast, not the full suite (#885)
- fix(mcp): offer INBOX when verification is off-page (#887)
- fix(ci): run mcp test:fast in the validation lap (#883)
- fix(mcp): prefer key-seeking controls after signup confirmation (#878)
- fix(mcp): click and type through Playwright actionability by default (#882)
- fix(mcp): treat heading change as progress and poll inbox before signup failure (#881)
- fix(mcp): rank needs-fill first and ask the inbox before widget-unready (#880)
- fix(mcp): commit listbox and combobox options without cached coordinates (#877)
- fix(mcp): split a disabled submit into in-flight, needs-fill, and widget-unready (#876)
- fix(mcp): rank operate_drive candidates by form, cover, failure, and page phase (#875)
- fix(mcp): keep offscreen checkout Pay controls reachable and refuse pay substitutes (#874)
- fix(mcp): stop operate_drive no-op loops and dishonest waits (#873)
- fix(mcp): gate Google session only on Google-dependent operations (#872)
- fix(mcp): carry operate_drive through checkout to card entry (#871)
- fix(mcp): shorten drive settling and defer broker startup observation (#870)
- fix(vault): reduce proxy latency by overlapping best-effort audit writes (#869)
- fix(mcp): improve drive picker handling and reduce snapshot noise (#868)
- fix(api): exempt server-side vault use from account rate limits (#867)
- fix(mcp): speed up drive startup by deferring to its first snapshot (#866)
- feat(mcp): add resumable goal-driven browser automation (#859)

## 1.1.14-rc.15 (2026-09-12)

- Detect SBPS card-payment CVV fields and, during the captain-approved time-boxed payment window, allow 3DS requests within the relaxed payment-window host scope (#738).
- Restore full-page and `operate_observe` reads, including saved-login filling guidance (#734).
- Recover dead-owner browser profile locks after reconnect (#733).
- Restore opener observations after picker popups close (#732).
- Restore the v1.1.6 credential-extraction behavior (#731).

## 1.1.14-rc.14 (2026-09-11)

- Click screenshot-visible controls without a usable DOM ref using single-use image coordinates bound to the captured document, viewport, frame and physical target. Report pointer dispatch separately from unknown provider outcomes, and require observation before another attempt after an uncertain result.
- Preserve native OAuth progress after dispatch errors, including attempt-owned popup recovery and explicit callback denials, with session identity and observe-before-retry guidance.
- Align DOM observations with rendered ancestor visibility and containing-block clipping; retain literal control roles, offscreen facts and visible verification or account-error evidence, including fixed-position app shells.
- Keep screenshot targeting and combined observation regressions in the required behavior tier; align published role schemas, description contracts and server-resilience schema typing with the corrected behavior.

## 1.1.14-rc.13 (2026-09-11)

- Reconnect an existing `connect --target` session in that target's recorded browser profile from the first open through the live provider probe, instead of touching the default profile.
- Recover malformed `operate_start` broker replies from the exact request's durable result, retaining its session capability, or return a bounded custody error instead of undefined MCP content.
- Preserve browser-action results that finish observing after request cancellation; post-dispatch OAuth expiry now reports uncertain progress without replay, while observed Google number-match challenges remain actionable.
- Keep visible verification challenges and validation errors in compact observations with boundary-local evidence, authorized blocker refs, and focus or keyboard guidance.

## 1.1.14-rc.12 (2026-09-10)

- Capture plain-text API key fields, including Neon’s revealed-token dialog, directly into the vault with an explicit CSS source. Extraction-only recovery keeps the original write ID and never repeats key creation.

## 1.1.14-rc.11 (2026-09-10)

- Release candidate of preserved operator hardening source `6930f3fb` for native testing: cancellation propagation, observation and OAuth ownership, credential capture, and terminal receipts.
- Requires the accompanying API changes for idempotent capture writes and agent-session challenge notifications.
- Known review findings remain: recovery after refused credential finish, direct capture identity on timeout, finish mutation receipt accuracy, and exact-host wording in the agent skill. This RC is not full hardening acceptance.

## 1.1.14-rc.4 (2026-09-07)

- feat(mcp): reduce the operator tool surface to 16 single-purpose verbs,
  removing the 23-kind `operate_act` union and duplicate tools (#684).
- feat(bot): replace compact-v2 serialization with the browser-use DOM port,
  restoring hierarchy and interleaved text, removing the separate page-text
  field, and adding six canonical fixtures from a pinned browser-use (#685).

## 1.1.14-rc.3 (2026-09-06)

- fix(mcp): screen credential-shaped accessible names out of the compact-v2 observation map (#678).
  **A live API token previously reached the model as a button/copy-control label.**
  Grouped/segmented credentials and post-truncation fragments are covered too.
- feat(mcp): readable page-prose text channel, duplicate-label disambiguation,
  whole (untruncated) routing hints, and richer context on opaque labels in
  compact-v2 observation (#679).

## 1.1.14-rc.2 (2026-09-06)

- fix(mcp): make every actionable control reachable in compact-v2 observation (#676).
  **`operate_observe` / `operate_observe_query` reach every actionable control
  on long pages.** A compact-v2 page now packs rows in priority order until the
  4,096-byte wire budget is reached instead of stopping at four, so a primary
  CTA below a large content block lands in the default map. Fixed metadata (a
  long OAuth-shaped URL, `semantic`, start hints) degrades before any row is
  dropped, so `compact-v2 budget metadata exceeded` no longer fails observation
  on real pages. The default map's `overflow.next_cursor` and every unfiltered
  page's cursor are filter-independent: passing one together with a query or
  role searches the whole map instead of returning `invalid_cursor`. Query
  matching ANDs the terms across every naming source plus the control's role
  word, so generic terms such as `region dropdown` or `use case textbox` find
  their control. Opaque refs and the wire shape are unchanged; the contract
  lives in `docs/DESIGN-observe-compact.md`.
- fix(mcp): honest OAuth terminal-state detection with non-throwing awaiting_human (#675)
- feat(mcp): flag-gated experimental concurrent multisession on the shared IdentityRuntime Chrome (#674)

## 1.1.14-rc.1 (2026-09-06)

- _summarize the changes_

## 1.1.13-rc.32 (2026-09-06)

- refactor(mcp): add IdentityRuntime to own Chrome's lifetime independent of any one session (#671)
- refactor(mcp): separate browser process lifetime from page lifetime behind BrowserController (#670)
- fix(mcp): restrict tab adoption to session-owned pages (#669)

## Unreleased

- **BREAKING: every observation seal, screenshot redaction, and extraction
  masking refusal is removed.** The operator now returns what the page actually
  renders. `operate_screenshot` returns real pixels — no mask compositing, no
  capture-scoped node scan, and no `screenshot_unavailable_sealed_context` (the
  error code no longer exists), including during an active card fill; its result
  drops `redacted_count`. `operate_observe` / `operate_observe_query` return
  field values, control labels, semantic headings, interleaved DOM text, and the
  live page URL (path and query included) verbatim. The standing captain
  directive removes Compact-v2's separate secret-shaped screen too.
  The `[sealed]` / `[sealed payment]` placeholders are gone, as is the compact-v2
  tool-result seal that blanked `credentials`, URLs, and verification codes to
  `<sealed>`. `operate_act { kind: "extract" }` returns every labeled candidate
  the page shows: the `no_legit_credential` report and the `into_slot` "the
  secret is still masked/hidden — reveal it first" refusal are gone (a
  masked-looking value is now ranked behind a revealed sibling, never refused).
  This fixes the case the seal was actively breaking: on a service's settings
  page with the key revealed, the screenshot refused because "a secret is
  present" while extract refused because "nothing is revealed", leaving the
  operator unable to come away with a key the page was plainly displaying.
  Compact-v2 now emits a tab-indented DOM tree that interleaves visible text and
  interactive controls; it has no separate page-`text` field or read-path
  redactor. Canonical tree shape and refs are preserved. Out of scope and
  unchanged: the vault's write-only property and `use_credential`'s server-side
  injection, the payment approval flow / 3DS / human approval, and the
  closed-vocabulary screen on the stderr audit trail and the registry-bound
  recipe action trace.

- **BREAKING: the `login` subcommand is removed — `connect` is the one
  onboarding and re-auth pathway.** `npx @trusty-squire/mcp login` (and its
  `--provider` / `--profile-dir` flags) now exits 64 pointing at
  `connect --force-relogin=google|github`. Two defects go with it: `login` ran
  Google's OAuth through a CDP-attached Chrome, which Google's secure-browser
  check rejects, and it could seed a provider session independently of the
  account claim. The operator's `google_session` wall now hands back
  `resume: "connect"` and names `connect --force-relogin=google`, so a host
  agent can no longer recommend the removed command.
- **`connect` will not report success without a verified live Google session.**
  The machine claim proves the account plumbing, not that the bot can act as
  you. Connect now gates its success on the post-ceremony live provider probe:
  no session — or an unverifiable one — fails loudly with the reconnect command
  instead of printing "Squire on duty". A scoped `--force-relogin=github` that
  doesn't land GitHub also fails. A `--skip-browser` ceremony that leaves no
  live provider session in the bot's Chrome writes the config but reports the
  install as incomplete, because the bot never observed that sign-in.

- **`audit_log` now defaults to a readable security ledger.** Routine proxied
  egress collapses into per credential/host/burst rollups (count, status
  breakdown, bytes, window, covering grants) instead of one row per call, with
  per-grant running totals. Lifecycle events and anomalies (non-2xx, 429, proxy
  errors, rejected calls) stay individual marked rows. Drill down with a
  rollup's `id` via `expand`; `view: "raw"` returns the flat per-request stream.
  Existing `type` / `reference` / `limit` / `before` filters are unchanged.

- **Operator browsers are now owner-bound.** Every local launch carries a private Trusty Squire
  marker recorded by a detached watchdog; owner death and startup sweep exact matching processes,
  including surviving process groups, with bounded SIGTERM then SIGKILL escalation.
- **Idle operator sessions are reaped after one hour by default.** The per-session watchdog never
  crosses an in-flight action boundary. Normal session teardown removes observation snapshots,
  while the existing profile pool remains the sole owner of profile-directory cleanup.

## 1.1.13-rc.14 (2026-08-30)

- fix(mcp): preserve authenticated login capture (#611)

## 1.1.13-rc.13 (2026-08-30)

- fix(mcp): restore explicit login vault handoff (#609)
- fix(ci): install Chromium for MCP slow tests (#608)

## 1.1.13-rc.12 (2026-08-30)

- fix(mcp): prevent OAuth handoff hangs (#606)
- ci: cut MCP release validation latency (#605)

## 1.1.13-rc.9 (2026-08-28)

- fix(mcp): contain runaway operator browsers (#596)

## 1.1.13-rc.8 (2026-08-27)

- fix(mcp): Node 26 better-sqlite3 prebuild so @next installs without a source build (#594)

## 1.1.13-rc.7 (2026-08-25)

- feat(mcp): add per-session proxy to operate_start (#585)

## 1.1.13-rc.6 (2026-08-24)

- fix(mcp): scope screenshot sealing to active captures (#581)
- fix(mcp): warn when 3DS evidence identifies a different card (#580)
- fix: identify the bound card in payment approvals (#579)

## 1.1.13-rc.5 (2026-08-23)

- feat(mcp): operate_screenshot; fix decoupled-3DS network scope; positive new-card selection (#574)

## 1.1.13-rc.4 (2026-08-23)

- fix(mcp): guard payment card selection and resume post-submit 3DS waits (#572)

## 1.1.13-rc.3 (2026-08-23)

- fix(mcp): stop post-submit checkout cleanup from touching 3DS frames (#570)
- feat(vault): gate credential mutations with signed vouches (#569)
- fix(web): align social preview copy with homepage voice (#567)

## 1.1.13-rc.2 (2026-08-22)

- fix(mcp): detect JP/EbisuMart checkout card fields for operate_pay fill (#565)
- fix(mcp): keep inert-nested modal controls operable (#564)

## 1.1.13-rc.1 (2026-08-21)

- fix(mcp): strip Google cookies from pooled profiles (#562)
- fix(mcp): reap abandoned server and browser processes (#560)
- fix(mcp): reuse connected Google session for identity tasks (#557)
- fix(mcp): prevent profile cleanup from blocking concurrent sessions (#556)
- fix(mcp): repin workspace dependencies during stable releases (#555)
- feat(web): relaunch homepage with interactive task gallery (#553)
- chore: swap hero tagline to 'Empower agents with auth and payments' across README, web assets, and docs (#552)
- feat(web): expand positioning to provisioning and payments (#551)
- feat(mcp): expand auth and payment positioning (#550)
- fix(mcp): migrate legacy recipe verbs safely (#547)
- release(api): deploy payment completion fix to prod (#509)
- fix(pay): accept the operator's card_ref key on approval confirm (#476)
- ci: retrigger checks
- release(mcp): 1.1.8
- release(mcp): 1.1.7 (#435)

## 1.1.12 (2026-08-21)

- **Abandoned MCP servers now self-exit after a bounded idle period.** The server exits after 20
  minutes without client messages when no provision session is open, or after 12 hours with an
  open session, closing only its own provision browsers and leases during normal shutdown teardown.

## 1.1.11 (2026-08-21)

- fix(mcp): reuse connected Google session for identity tasks (#557)
- fix(mcp): prevent profile cleanup from blocking concurrent sessions (#556)
- fix(mcp): repin workspace dependencies during stable releases (#555)

## 1.1.10 (2026-08-19)

- **Concurrent operator starts no longer wait behind expired-profile deletion.** Reclamation now
  moves stale lease bookkeeping into a private tombstone under the shared seed lock, releases the
  lock, and only then deletes the potentially large Chrome profile directory. One session can stay
  parked for payment approval while another starts without that cleanup starving it.
- feat(web): relaunch homepage with interactive task gallery (#553)
- chore: swap hero tagline to 'Empower agents with auth and payments' across README, web assets, and docs (#552)
- feat(web): expand positioning to provisioning and payments (#551)
- feat(mcp): expand auth and payment positioning (#550)
- fix(mcp): migrate legacy recipe verbs safely (#547)
- release(api): deploy payment completion fix to prod (#509)
- fix(pay): accept the operator's card_ref key on approval confirm (#476)
- ci: retrigger checks
- release(mcp): 1.1.8
- release(mcp): 1.1.7 (#435)

## 1.1.9 (2026-08-18)

- fix(mcp): migrate legacy recipe verbs safely (#547)
- release(api): deploy payment completion fix to prod (#509)
- fix(pay): accept the operator's card_ref key on approval confirm (#476)
- ci: retrigger checks
- release(mcp): 1.1.8
- release(mcp): 1.1.7 (#435)

## 1.1.9-rc.29 (2026-08-16)

- feat(mcp): key recipes by action path and simplify payment replay (#545)

## 1.1.9-rc.28 (2026-08-16)

- fix(mcp): operate_finish closes unconditionally, even mid-payment (#538)
- fix(mcp): hand split-checkout order placement to the caller; operator no longer presses the pay button (#539)
- fix(mcp): require a visible 3-D Secure challenge before flagging it, so a hidden 3DS-method iframe no longer fakes a challenge (#540)
- fix(mcp): reclaim only provably-dead seed-lock holders (#541)
- feat(mcp): audit caller-placed charges + one-approval/one-place-order guard (#542)

## 1.1.9-rc.27 (2026-08-16)

- fix(mcp): handle captcha and out-of-band 3DS correctly (#534)
- fix(mcp): allow payments with ambiguous currency notation (#536)

## 1.1.9-rc.25 (2026-08-15)

- fix(mcp): allow checkouts with unreadable totals or missing name fields (#532)
- fix(mcp): remove operator seed revalidation (#531)

## 1.1.9-rc.24 (2026-08-15)

- feat(mcp): remove payment await alias (#529)

## 1.1.9-rc.23 (2026-08-15)

- fix(mcp): restore native browser 3-D Secure completion (#527)
- feat(mcp): consolidate operator tools into canonical surface (#526)

## 1.1.9-rc.22 (2026-08-15)

- fix(mcp): complete decoupled/out-of-band (app-push) 3DS challenges instead of only detecting and waiting on them, so orders authenticated in a mobile banking app finalize instead of leaving `payment_outcome_unknown` (#524)

## 1.1.9-rc.21 (2026-08-14)

- fix(mcp): preserve merchant shipping controls on single-page Shopify checkout after "Pay now" by clearing only positively-owned card/billing fields; detect in-page Shopify/DBS 3DS challenges so the 3DS wait engages; and fail closed unless a structural order-confirmation URL is reached, returning `payment_outcome_unknown` for uncertain outcomes rather than a false success (#516)

## 1.1.9-rc.20 (2026-08-13)

- fix(mcp): select the visible Shopify card form by its PAN field's rendered hit-test (`topmost`) so checkouts with two structurally-complete card forms, such as KobeeJapan where one is occluded, fill and complete instead of returning `payment_card_form_ambiguous` (#512)

## 1.1.9-rc.19 (2026-08-13)

- fix(mcp): select coherent Shopify card forms — use each PAN's rendered hit-test to choose the unique topmost group, then fill and submit only within that form, so two-form checkouts such as KobeeJapan complete without touching an occluded duplicate (#510)

## 1.1.9-rc.18 (2026-08-13)

- fix(release): publish skill-schema classifyPaymentCandidateBinding export so the operator starts (rc.17 was DOA)

## 1.1.9-rc.17 (2026-08-13)

- fix(mcp): preserve final payment approval boundaries — distinguish review from charge candidates, return a review-verified state, reject stale review-protocol clients, and fill one coherent card form so real checkouts can complete (#501)
- feat(mcp): consolidate operator actions into discriminated `operate_act` kinds while retaining the previous tool names as delegating aliases (#500)
- feat(mcp): consolidate operator lifecycle tools and rename recipe operations while retaining the previous tool names as delegating aliases (#502)

## 1.1.9-rc.16 (2026-08-12)

- fix(mcp): complete payments in late-mounting PCI frames — after approval, wait for the cross-origin card frame, fill the vaulted card, and place the order within the same approval (#498)

## 1.1.9-rc.15 (2026-08-12)

- fix(mcp): prevent VNC login leaks and contention hangs — teardown on every exit, fail loudly on profile contention, and use the `--protocol http2` fallback (#495)
- fix(mcp): harden split-checkout payment handling — blocked in-page requests fail fast, merchant API subdomains are reached safely, `operate_pay` uses the payable total, and Shopify PCI hosted card fields are filled (#496)

## 1.1.9-rc.14 (2026-08-12)

- fix(mcp): exit the server when the stdio client disconnects, preventing an operator process leak (#491)
- fix(mcp): re-notify payment-approval reuse and replace expired, missing, or terminal approvals with a fresh approval (#492)
- fix(mcp): make operator OAuth login atomic and resilient when the provider closes its popup/window, with actionable errors (#493)

## 1.1.9-rc.13 (2026-08-11)

- fix(mcp): re-notify users when reusing a live payment approval, and replace expired, missing, or terminal approvals
- fix(mcp): make payment approval non-blocking and persist the verified cart total (#486)
- fix(mcp): make checkout state legible, add-to-cart idempotent, and vaulted-card selection obvious (#487)
- fix(mcp): self-repair operator action errors with structured stale-ref recovery, atomic sequential multi-selects, and schema-repair guidance (#488)
- fix(mcp): keep the shared stdio server process-safe on malformed operator calls and mark server unavailability retry-once (#489)

## 1.1.9-rc.12 (2026-08-11)

- fix(mcp): use one approval for split checkouts — a single amount-bound passkey approval sourced from the cart total releases/decrypts the card and authorizes the charge, with no separate release or charge approval (#484)

## 1.1.9-rc.11 (2026-08-11)

- fix(mcp): decouple card fill from amount approval — `operate_pay(phase="fill_card")` fills the vaulted card with a $0 release-only approval; the human payment approval and charge happen at `phase="confirm"` against the final total (#482)

## 1.1.9-rc.10 (2026-08-10)

- fix(mcp): reapprove higher split-checkout totals — fill vaulted cards against subtotal-only Rakuten card-entry pages, then require a fresh approval when the authoritative final total exceeds the approved amount; harden approval leases and bind audits to the merchant (#479)

## 1.1.9-rc.9 (2026-08-10)

- fix(mcp): safely resolve Japanese checkout totals (#477)
- fix(api): accept echoed card references on payment confirmations (#475)

## 1.1.9-rc.8 (2026-08-10)

- fix(mcp): recognize Japanese checkout charge controls (#473)
- feat(mcp): support secure split-checkout card payments (#472)

## 1.1.9-rc.7 (2026-08-09)

- fix(bot): recognize Japanese charge controls when submitting checkouts
- fix(mcp): keep operator server alive after erroring calls (#470)
- fix(mcp): recover checkout totals from structured data (#469)
- fix(mcp): block manual card entry through operate_act (#468)

## 1.1.9-rc.6 (2026-08-09)

- fix(mcp): keep the operator server responsive after erroring calls and upload-picker timeouts
- fix(bot): safely recognize Japanese checkout totals (#466)
- fix(bot): recover checkout totals from strict Order/Invoice structured data

## 1.1.9-rc.5 (2026-08-09)

- fix(mcp): preserve non-UTF-8 labels in operator extraction (#464)

## 1.1.9-rc.4 (2026-08-09)

- feat(mcp): guarded frame-scoped select support — fill iframe dropdowns with a tamper-resistant frame origin sourced from browser-controlled state, hardened against sandbox-opaque frames (#462)

## 1.1.9-rc.3 (2026-08-08)

- feat(mcp): support guarded actions inside frames — operate_observe/operate_act now handle iframe/frame controls (#459)
- fix(vault): identify deleted credentials in notifications (#458)

## 1.1.9-rc.2 (2026-08-08)

- _summarize the changes_

## 1.1.9-rc.1 (2026-08-08)

- fix(mcp): commit-or-stop autocomplete handling for typed checkout fields (#451)
- feat(mcp): per-leg recipe resolution with checkout shape signatures for cross-store replay (#450)

## 1.1.8 (2026-08-07)

- release(mcp): 1.1.8-rc.1
- fix: ground payment currency and harden approval relays (#439)
- fix: make payment approvals durable and single-passkey (#438)
- fix(mcp): name invalid argument fields (#437)
- docs: route feature PRs through staging, not main (#436)

## 1.1.8-rc.1 (2026-08-07)

- fix: ground payment currency and harden approval relays (#439)
- fix: make payment approvals durable and single-passkey (#438)
- fix(mcp): name invalid argument fields (#437)
- docs: route feature PRs through staging, not main (#436)

## 1.1.7 (2026-08-05)

- release(mcp): 1.1.7-rc.1 (#434)
- feat: add two-stage passkey verification to payment approvals (#432)
- feat(mcp): add secure prepared recipe replay (#431)
- feat(mcp): hand off PayPal checkouts before payment approval (#430)
- feat(mcp): reuse warm browser across operate sessions (#429)
- test(mcp): add replay-engine evaluation harness (#428)
- fix(mcp): type combined card expiry as digits (#427)
- Reduce duplicate Actions usage (#425)
- fix(security): harden Resend key scanning (#423)
- fix(api): stabilize egress access and grant rate limits (#424)
- fix(api): report honest hourly vault audit activity (#422)
- fix(mcp): drive nth-chain native selects (#416)
- fix: retry stale registry installs during verification (#421)

## 1.1.7-rc.1 (2026-08-05)

- **Breaking: `operate_pay` now requires `item` and `reason`.** They were optional
  in 1.1.6; callers that pass neither now receive a validation error because both
  fields are bound into the approval and passkey purchase mandate.
- feat: add two-stage passkey verification to payment approvals (#432)
- feat(mcp): add secure prepared recipe replay (#431)
- feat(mcp): hand off PayPal checkouts before payment approval (#430)
- feat(mcp): reuse warm browser across operate sessions (#429)
- test(mcp): add replay-engine evaluation harness (#428)
- fix(mcp): type combined card expiry as digits (#427)
- Reduce duplicate Actions usage (#425)
- fix(security): harden Resend key scanning (#423)
- fix(api): stabilize egress access and grant rate limits (#424)
- fix(api): report honest hourly vault audit activity (#422)
- fix(mcp): drive nth-chain native selects (#416)
- fix: retry stale registry installs during verification (#421)

## 1.1.6 (2026-07-29)

- **Install completion now preserves the full onboarding flow.** Normal
  onboarding keeps its temporary browser/noVNC session open until the user
  selects **Finish**. Forced relogin requires the requested provider's cookie
  after verifying that provider's old cookies were cleared; a terminal page or
  another provider's cookie cannot close the browser early.
- **The curl installer resolves the published package explicitly.** It invokes
  `@trusty-squire/mcp@latest`, preventing an npm workspace package in the
  caller's current directory from shadowing the registry release.

## 1.1.5 (2026-07-28)

- **Promotes 1.1.5-rc.1 to stable.** Two new `operate_act` kinds — `select`
  (native `<select>` + custom listbox/combobox by option text, throws loudly on
  zero matches) and `set_phone_country` (native-select-governed dial-code
  pickers, e.g. react-phone-number-input; unsupported custom families throw
  instead of false-succeeding) — plus the widget-corpus eval harness replaying
  ~15k real captured DOMs against the live primitives, and the web↔mcp
  payment-mandate canonical-form seam test. See the rc.1 entry below for the
  full writeups. (#408, #409, #411; known gap #410 tracked.)

## 1.1.5-rc.1 (2026-07-28)

- **Two new `operate_act` kinds for dropdown-style controls** (#409). `select`
  drives native `<select>`s and custom listbox/combobox dropdowns by option
  text via `browser.selectOption`; with a matcher supplied, zero matches now
  **throws loudly** instead of silently keeping the first option (a typo can
  no longer pick Afghanistan). `set_phone_country` sets a phone field's
  dial-code picker — the control that hard-blocked international checkouts
  (observed live: a +81 recipient on Casetify) — for widgets governed by a
  native country `<select>` (visible or `opacity:0`, e.g.
  react-phone-number-input), driven via the native value setter + dispatched
  `change` and verified through `select.value`. Unsupported custom widget
  families throw an explicit unsupported-widget error rather than
  false-succeeding. Custom-combobox commits are verified strictly against the
  trigger's own controlled popup (`aria-controls`) — uncertainty throws, never
  assumes.
- **Widget-corpus eval harness** (#411). Replays real captured onboarding DOMs
  (~15k records: full page HTML + walked inventory) against the live
  `selectOption`/`setPhoneCountry` primitives — target detection/locality,
  native-select driving, and loud-failure contracts now have executable ground
  truth instead of reviewer hypotheses. On its first runs it confirmed the
  silent no-match bug fixed in #409 and surfaced #410 (nth-chain ambiguous-path
  selects undrivable — known gap, tracked). Skips gracefully (logged zero
  count) when no corpus is present, so CI stays green.
- Cross-package payment-mandate canonical-form seam test (#408) guarding the
  web↔mcp 10-field mandate hash agreement.

## 1.1.4 (2026-07-25)

- **Operator: surface-and-ask on a soft no-match instead of closing silently.**
  `operate_finish_task` now guides the host agent, when a `kind='result'` task
  ends because no exact/authentic item was found (e.g. a shopping search where the
  genuine listing wasn't in stock), to first relay the closest candidates and why
  they were rejected and let the user choose a substitute / broaden the search /
  try another site — rather than quietly ending the session. Hard blockers
  (anti-bot, CAPTCHA, 3-D Secure, unsupported payment) still hand off immediately.

## 1.1.3 (2026-07-24)

- **3-D Secure challenges now wait for the user before handing back.**
  `operate_pay` nudges the user's linked Telegram chat, when configured, and
  waits for the challenge to resolve to submitted or declined, falling back to
  the existing `needs_user` handback on timeout. The new
  `three_ds_wait_seconds` argument defaults to 180 seconds; set it to `0` to
  skip notification and waiting.

## 1.1.2 (2026-07-24)

- **Payment approval now needs one passkey tap.** `@vouchflow/web` 0.3.1 signs
  the mandate and derives the card-decryption key in the same WebAuthn ceremony
  with `signPayload({ prfSalt })`.
- **Browser passkeys can approve payments at low confidence.** Vouchflow caps
  web passkeys at low confidence, so assurance instead rests on user presence,
  a single-use nonce, and the amount, recipient, origin, and item bindings.
- **Approvals bind and display the complete purchase context.** The signed
  mandate and approval page carry the item, reason, and requesting agent. The
  API derives that agent from the authenticated install identity so clients
  cannot spoof “Requested by.”

## 1.0.49 (2026-07-21)

- **Security: fence the operator browser off Squire's own control plane.** The
  `operate_*` browser runs in the connect-seeded profile, so it is authenticated
  as the user (a live Google session). Nothing stopped an agent — or a
  prompt-injected signup page — from driving it to `trustysquire.ai/vault`,
  signing in via that Google session, and reading revealed secrets, defeating the
  write-only model (a confused-deputy exfiltration path; confirmed live: the
  vault loads authenticated in the operator browser). Added a hard denylist of
  Squire's own hosts (`trustysquire.ai`, `trustysquire.com`,
  `trusty-squire-api.fly.dev`) that overrides the agent-controlled allow-set:
  `goto` to them is blocked (`hostAllowed`), `allow_host` refuses them
  (`validateAllowHost`), and — for an organic redirect that lands there — the
  operator may not `act` on a control-plane page (navigate away only). Residual
  hardening for later: an API-side step-up on `/reveal`.

## 1.0.48 (2026-07-21)

- **Promotes 1.0.48-rc.2 to stable: `connect` Google sign-in no longer fails
  with `/signin/rejected`.** The login browser now runs plain (no CDP) so it
  passes Google's OAuth "secure browser" check; completion is read from the API
  + the on-disk cookie store. See the rc.2 entry below for the full root-cause
  writeup. (#377)

## 1.0.48-rc.2 (2026-07-20)

- **Fix: `connect` Google sign-in failing with `/signin/rejected` on some
  boxes.** The connect claim opened its login browser over CDP
  (`launchPersistentContext`/`connectOverCDP`), and Google's **OAuth** "secure
  browser" integrity check rejects a CDP-attached Chrome — even self-launched,
  even with patchright, even though the same browser passes a *direct*
  `accounts.google.com` sign-in. Fully bisected on a live box: plain Chrome
  completes the whole flow (sign-in **and** claim); a CDP-attached one hits
  `/signin/rejected`. The connect login browser now runs **plain — no
  `--remote-debugging-port`, no `connectOverCDP`** — and detects completion from
  the API (claim) plus the profile's on-disk cookie store (seed), a
  dependency-free read. `mcp login` (a direct login where CDP is safe) is
  unchanged. Eager Google-email capture is dropped on the plain path (it needed
  CDP; it was only an optimization — provision scrapes per-run when unset).

## 1.0.45 (2026-07-17)

- **OpenCode is now a first-class install target.** Run
  `npx @trusty-squire/mcp connect --target=opencode` to add Trusty Squire to
  OpenCode's global MCP configuration. The installer auto-detects OpenCode,
  preserves JSONC comments and unrelated settings, respects custom config
  paths and symlinked dotfiles, and keeps credentials out of the config.
- **Registry opt-out now survives reconnects.** Re-running `connect` with
  `--no-registry` removes the installer-owned registry URL instead of reviving
  an older value from the existing host configuration.

## 1.0.44 (2026-07-16)

- **Stored browser extraction is write-only end to end.** When
  `operate_extract` saves a generated credential to the vault, its MCP response
  now omits the extracted values and returns only non-secret vault metadata.
- **The egress-grant boundary is explicit.** `grant_app_access` still returns a
  scoped, revocable token once for backend deployment, but its tool and README
  documentation now state that this token can enter model context and direct
  zero-token-exposure callers to `use_credential`.
- **GitHub and npm share the new discovery README.** The canonical packaged
  README now leads with website signup, the vault boundary, reviewed service
  examples, honest limits, and absolute repository links that work on npm.

## 1.0.43 (2026-07-14)

- **Forced relogin now finishes when sign-in finishes.** After
  `connect --force-relogin` is claimed by the API, Trusty Squire tears down the
  temporary Chrome/noVNC session instead of leaving the terminal waiting at
  login. First-time setup still waits for the user to select **Finish**, and
  restored background tabs cannot end onboarding early.

## 1.0.43-rc.1 (2026-07-14)

- **Forced relogin now finishes when sign-in finishes.** After
  `connect --force-relogin` is claimed by the API, Trusty Squire tears down the
  temporary Chrome/noVNC session instead of leaving the terminal waiting at
  login. First-time setup still waits for the user to select **Finish**, and
  restored background tabs cannot end onboarding early.

## 1.0.42 (2026-07-13)

- **Trusty Squire now explains itself in one sentence:** “Trusty Squire signs
  up / in to websites for you so you don’t have to.” Concrete signup, sign-in,
  setup, safe-use, and revocation asks now come before implementation details.
- **GitHub and npm now share one authored README.** The npm pack lifecycle
  copies the repository README into the tarball byte-for-byte and removes the
  generated package-local copy afterward; regression tests cover normal,
  interrupted, and conflicting pack states.
- **Discovery metadata now uses the same plain-language description.** npm
  keywords, product homepage, MCP Registry copy, and Goose configuration no
  longer lead with internal product terminology.
- **Website runs handle more of the real page.** Trusty Squire can dismiss
  consent overlays before observing, treat custom-element onboarding chips as
  clickable targets, and fail loudly instead of hanging on a stuck browser
  launch.
- **Setup and sign-in flows cover more everyday work.** `operate_act` can
  attach a local file, Hermes is an install target, `connect` repairs stale
  installed versions, and email verification better filters wrong-sender codes
  while giving clearer magic-link guidance.
- **Credential extraction avoids cross-family duplicates.** A page token from
  one credential family is no longer surfaced as a second API key.

## 1.0.42-rc.1 (2026-07-13)

- **Trusty Squire now explains itself in one sentence:** “Trusty Squire signs
  up / in to websites for you so you don’t have to.” Concrete signup, sign-in,
  setup, safe-use, and revocation asks now come before implementation details.
- **GitHub and npm now share one authored README.** The npm pack lifecycle
  copies the repository README into the tarball byte-for-byte and removes the
  generated package-local copy afterward; a smoke test prevents future drift.
- **Discovery metadata now uses the same plain-language description.** npm
  keywords, product homepage, MCP Registry copy, and Goose configuration no
  longer lead with internal product terminology.

## 1.0.35 (2026-07-02)

- **chore: snappier MCP registry description.** "Never touch a signup form or
  paste an API key again. Your coding agent does both, safely." — matched to the
  site's hero copy. Registry versions are immutable, so this is a copy-only patch
  release; CI republishes the `ai.trustysquire/trusty-squire` entry with it.

## 1.0.34 (2026-07-02)

- **chore: list in the MCP registry under the `ai.trustysquire` namespace.**
  Switched the registry namespace from `io.github.*` to the domain-verified
  `ai.trustysquire/trusty-squire` (DNS-signed ownership of trustysquire.ai),
  corrected the package `mcpName` to match, and added the required `server`
  run-arg to `server.json` (clients must pass it — the bin defaults to the
  interactive `connect`). Release CI now auto-publishes to the MCP registry via
  DNS auth on every release, so the catalog entry never drifts.

## 1.0.33 (2026-07-02)

- **fix: don't strip OIDC-required params from `signup_url`** (corrects 1.0.32).
  1.0.32's param-strip included `client_id`/`redirect_uri`/`response_type`, which an
  OIDC authorize/registration endpoint (neon's Keycloak) needs to render — stripping
  them would break the entry. The OAuth cruft (`iss`/`scope`/`authuser`/`prompt`/…)
  is still stripped, so the Deepgram `/signup?iss=…` case still cleans fully.

## 1.0.32 (2026-07-02)

- fix(mcp): strip OAuth query cruft from a synthesized signup_url
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.31
- fix(mcp): issueMachineToken times out instead of hanging connect forever
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.30
- fix(mcp): interactive connect no longer discards fresh inbox-OTP consent
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.29
- fix(mcp): operate_store_login covers the signin_url host (Plunk browser-fill 403)
- chore(release): resync staging with main (no-op pins)
- chore(registry): entry-url backfill script (strip per-account signup_url segments)
- release(mcp): 1.0.28
- fix(mcp): pick the NEWEST verification link in a multi-message thread
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.27
- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.31 (2026-07-02)

- fix(mcp): issueMachineToken times out instead of hanging connect forever
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.30
- fix(mcp): interactive connect no longer discards fresh inbox-OTP consent
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.29
- fix(mcp): operate_store_login covers the signin_url host (Plunk browser-fill 403)
- chore(release): resync staging with main (no-op pins)
- chore(registry): entry-url backfill script (strip per-account signup_url segments)
- release(mcp): 1.0.28
- fix(mcp): pick the NEWEST verification link in a multi-message thread
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.27
- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.30 (2026-07-02)

- fix(mcp): interactive connect no longer discards fresh inbox-OTP consent
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.29
- fix(mcp): operate_store_login covers the signin_url host (Plunk browser-fill 403)
- chore(release): resync staging with main (no-op pins)
- chore(registry): entry-url backfill script (strip per-account signup_url segments)
- release(mcp): 1.0.28
- fix(mcp): pick the NEWEST verification link in a multi-message thread
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.27
- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.29 (2026-07-02)

- fix(mcp): operate_store_login covers the signin_url host (Plunk browser-fill 403)
- chore(release): resync staging with main (no-op pins)
- chore(registry): entry-url backfill script (strip per-account signup_url segments)
- release(mcp): 1.0.28
- fix(mcp): pick the NEWEST verification link in a multi-message thread
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.27
- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.28 (2026-07-02)

- fix(mcp): pick the NEWEST verification link in a multi-message thread
- chore(release): resync staging with main (no-op pins)
- release(mcp): 1.0.27
- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.27 (2026-07-02)

- fix(mcp): prune dead env keys from the config on connect (UNIVERSAL_BOT_PREFER_CHEAP)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.26 entry
- release(mcp): 1.0.26
- fix(mcp): steer a stale Google session to --force-relogin, not plain connect
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.25 entry
- release(mcp): 1.0.25
- fix(mcp): don't emit the onboarding/setup-form steer on a login chooser
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.24 entry
- release(mcp): 1.0.24
- fix(mcp): extract prefixless all-uppercase API keys (ScrapingBee) — were rejected
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.23 entry
- release(mcp): 1.0.23
- fix: entry-url per-account id + egress multi-field ${SECRET} + login-page guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.22 entry
- release(mcp): 1.0.22
- fix(mcp): finish_task scalar data + verification retry/wording + longer publish timeout
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.21 entry
- release(mcp): 1.0.21
- fix(mcp): open the mail row via extractInteractiveElements + this.click, not CSS
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.20 entry
- release(mcp): 1.0.20
- fix(mcp): await_verification reads the results LIST, never the opened mail's links
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.19 entry
- release(mcp): 1.0.19
- fix(mcp): await_verification missed passwordless "Login link" emails (found:false)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.18 entry
- release(mcp): 1.0.18
- fix(mcp): surface ambiguous-service candidates + 404 signup-URL recovery guidance
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.17 entry
- release(mcp): 1.0.17
- fix(mcp): pickVerificationLink dropped magic-link/auth-callback URLs (link:null)
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.16 entry
- release(mcp): 1.0.16
- fix(mcp): value_len reported the [sealed] placeholder length (8), not the real fill
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.15 entry
- release(mcp): 1.0.15
- fix(mcp): derive service slug from the domain MAIN LABEL, not the dot-dashed host
- chore(release): resync staging with main (no-op pins)
- docs(changelog): tighten 1.0.14 entry
- release(mcp): 1.0.14
- fix(mcp): capture round URL is pre-action, not post-navigation
- chore(release): resync staging with main; pin to existing rc tags (no-op)
- docs(changelog): tighten 1.0.13 entry
- release(mcp): 1.0.13
- fix(mcp): resolve account id from session.json, not env-only — end-user loop was dead
- chore(release): resync staging with main; hold on rc channel (1.0.12-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.12 entry
- release(mcp): 1.0.12
- fix(mcp): producer used a dotted host as the service slug → every auto-promote failed
- chore(release): resync staging with main; hold on the rc channel (1.0.11-rc.1 / 0.1.4-rc.1)
- docs(changelog): tighten 1.0.11 stable entry
- release(mcp): 1.0.11
- feat: operator-hints follow-ups — PII backfill, OAuth fallback logic, boot-version log
- fix(registry): reconcile old skills with the guidance paradigm + close deploy skew
- release: skill-schema 0.1.4-rc.1 + mcp 1.0.11-rc.1 (operator-hints)
- feat(mcp): Deliverable #1 — hint-lift measurement (slice 4)
- feat(mcp): producer — operate_* provision → capture → skill → publish (slice 3)
- feat(mcp): PII gate — redact identity fill values at synthesis (slice 2)
- feat(mcp): OAuth available[] generalization, capture→synth→render (slice 1)
- docs(spec): resolve R2-b — keep serving pending-review skills as hints
- docs(spec): resolve R2-a — medium capture shape, verified against the corpus
- docs(spec): rewrite on steps[]-as-guidance + eng review round 2
- docs(spec): resolve the 3 open decisions (Q1/Q2/Q3)
- docs(spec): refine hint resolution — mechanism as disambiguate-only tie-breaker
- docs: spec — operator hints (rewrite of recipe-to-registry)
- chore(release): resync staging with main; hold staging on the rc channel

## 1.0.26 (2026-07-01)

- **fix: a stale Google session is now recoverable.** After the bot's Google
  session went stale, plain `connect` reported "Already connected" (the preflight
  reads cached cookie presence, which outlives a server-invalidated session) and
  skipped relogin. The `google_session` wall now steers to
  `connect --force-relogin` and explains why plain `connect` won't refresh a stale
  session; the "Already connected" hint names the stale-session case too.

## 1.0.25 (2026-07-01)

- **fix: no onboarding/setup-form steer on a login chooser.** 1.0.23 stopped the
  "prefer app navigation" steer on a login page but the separate "onboarding form —
  fill the fields" steer still fired ("Create Account or Login" matched it). A
  login/OAuth chooser now gets no authenticated-surface guidance at all.

## 1.0.24 (2026-07-01)

- **fix: `operate_extract` now returns prefixless all-uppercase API keys**
  (ScrapingBee: 80-char A-Z0-9, no separator) instead of `no_legit_credential`.
  They were rejected twice — as an env-var name (that check is now length-bounded)
  and by the credential gate (now accepts a ≥40-char uppercase-alphanumeric key,
  still distinct from lowercase-hex hashes and session tokens). Measured against
  the real key format.

## 1.0.23 (2026-07-01)

- **fix: skill `entry_url` no longer bakes in a per-account id** (Deepgram
  `/project/<uuid>`, Neon `/app/org-…-<digits>`) — falls back to the app origin,
  which routes to the user's own default resource after login.
- **fix: egress `${SECRET}` resolves on a multi-field credential** by picking the
  secret-ish field (api_key/secret/token…), instead of erroring `secret_ambiguous`
  (server-side; deploys with this release).
- **fix: no more "prefer app navigation" steer on a login page** — a login/OAuth
  chooser is recognized as an auth wall, not the authenticated app surface.

## 1.0.22 (2026-07-01)

- **fix: `operate_finish_task.data` accepts scalar values** (boolean/number),
  coerced to string — a bare boolean used to be rejected with "Expected string".
- **fix: `operate_await_verification` retries the search up to 3× within one call**
  (verification emails commonly arrive 10–30s after the trigger, so a single
  search missed them). The first-miss message steers to retry first, not a
  misleading "SMS/authenticator" hint.
- **fix: skill publish gets a 15s timeout** (was the 3s read default) — the
  registry auto-stops, so an auto-promote after idle timed out on the cold start.

## 1.0.21 (2026-07-01)

- **fix: `await_verification` now actually opens the mail row** (1.0.20's CSS
  selector missed — the row never opened, so a magic link still couldn't be read).
  Opens the conversation via `extractInteractiveElements` + the humanized
  positional click `operate_act` uses (Gmail's `div[role=link]` rows don't fire on
  a synthetic click). Validated live against the real Loops login email: the row
  opens and its `/api/auth/callback?token=…` link is extracted.

## 1.0.20 (2026-07-01)

- **fix: `operate_await_verification` never read a magic LINK — only the results
  list.** It extracted hrefs from the search-results list (snippets + Gmail chrome
  links), but a verification/magic link lives in the email BODY, which only
  renders when the mail is opened. So OTP codes worked (visible in the snippet)
  but passwordless magic links returned `found:false` even after 1.0.19 let the
  mail be found. Now opens the first result before extracting, and merges body +
  list (so OTP-in-snippet still works if opening fails). Measured against the real
  Loops login email.

## 1.0.19 (2026-07-01)

- **fix: `operate_await_verification` missed passwordless "Login link" emails
  (`found:false`).** The inbox search required verify/confirm/code/otp/password —
  none of which appear in a passwordless magic-link email (Loops: "Please login…
  Login") — so the email was never found and the 1.0.17 link parser never ran.
  The search now also covers login / "sign in" / "magic link" / activate / welcome
  vocabulary. Verified live against the real Loops login email + its
  `/api/auth/callback/email?token=…` link.

## 1.0.18 (2026-07-01)

- **fix: `use_credential` on an ambiguous service now lists the candidate
  references** (and points at `list_credentials`) instead of a bare
  `ambiguous_service` — no blind round-trip to disambiguate.
- **fix: a 404 signup URL now steers to recovery.** New not-found-page detection
  tells the agent to try `/register` / `/sign-up` / the root-domain signup link
  instead of looping on a stale `/signup` (unblocks Loops/OpenRouter, and the
  email fallback after an unlinked-OAuth "account not found").

## 1.0.17 (2026-07-01)

- **fix: `operate_await_verification` returned `link:null` for magic-link emails.**
  The link scorer only credited `verify`/`confirm`/`activate`, so a Next.js /
  NextAuth confirmation link (`/api/auth/callback/email?token=…`, as Loops and
  Supabase/Clerk/Auth0 send) scored 0 and was dropped even when it was the only
  actionable link. Now also credits auth-callback/magic/passwordless paths and
  token-bearing query params (and decodes `&amp;` before scoring). Non-verification
  links (dashboard, unsubscribe) are unaffected.

## 1.0.16 (2026-07-01)

- **fix: a filled sealed field reported `value_len: 8` (the `[sealed]` placeholder
  length), not the real fill.** A correctly-typed 19-char email read as truncated,
  so the agent fought a phantom bug across email/password signups. `value_len` now
  reports the real character count (a length signal, not the value — the value
  stays hidden).
- **fix: login guidance no longer tells the agent to use an OAuth provider a page
  doesn't offer.** On an email-only signup it now hedges (use the session provider
  if offered, else sign up with email) instead of chasing a missing button.

## 1.0.15 (2026-07-01)

- **fix: new skills landed in a separate slug namespace.** The producer and hint
  lookup slugged `resend.com` → `resend-com` (dot dashed), while agent/housekeeper
  skills are `resend` — so freshly-published skills never superseded old ones and
  the slug lookup missed them, and the next provision fell back to the stale skill
  by host. Now derives the slug from the domain's main label (`resend.com` →
  `resend`, `console.neon.tech` → `neon`) via a shared `serviceSlugFromHost`, so
  producer, lookup, and existing skills share one namespace. Ships skill-schema 0.1.5.

## 1.0.14 (2026-07-01)

- **fix: skill entry_url pointed at a post-login page and the OAuth step was
  dropped.** The producer recorded each capture round's URL *after* the action
  navigated, but paired it with the pre-action inventory — so an OAuth click that
  redirected made round 0's URL the dashboard, corrupting `entry_url` (→ `/emails`
  instead of `/signup`) and dropping the login step (so `available[]` never
  surfaced in the hint). Now records the pre-action URL. Fixes both.

## 1.0.13 (2026-07-01)

- **fix (critical): the registry loop was dead for every end-user install.** The
  hint read and the auto-promote write resolved the account id from
  `process.env` only, but `connect` binds end-user installs by writing
  `account_id` to `session.json` (only the registry URL goes to the env). So no
  hint was served and `auto_promote` returned `produced:no_account`. Now falls
  back to `session.json`, matching the documented design.

## 1.0.12 (2026-07-01)

- **fix (critical): the accumulation loop never closed for any real service.**
  The producer derived a skill's service slug from the registrable host
  (`resend.com`), which fails SkillSchema's slug regex (no dots), so every real
  provision's synthesized skill was rejected `schema_invalid` and nothing
  published. Now derived exactly like the hint lookup (`serviceSlugFromUrl` →
  `canonicalizeServiceSlug`): a valid dot-free slug that matches the key the next
  provision reads, so the loop closes.
- `auto_promote` now surfaces the rejection detail, not just the error kind.

## 1.0.11 (2026-07-01)

**The operator-hints loop.** A verified provision now feeds the registry, and the
next provision of that service gets a hint — closing the "registry never
accumulates from real provisions" gap. Ships with skill-schema 0.1.4.

- **Producer:** a verified `operate_finish_task` (credential vaulted, not blocked)
  captures the run as a MEDIUM capture (structured inventory + action + scrubbed
  URL per step; raw HTML only on the extract round; no screenshots), synthesizes a
  skill, and publishes it pending-review — served back as a hint on the next
  provision. Best-effort; never fails the provision.
- **PII gate at upload:** identity fill values (name/company/org) redact to
  `${IDENTITY}` at synthesis; a `backfill-pii` script re-scrubs pre-existing
  skills. Secret-bearing actions never enter a shared skill.
- **OAuth `available[]`:** the login step records the whole provider menu the page
  offered, surfaced as guidance and available for replay fallback.
- **Guidance-paradigm reconciliation (registry):** a rotted blind-replay now
  DOWNGRADES a skill (active → pending-review, still served as a hint, re-proven)
  instead of demoting it out of the router. Deploy-skew fix so a schema bump
  redeploys the registry.
- **Measurement:** a `provision-measurement` line per finish for the hint-on vs
  hint-off lift.

## 1.0.10 (2026-06-30)

Promotes the 1.0.10 line (rc.1 → rc.3) to stable. Highlights:

- **Compact operate observations, default-on.** `observeSession` now emits a
  compact perception payload — drops the `screen`/`accessibility` re-encodings,
  omits null/empty/false element fields, drops `container` (redundant with
  `path`), and returns `value_len` instead of raw values. ~50% smaller per turn
  with no perception loss (proven by an information-equivalence eval).
- **One ordered verbosity knob.** A single per-call `detail: none|compact|full`
  on `operate_observe` (compact|full) and `operate_act` (none|compact|full) —
  `full` restores the legacy payload for an ambiguous step, `none` is a bare ack
  so chained fills don't each echo the page. Replaces the short-lived
  `BOT_OBSERVE_COMPACT` env + `include` option from the rc line.
- **Cleanup:** retired the orphaned eval corpus (`apps/mcp/corpus/eval`, dead
  since the autonomous planner was removed), rebranded the `[universal-bot]` log
  prefixes to `[operator]`, and pruned stale `agent.ts`/doc references in
  comments. No behavior change.

## 1.0.10-rc.3 (2026-06-30)

- refactor(mcp): collapse the observation-verbosity controls into **one ordered
  per-call knob** `detail: none|compact|full` on both `operate_observe`
  (compact|full) and `operate_act` (none|compact|full). Removed the
  `BOT_OBSERVE_COMPACT` env default (payload shape has no server-side blast
  radius — nothing for an operator to revert; compact is simply the hardcoded
  default) and the `operate_observe` `include` option (broke the linear ladder;
  `full` is the escalation). Same behavior, one coherent vocabulary the planner
  sets per call.

## 1.0.10-rc.2 (2026-06-30)

- feat(mcp): compact observation is now **default-on** (`BOT_OBSERVE_COMPACT`
  opt out with `=0`), after the information-equivalence eval + live format-smoke.
- feat(mcp): `operate_observe({ detail:"compact"|"full", include:["screen"|"accessibility"] })`
  — `full` restores the legacy payload; `include` re-adds one heavy view on demand.
- feat(mcp): `operate_act({ observe:"none"|"compact"|"full" })` — `none` returns a
  minimal ack so chained fills don't each echo the page (the per-act multiplier).

## 1.0.10-rc.1 (2026-06-30)

- feat(mcp): compact operate observation payload behind `BOT_OBSERVE_COMPACT`
  (default **off**). Drops the redundant `screen`/`accessibility` re-encodings,
  omits empty element fields, reports `value_len` not the raw value, drops
  `container` (redundant with `path`), adds `elements_total`/`text_truncated`
  metadata. ~50% smaller per turn with zero perception loss; full mode unchanged.
  Information-equivalence eval + design doc included. Flip the default only after
  a live format-smoke. (#282)

## 1.0.9 (2026-06-30)

Promotes the 1.0.9-rc line to stable. Full detail in the rc.1 / rc.2 entries below.

- fix(mcp): `connect` provider-session probe launches the system Chrome
  (`channel:"chrome"`) — fixes the spurious "Provider session check failed
  (continuing)" ✗ on every connect. (#278)
- fix(mcp): operator-recipes record a stable `entry_url` and drop single-use
  links, so `operate_use` replays no longer open on a dead token page. (#280)
- fix(captcha): configured 2Captcha token solve counts the gate as settled;
  invisible reCAPTCHA passes the `invisible` flag; v3 escalates to the solver
  only when a key is configured (else it stays a `captcha_wall`). (#279)
- docs: canonical `docs/ARCHITECTURE.md` + docs index; stale public design/E2E
  docs removed. (#279)

## 1.0.9-rc.2 (2026-06-30)

- fix(captcha): a successful 2Captcha token solve now counts the gate as
  settled, and invisible reCAPTCHA passes the `invisible` flag to the solver
  so the right widget mode is solved. (#279)
- docs: add canonical `docs/ARCHITECTURE.md` + docs index; remove stale public
  design/E2E planning docs and repoint internal references at the canonical
  doc. (#279)

## 1.0.9-rc.1 (2026-06-30)

- fix(mcp): the `connect` provider-session probe now launches the system Chrome
  (`channel:"chrome"`) like the login flow, instead of reaching for an absent
  bundled Chromium — fixes the spurious "Provider session check failed
  (continuing)" ✗ on every connect (the catch also surfaces the real error). (#278)
- fix(mcp): operator-recipes record a stable `entry_url` and drop single-use
  links (email-verify / magic / reset tokens) from the trace, so `operate_use`
  replays no longer open on a dead "invalid or expired token" page. (#280)

## 1.0.8 (2026-06-30)

Promotes 1.0.8-rc.1 to stable.

- feat(mcp): the headless `connect` sign-in wait shows a heartbeat with remaining
  time instead of sitting on a blank cursor (looked frozen on no-DISPLAY boxes). (#271)
- refactor(mcp): removed the dead OpenRouter LLM-proxy client — the BYOK
  `OPENROUTER_API_KEY` install prompt and the `UNIVERSAL_BOT_LLM_TIER` /
  `UNIVERSAL_BOT_PREFER_CHEAP` knobs are gone (the in-process planner was already
  retired). OpenRouter stays a provisionable service. (#269)
- fix(mcp): reworded stale "universal bot" copy in the `--no-registry` connect output. (#263)

## 1.0.7 (2026-06-29)

Promotes the 1.0.7-rc line to stable: **2Captcha key vaulting** (your own key,
encrypted in the vault, spent through the injecting proxy — never on disk) and a
**fail-fast captcha gate** (a structured `needs_user` with the exact remedy).
Full detail in the rc.2 / rc.1 entries below.

## 1.0.7-rc.2 (2026-06-29)

- feat(mcp): fail-fast captcha gate — `operate_captcha_gate` returns a structured
  `needs_user {gate, message, remedy}` when it can't clear a challenge, so the
  host surfaces an actionable message and stops driving (`captcha_solver` → set
  up 2Captcha in settings; `captcha_wall` → proxy or manual signup).

## 1.0.7-rc.1 (2026-06-29)

- **feat(captcha): vault the 2Captcha key at install; spend it through the
  proxy.** `connect`/`settings` advanced setup optionally prompts for a 2Captcha
  API key and stores it ENCRYPTED as the `2captcha` vault credential (never
  written to the MCP config). The captcha gate then spends it through the
  injecting proxy (`use_credential`, `${SECRET}` injected server-side) so the
  raw key never lives in the bot process. Falls back to `TWOCAPTCHA_API_KEY` for
  back-compat. Fingerprint-neutral (the v2 token is a back-channel fetch,
  injected into the user's real session).

## 1.0.6 (2026-06-29)

Promotes the 1.0.6-rc line to stable: the expanded 10-example "what you can ask
your squire" marketing section (full detail in the rc.2 entry below). Docs only
— no code change over 1.0.5.
## 1.0.6-rc.2 (2026-06-29)

- docs(readme): expand "What you can ask your squire" into a 10-example
  marketing section spanning the full operator + vault range — provision,
  stack bootstrap, sealed multi-console OAuth, egress grants (deployed app /
  local agent / third-party leash), transparent rotation, instant kill-switch,
  the audit ledger, and zero-downtime vendor migration. Eight verified live;
  the two composite asks chain verified primitives.

## 1.0.6-rc.1 (2026-06-29)

Sync the staging RC line up to `1.0.5` (staging had drifted to `1.0.1-rc.2`,
12 commits behind main — so the next RC would have been cut from a base missing
the audit/revoke tools, the honest README, and the extraction + captcha fixes).
No functional change over `1.0.5`; this just realigns the prerelease channel.

## 1.0.5 (2026-06-29)

**Extraction — prefixless keys beside a copy/reveal control.** `operate_extract`
returned `no_legit_credential` on pages whose API key is a bare, separatorless
token (deepinfra's `Hb1bT6VZJdM2cvxVKdm2WCL3kdg6VNNz`) — the strict scanners
refuse such a token from raw page text because it's indistinguishable from a
hash/trace-id. Fixed by using *copy/reveal-affordance proximity* as the
disambiguator: `extractCredentialsNearCopyButtons` now also recognises icon
controls by id/class/data-testid (not just visible "copy" text) and reveal /
toggle-visibility affordances, and a new `pickRelaxedNearCopyCredential` accepts
a copy-proximate token under a relaxed shape rule (rejects dates, times, emails,
URLs, bare UUIDs, and hex-only shas). Applies only when no labeled/prefixed key
was found, so it can't clobber a real match.

**Captcha gate — token-true success signal.** `operate_captcha_gate` now drives
the substrate's provider-specific gate (invisible reCAPTCHA v3 trigger → visible
checkbox solve → 2Captcha token-solver fallback for reCAPTCHA v2 / hCaptcha /
Turnstile) and requires a real response token before reporting `settled`, rather
than treating challenge-disappearance alone as cleared (a v2 checkbox can sit
idle with an empty token).

## 1.0.4 (2026-06-29)

Closes two gaps where the README marketed a capability the agent surface
couldn't actually perform. Found during an end-to-end pass over the seven
"what you can ask your squire" use cases.

- **`audit_log`** — "show me everything that touched my keys." The vault audit
  ledger was web-only; the account's own agent now reads it
  (`GET /v1/vault/audit`, account-scoped, no secret values — strictly less than
  `list_credentials`, which is already agent-readable). Filter by `type` /
  `reference`, page with `before`.
- **`revoke_app_access`** — "something leaked, kill that key now." Instantly
  revokes an egress grant (`DELETE /v1/egress/grants/:id`); the next call
  through it is rejected. The DELETE route existed but no tool wrapped it.
- **`list_app_access`** — lists this account's egress grants so you can find
  the `grant_id` to revoke.

## 1.0.3 (2026-06-29)

- **`connect` no longer re-opens the install/noVNC page when the bot profile is
  busy.** The preflight probes live profile cookies to confirm the session; if
  another Chromium already holds the profile (a live operate run, a background
  job, or an orphaned Chrome) the probe threw and connect fell through to a full
  re-pair. It now falls back to the session's cached provider state, so a valid
  install short-circuits ("Already connected") regardless of profile contention.

## 1.0.2 (2026-06-29)

**`connect` reliability.**
- `connect` no longer re-opens the install/noVNC page every run on headless
  boxes where the OS keychain is present-but-ephemeral: set
  `TRUSTY_SQUIRE_SESSION_FILE=1` (globally) to use the durable
  `~/.config/trusty-squire/session.json` instead of the keychain. `connect`
  now prints a hint pointing at this when the keychain backend is in use.
- Install page: the GitHub step reflects the **bot's** live GitHub session, not
  a stale account link — it shows "linked — sign in to enable" until the OAuth
  runs in the bot's Chrome (which is what actually lets the bot act on GitHub),
  and the contradictory "connected but might not work" copy is gone.

**Housekeeping.**
- Dropped stale alias/pricing copy from this README (the Squire-alias inbound
  mail and the Pro tier are gone — verification reads your own inbox; beta is
  free).
- Retired the inbound-mail subsystem end to end (package + DB + secrets) and
  swept the leftovers; the API owns its own Prisma tooling now.

## 1.0.1 (2026-06-29)

Promotes the 1.0.1-rc line to stable. Highlights since 1.0.0 (full detail in the
rc.1 / rc.2 entries below):

**User-owned signups (sign-in vault).** The operator signs services up with the
user's own Google identity (captured at `connect`), seals the login + a
generated password into a `username_password` vault credential, and reads the
verification code from the user's own inbox behind a just-in-time consent gate —
no Squire email aliases.

**Privacy hardening.**
- Observations no longer echo a sealed value: after `type_secret`, the password
  (and the email filled from the sealed login slot) is masked to `[sealed]` in
  `elements[].value`, the accessibility tree, the screen outline, and the
  element label — the cleartext never returns to the host.
- Operator recipes no longer record inbox-provider steps, so a shared recipe
  can't leak the user's mail (subject text or webmail navigation).
- Browser-fill responses are encrypted to an ephemeral key; login-host wildcard
  storage rejects broad public-suffix scopes; rotation persists non-secret
  metadata.

**Inbound-mail subsystem retired.** With aliases gone, the Squire-alias inbound
pipeline (`packages/inbox`, the resend-inbound webhook) is removed and the API
owns its own Prisma tooling.

## 1.0.1-rc.2 (2026-06-28)

**Sign-in vault hardening**
- Browser-fill responses are encrypted to an ephemeral MCP key instead of
  returning plaintext fields over the API boundary.
- Credential rotation now persists non-secret metadata/type updates used by
  browser-fill and egress policy.
- Login-host wildcard storage rejects broad public-suffix scopes.
- CI/release hygiene: remove stale package filters and run canonical install
  verification after publish.

## 1.0.1-rc.1 (2026-06-28)

**Universal-bot retirement (completed)**
- Excised the autonomous skill-replay engine (`replay-skill.ts` + the
  `mcp skill replay-test` command) — skills are operator hints now, not
  autonomously executed recipes.
- Swept the dead code the retirement stranded: `llm-client`, `inbox-client`,
  inbox `mailgun-handler`, vault `kek-derivation`, and skill-schema
  `provision-state`/`provision-policy` (all verified zero-caller).

**Sign-in + vault credentials (user-owned non-OAuth signups)**
- Consent gate: `operate_await_verification` no longer reads the user's inbox
  without consent (fail-closed); `grant_inbox_consent` grants it in-context at
  the verification wall (session-remembered).
- Capture-at-login: the user's Google email is captured at `connect` and
  surfaced as `user_email` on the start observation, so signups use the user's
  own address (no Trusty Squire alias) and the read inbox matches it.
- `operate_prepare_login` / `operate_store_login`: seal the user's email + a
  generated password into session slots (masked handles only) and vault them as
  a `username_password` credential — the account is the user's, re-loginable.
- Privacy: the user's real email is redacted from operator recipes (heuristic
  email-shape + exact known-email scrub).

## 1.0.0 (2026-06-28)

First stable release. Promotes the 1.0.0-rc line, plus:

**Free during beta**
- Billing is kill-switched off (`BILLING_ENABLED`, default off): no one can be
  charged by a stray Upgrade click, even with a live Stripe key.
- The free-signup quota / 402 paywall is removed — provisioning is unlimited.
- Client drops the stale quota nudge + `getMachineStatus` plumbing.

**Positioning**
- Three pillars: provision / vault / operate. Pricing is Free / $20 Pro (no
  Enterprise tier yet). Rotation and egress spend-caps are marked "coming
  soon" / "planned" until enforced — claims no longer run ahead of the code.

**Cleanup + hardening**
- Removed the dead Vouchflow device-attestation integration and the orphaned
  signup-quota upgrade-token path end to end.
- `SESSION_JWT_SECRET` now fails closed in production.

## 1.0.0-rc.0 (2026-06-27)

First 1.0 release candidate. Headlines: the operator surface gains user-saved
workflows, the credential-extraction shape logic is consolidated, and a
production audit cleared out dead code + stale docs.

**Operator surface — user-saved workflows (Phase A)**
- `operate_remember` / `operate_use`: save a successful operator run as a named
  local recipe (goal + text-targeted rail + sealed-slot references + a
  machine-checkable postcondition) and replay it by name — planner-on-rails,
  verified before close (the anti-false-green gate). Secrets are stored as slot
  references, never values. See `docs/ARCHITECTURE.md`.
- Persistent single-session operate-driver harness (`tools/op-driver.mjs`).

**Extraction hardening**
- Reveal keys hidden behind a "View" button (Zilliz) or a copy-button aria-label
  (GCP's new client secret) — two real false-green/miss fixes.
- Converged the credential-shape predicates into one canonical module + a single
  masked-glyph definition (was four divergent spellings that disagreed — the
  masked-key trap). 17 new tests.
- Steer the host past real-identity signup walls: existing-account → log in and
  read the existing key (OpenRouter); unlinked-OAuth → switch to email/OTP (Clerk).

**Hygiene**
- Removed dead code (dev spikes, an unregistered route) and orphaned artifacts
  (retired SES records, a dangerous root `fly.toml`); freshened stale docs
  (SES → Resend, version drift); pruned the stale `TODOS.md` snapshot.
- fix(extract): reveal keys hidden behind a view-button or copy-button aria-label
- release(mcp): 0.9.19-rc.24 — recognize multi-segment vendor keys (luma-api-)
- release(mcp): 0.9.19-rc.23 — force-relogin no longer wipes the other provider
- chore(tools): tidy the comments that referenced the deleted orphan probes
- chore(tools): drop orphaned operator probes + tidy their comment refs
- release(mcp): 0.9.19-rc.22 — proactively prompt GitHub reconnect on dead session
- release(mcp): 0.9.19-rc.21 — force-relogin=github routes to GitHub-only login
- docs+fix(connect): session-validation spec + 'GitHub dead' notice on skip
- release(mcp): 0.9.19-rc.20 — guidance: drive through setup forms + one-time secrets
- release(mcp): 0.9.19-rc.19 — recognize hyphen-prefixed keys (tally) + web GitHub reconnect
- release(mcp): 0.9.19-rc.18 — validate GitHub session on every path
- release(mcp): 0.9.19-rc.17 — kill false-green extraction + report-back
- release(mcp): 0.9.19-rc.16 — validate GitHub session + secret_label
- release(mcp): 0.9.19-rc.15 — ARIA switch activation + masked-secret guard
- fix(operate): never seal a masked secret into a slot
- release(mcp): 0.9.19-rc.14 — scroll action + sealed OTP (T3/T5 fixes)
- refactor(operate): delete the inert TRUSTY_SQUIRE_OPERATE flag
- release(mcp): 0.9.19-rc.13 — operator surface Phase 1
- test(operate): functional session-flow suite (8 tests, mocked browser)
- feat(operate): Change 2+3 — 2-kind terminal + operate_* rename (no aliases)
- feat(operate): Change 5 — Google-session precondition gate + operate feature flag
- test(operate): validateAllowHost hardening + maskSecretValue (16 new cases, 71 pass)
- feat(operate): Change 1+4 tool layer — allowed_hosts, allow_host, type_secret, into_slot, egress_hosts
- feat(operate): Change 1+4 substrate — source-tracked allow-set, allow_host, sealed secret slots, egress decouple
- chore: scrub stale pwa/inbox-api refs + drop dead/demo scripts
- chore: final sweep — drop orphaned tools + old autonomous-loop docs; track 2 design notes
- refactor: extract housekeeper to its own repo + delete dead apps/tools
- feat(provision): wall hand-off Flow B — captcha_blocked → sign-up-and-vault hand-back
- feat(provision): wall hand-off Flow A — needs_user_code on await_verification
- docs(wall-handoff): fold Codex review — two contracts, metadata, honesty fixes
- docs(wall-handoff): pivot to conversational hand-back; bridge → deferred shelf option
- docs(wall-handoff): spike results — Linux+Xvfb bridge viable; fold Codex findings
- fix(redact): run structural DOM-secret patterns before the generic redactor
- chore: stop ignoring /docs/ — design notes belong in the repo
- docs: design note — wall hand-off (pause, surface live browser, resume)
- refactor(bot): rip out the operator-only Telegram notifier
- fix(systemd): daily verify timer uses OnCalendar, not monotonic
- refactor(registry): remove dead verdict/sampler decision path
- docs(housekeeper): Phase 6 — rewrite runbook + CLAUDE.md for verify-only model
- feat(housekeeper): Phase 5 — systemd verify unit + --check preflight
- fix(connect): require google identity for connected state
- chore: snapshot dogfood fixes
- refactor(mcp): delete the old in-mcp housekeeper (moved to apps/housekeeper)
- docs(housekeeper): Phase 0 — registry mechanical rule already present
- feat(housekeeper): verify scheduler + thin registry client
- feat(housekeeper): codex-exec runner + failure classifier
- feat(housekeeper): scaffold apps/housekeeper standalone package
- docs(housekeeper): design note — codex-driven verify scheduler

## 0.9.19-rc.24 (2026-06-27)

Prerelease (`next`). Recognize multi-segment vendor keys.

- **fix(extract):** `looksLikeCredentialToken` now accepts a multi-hyphen vendor
  key (Luma's `luma-api-4Y7FDyM…`) when a segment is a high-entropy run (≥10
  chars with both a letter and a digit). Single-run/underscore keys were already
  recognized; this adds the multi-segment case while still rejecting
  word-word-word-date slugs (`trusty-squire-dogfood-20260625`).

## 0.9.19-rc.23 (2026-06-27)

Prerelease (`next`). **Critical:** a force-relogin no longer wipes the *other*
provider's session.

- **fix(connect):** `ensureOAuthSession({forceOpen})` cleared **all** cookies
  (bare `ctx.clearCookies()`), so `--force-relogin=github` (and
  `login --provider=github --force-relogin`) nuked the live **Google** session —
  after which every `require_live_identity` operate task failed the precondition
  gate with "no live Google session." Now it clears only the *named provider's*
  session cookies, leaving the other provider intact.

## 0.9.19-rc.22 (2026-06-27)

Prerelease (`next`). connect now proactively fixes a dead GitHub session.

- **feat(connect):** when a plain `connect` would short-circuit (Google valid +
  bound) but the bot's GitHub session validated **dead**, it now **prompts**
  "Reconnect GitHub now?" (default yes) and does a GitHub-only login if accepted
  — instead of just printing a notice. A dead GitHub session is exactly why
  people re-run connect (GitHub-OAuth signups were failing), so it's fixed in
  place. Skippable; non-interactive/scripted installs fall back to the notice.
- **refactor:** the GitHub-only relogin is now a shared helper used by both
  `--force-relogin=github` and the proactive prompt.

## 0.9.19-rc.21 (2026-06-27)

Prerelease (`next`). First slice of the connect/session-validation redesign
(`docs/ARCHITECTURE.md`).

- **fix(connect):** `--force-relogin=github` on an already-bound account now
  routes straight to a **GitHub-only login** (with the account chooser, since the
  session was cleared) — it no longer drags in the Google-first account-binding
  page. Google's gate is already satisfied; GitHub is logged in on its own.
- **fix(connect):** when connect short-circuits (Google valid + bound) but the
  bot's GitHub session validated **dead**, it now prints a notice ("run
  --force-relogin=github") instead of silently hiding it.

Still pending (next slice): the plain-ceremony confirm page should drive the
GitHub step from the bot's validated session, not the account link.

## 0.9.19-rc.20 (2026-06-27)

Prerelease (`next`). Perception guidance so the host agent drives THROUGH setup
forms and one-time-secret modals instead of treating them as walls.

- **feat(operate):** the observation `guidance` now flags an **onboarding /
  org-creation form** ("Tell us about yourself", "create your organization",
  "you aren't part of an org yet") as NOT a wall — telling the agent to fill the
  required fields with sensible inferred values (name; org/workspace = your name
  or "Personal"; smallest/free plan) and submit to reach the keys page.
- **feat(operate):** the guidance now flags a **one-time secret reveal** ("won't
  be shown again", "copy your key now") — telling the agent to extract it
  IMMEDIATELY (with `secret_label` to pick the right field) before navigating
  away, since the value vanishes. Addresses the Luma one-time-key miss.

## 0.9.19-rc.19 (2026-06-27)

Prerelease (`next`). Stop refusing real keys whose vendor prefix isn't hardcoded.

- **fix(extract):** `looksLikeCredentialToken` accepted only underscore tokens or
  a hardcoded prefix list, so a real hyphen-prefixed key (Tally `tly-…`) was
  refused and returned `no_legit_credential`. Now any `prefix-<single random
  run>` token is recognized, while word-word-word-date slugs (multiple hyphens)
  stay rejected.

## 0.9.19-rc.18 (2026-06-27)

Prerelease (`next`). The GitHub session validation (rc.16) is now the DEFAULT on
every path, not opt-in.

- **fix(connect):** `detectActiveProviderSessions` now validates GitHub
  everywhere — including the hot provision start, not just the install display —
  so the agent's "you have GitHub" hint and the connected_providers sync reflect
  a session that actually works, not a dead-but-present cookie. Stays cheap: it
  only pays the github.com round-trip when a GitHub cookie is present; no cookie
  → fast false, no navigation. Google remains presence-based (it doesn't lie).

## 0.9.19-rc.17 (2026-06-27)

Prerelease (`next`). Stops false-green credential extraction (page noise being
stored as "keys"), and reports back so the agent retries instead of stopping.

- **fix(extract):** harden the credential-noise filter — reject ISO dates
  (`2026-06-23`), emails, anything containing whitespace (greetings/sentences),
  and UI label fragments (`Owner:`). These were being stored in the vault as
  junk "keys". Real keys have none of those shapes, so nothing legit is dropped.
- **feat(extract):** when a page had candidate values but none survived as a
  real credential, `operate_extract` now returns a `blocked_reason`
  (`no_legit_credential: … navigate to the keys page or reveal the key, then
  extract again`) instead of a silent empty — so the host agent keeps going
  rather than treating junk/empty as success.

## 0.9.19-rc.16 (2026-06-27)

Prerelease (`next`). Two fixes from the third live run.

- **fix(connect):** the "GitHub marker lies" bug — a GitHub session that expired
  server-side leaves its `user_session` cookie in the profile, so the install
  display showed GitHub "connected" when it wasn't (and tasks then failed to
  authorize). The install/preflight checks now *validate* the session
  (`detectActiveProviderSessions({validate:true})` navigates to github.com and
  reads the refreshed `logged_in` flag) instead of trusting cookie presence. The
  hot provision path stays on the fast cookie check.
- **fix(operate):** `operate_extract{into_slot, secret_label?}` — when a page
  shows several credentials (Google's OAuth dialog has both a client ID and a
  client secret), the into_slot capture was sealing the first non-masked value
  (the ID). Pass `secret_label:"client secret"` to seal the right one.

## 0.9.19-rc.15 (2026-06-27)

Prerelease (`next`). Two fixes from the second live operator-surface run (the
"add Google OAuth" capstone, which reached one Firebase toggle from done).

- **fix(operate):** `operate_act{click}` now activates ARIA toggles —
  `<button role="switch">` / `role="checkbox"` (Firebase's Google-provider
  "Enable" switch, Material toggles). A synthetic click often doesn't flip these;
  we now click, and if `aria-checked` doesn't move, focus + press Space (then
  Enter). This was the last blocker on the OAuth capstone.
- **fix(operate):** `operate_extract{into_slot}` never seals a *masked* secret —
  Google's OAuth client secret renders as `GOCSPX-••••` + a copy button, and the
  slot was capturing the mask. Now it prefers a non-masked value and, if only a
  masked one is present, returns `sealed:false` with a "reveal it first" reason.

## 0.9.19-rc.14 (2026-06-26)

Prerelease (`next`). Two fixes from the first live operator-surface test run
(Codex against rc.13), plus removal of the inert `TRUSTY_SQUIRE_OPERATE` flag.

- **feat(operate):** `operate_act{kind:"scroll", direction?}` reveals
  below-the-fold controls on long SPA forms (the GCP-console capstone stalled
  because lower fields never entered the element inventory). `operate_observe`
  after a scroll picks up the newly-visible elements.
- **feat(operate):** `operate_await_verification{into_slot}` seals a found email
  OTP into a session slot — the host gets a masked handle, not the digits, and
  enters it with `operate_act{type_secret, slot}`. The code never round-trips
  through the host (safer, and dodges host-side payload truncation).
- **removed:** the inert `TRUSTY_SQUIRE_OPERATE` flag (it gated nothing; the
  real gate is per-call `require_live_identity`).

## 0.9.19-rc.13 (2026-06-26)

Prerelease (`next`). **Operator surface Phase 1** — the host-driven browser
tools generalize from "drive a signup, extract a key" to driving arbitrary,
credential-gated, often multi-app tasks. Every new capability is opt-in
per-call (the precondition gate fires only on `require_live_identity`; the new
params/actions activate only when the host uses them).

- **renamed:** the 7 `provision_*` tools → `operate_*` (no aliases), plus a new
  `operate_finish_task`. `operate_finish` stays for abort.
- **feat(operate):** multi-app task scope — `operate_start{allowed_hosts[]}` and
  a mid-session `allow_host` action let a task cross between apps (GCP Console →
  Firebase → your app). Source-tracked allow-set; hardened host validation
  (rejects punycode/IP/IPv6/public-suffix/port/wildcard).
- **feat(operate):** sealed in-session credential transfer — `operate_extract`
  `{into_slot}` stashes a secret server-side (host gets a masked handle only);
  `operate_act{type_secret}` types the real value into another site's form. The
  raw secret never crosses the MCP boundary (the write-only-vault moat extended
  to transfers).
- **feat(operate):** pluggable terminal — `operate_finish_task` reports
  `kind:"credentials"` (extract + vault-store, byte-identical to the old store
  path) or `kind:"result"` (a summary + structured data for any task).
- **feat(operate):** Google-session precondition gate — operate tasks acting as
  the user (`require_live_identity`) fail closed to a connect hand-back BEFORE
  driving when no live session exists, instead of hitting a mid-task wall.
- **security(vault):** credential egress decoupled from task scope — explicit
  `egress_hosts` + service-default table (added gcp/firebase/fcm → googleapis);
  a mid-session host never seeds a key's egress allow-list.

## 0.9.19-rc.12 (2026-06-25)

Prerelease (`next`). Fixes Goose installs that kept loading older Trusty Squire
servers after reconnecting.

- fixed(connect): Goose configs written from npx now launch
  `npx -y @trusty-squire/mcp@<version> server` instead of pinning a temporary
  npx cache path that can disappear or keep stale tool schemas alive.
- fixed(connect): Goose reconnects now remove legacy `trustysquire` /
  `trusty-squire` extension aliases, including old entries pinned to versions
  like `@trusty-squire/mcp@0.4.1`, while preserving useful env settings such as
  proxy configuration.

## 0.9.19-rc.11 (2026-06-25)

Prerelease (`next`). Removes the old async provisioning surface and deprecated
installer compatibility flags for the host-driven signup flow.

- removed(provision): the public MCP tool list no longer exposes `provision` or
  `check_provision_status`; agents now drive signups directly with
  `provision_start`, `provision_observe`, `provision_act`, `provision_extract`,
  and `provision_finish`.
- removed(connect): the old `install` command alias and deprecated flags
  `--registry`, `--registry-url`, `--skip-login`, and `--skip-secondary` now
  fail fast with explicit migration guidance.
- changed(connect): managed skill registry participation defaults on, while
  `--no-registry` remains the explicit opt-out.
- changed(provision): the interactive signup driver is always available; the
  previous environment opt-out was removed.
- docs(connect): README, agent guidance, and helper scripts now describe
  `connect` and the explicit signup-driver tools only.

## 0.9.19-rc.10 (2026-06-25)

Prerelease (`next`). Improves the interactive signup driver after the latest
dogfood batch against hosted developer tools.

- feat(provision): observations now include generated action refs plus compact
  accessibility-style region context, so planners can target repeated labels
  without guessing from flat page text.
- fix(provision): OAuth sessions recover the active product page after popup or
  account-switch flows, and tenant subdomains reached by organic redirects can
  be reused for scoped navigation.
- fix(provision): credential extraction drops UI noise such as versions, dates,
  referral codes, key names, masked placeholders, and Together-style key IDs.
  Langfuse and Neon extraction now normalize the real one-time key/token fields.
- fix(provision): post-signup recovery can try curated key routes, reveal masked
  credential surfaces before sweeping, detect create-key/payment loops, and use
  Render account settings when API keys live behind the account menu.

## 0.9.19-rc.9 (2026-06-25)

Prerelease (`next`). Tightens the session-agent install flow after the first
account-switching and consent tests.

- fix(connect): `--force-relogin=google|github` can now clear a single provider
  session while bare `--force-relogin` still resets the full browser profile for
  a true account switch.
- fix(connect): duplicate install claims recover from the paired state instead
  of surfacing `not_pending` after the user completes browser sign-in.
- changed(connect): managed skill registry and skillification consent are now
  one user-facing choice. Registry participation controls whether successful,
  redacted signup/navigation traces can become reusable skills.
- changed(connect): registry participation, matching-service email OTP polling,
  and proxy URL moved into Advanced settings. OTP polling defaults to off.
- fix(connect): proxy URLs from the CLI or browser claim are parsed and
  whitespace/control characters are rejected before they reach MCP config env.
- changed(connect): stale LLM/provider setup copy was removed from the install
  flow; signups are now described as session-agent driven.

## 0.9.19-rc.8 (2026-06-25)

Prerelease (`next`). Account-switching and privacy gates for the session-agent
signup flow.

- fix(connect): `connect --force-relogin` now waits for the bot Chrome profile
  to be free, then clears the whole bot browser profile. This wipes the
  Trusty Squire app session as well as provider cookies, so the Google sign-in
  button prompts for a fresh account instead of silently reusing the old
  install session.
- feat(connect): install now asks two explicit permissions: whether successful
  signup/navigation traces may become reusable skills without personal data or
  secrets, and whether the squire may poll only matching OTP/verification
  emails for the requested service.
- fix(provision): the persisted consent flags are enforced at runtime. Missing
  or declined consent disables auto-promotion/skillification and disables
  operator-inbox OTP/device-link polling.
- chore(connect): the interactive setup copy no longer asks users to configure
  or provision their own LLM. Signups are described as session-agent driven.

## 0.9.19-rc.7 (2026-06-25)

Prerelease (`next`). Extraction fails CLOSED on a login wall — kills the
last class of false-green (the Grok/X case from the field test).

- fix(provision): `provision_extract` now detects an anti-bot / login-wall page
  (X's "JavaScript is not available" tombstone, Cloudflare's "Just a moment",
  "Verifying you are human", etc.) and refuses to scrape it. Such a page has no
  credential — every token on it is a session/CSRF/asset value — so returning one
  is a false-green. The tool returns `{credentials:{}, blocked_reason}` instead,
  telling the host to drive an interactive login or hand back to the user.
- Net: Grok is a genuine X-login wall (x.ai signup routes through X/Twitter
  OAuth, which blocks headless Chromium). No hint can overcome X's anti-bot on
  the login step; the bot now says so explicitly rather than handing back junk.

## 0.9.19-rc.6 (2026-06-25)

Prerelease (`next`). Login-agnostic hints — makes ALL registry skills usable for
end users regardless of how the discoverer signed up, dissolving the thin-skill
problem (81% of skills carry no usable login provider).

- feat(provision): the route hint no longer prescribes a login method. A skill's
  recorded login reflects how the *housekeeper* signed up (usually an email
  alias), not how the user will. The hint now carries the durable, reusable part
  — entry URL, the **post-auth navigation breadcrumb** to the keys page, and an
  always-on "grab EVERY credential, not just the first" exhortation.
- feat(provision): `provision_start` tells the agent which provider the user
  **actually has a live session for** (read from profile cookies via
  `detectSessionProviders`), Google-preferred, with "the account may exist — log
  IN, don't re-sign-up." So the agent doesn't guess the login.
- Net: even a skill with `oauth_provider:null` + single-cred now yields a useful
  hint. (xai-grok's hint now points straight at `console.x.ai` — the keys page —
  which would have prevented the Grok flail.)

## 0.9.19-rc.5 (2026-06-25)

Prerelease (`next`). Registry-hint reachability (Gap 1) — the hint now finds
skills whose slug doesn't derive from the URL.

- feat(provision): resolve the route hint by **signup_url host**, not just slug.
  A skill promoted under a curated name (x.ai → "xai-grok") is unreachable by
  the URL-canonicalized slug ("x-ai"); `provision_start` now falls back to a new
  registry lookup (`GET /skills/by-host`) that returns the best skill (active or
  pending-review) whose signup_url host matches. Requires the registry deploy
  that adds the endpoint; degrades gracefully (no hint) against an older registry.
- fix(provision): `renderSkillHint` reads the skill's top-level `oauth_provider`
  field (the source of truth), not just a click_oauth_button step — so a skill
  that records its login method surfaces it correctly.

## 0.9.19-rc.4 (2026-06-25)

Prerelease (`next`). Registry-route hints — the map the host agent was missing.

- feat(provision): `provision_start` now consults the registry for a known skill
  for the target service and, when one exists, attaches a `hint` to the first
  observation: the route (login method, where the key lives + its shape, how
  many credentials to expect). The agent reads the map and drives toward it
  instead of making ad-hoc decisions (the Grok flail: try Google → "account
  exists" → tombstone → scrape junk). Best-effort: no skill / no registry /
  network error → no hint, agent drives as before. Pure `renderSkillHint` +
  `serviceSlugFromUrl` are unit-tested.

## 0.9.19-rc.3 (2026-06-25)

Prerelease (`next`). Two extraction-correctness fixes from the first fresh-agent
field test (Grok + VouchFlow):

- fix(provision): reject code-identifier false-greens. X's anti-bot tombstone
  ("JavaScript is not available…") leaked `loader.tweetUnavailableTombstoneHandler`
  (a JS function name) into `provision_extract`, which wrote it to the vault as
  an api_key and reported success — a false-green. Any dotted member-access
  token is now rejected (JWTs excepted via their `eyJ` prefix).
- fix(provision): multi-credential extraction. The single-key extraction policy
  stopped at the first key, so VouchFlow's sandbox **read** key was dropped when
  the **write** key was captured. `provision_extract` now also collects every
  distinct credential-shaped token (prefix + body + digit) and surfaces the
  extras as `api_key_2`, `api_key_3`, …
- Both guarded by unit tests against the exact field-test strings.

## 0.9.19-rc.2 (2026-06-25)

Prerelease (`next`). Boot-crash fix — 0.9.19-rc.1 pinned the stale-by-content
`@trusty-squire/skill-schema@0.1.2` (published before the `canonicalizeServiceSlug`
export), so `npx @next` crashed on boot with "does not provide an export named
'canonicalizeServiceSlug'". Republished skill-schema as `0.1.3-rc.1` with the
matching content; this build pins it. No feature changes from rc.1.

## 0.9.19-rc.1 (2026-06-25)

Prerelease (`next`). Phase 1 of the host-as-planner architecture: an
interactive, host-driven provisioning tool surface a frontier coding agent
drives directly. The agent is the planner; Trusty Squire is the browser + the
credential-broker moat.

- feat(provision): interactive `provision_*` tool surface (DEFAULT-ON; opt out
  with `PROVISION_DRIVE_TOOLS=0`). The host agent drives a real signup on the
  user's machine via a session-held browser: `provision_start` →
  `provision_observe` / `provision_act` → `provision_captcha_gate` /
  `provision_await_verification` → `provision_extract` → `provision_finish`.
  Backed by the existing `BrowserController` substrate (OAuth popup adoption,
  captcha gate, extraction). Elements are targeted by text/role with
  re-resolution every action (never a stale index); agent-initiated `goto` is
  domain-scoped to the target + its identity providers; the vault stays
  write-only; every action is audit-logged with no credential values.
- feat(provision): `provision_await_verification` reads the user's OWN inbox
  through their signed-in browser session (no IMAP, no mail token) — a scoped
  Gmail search-and-extract for the OTP code / verification link.
- Validated live end-to-end: a fresh-identity virgin LangWatch signup (Auth0 →
  Google OAuth → onboarding wizard → API key) driven entirely through the
  tools. `parseVerification` (OTP/link parsing) and the targeting/scoping logic
  are unit-tested. Full mcp suite green (2148 passed).
- Design + remaining hardening (consent-at-install) tracked in
  `docs/ARCHITECTURE.md`.

## 0.9.18 (2026-06-24)

Stable (`latest`). Verify-replay hardening that drove meilisearch pending-review
-> active end-to-end, plus the egress 503 mitigation (#231/#227).

- fix(verify): replay drives the OAuth login inline instead of bailing
  `needs_login`; restores the product page after a popup-OAuth handshake
  (`settleAfterOAuth` on the primary path); fills required onboarding-survey
  comboboxes before a disabled submit.
- fix(verify): same-provider `needs_login` is redrawable (per-robot session
  variance, bounded cap); reclaim robots that bail `needs_login`; post-OAuth +
  deterministic login-wall guards stop a single wall starving the heal sweep.
- fix(replay): a visible auth gate dominates weak nav keywords in
  `detectAlreadySignedIn` (no more skipping the OAuth step on a /login shell).
- fix(egress): `Retry-After` + `scope:"proxy"` on the 503, plus a short-TTL
  credential-lookup cache -- a proxy outage no longer burns escalation rungs and
  the per-request DB pressure (P1017, #227) is relieved.

## 0.9.18-rc.1 (2026-06-23)

Prerelease (`next`). Three services cracked end-to-end (meilisearch, firebase,
gcp) plus the generalizing bot fixes that did it.

- fix(bot): meilisearch — SPA stale-URL 404 trap. cloud.meilisearch.com serves
  one 200 shell for /login and /signup, so the HTTP probe "upgraded" a working
  /login to a /signup that only 404s after React mounts. Added a live
  `looksLike404` fallback (revert to the original hint when the resolved URL
  renders a client-side 404) + a 404 veto on the already-authenticated
  classifier. Generalizes to any SPA whose curated URL goes stale. meilisearch
  now OAuths through end-to-end.
- feat(bot): crack firebase + gcp (live: discover firebase → ok, gcp → ok). The
  wall was identity + MFA, not nav: the Workspace verify robots can't create GCP
  projects (org policy). New `BOT_GOOGLE_PROFILE_DIR` (+ `mcp login
  --profile-dir`) pins an isolated PERSONAL Google identity for org-gated
  targets. A mandatory 2SV gate is now classified `mfa_setup_required`
  (`looksLikeMfaEnrollmentGate`) instead of a misleading `oauth_required`. The
  authenticated Google console (firebase/gcp), which the OAuth scan read as a
  perpetual loading shell, now routes to post-verify
  (`isAuthenticatedGoogleConsoleUrl`). And a deterministic extractor
  (`extractGoogleApiKeyFromCredentials`) pulls the auto-created "Browser key"
  from the GCP credentials page once a project exists — the same AIzaSy is the
  firebase web apiKey AND a GCP API key, so one extractor covers both.

## 0.9.17-rc.5 (2026-06-23)

Prerelease (`next`). Anti-bot fingerprint hardening, the refuse-walled provision
gate (BYO anchors), and a batch of generalizing bot/nav fixes.

- fix(bot): hCaptcha in-iframe fingerprint spoof — the WebGL/device spoof now
  reaches the cross-origin captcha iframe's own main world (it was main-frame
  only, so hCaptcha read the real software-WebGL/20-core profile), timing-hardened
  until the renderer reads Intel. Generalizes to hCaptcha/Turnstile sites that
  fingerprint in-iframe. Plus a `BOT_CDP_ENDPOINT` real-GPU remote-CDP path
  (spoof + Xvfb auto-disabled in remote mode) for the end-user-on-real-hardware
  path. Stripe stays a multi-layer BYO anchor (see STATE.md).
- feat(provision): refuse-walled pre-flight — a permanent wall (phone/payment/
  manual / operator-dequeue) refuses fast and routes to bring-your-own-key
  instead of botting a KYC wall; temporary walls (anti_bot/nav) still flow to the
  discover loop. Reuses the registry ServiceState dossier; fails open.
- fix(bot): per-service capture isolation (multi-service discover no longer
  cross-contaminates capture chains), terminal-gate legal-onboarding-vs-review
  disambiguation, nav-search Google-console detour guard, humanized submit routing.
- feat(housekeeper): `--mode=shopping` — a read-only fetch+regex signup-link
  resolver/classifier (no accounts, no robots, no LLM).
- chore: queue the buildable vibe-coder head-spine services; clear pre-existing
  typecheck + test debt (verifier test files, pick-verification, discover
  identity-pool isolation).

## 0.9.17-rc.2 (2026-06-17)

Prerelease (`next`). groq cracked end-to-end, the verify-pool warmer no longer
false-succeeds, and the housekeeper memory overhaul (Phases 1-4) lands.

- fix(bot): mint through groq's in-modal Cloudflare Turnstile — nav-search now reaches the create-key surface (a virgin keys table's headers no longer mis-classify as an existing masked listing), drives the "name your key" modal, and runs the captcha gate INSIDE the modal so the disabled submit enables. groq signs up + extracts a key live; skill auto-promoted.
- fix(verify-pool): `warm` actually ACTIVATES never-`agreedToTerms` robots instead of reporting a false success off a stale cookie — it prechecks activation and forces a clean ToS login. verify-01..05 recovered.
- feat(memory): Phase 1 — `ProvisionEvent` carries `mode` (discover/verify/replay) + a captcha summary (firehose unification, no rename).
- feat(memory): Phase 2 — the discover worker uploads its full per-round failure chain to the registry (redacted: captcha tokens, auth/cookie headers, password values scrubbed before upload), closing the "evidence dies locally" gap.
- feat(memory): operator ledger CLI — `mcp housekeeper issue list|claim|resolve|wall` drains the registry's failure queue (server-side close-gate: no resolve without a green run, no wall without a falsification), and `state-doc` generates the status doc from materialized `ServiceState`. (Registry-side Phases 3-4 ship via the registry deploy.)

## 0.9.17-rc.1 (2026-06-14)

Prerelease (`next`). Diagnosis-driven bot reliability: a controlled experiment
falsified the long-standing "it's the IP" story for the OAuth-callback failures,
and instrumentation found the real, fixable causes. Several services that read
as anti-bot blocks are now servable (cartesia signs up end-to-end, api_key
extracted live).

- fix(bot): managed Turnstile post-submit no longer false-`captcha_blocked` — a Clerk/managed Turnstile resolves server-side, so on a post-submit timeout WITH an inbox the bot proceeds to email verification and lets the inbox poll arbitrate (a code = the submit went through). Cracked cartesia (api_key extracted).
- fix(bot): sticky email-path commit after a login-only OAuth — once Google OAuth is found login-only (Clerk `form_identifier_not_found`), the dispatch loop stops re-clicking Google and stays on email.
- fix(bot): correct `oauth_session_not_persisted` message + env-gated OAuth network/cookie instrumentation — IP falsified via a direct-vs-residential proxy matrix; cause is the Clerk sign-in-vs-sign-up flow, not egress.
- fix(bot): Clerk OAuth callback waits for the session via cookies before navigating away (helps Clerk services that auto-transfer).
- feat(bot): classify closed/invite-only registration as `signups_closed` (dequeue, not a misleading `oauth_onboarding_failed`); turbopuffer dequeued.
- fix(bot): don't mislabel an email-verification timeout as `onboarding_blocked` (tested pure helper `isOnboardingReviewGate`).
- fix(bot): click the real in-page API-keys link before guessing a URL; compose key-path guesses onto the app origin, not the auth/IdP subdomain.
- feat(bot): account-review / waiting-room gate → `onboarding_blocked`; ci: production build job (catches build-order / dep-skew on PR).
- refactor: relocate mcp-only probe-demotion symbols out of `skill-schema` (kills the published-dep-skew for those symbols).

## 0.9.16 (2026-06-13)

Stable release. Promotes the staging post-OAuth navigation work to `latest`,
plus the egress + CI increments already cherry-picked onto `main`.

- fix(oauth): generalize the multi-account chooser across account count — replay walks the Google account-chooser as a dynamic interstitial and picks the card matching the intended account (no longer assumes a single-account flow)
- fix(fresh-verify): fail fast on `oauth_onboarding_failed` — a deterministic post-OAuth wizard wall short-circuits instead of burning the retry budget
- fix(bot): post-verify planner skips optional setup wizards and beelines to the API key (no more stalling on "invite your team" / "name your project" interstitials)
- fix(egress): decompress upstream gzip/br/deflate bodies + make grant limits opt-in (already on `main` via cherry-pick; listed for completeness)
- ci(api): deploy the API to Fly on release to close the client/server skew (already on `main` via cherry-pick; listed for completeness)

## 0.9.15 (2026-06-13)

**HOTFIX: 0.9.14 could not start the MCP server.** 0.9.14 pinned
`@trusty-squire/skill-schema@0.1.2-rc.2`, but that published version predates the
`replay-graph` module — so the `validateReplayGraph` import on the server's eager
boot path (`server.js → tools/index.js → provision-any.js → promote-to-skill.js`)
threw a missing-export error and the server died on launch. CI missed it because the
monorepo resolves skill-schema via `workspace:*` (source has the module); only the
npm-published pin was stale. Fix: republish `@trusty-squire/skill-schema@0.1.2`
(stable, with `replay-graph`) and pin it here. Also folds in the staging work since
0.9.14:

- fix(skill-schema): publish 0.1.2 with the replay-graph module (validateReplayGraph) — unbreaks server boot
- fix(oauth): generalize skills across account count — replay walks the Google account-chooser as a dynamic interstitial; bot picks the card matching the intended account
- fix(fresh-verify): fail fast on oauth_onboarding_failed (deterministic post-OAuth wizard wall)
- chore(egress): direct-first — datacenter IP clears 23/24 anti-bot doors; residential proxy retired as the default

## 0.9.14 (2026-06-13)

Stable promotion of 0.9.14-rc.1 + rc.2. Two headlines: **Cloudflare Turnstile is
beaten** (self-launch Chrome + `connectOverCDP` — the wall was Playwright's
`launchPersistentContext`, not IP/GPU/fingerprint), and **fresh-verify no longer
loses skills to per-run variance** (transient OAuth-callback flakes retry toward
the 2-of-N bar; deterministic walls short-circuit — rescued 4/5 held OAuth services
live). Plus a session of discovery-bot hardening, an explicit cross-process signup
queue, replay fixes, and two Egress Grant increments (Prisma persistence + non-bearer
`auth_shape`). Full per-commit notes under the rc.1 / rc.2 sections below.

## 0.9.14-rc.2 (2026-06-13)

**Headline: fresh-verify no longer loses skills to per-run variance.** A sweep held
5 of 12 OAuth services at exactly 1/2 agreement — one robot passed, one flaked on a
non-deterministic OAuth-callback failure. fresh-verify now retries TRANSIENT flakes
with extra identities toward the 2-of-N bar while short-circuiting deterministic
walls, so a reproducible recipe promotes instead of stalling (proven: clarifai
1/2-hold → 2/2 PROMOTE across 3 attempts). Plus two Egress Grant increments:
grants survive an API redeploy, and non-bearer providers work end to end.

- feat(fresh-verify): retry transient flakes toward agreement, short-circuit hard walls (`retryBudget`, default 2 in the runner; `--retry-budget=` override)
- feat(egress): Prisma-persist egress grants — new EgressGrant table + store, wired through the deps layer (survives API redeploy)
- feat(egress): store_credential sets auth_shape (`bearer | header:<name> | query:<param>`) so an egress grant injects non-bearer keys with no per-service code

## 0.9.14-rc.1 (2026-06-13)

**Headline: Cloudflare Turnstile is beaten.** The Turnstile wall (exa, cartesia,
render-cron, replit, runpod, turso) was never the IP, GPU, or fingerprint — it was
Playwright's `launchPersistentContext`. The bot now self-launches the Chrome binary
(no `--enable-automation`) and attaches via `connectOverCDP`; Turnstile treats it as
a real browser (proven end-to-end: exa issues a token). Gated `BOT_SELF_LAUNCH`
(default-on). Plus a session's worth of discovery-bot hardening, a 2Captcha
Turnstile escalation, an explicit cross-process signup queue, and replay fixes.

- fix(bot): self-launch Chrome + connectOverCDP to beat Cloudflare Turnstile
- docs(STATE): box can't reproduce exa's solvable Turnstile widget — IP reputation gates which challenge
- docs(STATE): exa serves 3 responses by context — datacenter IUAM soft-block (IP-driven) vs residential Turnstile widget (automation-layer, 2Captcha-solvable)
- fix(bot): more robust Turnstile sitekey extraction (widget variants)
- feat(bot): 2Captcha Turnstile escalation on the form-submit gate too (cartesia-class)
- feat(bot): explicit cross-process signup queue with expiry + watchdog (orphan/starvation fix)
- feat(bot): proxy liveness probe — fall back to DIRECT when the proxy is unreachable
- feat(bot): wire 2Captcha Turnstile escalation (TWOCAPTCHA_API_KEY already configured)
- fix(bot): bail captcha_blocked on inert (Turnstile-gated) OAuth click instead of false 'signed in'
- docs: add STATE.md — falsified-hypothesis ledger for discovery failures
- fix(bot): settle-then-recheck detectAlreadySignedIn for returning-user SPA redirects
- fix(bot): dotted-token extraction + guaranteed password class coverage (zerops, huggingface)
- chore(discovery): queue hygiene from heal-run diagnosis (URLs + dead-service dequeues)
- fix(bot): realistic screen geometry + availHeight (strict-Turnstile score)
- fix(bot): normalize device tells (hardwareConcurrency/deviceMemory) for Cloudflare Turnstile
- fix(bot): patient OAuth-scan when no provider button AND no credential form (replit)
- chore(discovery): dequeue cyclic (dead — acquired by AWS, shut down 2024)
- fix(bot): wait out GitHub's Authorize-button clickjacking countdown (defang)
- fix(bot): retry net::ERR_ABORTED on goto (defang)
- fix(bot): dead-route escape must skip OAuth-provider domains (typesense)
- fix(bot): treat an empty inventory as an unhydrated SPA shell in the OAuth-first scan (lancedb)
- fix(bot): reload once before declaring an OAuth session dead (galileo/turbopuffer/activeloop class)
- fix(bot): Mantine/Radix checkbox label-click + per-service allow_extra_oauth_scopes (friendliai, defang)
- fix(bot): profile-lock reap, hung-redirect wait cap, returning-user detect, octoai dequeue
- chore(discovery): dequeue superlinked (no self-serve signup)
- fix(bot): commit cmdk/Radix combobox selections via real pointer/click (meilisearch)
- fix(bot): chrome-error nav retry + credential-domain grounding (galileo/lancedb/typesense)
- fix(bot): captcha detection must never abort a signup (cartesia/cron-job.org/exa)
- fix(replay): zilliz-class replay hardening — MUI selects, OTP readback, post-click settle, consent-noise guard
- feat(replay): form-readiness parity — reach hydrating SPA forms before skipping
- fix(replay): guard waitForAuthWidgetHydration call (optional chaining)
- fix(replay): wait for SPA auth-widget hydration in the navigate step
- fix(bot): stamp stable signup_url on preamble rounds + replay-one session load
- feat(bot): capture the signup-form preamble (email-OTP skills replay end to end)
- feat(registry): static replay-completeness gate + email/URL generalization
- fix(synth): prefer a unique stable name/id over a duplicated placeholder
- feat: await_email_code step — email-OTP signups become replayable skills
- fix(bot): crack multi-wall onboarding signups (zilliz end-to-end)
- fix(bot): clickSubmit tolerates a navigation destroying the context
- feat(bot): capture inline validation errors + snapshot the post-verify stall
- fix(bot): OTP extraction must not grab recipient-address digits
- fix(bot): human-looking signup email (drop service-name leak) + snapshot failing re-submit
- docs(CLAUDE): document patchright CDP-hardening as the fingerprinting fix
- fix(bot): planner clicks Send-code buttons; synthesizer rejects IdP signup_url
- feat(bot): surface transient toasts after post-verify clicks
- fix(bot): resolve combobox options by role+accessible-name, not position
- fix(bot): combobox-option locator-click + name the unfilled required field
- docs(systemd): recommend UNIVERSAL_BOT_MAX_LLM_CALLS=25 for discovery
- chore(discovery): dequeue 5 unservable services (goal: servable OF#2)
- fix(housekeeper): cluster fixes by (stage, action-kind), not page signature
- feat(loop): surface fix outcomes on the dashboard + flag regressions (#1 slice 2)
- feat(housekeeper): close the output loop — fix grading (#1)
- feat(dashboard): 4-zone restructure + OF trend chips
- fix(dashboard): real-installs (residential) replaces inflated tokens-issued headline
- chore(release): release:mcp helper + branch-protection SOP
- fix(web): vault Copy works on first click (clipboard activation)
- docs: egress-grants design doc + roadmap pointer
- chore(skill-schema): cut 0.1.2-rc.2 — align next with main's code
- chore(mcp): cut 0.9.13-rc.1 — revive the next channel on main's code

## 0.9.13 (2026-06-11)

The autonomous self-improving loop, promoted to `latest`. Two objective
functions + the daily heal engine, the holistic fix-agent (`--mode=fix`), the
provision state machine with a single unknown-state escalation, the OF#3
registry hit-rate scoreboard, and the discovery-hardening arc that drove the
verifier queue to green — subdomain rebasing (kinde class), the returning-user
false-demotion fix, ephemeral-identifier generalization, and Plunk extraction.

- chore(discovery): smoke-test cleanup — drop active-dups, fix groq signup url
- feat(discovery): 300-service candidate queue + point the sweep at it
- feat(replay): subdomain rebasing for per-account-subdomain services (kinde class)
- fix(verify): don't demote active skills on authenticated returning-user divergence
- fix(replay): re-enter at host root when an extract finds nothing on a resource-id URL
- fix(extract): recognize Plunk pk_<hex> API keys (plaintext, no copy button)
- fix(replay): settle same-domain hosted-login before declaring OAuth recovery done
- fix(synth): generalize ephemeral identifiers (UUID hrefs, session-param URLs)
- feat(housekeeper): skip already-active services in the curated sweep
- feat(registry): OF#3 registry hit-rate scoreboard on the objectives panel
- feat(housekeeper): iterate-to-green — verify a fix unsticks the page before committing
- chore(housekeeper): dogfood next + tarball fence + output-loop spec (C4)
- feat(registry): stamp RC version on HealRun + dashboard RC column (C5)
- feat(housekeeper): holistic fix-agent + --mode=fix (C2)
- feat(housekeeper): failure-batch assembler + release fence + runEvalGate (C1/C3)
- feat(registry): migration for HealRun objective-function columns
- feat(loop): two objective functions — daily engine, dashboard, digest, CLAUDE.md
- test(housekeeper): end-to-end escalation dry-run
- docs: autonomous loop spec + skill-promotion pipeline
- feat(housekeeper): wire provision state machine + single unknown-state escalation
- feat(skill-schema): provision state machine + per-state policy + entry_state
- docs(todo): kinde N4 — kui SDK radio is a hard wall (4 methods fail); operator-assisted hand-build path
- fix(bot): JS-dispatch radio change as kui fallback (n1 wizards)
- fix(bot): force-advance reads full inventory; isolate kinde kui-radio wall
- fix(bot): route radio/checkbox clicks through check({force}) — fire change

## 0.9.12 (2026-06-09)

Single-identity consolidation + the existing-account/onboarding frontier. Closed
the open frontier: planetscale, replicate, railway, together, imagekit all green.

- **One operator IMAP identity.** The bot signs in as one Google account
  (`lunchbox@trustysquire.ai` Workspace); the OTP poller reads that one inbox.
  `gmail-otp-poller` → `operator-otp-poller`; env `OPERATOR_IMAP_USER`/
  `OPERATOR_IMAP_PASSWORD` (legacy `GMAIL_*` still read as fallback). Surfaces a
  clear `imap_auth_failed … rotate the app password` instead of opaque
  `Command failed`.
- **GitHub session no longer silently dies.** `login`/`connect` now auto-load
  `harvester.env`, so the interactive login routes through the SAME residential
  proxy the signups use — without it, the session was minted from the box's IP
  and the proxied run's IP jump silently killed the auth cookie.
- **`together` no longer abandons a working session.** `detectGoogleNoAccount`
  no longer false-fires on a logged-in dashboard that merely has a "create an
  account" CTA — a body match now only counts on a login/auth route.
- **`perplexity`/CF-class.** Clear the anti-bot interstitial (waitForFormReady)
  BEFORE the landing read, so the already-signed-in / OAuth-affordance decisions
  don't run against a Cloudflare "Verifying you are human" shell.
- **Bucket-2 `text_match` brittleness.** The synthesizer captures a stable
  `name=`/`id=` `dom_hint` (filtering React/css-in-js/hash values) and the replay
  matcher prefers a unique `dom_hint` over drift-prone visible text ("Next" /
  "Create"). Additive — clicks without a stable attr keep their canonical bytes.
- **Unique-org-name onboarding recovery.** On a "name taken" stall, overwrite the
  business/org NAME field (which re-derives a unique subdomain) and resubmit —
  unblocks re-signups whose org name collides with a prior account (kinde clears
  `business_details` and creates a fresh org).

## 0.9.11 (2026-06-09)

Discovery/signup-path hardening (the universal bot's `agent.ts`/`browser.ts` —
a separate path from 0.9.10's verifier-replay work). Nine generalizable fixes,
each diagnosed from a live batch log; 10 fresh services greened via discovery
(netlify, neon, brevo, qdrant, convex, plunk, mailtrap, chroma, weaviate,
honeycomb).

- **Profile-leak reap (the dominant fix).** A run whose Chrome leaked held the
  SingletonLock with a live pid, so the next run waited 120s and crashed with
  `ProfileBusyError` — one leak bricked every subsequent service in a batch
  (was ~30–40% of failures, pure infrastructure). Root cause: an un-capped
  `page.close()` hanging before the reap. Both `page.close()` (5s) and
  `context.close()` (10s) are now timeout-capped so the SIGKILL reap always
  runs; the reap kills any same-host lock holder after we're done with the
  profile (gated on `launchedContext`).
- **GSI-misroute recovery.** A classic redirect "Sign up with Google" button
  on a page that merely loads the GSI script no longer crashes — detect the
  in-flight Google redirect and drive the consent loop, else fall back to a
  redirect provider without re-clicking a dead button.
- **OAuth-offering login page = signup entry** (qdrant): a `/login` SPA with
  Continue-with-GitHub/Google is ridden via OAuth instead of dying on the
  Google-search fallback.
- **Login page ≠ dashboard** (fathom): bare "not a signup" no longer pivots a
  pre-auth login page into key extraction.
- **hCaptcha on the OAuth-first path**: escalates to the 2Captcha solver like
  the form-fill gate already did.
- **Bounded dead-ends**: abort the keys-URL walk after 3 consecutive 404s; cap
  post-verify navigates at 8 — both convert 600s URL-guessing hangs into
  prompt, honest failures.
- **Verify-link reload**: after following an emailed verification link that
  lands back on the "check your email" wall, reload so the SPA re-reads the
  now-verified session.

## 0.9.10 (2026-06-09)

Verifier-replay hardening — drove the verifier queue from 4 to 8 of 9 services
green. ~35 generalizable replay/synth fixes; the standouts:

- **OAuth recovery, end to end.** Detect a service's OWN auth-host redirect
  (`auth.porter.run`), not just social-IdP hosts. `settleAfterOAuth` in the
  replay path so Google GIS popup flows (imagekit/kinde) stop crashing on a
  closed popup tab. Prefer Google over GitHub in recovery (GitHub callbacks are
  rejected by more anti-bot services). GitHub `/authorize` consent is no longer
  misclassified as a 2FA challenge, and a DOM scope-fallback handles consent
  screens with no `scope=` param.
- **Returning-user replay.** Skip absent onboarding clicks/fills/selects; a
  glossed credential-creating click resolves by token-subset; `role_hint` is a
  soft preference; word-boundary click matching (so "Next" no longer matches
  "Next.js"); copy-button tie-break picks the first on a single-cred page.
- **Credential extraction.** Inline `label="value"` config-snippet parser
  (pusher's App Keys), `extract_labeled` counts toward multi-cred bundle
  completion, `app`↔`application` label synonym, low min-length floor for
  `*_id` fields, fuzzy fill-label match.
- **Ops.** `mcp housekeeper` auto-loads `~/.config/trusty-squire/harvester.env`
  on manual runs; CI secret-scan gate (`tools/secret-scan.sh`).

## 0.9.9 (2026-06-08)

Multi-cred loop completion + higher daily sweep budget.

- **Post-verify loop exits on a stable ≥2-cred bundle without `api_key`.**
  Pusher-class services issue no field literally named `api_key`
  (`application_id` + `app_key` + `secret`). The loop's stable-bundle exit
  required `api_key`/`username`, so for pusher it never fired — the loop spun
  every remaining round re-extracting the same bundle until the 15-call LLM
  budget tripped, surviving only via the existing-account fallback. A bundle of
  ≥2 named credentials that's been stable for the await window is now returned
  directly (mirrors the final success gate).
- **Daily signup cap default raised 30 → 88.** The 30 cap was a defensive
  guess from when sweeps were suspected of flagging the egress IP for abuse.
  That was disproved — the wall was SSH-tunnel concurrency, not IP reputation
  (gost runs 40/40 on the clean static IP). 88 covers a full sweep of the
  ~101-service curated queue across ~1.2 days. Still env-overridable via
  `UNIVERSAL_BOT_DAILY_SIGNUP_CAP`.
- **CI secret-scan gate.** `tools/secret-scan.sh` blocks credential-shaped
  values from entering the repo (dependency-free; wired into CI). Scrubbed
  several real captured values that had already landed in test fixtures.

## 0.9.8 (2026-06-08)

Post-OAuth onboarding wizards + provider fallback — the bot reaches API keys
on services it used to stall on.

- **Onboarding wizards with clickable cards now work.** Chakra/React wizards
  render selectable cards as bare clickable divs (cursor:pointer, no
  button/a/role), which the inventory missed — so the bot stalled with no
  target. It now captures them (tightly scoped so clean pages aren't
  polluted) and the existing card-radio grouping handles the rest.
  Live-validated: imagekit went from stalled to walking its full 3-step
  onboarding (role + objective + region + survey) and extracting an API key.
- **GitHub provider fallback when Google sign-in dead-ends.** Google won't
  render its FedCM dialog for an automated browser; when the page also offers
  GitHub (a redirect flow), the bot now retries via GitHub instead of failing.
- **Honest GSI/FedCM handling.** A Google GSI widget that doesn't complete no
  longer makes the bot falsely report "signed in"; it falls through to the
  redirect flow.
- **Onboarding stalls are now diagnosable** — the bot snapshots the page when
  the wizard breaker gives up.

## 0.9.7 (2026-06-08)

- **The CDP-hardened (patchright) browser launcher is now the default.**
  The old default (playwright-extra + stealth) self-inflicted a detectable
  `navigator.webdriver` via its manual defineProperty patch — strictly
  worse on the fingerprint. The hardened launcher runs evaluations in an
  isolated world and is all-green on the rebrowser bot-detector
  (mainWorldExecution / navigator.webdriver / viewport / runtimeEnableLeak
  all clean). Live A/B on the residential exit: meilisearch's Google
  consent-SPA block (approve button never hydrated for the leaky browser)
  became a FedCM path with the clean browser, and render still signed up +
  extracted a key — no crash on either (the historical crash was the
  retired rebrowser fork, not patchright). Opt out with
  `BOT_CDP_HARDENED=0`; if patchright isn't installed the launcher falls
  back to the stealth baseline gracefully.

## 0.9.6 (2026-06-08)

Multi-credential signups + OAuth/proxy resilience. Adds the label-scoped
multi-cred extraction primitive and a run of fixes that make the bot fail
fast and navigate consent/credential pages correctly instead of spinning.

- **Multi-credential synthesis.** New `extract_labeled` step kind — the
  canonical multi-cred primitive. When a planner reason names ≥2 labeled
  credentials, the synthesizer emits one label-scoped extract per
  credential and the replay engine resolves each value by its on-page
  LABEL (revealing a masked value), so two same-shaped keys on one page
  stay distinct. Single-cred captures keep the legacy path (byte-
  equivalent). Live-validated: algolia captures application_id +
  search_api_key + admin_api_key as a 3-credential skill.
- **Never extract an email address as a credential.** A signup that lands
  on an email-settings page no longer mistakes `name@host` for a key
  (the local-part used to slip past the credential-shape gate).
- **Fail fast on a degraded LLM proxy.** The form-fill loop capped its
  upstream-blip retries at 8 (mirroring post-verify) — a sustained
  proxy/credits outage previously spun ~177 planner calls to a 600s
  timeout; now it bails as `planning_failed (llm_proxy_unavailable)`.
- **OAuth consent, hardened.** The discover housekeeper approves a benign
  email/profile consent blind (the operator is provisioning on their own
  behalf; the DOM danger-phrase scraper still hard-aborts on
  Drive/Gmail/contacts). The Google approve-button matcher is broader
  (Allow / Allow access / Continue) with a DOM-scan fallback, and a
  slow-hydrating consent SPA gets a bounded wait before aborting.
- **Don't misclassify an OAuth signup-chooser as a verification wall.** A
  no-input page offering "Sign up with Google/GitHub" now takes the OAuth
  path instead of polling a phantom inbox.
- **Retry `page.goto` on transient SOCKS/connection drops** (up to 3×) so
  a residential-tunnel blip on a heavy page doesn't fail the whole signup.

## 0.9.5 (2026-06-07)

Closed-loop reliability: a run of post-OAuth navigation + signup-form +
skill-replay fixes that take services the universal bot could *sign up* but
not *promote to an active skill* all the way to active. Live-validated on the
residential housekeeper — axiom and statsig now go signup → auto-promote →
verify-replay → **active** end-to-end.

- **Onboarding wizards no longer false-stall.** The post-verify stuck
  detector treated two consecutive clicks with an unchanged element *count*
  as a stuck loop — but a multi-step wizard (role → company-size → plan)
  advances by clicking distinct radio cards that flip `aria-checked` without
  changing the count. A brand-new click selector is now treated as progress;
  only a repeated selector is a stall. (axiom went from `oauth_onboarding_
  failed` to a clean signup.)
- **Nav-link replay matches by stable href, not gloss text.** A synthesized
  skill could pass corpus checks yet fail live replay with `No element
  matches text_match="Settings"` — the sidebar link renders as an icon on
  replay and its URL's org slug differs between accounts. Click steps on
  links now carry an `href_hint`; replay matches by the href-path tail
  (ignoring a leading workspace/org slug) and, as a last resort, navigates
  to it rebased onto the current origin. This was the dominant
  active-promotion blocker.
- **Email verification-CODE gates (passwordless).** A "enter the code we
  emailed you" page with a single code input and no email/password field is
  now routed to the inbox-poll + code-entry path instead of the form-filler
  typing an empty literal and looping.
- **ARIA agreement checkboxes.** The unchecked-box detector now matches
  custom `<button role="checkbox">` / `<div role="checkbox">` agreements, not
  just native `<input type=checkbox>`, so wizard "Next" buttons gated on a
  required agreement get unblocked.
- **No premature post-verify `done`.** When the planner gives up with zero
  credentials captured on an authenticated dashboard, the bot now navigates
  to an unvisited canonical API-keys URL and re-plans (bounded) before
  honoring `done` — an empty services list is not "no API keys."

## 0.9.4 (2026-06-07)

Provision-path fixes for services where you already have an account, plus a
smarter OAuth provider choice. All of these run on the user-facing `provision`
flow, not just the housekeeper.

- **Already-authenticated services now produce a real key.** When your bot
  profile is already signed in to a service (very common — you sign up once,
  then ask for the key later), the bot used to bail `no_signup_link` ("the
  service likely has no self-serve signup") because the logged-in dashboard has
  no signup CTA. It now detects the authenticated state and routes straight to
  key extraction. Two follow-on guards make that produce a *real* key rather
  than a false success: the verification-wall detector only polls an inbox alias
  we actually own (not an operator/docs email shown on the page), and the
  extractor refuses to read a credential off a documentation page (which renders
  realistic SAMPLE keys). Live-validated: Anthropic signs in and mints a working
  `sk-ant-…` key end-to-end.
- **Google leads OAuth over a non-Google pin when its session is warm.** A
  service pinned to GitHub would take the GitHub path even when its signin page
  also offered Google — and hit GitHub's unclearable `/authorize` "Verify 2FA
  now" wall. Google now leads whenever its session is warm (GitHub stays as the
  fallback for pages whose Google is One-Tap-only). Measured: deepinfra failed
  on the GitHub wall, then succeeded immediately via Google.
- **npm README:** fixed the broken logo URL and the oversized headings; added
  dynamic badges (npm / CI / stars / license / Glama score).

## 0.9.3 (2026-06-07)

Graduates the 0.9.3 prerelease line (rc.1–rc.3) to stable and adds the
verify onboarding-skip fix. Everything here that touches `replay-skill.ts`
also runs on the router/provision replay path users hit, not just the
housekeeper.

- **Replay drives the OAuth handshake deterministically.** Skill replay
  used to bail to `needs_login` the moment an OAuth recipe hit an
  account-chooser / consent screen. It now walks the chooser + scope-gated
  consent deterministically (riding the operator's existing `mcp login`
  session — it does not log in), aborting to `needs_login` only on a real
  challenge or a sensitive scope. Live-validated on posthog/cohere/imagekit.
- **Replay no longer false-fails recipes against an already-registered
  account.** A signup-with-onboarding recipe replayed with an account that
  already exists skips the absent onboarding fill instead of hard-failing
  the step, and a credential step that then diverges from the fresh-signup
  capture is reported as `account_already_registered` (transient) rather
  than skill rot — so a working recipe can't be demoted just because the
  replaying account isn't brand new.
- **`use_credential` query-param auth.** The tool accepts `http.query` and
  passes it through, so query-string-auth APIs (FRED's `api_key`, gov/weather
  APIs with no header auth) work: `query: { api_key: "${SECRET}" }`. The
  secret is injected server-side after the host check and never appears in
  the URL.
- **Captures seed `allowed_hosts`.** The universal bot sends the signup host
  as `observed_hosts` when it writes a captured credential, so a new key
  lands with a usable allowlist instead of an empty one (which 403'd every
  `use_credential` call).
- **`nav_timeout` failure classifier.** A navigation / network / proxy
  timeout no longer counts as skill rot, so a transient tunnel blip can't
  retire a healthy skill.

## 0.9.2 (2026-06-06)

- **Quota runway nudge.** On a successful free-tier signup, `check_provision_status`
  now appends "N free signups left — you'll be prompted to upgrade ($19/mo) when
  they run out" while N is in the 1–3 band, so the paywall stops being an ambush.
  Reads the existing `/v1/install/status`; the band naturally skips paid accounts
  (which report 0). Best-effort — a status hiccup never alters or breaks a real
  signup result. Pairs with the API/web one-click pre-authenticated upgrade link.

## 0.9.1 (2026-06-05)

Operational hardening after the 0.9.0 live run burned a residential exit.

- **Housekeeper inter-run pacing.** The discover loop fired signups back-to-back
  within a batch and torched the residential IP's reputation (high-scrutiny
  services started rejecting the session at the OAuth callback). Added a base
  cooldown between live runs (`UNIVERSAL_BOT_RUN_COOLDOWN_SEC`, default 60s),
  adaptive backoff that grows when runs show IP-risk symptoms (OAuth-reject /
  dropped-conn / timeout / no-signup) and resets on a clean success, and a
  per-IP daily cap (`UNIVERSAL_BOT_DAILY_SIGNUP_CAP`, default 30) that stops the
  batch before it burns the exit. All env-tunable (0 disables).
- **AB6 — route unwinnable services to manual.** Known 0% prospects (clerk SPA,
  cloudflare dashboard, the SMS / credit-card / github-2fa human gates) now
  short-circuit to `manual_signup_required` before launching Chrome instead of
  burning ~6min + LLM calls. New B1 `manual` failure stage. Override with
  `UNIVERSAL_BOT_FORCE_UNWINNABLE=1`.
- **G14 — VNC password hardening.** The noVNC handoff passed the password as
  `-passwd <plaintext>` on x11vnc's argv (readable via `ps`); now a 0600
  `-passwdfile rm:<file>`.

## 0.9.0 (2026-06-05)

Post-OAuth navigation: deterministic planner, N1 planner wins (eval- AND
live-validated), an offline eval harness, and a flakiness taxonomy
(docs/ARCHITECTURE.md).

### Bot behavior (shipped)
- **Deterministic planner (temperature 0).** The post-verify navigation planner,
  the form-fill planner, and the tap-number vision read run at temperature 0
  instead of the provider default (~0.7). Same page → same decision run-to-run,
  removing the dominant source of post-OAuth navigation flakiness. Threaded
  through `LLMRequest`, all three LLM clients, and the `/v1/llm/chat` proxy.
- **create-over-extract (N1 wall).** On an API-keys/tokens page with a Create/
  Generate button — empty *or* listing existing masked keys — the planner now
  clicks Create to mint a fresh key instead of `extract`ing a masked/absent one;
  extract only when a complete unmasked value is shown. **Live-validated:**
  netlify + baseten now reach a key (baseten was the eval's sealed holdout).
- **Image media-type fix.** Planner image blocks label the screenshot by its
  actual bytes (PNG vs JPEG), not a hardcoded `image/jpeg` — fixes an Anthropic
  premium-fallback 400 on PNG screenshots.
- **`SignupResult.failure_stage`** — a structured terminal-stage taxonomy
  (oauth_handshake / hydration / planner_loop / extract / verify_email / captcha
  / …) on every run and the run-outcome sidecar.
- **New knobs:** `UNIVERSAL_BOT_PREMIUM_MODEL` (parse-failure fallback model),
  `UNIVERSAL_BOT_OR_PROVIDER` (pin one OpenRouter backend; eval determinism).

### Dev harness (not shipped in the tarball)
- Offline navigation-planner eval: A2 run-outcome capture sidecars → `build-corpus`
  (auto-derived **reject-driven** regress set, R1) → `label-target` (30 hand-
  labeled cases) → temp-0 gated `eval-gate` → `planner-eval.yml` CI gate → B2
  `failure-stats` aggregator.
- **Layered R3 redaction**, audited against real captures: provider keys / JWTs /
  emails, operator-handle denylist (`TRUSTY_SQUIRE_REDACT_IDENTITIES`), a neutral
  high-entropy marker (a `[REDACTED_TOKEN]`-littered page biased the planner
  toward extract), and an extracted-credential-value scrub (a success page shows
  the real key). Zero leakage verified.
