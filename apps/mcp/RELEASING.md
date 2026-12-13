# Releasing `@trusty-squire/mcp`

## Pre-publish manual smoke — interactive login

CI cannot complete a live OAuth login. `connect` is the only sign-in pathway, so
**run both of its display paths (plus link-only `--skip-browser`) once per release**:

- [ ] `npx @trusty-squire/mcp@<rc> connect` opens Chrome and completes Google or
      GitHub sign-in on a machine with a user-visible display, settling
      `connected` and reporting observed warm `account.providers` as
      informational metadata.
- [ ] `npx @trusty-squire/mcp@<rc> connect --skip-browser` prints the link-only
      sign-in URL, opens no bot browser, and settles `connected` after claim
      without failing with a Google cookie error (sites needing browser auth
      prompt lazily via live-share).
- [ ] On a headless Linux host (or over SSH with no user-visible display),
      `connect` prints a reachable single-tab `ShareGateway` live-share URL;
      keyboard, pointer, FedCM/passkey fallback, 2FA app-switch reconnect, and
      Finish handoff to `/install/channels` complete from another device. Record
      `pgrep -a 'Xvfb|cloudflared'` before each teardown case (and verify zero
      `x11vnc`/`websockify` processes and zero TCP listeners on `Xvfb`);
      completion, timeout, error, Ctrl-C, SIGTERM, and SIGHUP must each return
      to that baseline with no leaked quick-tunnel process.
- [ ] With both `TS_LOGIN_PUBLIC_HOSTNAME` and `TS_LOGIN_LOCAL_PORT` set,
      headless login reuses the operator-managed named tunnel while teardown
      stops the ShareGateway listener without stopping that external tunnel.
- [ ] With that same named tunnel configured but its local port already held
      by another listener, login prints one notice naming the busy port and
      completes over a one-off quick tunnel instead.
- [ ] A normal automated browser session launches Chrome headed on the
      machine's own screen when one answers — starting no Xvfb there — and
      starts no `x11vnc`, `websockify`, or login tunnel on any host. Only a
      host with no live screen gets the broker's private `-nolisten tcp` Xvfb.
- [ ] Starting a concurrent `connect` exits non-zero without
      waiting and prints `another Trusty Squire session is already using
      the browser — close it first`.

## Publish

[`CLAUDE.md`](../../CLAUDE.md#npm-distribution-the-install-path) owns the
release SOP. The normal RC cut is one command plus one merge:

```bash
pnpm release:mcp next-rc
```

The command derives the next RC from `origin/main`, bumps it, commits, pushes,
and opens the release PR. Merge after the required checks pass; `release.yml`
publishes npm `next` automatically. Pass an explicit version only for stable or
nonstandard cuts. Follow the emergency fallback only when CI cannot publish.
Verify the actual registry tarball with `scripts/verify-install.sh` as required
by `AGENTS.md`.
