// Configuration errors and secret-redaction helpers for embedded signup runs.
// The kit owns no browser profile: it drives through the machine's one broker.

export type SignupConfigErrorCode =
  | "session_path_required"
  | "session_required"
  | "callback_required"
  | "invalid_url"
  | "goal_required"
  | "session_closed"
  | "session_not_started"
  | "session_busy"
  | "invalid_target";

export class SignupConfigError extends Error {
  constructor(
    readonly code: SignupConfigErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SignupConfigError";
  }
}

/**
 * Replaces every occurrence of any captured secret string with `[REDACTED]`.
 * Secrets are matched longest-first so shorter fragments cannot leave tails.
 */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const unique = [...new Set([...secrets].map((s) => s.trim()).filter((s) => s.length >= 3))].sort(
    (a, b) => b.length - a.length,
  );
  if (unique.length === 0 || text.length === 0) return text;
  let result = text;
  for (const secret of unique) {
    if (result.includes(secret)) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
}

/**
 * Recursively redacts secret strings inside returned metadata/handoff objects.
 */
export function redactUnknownSecrets<T>(value: T, secrets: Iterable<string>): T {
  const list = [...new Set([...secrets].map((s) => s.trim()).filter((s) => s.length >= 3))];
  if (list.length === 0) return value;
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return redactSecrets(node, list);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
        out[key] = walk(entry);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}
