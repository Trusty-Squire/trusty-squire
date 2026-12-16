// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
      public readonly data?: unknown,
    ) {
      super(message);
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const pairing = vi.hoisted(() => ({
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));
vi.mock("../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
}));
vi.mock("../../lib/pairing", () => ({
  pairDevice: pairing.pairDevice,
  registerEnrolledDevice: pairing.registerEnrolledDevice,
}));

import LoginPage from "../../login/page";
import InstallPage from "../page";
import InstallDonePage from "../done/page";
import InstallChannelsPage from "../channels/page";
import { encodeQrCode } from "../../components/qr-encoder";
import {
  INSTALL_CHANNELS_BRAND_STORAGE_KEY,
  INSTALL_DONE_BRAND_STORAGE_KEY,
  resolveInstallBrand,
} from "../branding";

beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState({}, "", "/");
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("daylight onboarding pages (/login, /install, /install/channels, /install/done)", () => {
  it("renders /login with bare A1 SquireMark, OAuth links, next param, and error alerts", () => {
    window.history.replaceState({}, "", "/login?error=denied&next=%2Fvault%2Fsettings");
    const { container } = render(<LoginPage />);

    expect(screen.getByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("Sign-in was cancelled.");
    expect(container.textContent).not.toContain("{ }");

    const google = screen.getByRole("link", { name: /Continue with Google/ });
    expect(google.getAttribute("href")).toBe(
      "/v1/auth/oauth/google/start?next=%2Fvault%2Fsettings",
    );
    const github = screen.getByRole("link", { name: /Continue with GitHub/ });
    expect(github.getAttribute("href")).toBe(
      "/v1/auth/oauth/github/start?next=%2Fvault%2Fsettings",
    );
  });

  it("starts on the loading screen before hydration can read the Google return URL", () => {
    window.history.replaceState({}, "", "/install?token=tok_return&claim=1");
    const html = renderToString(<InstallPage />);
    expect(html).toContain("Loading setup");
    expect(html).not.toContain("Invalid install link");
  });

  it("reports a missing install token once the browser URL is available", () => {
    window.history.replaceState({}, "", "/install");
    render(<InstallPage />);
    expect(screen.getByRole("heading", { name: "Invalid install link" })).toBeTruthy();
  });

  it.each(["", "&claim=1"])("renders /install Step 1 for a signed-out viewer (%s)", async (query) => {
    window.history.replaceState({}, "", `/install?token=tok_fresh${query}`);
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_fresh/state") {
        return Promise.resolve({ status: "pending" });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: false, identities: [] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<InstallPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Set up Trusty Squire" })).toBeTruthy(),
    );
    expect(screen.getByText("With Trusty Squire, your agent may:")).toBeTruthy();
    expect(screen.getByText("solve captchas or human challenges on your behalf")).toBeTruthy();
    expect(screen.getByText("poll your email inbox for 2FA or OTP codes")).toBeTruthy();
    expect(screen.getByText("create and use credentials")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Agree & Continue with Google/ })).toBeTruthy();
    expect(screen.queryByText(/2Captcha/i)).toBeNull();
    expect(api.apiPost).not.toHaveBeenCalled();
  });

  it("renders /install Step 2 after Google sign-in and skips GitHub into Finish", async () => {
    window.history.replaceState({}, "", "/install?token=tok_abc");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_abc/state") {
        return Promise.resolve({ status: "claimed" });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "alex@gmail.com",
          identities: ["google"],
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockResolvedValue({
      ok: true,
      handoff_url: "https://trustysquire.ai/install/channels?handoff=hf_123",
    });

    render(<InstallPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Set up Trusty Squire" })).toBeTruthy(),
    );
    expect(screen.getByText(/alex@gmail\.com/)).toBeTruthy();
    expect(screen.getByText("Add GitHub account")).toBeTruthy();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Skip & continue/ }));
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith(
        "/v1/mcp/install/tok_abc/finish",
        undefined,
        expect.any(AbortSignal),
      ),
    );
    expect(router.push).toHaveBeenCalledWith("/install/channels");
  });

  it("omits registry_enabled on /install claim after Google OAuth return so existing choices are preserved and fresh installs stay off", async () => {
    window.history.replaceState({}, "", "/install?token=tok_reg&claim=1");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_reg/state") {
        return Promise.resolve({ status: "pending", agent_identity: "claude-code" });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "alex@gmail.com",
          identities: ["google"],
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    let finishClaim!: (result: { ok: boolean }) => void;
    api.apiPost.mockReturnValueOnce(new Promise((resolve) => { finishClaim = resolve; }));

    render(<InstallPage />);
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith(
        "/v1/mcp/install/tok_reg/claim",
        expect.objectContaining({
          tos_version: "2026-12",
          consent_operator_inbox_otp: true,
          consent_captcha_solver: true,
        }),
      ),
    );
    expect(screen.queryByRole("button", { name: /Agree & Continue with Google/ })).toBeNull();
    expect(screen.getByText(/Confirming setup/)).toBeTruthy();
    const claimCall = api.apiPost.mock.calls.find(
      ([path]) => path === "/v1/mcp/install/tok_reg/claim",
    );
    expect(claimCall?.[1]).not.toHaveProperty("registry_enabled");
    finishClaim({ ok: true });
    expect(await screen.findByRole("button", { name: /Skip & continue/ })).toBeTruthy();
  });

  it("retries /install claim on 409 revision_conflict with the latest revision and leaves newer preferences untouched", async () => {
    window.history.replaceState({}, "", "/install?token=tok_conflict&claim=1");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_conflict/state") {
        return Promise.resolve({ status: "pending", agent_identity: "claude-code" });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "alex@gmail.com",
          identities: ["google"],
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost
      .mockRejectedValueOnce(
        new api.ApiError(409, "revision_conflict", {
          error: "revision_conflict",
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: false,
            revision: 4,
          },
        }),
      )
      .mockResolvedValueOnce({ ok: true });

    render(<InstallPage />);
    await waitFor(() => expect(api.apiPost).toHaveBeenCalledTimes(2));

    const firstPayload = api.apiPost.mock.calls[0]?.[1] as Record<string, unknown>;
    const retryPayload = api.apiPost.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(firstPayload).toMatchObject({
      tos_version: "2026-12",
      consent_operator_inbox_otp: true,
      consent_captcha_solver: true,
    });
    expect(retryPayload).toEqual({
      agent_identity: "claude-code",
      tos_version: "2026-12",
      consent_captcha_solver: true,
      expected_revision: 4,
    });
    expect(retryPayload).not.toHaveProperty("consent_operator_inbox_otp");
    expect(retryPayload).not.toHaveProperty("registry_enabled");
    expect(await screen.findByRole("button", { name: /Skip & continue/ })).toBeTruthy();
    expect(screen.queryByText(/revision_conflict/i)).toBeNull();
  });

  it("offers Google sign-in again when the returned session cannot claim the install", async () => {
    window.history.replaceState({}, "", "/install?token=tok_unauthorized&claim=1");
    api.apiGet.mockImplementation(async (path: string) =>
      path.endsWith("/state")
        ? { status: "pending" }
        : { signed_in: true, identities: ["google"] },
    );
    api.apiPost.mockRejectedValueOnce(new api.ApiError(401, "Unauthorized"));
    render(<InstallPage />);
    expect(await screen.findByRole("button", { name: /Agree & Continue with Google/ })).toBeTruthy();
    expect(api.apiPost).toHaveBeenCalledTimes(1);
  });

  it("exchanges handoff token on /install/channels and renders Vouchflow + Telegram QR with Email fallback", async () => {
    window.history.replaceState({}, "", "/install/channels?handoff=hf_fresh_token_123456");
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/handoff/exchange") {
        return Promise.resolve({
          ok: true,
          requires_login: false,
          account_id: "acct_1",
          email: "alex@gmail.com",
          telegram_connected: false,
          vouchflow_enrolled: false,
        });
      }
      if (path === "/v1/telegram/link") {
        return Promise.resolve({ url: "https://t.me/trusty_squire_bot?start=abc123" });
      }
      if (path === "/v1/mcp/install/handoff/phone") {
        return Promise.resolve({
          url: "https://trustysquire.ai/install/channels?handoff=hf_phone_999&mobile=1",
          requires_login: false,
        });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    pairing.pairDevice.mockResolvedValue(undefined);
    pairing.registerEnrolledDevice.mockResolvedValue(true);

    render(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /Set up approvals & alerts/ })).toBeTruthy(),
    );
    expect(window.location.search).toBe("");
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByText(/alex@gmail\.com/)).toBeTruthy();
    expect(screen.getByText(/Credential edits & deletes run automatically/)).toBeTruthy();

    await waitFor(() => {
      expect(screen.getByRole("img", { name: "QR code to connect Telegram bot" })).toBeTruthy();
      expect(screen.getByRole("img", { name: "QR code to pair your phone" })).toBeTruthy();
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Enable Face ID \/ Touch ID here/ }));
    await waitFor(() => expect(screen.getByText(/Approval device paired/)).toBeTruthy());
  });

  it("ignores a late signed-out whoami response after a successful handoff exchange", async () => {
    window.history.replaceState({}, "", "/install/channels?handoff=hf_race_token_123456");
    let resolveLateWhoami!: (v: unknown) => void;
    const lateWhoami = new Promise((resolve) => {
      resolveLateWhoami = resolve;
    });
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return lateWhoami;
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: false });
      if (path === "/v1/vouchflow/devices") return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/handoff/exchange") {
        return Promise.resolve({
          ok: true,
          requires_login: false,
          account_id: "acct_race",
          email: "race@gmail.com",
          telegram_connected: false,
          vouchflow_enrolled: false,
        });
      }
      if (path === "/v1/telegram/link") {
        return Promise.resolve({ url: "https://t.me/trusty_squire_bot?start=race1" });
      }
      if (path === "/v1/mcp/install/handoff/phone") {
        return Promise.resolve({
          url: "https://trustysquire.ai/install/channels?handoff=hf_phone_race&mobile=1",
          requires_login: false,
        });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    const { rerender } = render(<InstallChannelsPage />);
    rerender(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /Set up approvals & alerts/ })).toBeTruthy(),
    );

    // Even if an earlier signed-out whoami resolves afterward, the page stays ready.
    resolveLateWhoami({ signed_in: false, identities: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole("heading", { name: /Set up approvals & alerts/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Sign in to continue" })).toBeNull();
  });

  it("refreshes expiring phone and Telegram QR links so scanning after expiry uses fresh URLs", async () => {
    window.history.replaceState({}, "", "/install/channels?handoff=hf_qr_refresh_123456");
    let phoneMintCount = 0;
    let tgMintCount = 0;
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/handoff/exchange") {
        return Promise.resolve({
          ok: true,
          requires_login: false,
          account_id: "acct_qr",
          email: "qr@gmail.com",
          telegram_connected: false,
          vouchflow_enrolled: false,
        });
      }
      if (path === "/v1/telegram/link") {
        tgMintCount += 1;
        return Promise.resolve({
          url: `https://t.me/trusty_squire_bot?start=tg_tok_${tgMintCount}`,
          // Short expiry on first mint so auto-refresh triggers immediately.
          expires_at: new Date(Date.now() + (tgMintCount === 1 ? 50 : 900_000)).toISOString(),
        });
      }
      if (path === "/v1/mcp/install/handoff/phone") {
        phoneMintCount += 1;
        return Promise.resolve({
          url: `https://trustysquire.ai/install/channels?handoff=hf_phone_${phoneMintCount}&mobile=1`,
          expires_at: new Date(Date.now() + (phoneMintCount === 1 ? 50 : 300_000)).toISOString(),
          requires_login: false,
        });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /Set up approvals & alerts/ })).toBeTruthy(),
    );

    // Wait for automatic refresh to replace both expiring QRs with fresh tokens.
    await waitFor(() => {
      expect(phoneMintCount).toBeGreaterThanOrEqual(2);
      expect(tgMintCount).toBeGreaterThanOrEqual(2);
    });

    // Explicit Refresh QR buttons also mint fresh links on demand.
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Refresh phone QR" }));
    await user.click(screen.getByRole("button", { name: "Refresh Telegram QR" }));
    await waitFor(() => {
      expect(phoneMintCount).toBeGreaterThanOrEqual(3);
      expect(tgMintCount).toBeGreaterThanOrEqual(3);
    });
  });

  it("redirects enrolled returning accounts straight to /vault on ceremony handoff without showing Sign in to continue or channels", async () => {
    window.history.replaceState(
      {},
      "",
      "/install/channels?handoff=hf_returning_enrolled_123456&mobile=1",
    );
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/handoff/exchange") {
        return Promise.resolve({
          ok: true,
          requires_login: false,
          account_id: "acct_returning",
          email: "methoxine@gmail.com",
          telegram_connected: true,
          vouchflow_enrolled: true,
        });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<InstallChannelsPage />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/vault"));
    expect(router.replace).toHaveBeenCalledTimes(1);
    // Handoff token is stripped from history while preserving other query params.
    expect(window.location.search).toBe("?mobile=1");
    // Loading state remains visible during redirect — never flashes Sign in or Channels.
    expect(screen.getByText(/Preparing approvals & alerts/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Sign in to continue" })).toBeNull();
    expect(screen.queryByRole("heading", { name: /Set up approvals & alerts/ })).toBeNull();
    expect(api.apiGet).not.toHaveBeenCalled();
  });

  it("prompts sign-in on /install/channels when handoff requires login for an already-paired account or a different signed-in browser session", async () => {
    window.history.replaceState({}, "", "/install/channels?handoff=hf_paired_1234567890");
    api.apiPost.mockResolvedValue({
      ok: false,
      requires_login: true,
      email: "paired@gmail.com",
    });
    api.apiGet.mockResolvedValue({ signed_in: false, identities: [] });

    render(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Sign in to continue" })).toBeTruthy(),
    );
    expect(screen.getByText(/paired@gmail\.com/)).toBeTruthy();
    expect(window.location.search).toBe("");
    expect(api.apiGet).toHaveBeenCalledTimes(1);

    // A browser signed into a different account must NOT be trusted for the QR handoff.
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/install/channels?handoff=hf_paired_mismatch_123456");
    api.apiPost.mockResolvedValue({
      ok: false,
      requires_login: true,
      email: "paired@gmail.com",
    });
    api.apiGet.mockResolvedValue({
      signed_in: true,
      email: "someone-else@gmail.com",
      identities: ["google"],
    });

    render(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Sign in to continue" })).toBeTruthy(),
    );
    expect(screen.getByText(/paired@gmail\.com/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Set up approvals & alerts/ })).toBeNull();
    expect(api.apiGet).toHaveBeenCalledTimes(1);
  });

  it("renders /install/done with Connected heading and vault link", () => {
    render(<InstallDonePage />);
    expect(screen.getByRole("heading", { name: "Connected" })).toBeTruthy();
    const vaultLink = screen.getByRole("link", { name: "Open your vault" });
    expect(vaultLink.getAttribute("href")).toBe("/vault");
  });

  it("renders Plaid-style co-equal co-branding for Grunt across /install, post-OAuth claimed state, /install/channels, and /install/done", async () => {
    window.history.replaceState({}, "", "/install?token=tok_grunt");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_grunt/state") {
        return Promise.resolve({
          status: "pending",
          agent_identity: "grunt",
          app_name: "Grunt",
          app_domain: "grunt.dev",
          app_icon: null,
        });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: false, identities: [] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<InstallPage />);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "Grunt uses Trusty Squire to connect your account",
        }),
      ).toBeTruthy(),
    );
    expect(screen.getByLabelText("Grunt and Trusty Squire")).toBeTruthy();
    expect(container.querySelector('[data-partner-source="builtin"][data-partner-slug="grunt"]')).toBeTruthy();
    expect(screen.getByText("With Trusty Squire, Grunt may:")).toBeTruthy();
    expect(screen.getByText(/Trusty Squire\u2019s/)).toBeTruthy();
    expect(screen.getByText(/Protected by Trusty Squire/)).toBeTruthy();
    // Pending consent view must NOT persist branding for /install/channels or /install/done.
    expect(window.sessionStorage.getItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY)).toBeNull();
    expect(window.sessionStorage.getItem(INSTALL_DONE_BRAND_STORAGE_KEY)).toBeNull();

    // Abandoning the pending Grunt page and visiting /install/done directly renders generic copy.
    cleanup();
    render(<InstallDonePage />);
    expect(screen.getByRole("heading", { name: "Connected" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Grunt is connected" })).toBeNull();

    // Post-OAuth return (status: claimed) keeps co-branding intact without altering the GitHub step hint.
    cleanup();
    vi.clearAllMocks();
    window.history.replaceState({}, "", "/install?token=tok_grunt_claimed");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_grunt_claimed/state") {
        return Promise.resolve({
          status: "claimed",
          agent_identity: "grunt",
          app_name: "Grunt",
          app_domain: "grunt.dev",
          app_icon: null,
        });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "alex@gmail.com",
          identities: ["google"],
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    render(<InstallPage />);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "Grunt uses Trusty Squire to connect your account",
        }),
      ).toBeTruthy(),
    );
    expect(
      screen.getByText(
        "Optional — recommended so your agent can sign up for dev tools like Vercel, Railway, and Supabase.",
      ),
    ).toBeTruthy();

    // Finishing /install writes only non-sensitive branding to sessionStorage (never the raw setup token).
    api.apiPost.mockResolvedValueOnce({
      ok: true,
      handoff_url: "https://trustysquire.ai/install/channels?handoff=hf_after_finish",
    });
    const finishUser = userEvent.setup();
    await finishUser.click(screen.getByRole("button", { name: /Skip & continue/ }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/install/channels"));
    const storedChannels = window.sessionStorage.getItem(INSTALL_CHANNELS_BRAND_STORAGE_KEY);
    expect(storedChannels).toContain("Grunt");
    expect(storedChannels).not.toContain("tok_grunt_claimed");

    // /install/channels receives branding from handoff exchange and arms /install/done only on same-tab Skip for now.
    cleanup();
    vi.clearAllMocks();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/install/channels?handoff=hf_grunt_handoff_123456");
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/handoff/exchange") {
        return Promise.resolve({
          ok: true,
          requires_login: false,
          account_id: "acct_grunt",
          email: "alex@gmail.com",
          telegram_connected: false,
          vouchflow_enrolled: false,
          agent_identity: "grunt",
          app_name: "Grunt",
          app_domain: "grunt.dev",
          app_icon: null,
        });
      }
      if (path === "/v1/telegram/link") {
        return Promise.resolve({ url: "https://t.me/trusty_squire_bot?start=grunt1" });
      }
      if (path === "/v1/mcp/install/handoff/phone") {
        return Promise.resolve({
          url: "https://trustysquire.ai/install/channels?handoff=hf_phone_grunt&mobile=1",
          requires_login: false,
        });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    render(<InstallChannelsPage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /Set up approvals & alerts/ })).toBeTruthy(),
    );
    expect(screen.getByLabelText("Grunt and Trusty Squire")).toBeTruthy();
    expect(screen.getByText(/is already connected\. Pair a biometric approval device/)).toBeTruthy();
    expect(window.sessionStorage.getItem(INSTALL_DONE_BRAND_STORAGE_KEY)).toBeNull();

    // Modified clicks (Ctrl-click / Cmd-click / middle-click) leave the original tab on /install/channels
    // and must NOT arm /install/done branding for a later direct visit.
    const skipLink = screen.getByRole("link", { name: "Skip for now" });
    fireEvent.click(skipLink, { ctrlKey: true });
    fireEvent.click(skipLink, { metaKey: true });
    fireEvent.click(skipLink, { button: 1 });
    expect(window.sessionStorage.getItem(INSTALL_DONE_BRAND_STORAGE_KEY)).toBeNull();

    // Unmodified primary same-tab click on "Skip for now" arms one-time branding for /install/done.
    fireEvent.click(skipLink);
    expect(window.sessionStorage.getItem(INSTALL_DONE_BRAND_STORAGE_KEY)).toContain("Grunt");

    // /install/done consumes the armed brand once; a subsequent direct visit gets generic copy.
    cleanup();
    render(<InstallDonePage />);
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Grunt is connected" })).toBeTruthy(),
    );
    expect(screen.getByLabelText("Grunt connected to Trusty Squire")).toBeTruthy();
    expect(screen.getByText(/Head back to/)).toBeTruthy();
    expect(screen.getByText(/open your Trusty Squire vault/)).toBeTruthy();
    expect(window.sessionStorage.getItem(INSTALL_DONE_BRAND_STORAGE_KEY)).toBeNull();

    cleanup();
    render(<InstallDonePage />);
    expect(screen.getByRole("heading", { name: "Connected" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Grunt is connected" })).toBeNull();
  });

  it("enforces web-side app_icon raster allowlist, rejects C1 control chars, resists Object.prototype identities, and falls back from /api/favicon error to monogram", async () => {
    expect(resolveInstallBrand({ agent_identity: "claude-code" })?.displayName).toBe("Claude Code");
    expect(resolveInstallBrand({ agent_identity: "cursor" })?.displayName).toBe("Cursor");
    expect(resolveInstallBrand({ agent_identity: "codex" })?.displayName).toBe("Codex");
    expect(resolveInstallBrand({ agent_identity: "opencode" })?.displayName).toBe("OpenCode");
    expect(
      resolveInstallBrand({ agent_identity: "claude-code", app_name: "Custom Studio" })
        ?.displayName,
    ).toBe("Custom Studio");
    expect(resolveInstallBrand({})).toBeNull();
    // C1 Unicode control characters (e.g. U+0085 NEL, U+009F) must be rejected client-side too.
    expect(resolveInstallBrand({ app_name: "Acme\u0085Tools" })).toBeNull();
    expect(resolveInstallBrand({ agent_identity: "Acme\u009fTools" })).toBeNull();
    // Object.prototype keys like "constructor" must never match built-in apps.
    const protoBrand = resolveInstallBrand({ agent_identity: "constructor" });
    expect(protoBrand).toEqual({
      displayName: "Constructor",
      knownSlug: null,
      appDomain: null,
      appIcon: null,
      monogram: "C",
    });
    expect(resolveInstallBrand({ agent_identity: "toString" })?.knownSlug).toBeNull();
    expect(resolveInstallBrand({ agent_identity: "__proto__" })?.knownSlug).toBeNull();

    // Render agent_identity: "constructor" on /install and verify ordinary monogram + headline.
    window.history.replaceState({}, "", "/install?token=tok_constructor");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_constructor/state") {
        return Promise.resolve({
          status: "pending",
          agent_identity: "constructor",
        });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: false, identities: [] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    const ctorView = render(<InstallPage />);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "Constructor uses Trusty Squire to connect your account",
        }),
      ).toBeTruthy(),
    );
    expect(ctorView.container.querySelector('[data-partner-source="monogram"]')?.textContent).toBe(
      "C",
    );
    expect(ctorView.container.textContent).not.toContain("native code");
    cleanup();
    vi.clearAllMocks();

    // Unsafe SVG app_icon is rejected client-side; falls through to /api/favicon and onError -> monogram.
    window.history.replaceState({}, "", "/install?token=tok_acme");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_acme/state") {
        return Promise.resolve({
          status: "pending",
          agent_identity: "acme-agent",
          app_name: "Acme Agent",
          app_domain: "acme.ai",
          app_icon: "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSkvPg==",
        });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: false, identities: [] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<InstallPage />);
    await waitFor(() =>
      expect(
        screen.getByRole("heading", {
          name: "Acme Agent uses Trusty Squire to connect your account",
        }),
      ).toBeTruthy(),
    );
    const faviconImg = container.querySelector('[data-partner-source="favicon"] img');
    expect(faviconImg).toBeTruthy();
    expect(faviconImg?.getAttribute("src")).toBe("/api/favicon?domain=acme.ai");

    fireEvent.error(faviconImg!);
    await waitFor(() => {
      const mono = container.querySelector('[data-partner-source="monogram"]');
      expect(mono?.textContent).toBe("A");
    });

    // Validated PNG app_icon takes top priority over built-in marks.
    cleanup();
    vi.clearAllMocks();
    const validPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    window.history.replaceState({}, "", "/install?token=tok_png");
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/tok_png/state") {
        return Promise.resolve({
          status: "pending",
          agent_identity: "grunt",
          app_name: "Grunt",
          app_icon: validPng,
        });
      }
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: false, identities: [] });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    const pngView = render(<InstallPage />);
    await waitFor(() =>
      expect(pngView.container.querySelector('[data-partner-source="icon"] img')).toBeTruthy(),
    );
    expect(
      pngView.container.querySelector('[data-partner-source="icon"] img')?.getAttribute("src"),
    ).toBe(validPng);
  });

  it("encodes valid square QR matrices for Telegram and handoff URLs", () => {
    const tgQr = encodeQrCode("https://t.me/trusty_squire_bot?start=0123456789abcdef0123456789abcdef");
    expect(tgQr.size).toBeGreaterThanOrEqual(29);
    expect(tgQr.modules.length).toBe(tgQr.size);
    // Top-left 7x7 finder outer corners are dark.
    expect(tgQr.modules[0]![0]).toBe(true);
    expect(tgQr.modules[0]![6]).toBe(true);
    expect(tgQr.modules[6]![0]).toBe(true);
    expect(tgQr.modules[6]![6]).toBe(true);
  });
});
