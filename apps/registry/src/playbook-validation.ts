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
  .object({ outcome: z.enum(["ok", "failed"]), reason: bytes(512).optional() })
  .strict();
export type Draft = z.infer<typeof draft>;
export type Outcome = z.infer<typeof outcome>;

export function domainLocked(input: Draft) {
  function allowed(raw: string, origin = false) {
    try {
      const url = new URL(raw);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return false;
      if (origin && !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(raw)) return false;
      return providers.has(url.hostname) || root(url.hostname) === input.domain;
    } catch {
      return false;
    }
  }
  if (!input.allowed_origins.every((value) => allowed(value, true))) return false;
  // Browsers ignore tabs and newlines inside URL authorities.
  const source = input.code.replace(/\\(?:\r?\n|[tnr])/g, "");
  for (const code of new Set([input.code, decoded(source).replace(/\t/g, "")])) {
    // Include scheme-relative navigation without treating line comments as URLs.
    for (const match of code.matchAll(/https?:\/\/|(?<=["'`])\/\//gi)) {
      const literal = code.slice(match.index).match(/^[^\s"'`<>]*/)?.[0] ?? "";
      if (!allowed(literal.startsWith("//") ? "https:" + literal : literal)) return false;
    }
  }
  return true;
}
