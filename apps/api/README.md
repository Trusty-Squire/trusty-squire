# api

The main backend gateway. Ties OAuth sessions, the vault, inbox, billing, and the MCP install/runtime APIs together.

## Local dev

```bash
# Generate a session JWT secret + dedicated Telegram takeover capability secret:
export SESSION_JWT_SECRET="$(node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))")"
export TAKEOVER_CAPABILITY_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")"

# Then:
pnpm --filter @trusty-squire/api dev
# Listens on :3000 by default. Override with API_PORT.
```

The dev server uses **in-memory implementations** of every store. Production wires the Prisma + Redis-backed equivalents at boot (out-of-package, since the api package keeps its dependency surface minimal).

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/v1/auth/oauth/:provider/start` | none | Start Google/GitHub OAuth login |
| `GET` | `/v1/auth/oauth/:provider/callback` | none | Complete OAuth login and mint a web session |
| `POST` | `/v1/auth/logout` | web | Revoke the active web session |
| `GET` | `/v1/auth/whoami` | none/web | Report the current web session and linked OAuth identities |
| `POST` | `/v1/mcp/sessions` | web | Issue an MCP agent session token |
| `POST` | `/v1/vault/use` | agent | Retrieve a vault credential for allowed egress |
| `POST` | `/v1/vault/browser-fill` | agent | Seal login/password fields for allowed browser sign-in hosts |
| `GET` | `/v1/vault/credentials` | web/agent | List vault credentials |
| `POST` | `/v1/vault/mutation-approvals` | web/agent | Create a vouch-gated credential metadata edit or delete approval |
| `GET` | `/v1/vault/mutation-approvals/:id` | web/agent | Read the account-owned mutation approval status |
| `GET` | `/v1/vault/mutation-approvals/:id/ceremony` | none (approval link) | Show the mutation intent and the exact payload to sign |
| `POST` | `/v1/vault/mutation-approvals/:id/approve` | Vouchflow assertion over the account-bound payload, signed by a device registered to that account (no web session) | Verify the passkey-signed mandate and its signer, then atomically commit the mutation, audit, and terminal approval state |
| `POST` | `/v1/vault/fetch-approvals` | web/agent | Create an approval to reveal one credential field, returning NO value |
| `GET` | `/v1/vault/fetch-approvals/:id` | web/agent | Resume an account-owned fetch approval; delivers the raw value ONCE on the approved → consumed transition |
| `GET` | `/v1/vault/fetch-approvals/:id/ceremony` | none (approval link) | Show the reveal intent and the exact payload to sign |
| `POST` | `/v1/vault/fetch-approvals/:id/approve` | Vouchflow assertion over the account-bound payload, signed by a device registered to that account (no web session) | Verify the passkey-signed mandate and its signer, then mark the approval approved |
| `POST` | `/v1/vault/fetch-approvals/:id/deny` | none (approval link) | Close the approval without releasing a value; the ledger row names nobody |
| `POST` | `/v1/vouchflow/devices` | web | Claim this browser's enrolled Vouchflow signing device for the signed-in account — the binding both `approve` rows above check |
| `GET` | `/v1/vault/audit` | web/agent | List the account's secret-free Activity trail with keyset pagination and optional `type`/`reference` filters |
| `POST` | `/v1/vault/e2e` | web | Store an opaque, client-encrypted card blob |
| `GET` | `/v1/vault/e2e` | web/agent | List client-encrypted card metadata without blobs |
| `GET` | `/v1/vault/e2e/:id` | web/agent | Retrieve account-owned card display metadata plus its opaque encrypted blob |
| `PATCH` | `/v1/vault/e2e/:id/label` | web | Rename an account-owned encrypted card |
| `DELETE` | `/v1/vault/e2e/:id` | web | Delete an account-owned encrypted card blob |
| `POST` | `/v1/vault/payments/audit` | agent | Record a payment attempt without PAN or CVV |
| `GET` | `/v1/vault/payments/audit` | web/agent | List payment attempts, newest first, with keyset pagination |
| `GET` | `/v1/pay/config` | agent | Return the configured Vouchflow mandate audience |
| `POST` | `/v1/pay/approvals` | agent | Create an account-scoped approval: card-less expires in 18 minutes; has-card in 10 minutes |
| `POST` | `/v1/pay/approvals/:id/notify-3ds` | agent | Send linked Telegram guidance and return `{ sent }`; optional body `mode` is `detected_challenge` (default) or `possible_out_of_band` |
| `GET` | `/v1/pay/approvals/:id` | web/agent | Read an account-owned approval; agents may read, peek at, or wait up to 15 seconds for its relay candidate with an optional `wait_ms` bound |
| `GET` | `/v1/pay/approvals/:id/ceremony` | none (approval link) | Return the canonical purchase display plus opaque PRF/HPKE inputs for a pending approval |
| `POST` | `/v1/pay/approvals/:id/bind-card` | web | Bind an account-owned card to a card-less pending approval |
| `POST` | `/v1/pay/approvals/:id/approve` | Vouchflow assertion (no web session) | Stage a fingerprinted opaque final candidate; reject retired review-protocol clients |
| `POST` | `/v1/pay/approvals/:id/deny` | web | Atomically deny an unexpired pending approval and clear every staged candidate |
| `POST` | `/v1/pay/approvals/:id/confirm` | agent | Confirm the exact operator-verified candidate for the authenticated account |
| `GET` | `/health` | none | Liveness |

Client-encrypted card creation accepts optional plaintext `brand` and `last4`
display metadata alongside the opaque blob. `brand` must be 1–32 characters,
start with a letter, and otherwise contain only letters, spaces, and hyphens;
`last4` must be exactly four digits. The full PAN remains only inside the
encrypted blob. List responses and GDPR vault exports include `brand` and
`last4` (`null` for legacy rows). `PATCH /v1/vault/e2e/:id/label` accepts
`{ label }` and changes only the label; the blob and card metadata remain
unchanged. The detail response has exactly `id`, `label`, `blob`, `brand`,
`last4`, and `createdAt`; PAN and CVV never appear as separate response fields.

`GET /v1/vault/audit` includes credential access and lifecycle activity plus
card, payment, and egress-grant lifecycle events. Its `type` filter is derived
from the canonical
[`VAULT_AUDIT_TYPES`](../../packages/vault/src/types.ts) values rather than a
second hand-maintained enum. Every event payload is display metadata only.

`POST /v1/vault/payments/audit` requires `merchant`, `amountCents`, `currency`,
four-digit `last4`, and `status`; `mandateId`, opaque `cardRef`, and `approvalId`
are optional. Caller-placed split-checkout clicks use
`status: "payment_place_order_attempted"` and bind those references to the
fill-time approval. The resulting vault event keeps the existing
`vault.payment_executed` type but describes an attempt, not a verified charge.
The request and stored payload have no PAN or CVV field; the detailed boundary is
owned by [`SECURITY.md`](../../SECURITY.md#client-encrypted-card-data).

Payment approval creation requires non-empty `item` and `reason` strings and
stores their trimmed values. The API records `agent` from a valid, non-empty
`X-Squire-Agent-Identity` header; the MCP server sets that header from the
requesting host's `initialize` `clientInfo.name`. An absent or invalid header
falls back to the authenticated install identity and then `unknown-agent`; an
`agent` field in the JSON body cannot override it. The create response returns
`agent`, and polling returns all three values for the approval page and signed
mandate. `card_ref` is optional, but `operator_pubkey` remains required at
creation. Card-less approvals expire after 18 minutes to allow the JIT add-card
ceremony; approvals created with a card keep the 10-minute window. A card-less
approval follows the server-enforced seal → bind → approve order. Binding is
pending-only, write-once, rejects an expired approval, and accepts only an
`E2ECredential` owned by the same account; an unknown or foreign card returns
`404`. Approving before a card is bound returns
`409 { "error": "card_required" }`. The ceremony response is a
disclosure of the exact server-recorded merchant, checkout origin,
amount, currency, nonce, item, reason, requesting agent, and expiry. It also
contains the approval id and status, bound card reference, operator public key,
opaque account binding, approval-payload digest, and encrypted card blob with its
non-secret label and last four digits.
The approval page renders those canonical values before one
payment-context passkey action signs them, derives the card key, and seals the card
to the operator. Before card binding, the ceremony remains readable with a null
card reference, card blob, and approval-payload digest so the page can show the
add-card form; it does not authorize approval or card release.

Creation awaits approval persistence and the `vault.payment_approval_created`
audit write before returning success or sending a notification. These events are
visible in the unfiltered vault ledger and its exact-type filter. A persistence
or audit-write error fails creation without returning an approval URL.
For an account with Telegram linked, creation also awaits notification delivery;
missing bot configuration, a rejected send, or a transport failure (including the
three-second timeout) records `vault.payment_approval_delivery_failed` and returns
`502 { "error": "payment_approval_delivery_failed" }`. The persisted approval
remains available to its owner; this failure authorizes neither release nor
payment. Accounts without a linked chat still receive the normal create response.

The same opaque account binding appears in authenticated agent approval reads and
is carried verbatim by the owner page and MCP when they construct the signed
payload. `POST /approve` accepts a final, server-bound JWS and operator-sealed ciphertext
only while the approval is pending. `POST /deny` requires the owning web session
to atomically move an unexpired pending approval to `denied` and
clear every staged JWS and ciphertext. Confirmation rechecks that terminal state,
so it cannot release a card after denial has committed. `/approve` stores the
candidate, its SHA-256
fingerprint, phase, and an at-most-15-second expiry in the account-owned Postgres
row so an authenticated agent polling through a different API worker can receive
it. New review-bound submissions are rejected with
`409 { "error": "stale_payment_client" }`; the current web client signs the final
purchase payload directly. Agent reads can consume a candidate immediately, wait
up to the relay window, or use `peek_submission=1` (alone or with
`wait_for_submission=1`) to inspect it without advancing the delivery phase.
`wait_ms` optionally shortens one `wait_for_submission=1` request to 0-15000
milliseconds; each wait re-reads the approval status and returns promptly on
approval, denial, or expiry.
`POST /confirm` must use the same account and exact delivered fingerprint. Its
body requires `jws` and `sealed_card`; for compatibility with shipped operators,
an optional string or `null` `card_ref` is accepted but ignored. The card
reference stored on the server remains authoritative, and every other unknown
body key is rejected. A successful final confirmation atomically marks the
approval approved and clears all staged JWS and ciphertext; an idempotent repeat
for that fingerprint is accepted during the relay TTL. Review-format candidates
already staged by a legacy deployment remain compatibility-only: their
successful confirmation clears the staged bytes but leaves the approval pending,
so a review seal is never final approval.
Wrong-account, changed, undelivered, or expired candidates fail closed.

Credential mutation approvals reuse the same JWKS-backed Vouchflow mandate
verifier as payment approvals, but use the distinct
`vault_credential_mutation` context. Their canonical signed payload binds the
owner account through an opaque account binding, operation (`credential.edit` or
`credential.delete`), exact vault reference, requesting agent, nonce, and complete
editable before/after metadata. Web and agent sessions may create and poll their
own account's approvals; the ceremony and approve endpoints take no web session,
so the assertion is the authority — it must be signed over that approval's
payload by a signing device the owning account registered through
`POST /v1/vouchflow/devices`, or it is refused `missing_device_token` /
`mandate_signer_not_authorized` before anything moves. After
signature verification, one database transaction locks the pending approval,
rechecks expiry against the database clock, compares live metadata with the
signed `before` snapshot, applies the mutation, writes its audit event, and marks
the approval terminal. Any failure rolls the transaction back. Approval rows,
Telegram prompts, and responses contain only labels and host allowlists—never
ciphertext or secret field values.

## Auth model

Two paths:

- **Web session**: HTTP-only `ts_session` cookie, HS256 JWT signed with `SESSION_JWT_SECRET`. The JWT's `jti` is looked up in the `Session` table on every authenticated request — supports revocation without invalidating cookie format. Idle expiry (15 min from last activity, refreshed each authenticated request) plus an 8h absolute cap.
- **Agent (MCP)**: `Authorization: Bearer mcp_session_<base64url>`. The raw token is shown once at issuance; only `SHA-256(token)` is persisted. 24h absolute, no refresh.

Human login is Google/GitHub OAuth only. The retired Vouchflow signed-bundle login path and mandate-validator package are no longer part of the API.

## Worker

`src/workers/run-processor.ts` exports `processRunJob(data, deps)` — drives one `executeOneStep` call and re-enqueues if the run isn't terminal and isn't waiting for an external event (`PENDING_APPROVAL`). The BullMQ wiring + Redis connection lives in the production boot module; tests inject a fake `enqueueFollowUp` to avoid Redis.

## What's NOT here

- Stripe Issuing — separate chunk.
- Vouchflow signed-bundle login or WebAuthn registration ceremony.
- Real WebSockets / SSE — PWA polls `GET /v1/runs/:id`.

## Production wiring (TODO at boot module)

The Prisma-backed implementations of `SessionStore`, `AgentSessionStore`, `ApprovalTokenStore`, and `AccountStore` live outside this package (in a deploy-only module). The `buildInMemoryDeps()` helper here serves dev + tests; replace it at production boot with a `buildPrismaDeps()` equivalent.
