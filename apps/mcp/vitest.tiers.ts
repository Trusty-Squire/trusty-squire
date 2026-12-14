// Static release-test manifest. Keep the required/slow boundary reviewable in
// source: no generated test-name filters and no runtime tier inference.

export const MCP_TEST_INCLUDE_GLOBS = ["src/**/*.test.ts", "scripts/**/*.test.mjs"];

// These long packaging/integration files run after every relevant merge and in
// the complete nightly suite. Unit and logic tests not listed here stay in the
// required fast-core glob.
export const SLOW_POST_MERGE_FILES = ["src/__tests__/bin-smoke.test.ts"];

// Test files that launch a real browser (stock Chrome over Squirewright's
// `--remote-debugging-pipe` or remote CDP). They run post-merge
// (mcp-slow-tests.yml) and gate a stable/`latest` release (release.yml checks
// that workflow run for the promoted SHA). The production Finish proof is the
// explicit PR exception, run separately by ci.yml.
// Disjoint from SLOW_POST_MERGE_FILES.
export const REAL_BROWSER_FILES = [
  "scripts/broker-live-acceptance-real-browser.test.mjs",
  "src/bot/__tests__/connect-finish-real-chrome.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase1-real-browser.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase2-real-browser.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase3-real-browser.test.ts",
  "src/bot/driver/squirewright/__tests__/scrolled-hittest-real-browser.test.ts",
  "src/bot/repl/__tests__/captcha-parity-real-browser.test.ts",
  "src/bot/repl/__tests__/milestone0-real-browser.test.ts",
  "src/bot/repl/__tests__/milestone1-real-browser.test.ts",
  "src/bot/repl/__tests__/milestone2-real-browser.test.ts",
  "src/bot/repl/__tests__/milestone3-squirewright-parity.test.ts",
  "src/bot/repl/__tests__/milestone6a-real-browser.test.ts",
];

// Tier helpers: the behavior/payment lists below document FULL coverage;
// the fast tiers run their non-browser halves only.
export function excludingRealBrowser(files: string[]): string[] {
  return files.filter((f) => !REAL_BROWSER_FILES.includes(f));
}

// Operator behavior suites. These exercise the Squirewright driver, broker
// custody/ceremony, REPL/CLI, and SDK client surfaces. The non-browser half
// gates every pull request (via test:fast, alongside REQUIRED_PAYMENT_SAFETY_FILES).
export const REQUIRED_BEHAVIOR_FILES = [
  "src/__tests__/approval-decided-notify.test.ts",
  "src/__tests__/browser-busy-facade.test.ts",
  "src/__tests__/server-resilience.test.ts",
  "src/bot/__tests__/broker-authority.test.ts",
  "src/bot/__tests__/broker-ceremony.test.ts",
  "src/bot/__tests__/broker-daemon.test.ts",
  "src/bot/__tests__/broker-discovery.test.ts",
  "src/bot/__tests__/broker-forwarder.test.ts",
  "src/bot/__tests__/broker-service-client.test.ts",
  "src/bot/__tests__/broker-shared-mcp.test.ts",
  "src/bot/__tests__/broker-transport.test.ts",
  "src/bot/__tests__/google-login.test.ts",
  "src/bot/__tests__/identity-runtime.test.ts",
  "src/bot/__tests__/login-state.test.ts",
  "src/bot/__tests__/provider-identity.test.ts",
  "src/bot/broker/__tests__/managed-marker.test.ts",
  "src/bot/broker/__tests__/on-demand-broker.test.ts",
  "src/bot/broker/__tests__/singleton.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase1.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase2.test.ts",
  "src/bot/driver/squirewright/__tests__/live-share-phase3.test.ts",
  "src/bot/__tests__/xvfb-display.test.ts",
  "src/bot/driver/squirewright/__tests__/squirewright-unit.test.ts",
  "src/bot/repl/__tests__/milestone0-trust-contract.test.ts",
  "src/bot/repl/__tests__/milestone1-repl-cli.test.ts",
  "src/bot/repl/__tests__/milestone2-multisession.test.ts",
  "src/bot/repl/__tests__/milestone4-vault-router.test.ts",
  "src/bot/repl/__tests__/milestone6a-sdk-client.test.ts",
  "src/bot/__tests__/gmail-verification.test.ts",
  "src/install/__tests__/broker-service.test.ts",
];

// Every file here gates every PR and stable release. Run whole files: never
// select or shard individual test names. This keeps the narrow released-card
// output mask, single purchase approval, and credential custody in the required tier.
export const REQUIRED_PAYMENT_SAFETY_FILES = [
  "src/__tests__/tools.test.ts",
  "src/bot/__tests__/card-value-output-mask.test.ts",
  "src/bot/__tests__/card-release-approval.test.ts",
  "src/tools/__tests__/card-mutation-tools.test.ts",
  "src/tools/__tests__/credential-tools.test.ts",
  "src/tools/__tests__/fetch-credential.test.ts",
  "src/tools/__tests__/never-exposed-paths.test.ts",
];

// Pre-existing quarantine owned by vitest.config.ts.
export const QUARANTINED_FILES: string[] = [];
