// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const pairing = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn(),
  isPasskeyRecoveryRequired: vi.fn(() => false),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/vault/settings",
}));
vi.mock("../../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
  apiDelete: api.apiDelete,
}));
vi.mock("../../../lib/pairing", () => pairing);

import SettingsPage from "../page";

beforeEach(() => {
  vi.clearAllMocks();
  pairing.getPairingState.mockResolvedValue({ enrolled: true, deviceId: "dev_1" });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.registerEnrolledDevice.mockResolvedValue(true);
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
    if (path === "/v1/auth/whoami") {
      return Promise.resolve({
        signed_in: true,
        email: "lunchbox@gmail.com",
        display_name: "lunchboxfortwo",
        identities: ["google"],
      });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
});

afterEach(() => {
  cleanup();
});

describe("Connections & Settings Console v4", () => {
  it("renders Telegram, biometric passkey, honest external PM guides, and OAuth identities", async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("Connected")).toBeTruthy());
    expect(screen.getByText("Passkey enrolled")).toBeTruthy();
    expect(screen.getByText("1Password")).toBeTruthy();
    expect(screen.getByText("Bitwarden")).toBeTruthy();
    expect(screen.getByText("Google Password Manager")).toBeTruthy();
    expect(screen.getByText(/macOS Keychain/)).toBeTruthy();

    // Google linked, GitHub not linked with real OAuth start link
    expect(screen.getByText("Linked")).toBeTruthy();
    expect(screen.getByText("Not linked")).toBeTruthy();
    const ghLink = screen.getByRole("link", { name: "Link GitHub" });
    expect(ghLink.getAttribute("href")).toBe("/v1/auth/oauth/github/start?next=/vault/settings");

    // Expand 1Password setup guide drawer — verified host CLI only, honest broker status
    const user = userEvent.setup();
    const guideBtns = screen.getAllByRole("button", { name: "Setup guide" });
    await user.click(guideBtns[0]!);
    expect(screen.getByText(/op signin/)).toBeTruthy();
    expect(screen.getByText(/npx @trusty-squire\/mcp connect/)).toBeTruthy();
    expect(screen.queryByText(/vault\.login/)).toBeNull();
    expect(screen.queryByText(/vault\.fetch/)).toBeNull();
  });

  it("enrolls and claims this browser passkey via pairDevice + registerEnrolledDevice", async () => {
    pairing.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("Not enrolled")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Enroll this browser" }));

    await waitFor(() => expect(pairing.pairDevice).toHaveBeenCalledWith({ forceNew: false }));
    expect(pairing.registerEnrolledDevice).toHaveBeenCalled();
    expect(screen.getByText("Passkey enrolled")).toBeTruthy();
  });
});
