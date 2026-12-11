import { credentialDisplayName } from "../../../lib/approval-display";

const ACRONYMS = new Set(["api", "id", "sid", "aws", "url", "http", "https", "otp", "jwt"]);

export function humanizeFieldKey(key: string): string {
  return key
    .split(/[_-\s]+/)
    .filter((word) => word.length > 0)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      if (index === 0) return lower.charAt(0).toUpperCase() + lower.slice(1);
      return lower;
    })
    .join(" ");
}

export function fieldLabel(field: string | null, fieldNames: string[]): string {
  const names = field === null ? fieldNames : [field];
  const labels = names.map(humanizeFieldKey);
  if (labels.length <= 1) return labels[0] ?? "secret";
  if (labels.length === 2) return labels.join(" and ");
  return `${labels.slice(0, -1).join(", ")}, and ${labels.at(-1)}`;
}

export function revealTarget(
  credential: { service: string | null; name: string },
  field: string | null,
  fieldNames: string[],
): string {
  const name = credentialDisplayName(credential);
  const anonymous = fieldNames.length === 1 && (field ?? fieldNames[0]) === "value";
  return anonymous || (field === null && fieldNames.length === 0)
    ? name
    : `${name} · ${fieldLabel(field, fieldNames)}`;
}

export function formatExpiryRemaining(expiresAt: string, nowMs = Date.now()): string {
  const remainingMs = new Date(expiresAt).getTime() - nowMs;
  const seconds = Math.max(0, Math.floor(remainingMs / 1000));
  if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export function revealEffect(fieldCount: number): string {
  return fieldCount > 1
    ? "The raw values are sent to this agent once and enter its chat."
    : "The raw value is sent to this agent once and enters its chat.";
}
