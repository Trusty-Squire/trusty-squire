export function credentialDisplayName({
  service,
  name,
}: {
  service: string | null;
  name: string;
}): string {
  if (name === "default") return service ?? "Credential";
  return service === null ? name : `${service} (${name})`;
}
