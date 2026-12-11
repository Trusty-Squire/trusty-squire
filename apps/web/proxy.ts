import { NextResponse, type NextRequest } from "next/server";
import { isAllowedReturnOrigin } from "./app/lib/approval-embed";

const APPROVAL_ROUTE_PREFIXES = [
  "/vault/pay/",
  "/vault/fetch/",
  "/vault/mutate/",
  "/vault/mutate-card/",
];

const NONCE_ROUTE_PREFIXES = ["/vault", "/login", "/install", "/agents", "/billing"];

function isApprovalRoute(pathname: string): boolean {
  return APPROVAL_ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function usesNonceCsp(pathname: string): boolean {
  if (pathname === "/") return true;
  return NONCE_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export function resolveFramingPolicy(
  pathname: string,
  searchParams: URLSearchParams,
): { frameAncestors: string; allowFraming: boolean } {
  if (isApprovalRoute(pathname) && searchParams.get("embed") === "sheet") {
    const returnOrigin = searchParams.get("return_origin");
    if (returnOrigin !== null && isAllowedReturnOrigin(returnOrigin)) {
      return {
        frameAncestors: `frame-ancestors 'self' ${returnOrigin}`,
        allowFraming: true,
      };
    }
  }
  return {
    frameAncestors: "frame-ancestors 'none'",
    allowFraming: false,
  };
}

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function buildContentSecurityPolicy(options: {
  pathname: string;
  searchParams: URLSearchParams;
  nonce: string;
  isDev?: boolean;
}): { csp: string; allowFraming: boolean } {
  const { pathname, searchParams, nonce, isDev = false } = options;
  const { frameAncestors, allowFraming } = resolveFramingPolicy(pathname, searchParams);
  const scriptSrc = usesNonceCsp(pathname)
    ? `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`
    : `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`;

  const csp = [
    "default-src 'self'",
    scriptSrc,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://api.vouchflow.dev https://vouchflow.dev",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    frameAncestors,
  ].join("; ");

  return { csp, allowFraming };
}

export function proxy(request: NextRequest) {
  const nonce = generateNonce();
  const isDev = process.env.NODE_ENV === "development";
  const { csp, allowFraming } = buildContentSecurityPolicy({
    pathname: request.nextUrl.pathname,
    searchParams: request.nextUrl.searchParams,
    nonce,
    isDev,
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  if (!allowFraming) {
    response.headers.set("X-Frame-Options", "DENY");
  }

  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!v1/|health|_next/static|_next/image|favicon.ico|favicon.svg).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
