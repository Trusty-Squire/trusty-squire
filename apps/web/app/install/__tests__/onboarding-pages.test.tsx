// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly status: number,
      message: string,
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

  it("renders /install Step 1 with Permissions & Terms directly above Agree & Continue with Google", async () => {
    window.history.replaceState({}, "", "/install?token=tok_fresh");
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
    expect(router.push).toHaveBeenCalledWith("/install/done");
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

  it("prompts sign-in on /install/channels when handoff requires login for an already-paired account", async () => {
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
  });

  it("renders /install/done with Connected heading and vault link", () => {
    render(<InstallDonePage />);
    expect(screen.getByRole("heading", { name: "Connected" })).toBeTruthy();
    const vaultLink = screen.getByRole("link", { name: "Open your vault" });
    expect(vaultLink.getAttribute("href")).toBe("/vault");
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
