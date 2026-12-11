import { describe, expect, it } from "vitest";
import {
  isBlockedVaultFetchAddress,
  isBlockedVaultFetchHostname,
  isBlockedVaultFetchIpv4,
  isBlockedVaultFetchIpv6,
  isVaultFetchHostAllowed,
  matchesVaultFetchRoutePrefix,
  parseVaultFetchIpv4Parts,
  parseVaultFetchIpv6Groups,
} from "../vault-fetch-validator.js";

describe("vault-fetch-validator (canonical strict egress validator)", () => {
  it("parses strict dotted-quad IPv4 and rejects octal/malformed forms", () => {
    expect(parseVaultFetchIpv4Parts("93.184.216.34")).toEqual([93, 184, 216, 34]);
    expect(parseVaultFetchIpv4Parts("0.0.0.0")).toEqual([0, 0, 0, 0]);
    expect(parseVaultFetchIpv4Parts("0177.0.0.1")).toBeNull();
    expect(parseVaultFetchIpv4Parts("256.0.0.1")).toBeNull();
    expect(parseVaultFetchIpv4Parts("127.1")).toBeNull();
  });

  it("parses compressed, full, zone-stripped, and IPv4-embedded IPv6", () => {
    expect(parseVaultFetchIpv6Groups("::1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseVaultFetchIpv6Groups("0:0:0:0:0:0:0:1")).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseVaultFetchIpv6Groups("[::ffff:127.0.0.1]")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseVaultFetchIpv6Groups("fe80::1%eth0")).toEqual([0xfe80, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseVaultFetchIpv6Groups("64:ff9b::93.184.216.34")).toEqual([
      0x0064, 0xff9b, 0, 0, 0, 0, 0x5db8, 0xd822,
    ]);
    expect(parseVaultFetchIpv6Groups("1::2::3")).toBeNull();
    expect(parseVaultFetchIpv6Groups("not-ipv6")).toBeNull();
  });

  it("blocks reserved/private/loopback/link-local/NAT64/multicast addresses and permits public unicast", () => {
    const blocked = [
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.0.0.1",
      "192.0.2.10",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.10",
      "203.0.113.5",
      "224.0.0.1",
      "240.0.0.1",
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "0:0:0:0:0:0:0:0",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:7f00:1",
      "fe80::1",
      "fc00::1",
      "fd12::1",
      "ff02::1",
      "64:ff9b::93.184.216.34",
      "64:ff9b:1::1",
      "not-an-ip",
    ];
    for (const ip of blocked) {
      expect(isBlockedVaultFetchAddress(ip), ip).toBe(true);
    }

    const allowed = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "::ffff:93.184.216.34",
      "2606:2800:220:1:248:1893:25c8:1946",
      "2606:4700:4700::1111",
    ];
    for (const ip of allowed) {
      expect(isBlockedVaultFetchAddress(ip), ip).toBe(false);
    }
    expect(isBlockedVaultFetchIpv4("93.184.216.34")).toBe(false);
    expect(isBlockedVaultFetchIpv6("2606:4700:4700::1111")).toBe(false);
  });

  it("blocks localhost, .local, .internal, and metadata hostnames", () => {
    for (const host of [
      "localhost",
      "LOCALHOST.",
      "sub.localhost",
      "printer.local",
      "svc.internal",
      "metadata",
      "metadata.google.internal",
    ]) {
      expect(isBlockedVaultFetchHostname(host), host).toBe(true);
    }
    for (const host of ["api.example.com", "93.184.216.34", "[2606:4700:4700::1111]"]) {
      expect(isBlockedVaultFetchHostname(host), host).toBe(false);
    }
  });

  it("enforces segment-boundary route prefixes and registrable wildcard host rules", () => {
    expect(matchesVaultFetchRoutePrefix("/v1/items", "/v1")).toBe(true);
    expect(matchesVaultFetchRoutePrefix("/v1", "/v1")).toBe(true);
    expect(matchesVaultFetchRoutePrefix("/v1/items", "/v1/")).toBe(true);
    expect(matchesVaultFetchRoutePrefix("/v1", "/v1/")).toBe(true);
    expect(matchesVaultFetchRoutePrefix("/v10/items", "/v1")).toBe(false);
    expect(matchesVaultFetchRoutePrefix("/v10/items", "/v1/")).toBe(false);

    const isReg = (suffix: string) =>
      suffix === "example.com" || suffix === "service.co.uk";
    expect(isVaultFetchHostAllowed("api.example.com", ["api.example.com"], isReg)).toBe(true);
    expect(isVaultFetchHostAllowed("sub.api.example.com", ["api.example.com"], isReg)).toBe(false);
    expect(isVaultFetchHostAllowed("api.example.com", ["*.example.com"], isReg)).toBe(true);
    expect(isVaultFetchHostAllowed("example.com", ["*.example.com"], isReg)).toBe(true);
    expect(isVaultFetchHostAllowed("a.co.uk", ["*.co.uk"], isReg)).toBe(false);
    expect(isVaultFetchHostAllowed("a.github.io", ["*.github.io"], isReg)).toBe(false);
    expect(isVaultFetchHostAllowed("api.service.co.uk", ["*.service.co.uk"], isReg)).toBe(true);
  });
});
