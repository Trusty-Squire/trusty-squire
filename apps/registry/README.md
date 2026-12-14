# registry

Skill registry service.

## Local dev

From the repository root:

```bash
pnpm --filter @trusty-squire/registry dev
pnpm --filter @trusty-squire/registry build
pnpm --filter @trusty-squire/registry test
```

The dev server listens on port `3001` by default; set `REGISTRY_API_PORT` to override it. Without `REGISTRY_DATABASE_URL`, it uses in-memory stores that reset on restart.

For the current contracts and operations, see:

- [Skill schema](../../packages/skill-schema/src/skill.ts)
- [Registry deployment](../../docs/DEPLOY-registry.md)

## Custom playbook registry writes

Lookup is public. To allow publishing and outcome reports, provision a distinct
secret for each registry and account. Use the prefix `tspb_` followed by
cryptographically random bytes (32) encoded as unpadded base64url.

- On the registry, set `PLAYBOOK_TOKEN_ACCOUNTS` to a JSON object mapping the
  lowercase hexadecimal SHA-256 digest of each complete token, including the
  prefix, to its account ID. The registry uses that ID for quotas and reports.
- On the broker, set `TRUSTY_SQUIRE_REGISTRY_URL` to the canonical HTTPS
  origin. Supply `TRUSTY_SQUIRE_PLAYBOOK_AUTH` through the broker service’s
  secret environment as a JSON object with `origin`, `accountId` and `token`
  string fields. Use the exact origin without a path and the local account ID
  corresponding to the provisioned token. Keep the secret out of agent
  configuration, tool arguments and playbook content.

Restart the services after changing their environment. Remove the digest and
restart the registry to revoke access. The broker refuses custom writes when
the origin or account differs. It sends no machine or session credential to
custom playbook endpoints. Publishing also requires local sharing consent.
Legacy diagnostics continue to use `ADAPTER_REGISTRY_URL` or their default.
