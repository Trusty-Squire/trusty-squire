// The first line a stdio relay sends on the shared MCP socket.
//
// A plain line is the agent identity (the original format). A relay pinned by
// TRUSTY_SQUIRE_PROFILE sends a JSON object instead, and the broker answers
// with one acknowledgement notification before any MCP traffic. The relay
// waits for that acknowledgement, so a broker too old to know about profiles
// (which would silently serve the default account) is refused, not used.

export const RELAY_PROFILE_ACK_METHOD = "notifications/trusty-squire/relay_profile";

export interface RelayIdentity {
  readonly agentId: string;
  readonly profile?: string;
}

export function encodeRelayIdentity(identity: RelayIdentity): string {
  return identity.profile === undefined
    ? identity.agentId
    : JSON.stringify({ agentId: identity.agentId, profile: identity.profile });
}

/** null when a JSON identity is malformed. */
export function decodeRelayIdentity(line: string): RelayIdentity | null {
  if (!line.startsWith("{")) return { agentId: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") return null;
  const { agentId, profile } = parsed as Record<string, unknown>;
  if (typeof agentId !== "string") return null;
  if (profile !== undefined && typeof profile !== "string") return null;
  return profile === undefined ? { agentId } : { agentId, profile };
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
