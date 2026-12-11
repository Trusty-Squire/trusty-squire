<p align="center">
  <a href="https://trustysquire.ai" target="_blank" rel="noopener noreferrer">
    <img width="84" height="84" src="https://raw.githubusercontent.com/Trusty-Squire/trusty-squire/main/apps/web/public/logo-400.png" alt="Trusty Squire" />
  </a>
</p>

<h1 align="center">Trusty Squire</h1>

<p align="center"><strong>The zero-touch browser runtime for agents.</strong></p>

## What you can do

Your coding agent runs stock Chrome in the background and handles routine sign-ins. It hands control back when a site needs you to step in.

- **Get an API key.** Ask your agent to sign up for a service. It saves the new key automatically in the Squire Vault or another supported vault.
- **Call APIs with stored keys.** Trusty Squire injects the vaulted key into the API request and keeps it out of the agent's context.
- **Buy things.** Approve the purchase with Vouchflow biometrics so Squire can fill the checkout fields. Revealing, editing, or deleting saved credentials also requires biometric approval.

## Install

```bash
npx -y @trusty-squire/mcp@latest connect
```

Sign in to connect your coding agent, then restart it to run browser tasks in the background. Add `--target=codex` to select Codex explicitly.

Works with Claude Code, Codex, Cursor, OpenCode, Goose, Cline, Continue, and Hermes.

See [docs/reference.md](https://github.com/Trusty-Squire/trusty-squire/blob/main/docs/reference.md) for setup, CLI options, and tools. Build continuous auth into your own app with [`@trusty-squire/sdk`](https://www.npmjs.com/package/@trusty-squire/sdk).
