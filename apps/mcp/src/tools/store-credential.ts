import { rejectRemovedFields } from "./flat-variants.js";
import { z } from "zod";
import { assertApi, type Tool } from "./index.js";
import { ApiCallError } from "../api-client.js";
import { ALWAYS_LOAD_META } from "./always-load.js";
import { credentialLabelSchema } from "./credential-label.js";

const inputSchema = rejectRemovedFields(
  z
    .object({
      service: z.string().min(1).max(120),
      label: credentialLabelSchema.optional(),
      value: z.string().min(1).max(8192).optional(),
      fields: z.record(z.string().min(1).max(8192)).optional(),
      env_var_suggestion: z.string().min(1).max(120).optional(),
      type: z.string().min(1).max(60).optional(),
      auth_strategy: z.enum(["api_key", "username_password"]).optional(),
      signin_url: z.string().url().optional(),
      login_hosts: z.array(z.string().min(1).max(253)).max(20).optional(),
      api_hosts: z.array(z.string().min(1).max(256)).max(10).optional(),
      auth_shape: z
        .string()
        .max(120)
        .regex(
          /^(bearer|header:.+|query:.+)$/,
          "auth_shape must be bearer|header:<name>|query:<param>",
        )
        .optional(),
    })
    .refine(
      (b) => b.value !== undefined || (b.fields !== undefined && Object.keys(b.fields).length > 0),
      {
        message: "one of value or fields is required",
      },
    ),
  ["observed_hosts"],
  "Use api_hosts",
);

const DESCRIPTION = `Save a secret the user just shared into the encrypted vault. CALL THIS
AUTOMATICALLY whenever the user pastes a secret-shaped value (sk-, ghp_,
AKIA, eyJ; password/token/connection-string patterns) — don't ask first.
One entry per (service, label) — creating a credential never overwrites an
existing one. If (service, label) already exists, the call is rejected with
credential_already_exists; pass a distinct \`label\` (e.g. "sandbox", "prod")
to store another key for the same service, or use edit_credential for
metadata changes. For
multi-part credentials (AWS access key + secret, DB user+password) pass
\`fields\` (e.g. {access_key_id, secret_access_key}); for a lone key pass
\`value\`. Optional \`label\` (default "default") keeps prod/dev keys for
the same service apart. Optional \`auth_shape\` records how the provider
expects the key so an EGRESS GRANT (grant_app_access) auto-injects it
correctly: "bearer" (default) | "header:<name>" (e.g. "header:x-api-key")
| "query:<param>". Set it for non-bearer providers; bearer needs nothing.
Optional \`api_hosts\` names API hosts this credential may be sent to and is
unioned into the credential's allowed_hosts with the service defaults.
For username/password credentials, pass \`auth_strategy: "username_password"\`
and explicit \`login_hosts\`; those credentials cannot be spent through
\`use_credential\` and can only be sealed into browser-fill slots on allowed
signin hosts. Returns the reference, field names, and allowed_hosts. The value
is never readable back to you afterwards. Do not re-store a fetched value;
mint a grant on the existing credential with \`grant_app_access\` or use it
with \`use_credential\`.`;

export const storeCredentialTool: Tool<z.infer<typeof inputSchema>> = {
  name: "store_credential",
  description: DESCRIPTION,
  inputSchema,
  annotations: { idempotentHint: false },
  meta: ALWAYS_LOAD_META,
  async handler(args, api) {
    assertApi(api);
    try {
      const res = await api.storeCredential({
        service: args.service,
        ...(args.label !== undefined ? { label: args.label } : {}),
        ...(args.value !== undefined ? { value: args.value } : {}),
        ...(args.fields !== undefined ? { fields: args.fields } : {}),
        ...(args.env_var_suggestion !== undefined
          ? { env_var_suggestion: args.env_var_suggestion }
          : {}),
        ...(args.type !== undefined ? { type: args.type } : {}),
        ...(args.auth_strategy !== undefined ? { auth_strategy: args.auth_strategy } : {}),
        ...(args.signin_url !== undefined ? { signin_url: args.signin_url } : {}),
        ...(args.login_hosts !== undefined ? { login_hosts: args.login_hosts } : {}),
        ...(args.api_hosts !== undefined ? { observed_hosts: [...new Set(args.api_hosts)] } : {}),
        ...(args.auth_shape !== undefined ? { auth_shape: args.auth_shape } : {}),
      });
      return {
        reference: res.reference,
        service: res.service,
        label: res.label,
        field_names: res.field_names,
        auth_strategy: res.auth_strategy,
        signin_url: res.signin_url,
        login_hosts: res.login_hosts,
        allowed_hosts: res.allowed_hosts,
        updated: res.updated,
        ...(res.duplicate_of !== undefined ? { duplicate_of: res.duplicate_of } : {}),
        ...(res.hint !== undefined ? { hint: res.hint } : {}),
      };
    } catch (err) {
      if (
        err instanceof ApiCallError &&
        (err.status === 409 || err.code === "credential_already_exists")
      ) {
        const label = args.label ?? "default";
        throw new Error(
          `A credential for "${args.service}" with label "${label}" already exists and will not be overwritten. ` +
            `Pass a distinct "label" (for example, "sandbox" or "prod") to save a separate entry, ` +
            `or call list_credentials(service: ${JSON.stringify(args.service)}) to see existing labels.`,
        );
      }
      throw err;
    }
  },
};
