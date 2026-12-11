// Canonical strict destination & SSRF validator shared by BOTH local broker
// `vault.fetch()` (`apps/mcp`) and cloud proxy `vault.fetch()` (`apps/api`).
//
// Pure TypeScript with zero Node-only imports so it remains portable across
// all workspace consumers.

const DECIMAL_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

/**
 * Parse a strict dotted-quad IPv4 literal (rejecting leading zeros, whitespace,
 * or non-decimal forms).
 */
export function parseVaultFetchIpv4Parts(
  ip: string,
): readonly [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * Parse any valid RFC 4291 / RFC 5952 IPv6 literal (with optional brackets,
 * zone index, `::` compression, or embedded dotted-quad IPv4 tail) into eight
 * canonical 16-bit groups.
 */
export function parseVaultFetchIpv6Groups(
  raw: string,
): readonly [number, number, number, number, number, number, number, number] | null {
  const trimmed = raw.trim().toLowerCase();
  const unbracketed =
    trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
  const normalized = unbracketed.split("%")[0] ?? "";
  if (normalized.length === 0 || !normalized.includes(":")) return null;

  let working = normalized;
  const lastColon = working.lastIndexOf(":");
  const tail = lastColon >= 0 ? working.slice(lastColon + 1) : "";
  if (tail.includes(".")) {
    const v4 = parseVaultFetchIpv4Parts(tail);
    if (v4 === null) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0]!.length > 0 ? halves[0]!.split(":") : [];
  const right = halves.length === 2 && halves[1]!.length > 0 ? halves[1]!.split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;

  const parts = [...left, ...Array<string>(missing).fill("0"), ...right];
  if (parts.length !== 8) return null;

  const groups: number[] = [];
  for (const part of parts) {
    if (!HEX_GROUP_RE.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return [
    groups[0]!,
    groups[1]!,
    groups[2]!,
    groups[3]!,
    groups[4]!,
    groups[5]!,
    groups[6]!,
    groups[7]!,
  ];
}

/**
 * Canonical strict blocked-hostname check for `vault.fetch()` destinations
 * before DNS lookup.
 */
export function isBlockedVaultFetchHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata" ||
    host === "metadata.google.internal"
  );
}

/**
 * Canonical strict IPv4 SSRF blocklist covering unspecified, private, CGNAT,
 * loopback, link-local/metadata, IETF protocol/benchmark, documentation,
 * multicast, and reserved ranges.
 */
export function isBlockedVaultFetchIpv4(ip: string): boolean {
  const parts = parseVaultFetchIpv4Parts(ip.trim());
  if (parts === null) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

/**
 * Canonical strict IPv6 SSRF blocklist covering unspecified/loopback, IPv4-mapped
 * addresses (dotted or hex, compressed or expanded), all NAT64 prefixes
 * (`64:ff9b::/96` and `64:ff9b:1::/48`), ULA (`fc00::/7`), link-local (`fe80::/10`),
 * and multicast (`ff00::/8`).
 */
export function isBlockedVaultFetchIpv6(rawIp: string): boolean {
  const groups = parseVaultFetchIpv6Groups(rawIp);
  if (groups === null) return true;
  const allZeroPrefix =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0;
  if (allZeroPrefix && groups[5] === 0 && groups[6] === 0 && (groups[7] === 0 || groups[7] === 1)) {
    return true; // :: and ::1
  }
  if (allZeroPrefix && groups[5] === 0xffff) {
    const hi = groups[6];
    const lo = groups[7];
    const mappedV4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isBlockedVaultFetchIpv4(mappedV4);
  }
  if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
    return true; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  }
  const firstGroup = groups[0];
  if ((firstGroup & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((firstGroup & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstGroup & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  return false;
}

/**
 * Canonical strict IP address check for both IPv4 and IPv6 literals.
 * Non-IP inputs fail closed (`true`).
 */
export function isBlockedVaultFetchAddress(addr: string): boolean {
  const normalized = addr.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (parseVaultFetchIpv4Parts(normalized) !== null) {
    return isBlockedVaultFetchIpv4(normalized);
  }
  if (parseVaultFetchIpv6Groups(normalized) !== null) {
    return isBlockedVaultFetchIpv6(normalized);
  }
  return true;
}

/**
 * Canonical route path-prefix matcher: segment-boundary aware so `/v1` matches
 * `/v1` and `/v1/foo` but never `/v10`.
 */
export function matchesVaultFetchRoutePrefix(pathname: string, rawPrefix: string): boolean {
  const prefix = rawPrefix.trim();
  if (prefix.length === 0 || !prefix.startsWith("/")) return false;
  if (prefix === "/") return true;
  if (prefix.endsWith("/")) {
    return pathname.startsWith(prefix) || pathname === prefix.slice(0, -1);
  }
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Canonical credential host allowlist matcher: bare hosts match strictly;
 * `*.domain` matches the apex `domain` and subdomains only when `domain` is a
 * valid registrable domain per `isRegistrableDomain` (backed by the PSL).
 */
export function isVaultFetchHostAllowed(
  targetHost: string,
  allowedHosts: readonly string[],
  isRegistrableDomain: (suffix: string) => boolean,
): boolean {
  const normalizedTarget = targetHost.trim().toLowerCase().replace(/\.$/, "");
  if (normalizedTarget.length === 0) return false;
  return allowedHosts.some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase().replace(/\.$/, "");
    if (entry.length === 0) return false;
    if (entry === normalizedTarget) return true;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(2);
      return (
        suffix.length > 0 &&
        isRegistrableDomain(suffix) &&
        (normalizedTarget === suffix || normalizedTarget.endsWith(`.${suffix}`))
      );
    }
    return false;
  });
}
