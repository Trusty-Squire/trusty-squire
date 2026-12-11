<p align="center">
  <a href="https://trustysquire.ai" target="_blank" rel="noopener noreferrer">
    <img width="84" height="84" src="https://raw.githubusercontent.com/Trusty-Squire/trusty-squire/main/apps/web/public/logo-400.png" alt="Trusty Squire" />
  </a>
</p>

<h1 align="center">@trusty-squire/sdk</h1>

<p align="center"><strong>Vaulted keys and Vouchflow biometric approvals for apps built on continuous auth.</strong></p>

Your app can use vaulted keys automatically. Vouchflow asks for biometric approval to reveal a key or spend money.

Connect a coding agent with [`@trusty-squire/mcp`](https://github.com/Trusty-Squire/trusty-squire/tree/main/apps/mcp).

```sh
npm i @trusty-squire/sdk
```

```ts
import { Squire, openApproval } from "@trusty-squire/sdk";

const squire = new Squire({ token: userSquireToken, agentName: "My App" });

// Squire injects the vaulted key into the API request.
await squire.credentials.use({
  service: "stripe",
  http: { method: "GET", url: "https://api.stripe.com/v1/balance",
          headers: { authorization: "Bearer ${SECRET}" } },
});

// Vouchflow asks the user to approve the reveal with their passkey.
const { approval } = await squire.credentials.requestReveal({ service: "openai" });
approveButton.onclick = () => openApproval(approval); // browser side
const { value } = await squire.credentials.claimReveal(approval.id, { timeoutMs: 60_000 });
```

See the types and JSDoc in [`src/`](https://github.com/Trusty-Squire/trusty-squire/tree/main/packages/sdk/src) for the full API.
