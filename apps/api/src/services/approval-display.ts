import type { CredentialMutationMetadata } from "./credential-metadata.js";

const ACRONYMS = new Set(["api", "id", "sid", "aws", "url", "http", "https", "otp", "jwt"]);

export function credentialName(service: string | null, label: string): string {
  if (label === "default") return service ?? "Credential";
  return service === null ? label : `${service} (${label})`;
}

export function credentialFields(field: string | null, fieldNames: string[]): string[] {
  if (fieldNames.length === 1 && (field ?? fieldNames[0]) === "value") return [];
  return (field === null ? fieldNames : [field]).map((key) =>
    key
      .toLowerCase()
      .split(/[_\-\s]+/)
      .filter(Boolean)
      .map((word, index) => {
        if (ACRONYMS.has(word)) return word.toUpperCase();
        return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
      })
      .join(" "),
  );
}

export function requesterName(agent: string, kind: "web" | "agent" = "agent"): string {
  if (kind === "web") return "Vault user";
  return agent.startsWith("agent-session:") ? "Agent" : agent;
}

export function cardName(card: { label: string; last4: string | null }): string {
  return card.last4 ? `${card.label} ··${card.last4}` : card.label;
}

export function credentialMetadataDiff(
  before: CredentialMutationMetadata,
  after: CredentialMutationMetadata,
  formatList = (values: readonly string[]) => values.join(", "),
): { label: string; value: string }[] {
  const changes: { label: string; value: string }[] = [];
  const name = (label: string) => (label === "default" ? "Unnamed" : `“${label}”`);
  if (before.label !== after.label) {
    changes.push({ label: "Name", value: `${name(before.label)} → ${name(after.label)}` });
  }
  for (const [key, label] of [
    ["allowed_hosts", "Allowed hosts"],
    ["login_hosts", "Login hosts"],
  ] as const) {
    const previous = before[key];
    const proposed = after[key];
    if (
      previous.length !== proposed.length ||
      previous.some((host, index) => host !== proposed[index])
    ) {
      changes.push({
        label,
        value: `${formatList(previous) || "none"} → ${formatList(proposed) || "none"}`,
      });
    }
  }
  if (before.auth_strategy !== after.auth_strategy) {
    changes.push({
      label: "Authentication",
      value: `${before.auth_strategy?.replaceAll("_", " ") ?? "none"} → ${after.auth_strategy?.replaceAll("_", " ") ?? "none"}`,
    });
  }
  if (before.require_vouchflow_for_2fa !== after.require_vouchflow_for_2fa) {
    const labelFor = (val: boolean | undefined) =>
      val === false ? "Auto-fill" : "Require Vouchflow";
    changes.push({
      label: "2FA approval",
      value: `${labelFor(before.require_vouchflow_for_2fa)} → ${labelFor(after.require_vouchflow_for_2fa)}`,
    });
  }
  return changes;
}
