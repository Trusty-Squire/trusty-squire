/**
 * The credential fields a store keeps: truncated displays are dropped, and a
 * result holding only id fields is not a credential. Null when nothing is
 * storable. Decided by field name; the one value rule is that a web URL is not
 * a key, since a Copy beside an invite or docs link writes the link itself.
 */
export function storableCredentials(
  credentials: Record<string, string>,
): Record<string, string> | null {
  const kept = Object.fromEntries(
    Object.entries(credentials).filter(
      ([key, value]) => !key.endsWith("_truncated") && !isWebUrl(value),
    ),
  );
  return Object.keys(kept).some((key) => key !== "id" && !key.endsWith("_id")) ? kept : null;
}

function isWebUrl(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value.trim());
}
