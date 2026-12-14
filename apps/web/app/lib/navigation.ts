/**
 * Top-level browser navigation for standalone approval pages.
 *
 * Uses `window.location.assign` instead of Next.js soft `router.replace` so
 * redirects to `/login?next=...` perform a real document navigation under
 * strict per-request nonce CSP and never stall on mobile browsers.
 */
export function navigateTo(url: string): void {
  window.location.assign(url);
}
