// Account default browser proxy configuration.
//
//   GET    /v1/account/proxy   (any)  web receives redacted summary; agent receives proxy_url too
//   PUT    /v1/account/proxy   (web)  validate + encrypt with LocalKMS + store on Account
//   DELETE /v1/account/proxy   (web)  clear back to direct egress (idempotent)
//
// No Vouchflow approval or TCP reachability gate: proxy routing is an account
// setting configured from `/vault/settings`, encrypted at rest so embedded proxy
// credentials are never stored in plaintext or echoed back into the web DOM.

import { Buffer } from "node:buffer";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { ApiDeps } from "../services/deps.js";

const ALLOWED_PROXY_SCHEMES = new Set([
  "http:",
  "https:",
  "socks4:",
  "socks5:",
  "socks5h:",
]);

const MAX_PROXY_URL_LENGTH = 2048;

export interface ValidatedProxySummary {
  normalizedUrl: string;
  displayServer: string;
  hasCredentials: boolean;
}

/**
 * Validate a browser proxy URL without echoing credentials in error messages.
 */
export function validateBrowserProxyUrl(raw: string): ValidatedProxySummary {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(
      "Proxy URL cannot be empty. Use a full URL like http://host:8080 or socks5://host:1080.",
    );
  }
  if (trimmed.length > MAX_PROXY_URL_LENGTH) {
    throw new Error("Proxy URL is too long.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "Invalid proxy URL. Include a scheme and host, e.g. http://host:8080 or socks5://host:1080.",
    );
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_PROXY_SCHEMES.has(protocol)) {
    throw new Error(
      `Unsupported proxy scheme "${protocol}". Allowed schemes: http, https, socks4, socks5, socks5h.`,
    );
  }
  if (parsed.hostname.length === 0) {
    throw new Error(
      "Invalid proxy URL. Include a scheme and host, e.g. http://host:8080 or socks5://host:1080.",
    );
  }

  // Validate percent-encoded credentials up front so a malformed encoding
  // cannot pass PUT only to fail when the broker splits credentials.
  try {
    if (parsed.username.length > 0) decodeURIComponent(parsed.username);
    if (parsed.password.length > 0) decodeURIComponent(parsed.password);
  } catch {
    throw new Error("Invalid percent-encoding in proxy credentials.");
  }

  return {
    normalizedUrl: trimmed,
    displayServer: `${protocol}//${parsed.host}`,
    hasCredentials: parsed.username.length > 0 || parsed.password.length > 0,
  };
}

export const registerAccountProxyRoute: FastifyPluginAsync<{
  deps: ApiDeps;
  requireWeb: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  requireAny: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
}> = async (fastify, opts) => {
  fastify.get("/v1/account/proxy", { preHandler: opts.requireAny }, async (req, reply) => {
    const auth = req.auth!;
    const account = await opts.deps.accountStore.findAccountById(auth.account_id);
    const enc = account?.browser_proxy_url_enc ?? null;
    if (enc === null || enc.length === 0) {
      if (auth.kind === "agent") {
        return reply.code(200).send({
          configured: false,
          display_server: null,
          has_credentials: false,
          proxy_url: null,
        });
      }
      return reply.code(200).send({
        configured: false,
        display_server: null,
        has_credentials: false,
      });
    }

    let decryptedUrl: string;
    try {
      const plaintext = await opts.deps.kms.decrypt(Buffer.from(enc, "base64"));
      decryptedUrl = plaintext.toString("utf8");
    } catch {
      return reply.code(500).send({
        error: "Stored browser proxy configuration could not be decrypted.",
      });
    }

    let summary: ValidatedProxySummary;
    try {
      summary = validateBrowserProxyUrl(decryptedUrl);
    } catch {
      return reply.code(500).send({
        error: "Stored browser proxy configuration is invalid.",
      });
    }

    if (auth.kind === "agent") {
      return reply.code(200).send({
        configured: true,
        display_server: summary.displayServer,
        has_credentials: summary.hasCredentials,
        proxy_url: summary.normalizedUrl,
      });
    }

    return reply.code(200).send({
      configured: true,
      display_server: summary.displayServer,
      has_credentials: summary.hasCredentials,
    });
  });

  fastify.put("/v1/account/proxy", { preHandler: opts.requireWeb }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "web") return;

    const body = req.body;
    const rawProxyUrl =
      body !== null && typeof body === "object" && "proxy_url" in body
        ? (body as { proxy_url?: unknown }).proxy_url
        : undefined;

    if (typeof rawProxyUrl !== "string") {
      return reply.code(400).send({
        error: "Request body must include a string proxy_url.",
      });
    }

    let validated: ValidatedProxySummary;
    try {
      validated = validateBrowserProxyUrl(rawProxyUrl);
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : "Invalid proxy URL.",
      });
    }

    const encrypted = await opts.deps.kms.encrypt(Buffer.from(validated.normalizedUrl, "utf8"));
    await opts.deps.accountStore.setBrowserProxyUrlEnc(
      auth.account_id,
      encrypted.toString("base64"),
    );

    return reply.code(200).send({
      configured: true,
      display_server: validated.displayServer,
      has_credentials: validated.hasCredentials,
    });
  });

  fastify.delete("/v1/account/proxy", { preHandler: opts.requireWeb }, async (req, reply) => {
    const auth = req.auth!;
    if (auth.kind !== "web") return;

    await opts.deps.accountStore.setBrowserProxyUrlEnc(auth.account_id, null);
    return reply.code(204).send();
  });
};
