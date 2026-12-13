import type { NextConfig } from "next";
import { join } from "node:path";

const nextConfig: NextConfig = {
  output: "standalone",
  // Trace dependencies from the monorepo root so the standalone bundle
  // is complete when built inside the workspace.
  outputFileTracingRoot: join(import.meta.dirname, "..", ".."),
  // Per-request nonce CSP and route-aware framing headers live in proxy.ts so
  // console routes stay locked (`frame-ancestors 'none'`) while embedded SDK
  // approval sheets can frame only their validated `return_origin`.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ];
  },
  // Same-origin proxy to the API so the browser ships the ts_session
  // cookie automatically — no CORS, no cross-site cookie attributes.
  //
  // rewrites() runs at BUILD time. Fly [env]/secrets are runtime-only,
  // so the API origin is resolved here from NODE_ENV (which `next build`
  // sets to "production") — not from a runtime var. API_PROXY_TARGET
  // still wins if it's present as a build-time env (staging, etc.).
  async rewrites() {
    const apiTarget =
      process.env.API_PROXY_TARGET ??
      (process.env.NODE_ENV === "production"
        ? "https://trusty-squire-api.fly.dev"
        : "http://localhost:3000");
    return [
      { source: "/v1/:path*", destination: `${apiTarget}/v1/:path*` },
      { source: "/t/:path*", destination: `${apiTarget}/t/:path*` },
      { source: "/c/:path*", destination: `${apiTarget}/c/:path*` },
      { source: "/health", destination: `${apiTarget}/health` },
    ];
  },
};

export default nextConfig;
