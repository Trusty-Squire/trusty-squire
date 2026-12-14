// The first line a stdio relay sends on the shared MCP socket.
//
// A plain line is the agent identity (the original format), whatever it
// contains. A relay pinned by TRUSTY_SQUIRE_PROFILE sends a marked handshake
// instead: a NUL byte, a version tag, then JSON. A legacy identity comes from
// an environment variable, which cannot hold a NUL byte, so the two formats
// can never be confused. The broker answers a handshake with one
// acknowledgement notification before any MCP traffic, and the relay waits for
// it, so a broker too old to know about profiles (which would silently serve
// the default account) is refused, not used.

/** Starts every handshake line; never part of a legacy identity. */
export const RELAY_HANDSHAKE_MARKER = "\u0000trusty-squire-relay/1 ";
export const RELAY_PROFILE_ACK_METHOD = "notifications/trusty-squire/relay_profile";

export interface RelayIdentity {
  readonly agentId: string;
  readonly profile?: string;
  /** The caller's TRUSTY_SQUIRE_ACCOUNT_ID; wins over the profile's binding. */
  readonly accountId?: string;
}

export function encodeRelayIdentity(identity: RelayIdentity): string {
  if (identity.profile === undefined) return identity.agentId;
  return (
    RELAY_HANDSHAKE_MARKER +
    JSON.stringify({
      agentId: identity.agentId,
      profile: identity.profile,
      ...(identity.accountId !== undefined ? { accountId: identity.accountId } : {}),
    })
  );
}

/** null when a marked handshake is malformed. */
export function decodeRelayIdentity(line: string): RelayIdentity | null {
  if (!line.startsWith(RELAY_HANDSHAKE_MARKER)) return { agentId: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(RELAY_HANDSHAKE_MARKER.length));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const { agentId, profile, accountId } = parsed as Record<string, unknown>;
  if (typeof agentId !== "string" || typeof profile !== "string") return null;
  if (accountId !== undefined && (typeof accountId !== "string" || accountId.length === 0))
    return null;
  return { agentId, profile, ...(accountId !== undefined ? { accountId } : {}) };
}

export function relayProfileAck(profile: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: RELAY_PROFILE_ACK_METHOD,
    params: { profile },
  });
}

export function isRelayProfileAck(frame: unknown, profile: string): boolean {
  if (frame === null || typeof frame !== "object") return false;
  const { method, params } = frame as { method?: unknown; params?: unknown };
  return (
    method === RELAY_PROFILE_ACK_METHOD &&
    params !== null &&
    typeof params === "object" &&
    (params as { profile?: unknown }).profile === profile
  );
}
