import { isIP } from "node:net";
import { getDomain } from "tldts";
import { BrokerRefusal } from "../broker/refusal.js";

const hostname =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

export function captureHostHints(
  origin: string,
  kind: string,
  hosts?: readonly string[],
): { apiHosts?: string[] } {
  if (hosts === undefined || hosts.length === 0) return {};
  if (kind === "login" || hosts.length > 10) {
    throw new BrokerRefusal(
      "invalid_arguments",
      "apiHosts accepts up to ten hosts for non-login captures",
    );
  }
  const source = URL.canParse(origin) ? new URL(origin).hostname : "";
  const domain = getDomain(source, { allowPrivateDomains: true });
  const normalized = new Set<string>();
  for (const host of hosts) {
    if (
      host.length > 256 ||
      !hostname.test(host) ||
      /\s/.test(host) ||
      isIP(host) ||
      domain === null ||
      getDomain(host, { allowPrivateDomains: true }) !== domain
    ) {
      throw new BrokerRefusal(
        "invalid_arguments",
        "Each API host must be an exact hostname within the capture origin's registrable domain",
      );
    }
    normalized.add(host.toLowerCase());
  }
  return { apiHosts: [...normalized].sort() };
}
