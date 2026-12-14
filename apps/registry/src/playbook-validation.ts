import { getDomain } from "tldts";
import { z } from "zod";
import { decoded } from "./playbook-safety.js";

const providers = new Set(["accounts.google.com", "github.com", "login.microsoftonline.com"]);
function root(host: string) {
  return getDomain(host, { allowPrivateDomains: true, extractHostname: false });
}
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*\.?$/)
  .transform((host) => root(host.replace(/\.$/, "")) ?? "")
  .pipe(z.string().min(1));
const verb = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
export const query = z.object({ domain, verb: verb.optional() }).strict();
const bytes = (max: number) => z.string().refine((s) => Buffer.byteLength(s) <= max);
export const draft = z
  .object({
    domain,
    verb,
    title: z.string().trim().min(1).max(200),
    code: bytes(32768).refine((s) => s.trim().length > 0),
    notes: bytes(4096),
    allowed_origins: z.array(z.string().max(512)).max(32),
  })
  .strict();
export const outcome = z
  .object({
    run_id: z.string().uuid(),
    outcome: z.enum(["ok", "failed"]),
    reason: bytes(512).optional(),
  })
  .strict();
export type Draft = z.infer<typeof draft>;
export type Outcome = z.infer<typeof outcome>;

export function domainLocked(input: Draft, strings: string[]) {
  function allowed(raw: string, origin = false) {
    try {
      const url = /^https?:/i.test(raw) ? new URL(raw) : new URL(raw, "https://" + input.domain);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
      if (origin && !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(raw)) return false;
      return providers.has(url.hostname) || root(url.hostname) === input.domain;
    } catch {
      return false;
    }
  }
  if (!input.allowed_origins.every((value) => allowed(value, true))) return false;
  // WHATWG parsing handles special schemes, mixed slashes and authority
  // normalization. Also inspect destinations embedded in query strings.
  for (const literal of strings) {
    for (const text of new Set([literal, decoded(literal)])) {
      const normalized = text.replace(/[\t\r\n]/g, "").replace(/^[\x00-\x20]+/, "");
      if (/^https?: *$/i.test(normalized)) continue;
      if (/^(?:https?:|[\\/]{2})/i.test(normalized) && !allowed(normalized)) return false;
      for (const match of normalized.matchAll(/https?:/gi)) {
        const candidate = normalized.slice(match.index).split(/[\s"'`<>]/, 1)[0]!;
        if (!/^https?:$/i.test(candidate) && !allowed(candidate)) return false;
      }
    }
  }
  return true;
}
