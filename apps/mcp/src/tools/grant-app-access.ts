import { z } from "zod";
import { assertApi, type Tool } from "./index.js";
import { ALWAYS_LOAD_META } from "./always-load.js";

// Egress Grants — mint a standing, revocable token so a DEPLOYED app (a server
// the agent provisioned, a loop runtime) can call a provider through Squire's
// injecting proxy. The raw vault key never leaves Squire; the app holds only a
// downgraded, rate-limitable, revocable token. This is use_credential generalized
// from agent calls to workload calls.
const inputSchema = z
  .object({
    reference: z.string().min(1).optional(),
    service: z.string().min(1).optional(),
    label: z.string().min(1).max(80).optional()
      .describe("Name the app or workload that uses this grant."),
    rate_limit_per_hour: z.number().int().min(1).max(100000).optional(),
    spend_cap_usd: z.number().min(0).optional().describe("USD amount stored for reference only."),
    expires_in_seconds: z.number().int().min(60).max(365 * 24 * 60 * 60).optional()
      .describe("Lifetime in seconds. Omit for standing access."),
  })
  .refine((b) => b.reference !== undefined || b.service !== undefined, {
    message: "one of reference or service is required",
  });

const DESCRIPTION = `Mint an egress grant: a revocable token + base URL so an app you DEPLOYED can
call a provider using a vaulted credential, WITHOUT ever holding the raw key.
Squire injects the real secret server-side at the boundary and enforces the
credential's allowed_hosts. Point the app's SDK base URL at the returned
\`base_url\` and authenticate with the returned \`token\` — the SDK's requests are
forwarded to the provider with the real key swapped in.

Pass \`service\` or \`reference\` to select the vaulted credential. For a standing app, use
list_app_access with \`active_only: true\` and check the deployment's secret storage for
its existing grant first. When minting for a new deployment, give it a descriptive
\`label\`, persist the base URL and token in backend secret storage, and reuse them
across runs. Use edit_app_access to change settings on the same grant.

For a temporary script, set \`expires_in_seconds\` (60 through 31536000). Access ends
at expiry without a manual revoke. Omit expiry for standing access. Set
\`rate_limit_per_hour\` to limit requests. \`spend_cap_usd\` is metadata for reference only.

SECURITY: the token is returned once through this MCP result, so it is visible to
the host/model even though the raw provider key is not. Move it directly into
BACKEND-ONLY deployment secret storage; never put it in client/browser code,
logs, or source control. It is strictly safer than the raw key (scoped to one
credential's hosts, rate-limitable, instantly revocable, audited), but it is
still a bearer secret. Use use_credential instead when zero grant-token exposure
to the model is required. Revoke any time; revocation is instant and needs no key
rotation.`;

export const grantAppAccessTool: Tool<z.infer<typeof inputSchema>> = {
  name: "grant_app_access",
  description: DESCRIPTION,
  inputSchema,
  meta: ALWAYS_LOAD_META,
  async handler(args, api) {
    assertApi(api);
    const res = await api.grantAppAccess({
      ...(args.reference !== undefined ? { reference: args.reference } : {}),
      ...(args.service !== undefined ? { service: args.service } : {}),
      ...(args.label !== undefined ? { label: args.label } : {}),
      ...(args.rate_limit_per_hour !== undefined
        ? { rate_limit_per_hour: args.rate_limit_per_hour }
        : {}),
      ...(args.spend_cap_usd !== undefined ? { spend_cap_usd: args.spend_cap_usd } : {}),
      ...(args.expires_in_seconds !== undefined
        ? { expires_in_seconds: args.expires_in_seconds }
        : {}),
    });
    return res;
  },
};
