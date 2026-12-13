import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";
import { config as proxyConfig } from "../../../proxy";

describe("short ceremony redirect web routing (/c/:path*)", () => {
  it("rewrites /c/:path* to the API origin alongside /t/:path*", async () => {
    const rewrites = await nextConfig.rewrites?.();
    const list = Array.isArray(rewrites) ? rewrites : [];
    const cRewrite = list.find((entry) => entry.source === "/c/:path*");
    const tRewrite = list.find((entry) => entry.source === "/t/:path*");

    expect(cRewrite).toBeDefined();
    expect(tRewrite).toBeDefined();
    expect(cRewrite?.destination.endsWith("/c/:path*")).toBe(true);
    expect(cRewrite?.destination.replace(/\/c\/:path\*$/, "")).toBe(
      tRewrite?.destination.replace(/\/t\/:path\*$/, ""),
    );
  });

  it("excludes /c/* from the Next.js proxy matcher so redirects pass through untouched", () => {
    const matcherSource = proxyConfig.matcher[0]?.source;
    expect(matcherSource).toBeDefined();
    const regex = new RegExp(`^${matcherSource}$`);

    expect(regex.test("/c/AbCdEf1234")).toBe(false);
    expect(regex.test("/t/attempt123456")).toBe(false);
    expect(regex.test("/v1/mcp/install/initiate")).toBe(false);
    expect(regex.test("/install")).toBe(true);
    expect(regex.test("/vault")).toBe(true);
  });
});
