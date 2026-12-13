import { z } from "zod";
import { assertApi, type Tool } from "./index.js";
import { ALWAYS_LOAD_META } from "./always-load.js";

// Revoke an egress grant — the kill-switch counterpart to grant_app_access.
// Revocation is instant and needs no key rotation: the next call through the
// grant's proxy is rejected (403 grant_revoked). The underlying vaulted
// credential is untouched and every OTHER grant on it keeps working.
const revokeInput = z.object({
  grant_id: z.string().min(1),
});

const REVOKE_DESCRIPTION = `Revoke an egress grant on the spot — "something leaked, kill that token now."
Pass the \`grant_id\` returned by grant_app_access (or list_app_access). Revocation
is INSTANT and global: the next request through that grant's proxy is rejected
(403), no key rotation required. The vaulted credential itself is untouched and
any other grants on it keep working. Revoke suspected leaked tokens or retire a
standing app's grant. Temporary grants with an expiry end automatically.`;

export const revokeAppAccessTool: Tool<z.infer<typeof revokeInput>> = {
  name: "revoke_app_access",
  description: REVOKE_DESCRIPTION,
  inputSchema: revokeInput,
  annotations: { destructiveHint: true, idempotentHint: true },
  meta: ALWAYS_LOAD_META,
  async handler(args, api) {
    assertApi(api);
    return api.revokeEgressGrant(args.grant_id);
  },
};

const listInput = z.object({
  active_only: z.boolean().optional().describe("When true, return only usable grants."),
});

const LIST_DESCRIPTION = `List this account's egress grants with their ID, label, vaulted credential,
limits, timestamps, and status (active, revoked, or expired). Set
\`active_only: true\` to find grants available for reuse. Reuse the token saved in
the deployment's secret storage. The backend token is only shown at mint time.
Use the grant ID to edit or revoke access.`;

export const listAppAccessTool: Tool<z.infer<typeof listInput>> = {
  name: "list_app_access",
  description: LIST_DESCRIPTION,
  inputSchema: listInput,
  annotations: { readOnlyHint: true },
  meta: ALWAYS_LOAD_META,
  async handler(args, api) {
    assertApi(api);
    return args.active_only === undefined
      ? api.listEgressGrants()
      : api.listEgressGrants({ activeOnly: args.active_only });
  },
};

const editInput = z.object({
  grant_id: z.string().min(1),
  label: z.string().min(1).max(80).nullish(),
  rate_limit_per_hour: z.number().int().min(1).max(100000).nullish(),
  spend_cap_usd: z.number().min(0).nullish().describe("USD amount stored for reference only."),
  expires_in_seconds: z.number().int().min(60).max(365 * 24 * 60 * 60).nullish(),
}).refine(
  ({ grant_id: _grantId, ...changes }) => Object.values(changes).some((value) => value !== undefined),
  { message: "at least one editable field is required" },
);

export const editAppAccessTool: Tool<z.infer<typeof editInput>> = {
  name: "edit_app_access",
  description: `Edit an active egress grant while keeping its base URL and token. Use
list_app_access to find the grant ID. Omit fields to keep their current values.
Pass null to clear a label, remove a rate limit, clear spend_cap_usd, or make
access standing. spend_cap_usd is metadata for reference only. A new
expires_in_seconds value starts from the time of the edit.
Revoked and expired grants cannot be edited.`,
  inputSchema: editInput,
  meta: ALWAYS_LOAD_META,
  async handler(args, api) {
    assertApi(api);
    const { grant_id, label, rate_limit_per_hour, spend_cap_usd, expires_in_seconds } = args;
    return api.updateEgressGrant(grant_id, {
      ...(label !== undefined ? { label } : {}),
      ...(rate_limit_per_hour !== undefined ? { rate_limit_per_hour } : {}),
      ...(spend_cap_usd !== undefined ? { spend_cap_usd } : {}),
      ...(expires_in_seconds !== undefined ? { expires_in_seconds } : {}),
    });
  },
};
