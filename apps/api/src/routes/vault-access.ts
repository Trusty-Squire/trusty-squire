// use_credential — the agent-facing server-side proxy.
//
//   POST /v1/vault/use   (agent)   { reference? | service?, http }
//
// The vault is a write-only sink: the secret is injected into the
// outbound request server-side and only the upstream response is
// returned — the plaintext never reaches the agent. The target host is
// HARD-ENFORCED against the credential's allowed_hosts (off-allowlist =
// 403), so the secret can only ever reach destinations the user
// pre-authorised. There is deliberately no raw-value extraction path and
// no per-call approval — the write-only-sink model is what makes that
// safe.

import { z } from "zod";
import { constants, publicEncrypt } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { AllowlistViolationError, CredentialNotFoundError, isTotpFieldName } from "@trusty-squire/vault";
import type { ApiDeps } from "../services/deps.js";
import { HttpProxyExecutor, ProxyError } from "../services/http-proxy.js";
import { resolveCredentialForAccount } from "../services/credential-resolution.js";

const proxyRouteRuleSchema = z.object({
  host: z.string().min(1).max(255),
  paths: z.array(z.string().min(1).max(512)).optional(),
  path_prefixes: z.array(z.string().min(1).max(512)).optional(),
  methods: z.array(z.string().min(1).max(16)).optional(),
});

const proxyPolicySchema = z
  .object({
    routes: z.array(proxyRouteRuleSchema).optional(),
    route_layers: z.array(z.array(proxyRouteRuleSchema)).optional(),
    allowed_host_layers: z.array(z.array(z.string().min(1).max(255))).optional(),
    allowed_methods: z.array(z.string().min(1).max(16)).optional(),
    max_redirects: z.number().int().min(0).max(10).optional(),
    cross_origin_redirect_policy: z.enum(["refuse", "strip_auth"]).optional(),
    max_response_bytes: z.number().int().positive().optional(),
    timeout_ms: z.number().int().positive().optional(),
    strict_address_blocking: z.boolean().optional(),
  })
  .optional();

const useBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(60).optional(),
    redact_echoes: z.boolean().optional(),
    policy: proxyPolicySchema,
    http: z.object({
      method: z.string().min(1).max(16),
      url: z.string().min(1).max(2048),
      headers: z.record(z.string()).optional(),
      body: z
        .string()
        .max(64 * 1024)
        .optional(),
      // Query-string auth (FRED etc.): { api_key: "${SECRET}" } — injected
      // server-side after the host check; secret never appears in `url`.
      query: z.record(z.string()).optional(),
    }),
  })
  .refine((b) => b.reference !== undefined || b.service !== undefined || b.name !== undefined, {
    message: "one of reference, service, or name is required",
  });

const browserFillBody = z
  .object({
    reference: z.string().min(1).max(400).optional(),
    service: z.string().min(1).max(120).optional(),
    name: z.string().min(1).max(60).optional(),
    current_host: z.string().min(1).max(2048),
    fields: z.array(z.string().min(1).max(120)).min(1).max(20),
    encrypted_response_public_key: z.string().min(1).max(4096),
  })
  .refine((b) => b.reference !== undefined || b.service !== undefined || b.name !== undefined, {
    message: "one of reference, service, or name is required",
  });

function unwrapQuotedHeaderNames(headers: Record<string, string>): Record<string, string> {
  // Agents can include literal JSON quotes around a header name. Prefer an
  // explicitly unquoted name when both spellings are present.
  const explicitNames = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(headers)) {
    const unquoted = name.replace(/^"([!#$%&'*+.^_\x60|~0-9A-Za-z-]+)"$/, "$1");
    if (unquoted !== name && explicitNames.has(unquoted.toLowerCase())) continue;
    entries.push([unquoted, value]);
  }
  return Object.fromEntries(entries);
}

export function normaliseHost(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  if (host.length === 0) return null;
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.replace(/[/?#].*$/, "");
  host = host.replace(/:\d+$/, "");
  if (host.length === 0 || /\s/.test(host)) return null;
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  return host;
}

export function metadataStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

// A login credential is identified by its `auth_strategy` — the canonical signal
// store_credential sets for username/password logins. The legacy top-level `type`
// is NOT reliably "username_password": a credential stored the documented way
// (auth_strategy:"username_password", no explicit type) has type=null, so gating
// browser-fill on `type` alone rejected valid login credentials with a spurious
// 400 unsupported_credential_type (#326), forcing plaintext password typing.
// Check both signals; auth_strategy is authoritative.
export function isUsernamePasswordCredential(selected: {
  type?: string | null;
  metadata?: Record<string, unknown>;
}): boolean {
  return (
    selected.type === "username_password" ||
    selected.metadata?.auth_strategy === "username_password"
  );
}

const TWO_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "co.in",
  "com.br",
  "co.za",
  "com.cn",
  "github.io",
  "web.app",
  "firebaseapp.com",
  "pages.dev",
  "workers.dev",
  "vercel.app",
  "netlify.app",
  "herokuapp.com",
]);

