import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { draft, domainLocked, outcome, query } from "../playbook-validation.js";
import { inspectSnippet, sensitiveCategory } from "../playbook-safety.js";
import type { PlaybookStore, RecordRow } from "../playbook-store.js";
import type { ManifestSigner } from "../signer.js";

// Operators provision a distinct random token per registry and account.
// Only the SHA-256 digest is stored on the registry.
function tokenAccounts(): Map<string, string> {
  const raw = process.env.PLAYBOOK_TOKEN_ACCOUNTS;
  if (!raw) return new Map();
  try {
    const entries = Object.entries(JSON.parse(raw));
    const accounts = new Map<string, string>();
    for (const [digest, account] of entries) {
      if (/^[0-9a-f]{64}$/.test(digest) && typeof account === "string" && account.trim()) {
        accounts.set(digest, account);
      }
    }
    return accounts;
  } catch {
    throw new Error("Invalid PLAYBOOK_TOKEN_ACCOUNTS configuration");
  }
}

function publicRow(row: RecordRow) {
  return {
    id: row.id,
    domain: row.domain,
    verb: row.verb,
    title: row.title,
    notes: row.notes,
    code: row.code,
    allowed_origins: row.allowed_origins,
    version: row.version,
    status: row.status,
    runs_succeeded: row.runs_succeeded,
    runs_failed: row.runs_failed,
    consecutive_failures: row.consecutive_failures,
    signature: row.signature,
    signed_by: row.signed_by,
    signed_at: row.signed_at,
  };
}

export async function registerPlaybooks(
  app: FastifyInstance,
  options: {
    store: PlaybookStore;
    signer: ManifestSigner;
    apiBase: string;
  },
) {
  const { store, signer } = options;

  const scopedAccounts = tokenAccounts();
  async function verifiedAccount(authorization?: string) {
    const scoped = authorization?.match(/^Bearer (tspb_[a-zA-Z0-9_-]{43})$/);
    if (scoped) {
      const digest = createHash("sha256").update(scoped[1]!).digest("hex");
      return scopedAccounts.get(digest) ?? null;
    }
    if (!authorization || !/^Bearer tsm_[a-zA-Z0-9_-]+$/.test(authorization)) return null;
    const endpoint = new URL("/v1/install/status", options.apiBase);
    if (
      endpoint.protocol !== "https:" &&
      !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)
    )
      return null;
    try {
      const response = await fetch(endpoint, {
        headers: { authorization },
        redirect: "error",
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return null;
      const { account_id } = (await response.json()) as { account_id?: unknown };
      return typeof account_id === "string" && account_id.trim() ? account_id : null;
    } catch {
      return null;
    }
  }
  const path = "/v2/playbooks";
  app.get(path, async (req, reply) => {
    const parsed = query.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_query" });
    return { playbooks: (await store.lookup(parsed.data.domain, parsed.data.verb)).map(publicRow) };
  });
  app.get<{ Params: { id: string } }>(path + "/:id", async (req, reply) => {
    const row = await store.get(req.params.id);
    if (!row) return reply.code(404).send({ error: "not_found" });
    return { playbook: publicRow(row) };
  });
  app.post(path, async (req, reply) => {
    const account = await verifiedAccount(req.headers.authorization);
    if (!account) return reply.code(401).send({ error: "playbook_authorization_required" });
    const parsed = draft.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_playbook" });
    const input = parsed.data;
    const { code, ...fields } = input;
    const snippet = inspectSnippet(code);
    const category = snippet.category ?? sensitiveCategory(Object.values(fields).flat());
    if (category) return reply.code(400).send({ error: "contains_sensitive_data", category });
    if (!snippet.valid) return reply.code(400).send({ error: "invalid_javascript" });
    if (!domainLocked(input, snippet.strings))
      return reply.code(400).send({ error: "domain_mismatch" });
    const row = await store.publish(input, signer, account);
    if (!row) return reply.code(429).send({ error: "rate_limited" });
    return reply.code(201).send({ playbook: publicRow(row) });
  });
  app.post<{ Params: { id: string } }>(path + "/:id/outcome", async (req, reply) => {
    const account = await verifiedAccount(req.headers.authorization);
    if (!account) return reply.code(401).send({ error: "playbook_authorization_required" });
    const parsed = outcome.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_outcome" });
    const category = sensitiveCategory([parsed.data.reason ?? ""]);
    if (category) return reply.code(400).send({ error: "contains_sensitive_data", category });
    const row = await store.report(req.params.id, parsed.data, account);
    if (!row) return reply.code(404).send({ error: "not_found" });
    const { status, runs_failed, runs_succeeded, consecutive_failures } = row;
    return { status, runs_failed, runs_succeeded, consecutive_failures };
  });
}