export function loginHostMatches(pattern: string, host: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    if (suffix.split(".").length < 2 || TWO_LABEL_PUBLIC_SUFFIXES.has(suffix)) return false;
    return host !== suffix && host.endsWith(`.${suffix}`);
  }
  if (TWO_LABEL_PUBLIC_SUFFIXES.has(pattern)) return false;
  return host === pattern;
}

export function encryptBrowserFillField(value: string, publicKeyPem: string): string {
  return publicEncrypt(
    {
      key: publicKeyPem,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from(value, "utf8"),
  ).toString("base64");
}

function proxyErrorStatus(code: ProxyError["code"]): number {
  switch (code) {
    case "secret_in_url":
    case "secret_in_method":
    case "secret_in_header_key":
    case "secret_unsafe_chars":
    case "header_too_large":
    case "invalid_url":
      return 400;
    case "not_https":
    case "blocked_address":
    case "host_not_allowed":
    case "route_not_allowed":
    case "redirect_not_allowed":
      return 403;
    case "method_not_allowed":
      return 405;
    case "timeout":
      return 504;
    default:
      return 502;
  }
}

export const registerVaultAccessRoute: FastifyPluginAsync<{
  deps: ApiDeps;
  requireAgent: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  // Injectable for tests (the SSRF guard would reject a loopback echo).
  proxyExecutor?: HttpProxyExecutor;
}> = async (fastify, opts) => {
  // use_credential buffers the response and hands it back to the AGENT (into
  // its context), which is what this cap is for — the egress path streams and
  // carries no size cap at all. The old 10KB default was too small for real API
  // responses and web pages — an agent GETting a Shopify HTML page tripped it.
  // Default 2MB; tune via VAULT_USE_MAX_RESPONSE_BYTES without a redeploy. Guard
  // a non-numeric / <= 0 env so a bad value can't disable the cap.
  const envMax = Number(process.env.VAULT_USE_MAX_RESPONSE_BYTES);
  const useMaxResponseBytes = Number.isFinite(envMax) && envMax > 0 ? envMax : 2 * 1024 * 1024;
  const executor =
    opts.proxyExecutor ?? new HttpProxyExecutor({ maxResponseBytes: useMaxResponseBytes });

  async function resolveCredential(
    authAccountId: string,
    selector: { reference?: string; service?: string; name?: string },
    reply: FastifyReply,
  ) {
    const resolution = await resolveCredentialForAccount(
      opts.deps.credentialStore,
      authAccountId,
      selector,
    );
    if (resolution.kind === "ambiguous") {
      reply.code(409).send({
        error: "ambiguous_service",
        candidates: resolution.candidates.map((credential) => credential.reference),
      });
      return null;
    }
    if (resolution.kind === "missing") {
      reply.code(404).send({ error: "credential_not_found" });
      return null;
    }
    return resolution.credential;
  }

  fastify.post("/v1/vault/use", { preHandler: opts.requireAgent }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    const parsed = useBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const data = parsed.data;

    const selected = await resolveCredential(
      auth.account_id,
      {
        ...(data.reference !== undefined ? { reference: data.reference } : {}),
        ...(data.service !== undefined ? { service: data.service } : {}),
        ...(data.name !== undefined ? { name: data.name } : {}),
      },
      reply,
    );
    if (selected === null) return;
    if (isUsernamePasswordCredential(selected)) {
      reply.code(400).send({
        error: "unsupported_credential_type",
        hint: "username_password credentials can only be used through browser fill.",
      });
      return;
    }

    // Rebuild http without undefined-valued optionals (exactOptionalPropertyTypes).
    const http = {
      method: data.http.method,
      url: data.http.url,
      ...(data.http.headers !== undefined ? { headers: unwrapQuotedHeaderNames(data.http.headers) } : {}),
      ...(data.http.body !== undefined ? { body: data.http.body } : {}),
      ...(data.http.query !== undefined ? { query: data.http.query } : {}),
    };

    const mapWireRoute = (r: {
      host: string;
      paths?: string[] | undefined;
      path_prefixes?: string[] | undefined;
      methods?: string[] | undefined;
    }) => ({
      host: r.host,
      ...(r.paths !== undefined ? { paths: r.paths } : {}),
      ...(r.path_prefixes !== undefined ? { pathPrefixes: r.path_prefixes } : {}),
      ...(r.methods !== undefined ? { methods: r.methods } : {}),
    });

    const effectivePolicy =
      data.policy !== undefined
        ? {
            allowedHosts: selected.allowed_hosts,
            ...(data.policy.allowed_host_layers !== undefined
              ? { allowedHostLayers: data.policy.allowed_host_layers }
              : {}),
            ...(data.policy.routes !== undefined
              ? { routes: data.policy.routes.map(mapWireRoute) }
              : {}),
            ...(data.policy.route_layers !== undefined
              ? { routeLayers: data.policy.route_layers.map((layer) => layer.map(mapWireRoute)) }
              : {}),
            ...(data.policy.allowed_methods !== undefined
              ? { allowedMethods: data.policy.allowed_methods }
              : {}),
            ...(data.policy.max_redirects !== undefined
              ? { maxRedirects: data.policy.max_redirects }
              : {}),
            ...(data.policy.cross_origin_redirect_policy !== undefined
              ? { crossOriginRedirectPolicy: data.policy.cross_origin_redirect_policy }
              : {}),
            ...(data.policy.max_response_bytes !== undefined
              ? { maxResponseBytes: data.policy.max_response_bytes }
              : {}),
            ...(data.policy.timeout_ms !== undefined
              ? { timeoutMs: data.policy.timeout_ms }
              : {}),
            ...(data.policy.strict_address_blocking !== undefined
              ? { strictAddressBlocking: data.policy.strict_address_blocking }
              : {}),
          }
        : undefined;

    try {
      const response = await opts.deps.vault.proxy(
        selected.reference,
        auth.account_id,
        http,
        (input) =>
          executor.execute({
            ...input,
            ...(data.redact_echoes === true ? { redactEchoes: true } : {}),
            ...(effectivePolicy !== undefined ? { policy: effectivePolicy } : {}),
          }),
      );
      return reply.code(200).send({ response });
    } catch (err) {
      if (err instanceof AllowlistViolationError) {
        reply.code(403).send({
          error: "host_not_allowed",
          host: err.host,
          hint: "Add the host to this credential's allowed_hosts in /vault.",
        });
        return;
      }
      if (err instanceof CredentialNotFoundError) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      if (err instanceof ProxyError) {
        reply.code(proxyErrorStatus(err.code)).send({ error: err.code });
        return;
      }
      throw err;
    }
  });

  fastify.post("/v1/vault/browser-fill", { preHandler: opts.requireAgent }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "agent") return;
    const parsed = browserFillBody.safeParse(req.body);
    if (!parsed.success) {
      reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return;
    }
    const data = parsed.data;
    // Never ship long-lived TOTP seeds down to a local broker via browser-fill.
    // Ephemeral TOTP codes must be computed server-side via POST /v1/vault/browser-otp.
    if (data.fields.some((field) => isTotpFieldName(field))) {
      reply.code(400).send({ error: "totp_must_use_browser_otp" });
      return;
    }
    const selected = await resolveCredential(
      auth.account_id,
      {
        ...(data.reference !== undefined ? { reference: data.reference } : {}),
        ...(data.service !== undefined ? { service: data.service } : {}),
        ...(data.name !== undefined ? { name: data.name } : {}),
      },
      reply,
    );
    if (selected === null) return;
    if (!isUsernamePasswordCredential(selected)) {
      reply.code(400).send({ error: "unsupported_credential_type" });
      return;
    }
    const currentHost = normaliseHost(data.current_host);
    if (currentHost === null) {
      reply.code(400).send({ error: "invalid_current_host" });
      return;
    }
    const loginHosts = metadataStringArray(selected.metadata.login_hosts);
    if (!loginHosts.some((pattern) => loginHostMatches(pattern, currentHost))) {
      reply.code(403).send({ error: "login_host_not_allowed", host: currentHost });
      return;
    }
    try {
      const fields = await opts.deps.vault.retrieveForAgentBrowserFill(
        selected.reference,
        auth.account_id,
      );
      const missing = data.fields.filter((field) => fields[field] === undefined);
      if (missing.length > 0) {
        reply.code(400).send({ error: "missing_fields", fields: missing });
        return;
      }
      const encryptedFields: Record<string, string> = {};
      try {
        for (const field of data.fields) {
          encryptedFields[field] = encryptBrowserFillField(
            fields[field]!,
            data.encrypted_response_public_key,
          );
        }
      } catch {
        reply.code(400).send({ error: "invalid_public_key" });
        return;
      }
      return reply
        .code(200)
        .send({ reference: selected.reference, encrypted_fields: encryptedFields });
    } catch (err) {
      if (err instanceof CredentialNotFoundError) {
        reply.code(404).send({ error: "credential_not_found" });
        return;
      }
      throw err;
    }
  });
};
