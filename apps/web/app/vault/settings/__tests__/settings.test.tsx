// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
  timeAgo: () => "2d ago",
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
  timeAgo: api.timeAgo,
}));
vi.mock("../../../lib/pairing", () => pairing);

import SettingsPage from "../page";

const LOCAL_DEVICE_TOKEN = "vf_local_browser_token_abc123";
const LOCAL_DEVICE_HASH = createHash("sha256").update(LOCAL_DEVICE_TOKEN, "utf8").digest("hex");
const OTHER_DEVICE_HASH = createHash("sha256").update("vf_other_device_xyz999", "utf8").digest("hex");

let devicesResponse: Array<{
  id: string;
  token_suffix: string;
  first_seen_at: string;
  last_seen_at: string;
}>;

beforeEach(() => {
  vi.clearAllMocks();
  devicesResponse = [
    {
      id: LOCAL_DEVICE_HASH,
      token_suffix: "abc123",
      first_seen_at: "2026-07-20T12:00:00.000Z",
      last_seen_at: "2026-07-23T12:00:00.000Z",
    },
  ];
  pairing.getPairingState.mockResolvedValue({ enrolled: true, deviceId: LOCAL_DEVICE_TOKEN });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.registerEnrolledDevice.mockResolvedValue(true);
  api.apiDelete.mockResolvedValue(undefined);
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
    if (path === "/v1/vouchflow/devices") return Promise.resolve({ devices: devicesResponse });
    if (path === "/v1/auth/whoami") {
      return Promise.resolve({
        signed_in: true,
        email: "lunchbox@gmail.com",
        display_name: "lunchboxfortwo",
        identities: ["google"],
      });
    }
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
    if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
    if (path === "/v1/vault/e2e") return Promise.resolve([]);
    if (path === "/v1/vault/audit?limit=50") return Promise.resolve({ events: [] });
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
});

afterEach(() => {
  cleanup();
});

describe("Connections & Settings Console v4", () => {
  it("renders Telegram, biometric passkey, shipped external PM copy without keychain footnote, and OAuth identities", async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("Connected")).toBeTruthy());
    expect(screen.getByText("Passkey enrolled")).toBeTruthy();
    expect(screen.getByText("1Password")).toBeTruthy();
    expect(screen.getByText("Bitwarden")).toBeTruthy();
    expect(screen.getByText("Google Password Manager")).toBeTruthy();

    // Shipped broker routing copy for 1Password & Bitwarden, no obsolete keychain footnote.
    expect(screen.getByText("Host-local · op://")).toBeTruthy();
    expect(screen.getByText("Host-local · bw://")).toBeTruthy();
    expect(screen.queryByText(/macOS Keychain/i)).toBeNull();
    expect(screen.queryByText(/keychain:\/\//i)).toBeNull();
    expect(screen.queryByText(/Not yet in broker/i)).toBeNull();

    // Google linked, GitHub not linked with real OAuth start link
    expect(screen.getByText("Linked")).toBeTruthy();
    expect(screen.getByText("Not linked")).toBeTruthy();
    const ghLink = screen.getByRole("link", { name: "Link GitHub" });
    expect(ghLink.getAttribute("href")).toBe("/v1/auth/oauth/github/start?next=/vault/settings");

    // Expand 1Password setup guide drawer — verified host-local op:// routing
    const user = userEvent.setup();
    const guideBtns = screen.getAllByRole("button", { name: "Setup guide" });
    await user.click(guideBtns[0]!);
    expect(screen.getByText(/op signin/)).toBeTruthy();
    expect(screen.getByText(/npx @trusty-squire\/mcp connect/)).toBeTruthy();
    expect(screen.getByText(/op:\/\/<vault>\/<item>/)).toBeTruthy();
  });

  it("disconnects Telegram via DELETE /v1/telegram/link", async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Disconnect" })).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Disconnect" }));

    await waitFor(() => expect(api.apiDelete).toHaveBeenCalledWith("/v1/telegram/link"));
    expect(screen.getByText("Not connected")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
    expect(screen.getByRole("button", { name: "Connect Telegram" })).toBeTruthy();
  });

  it("tags this browser via SHA-256 and disables Remove on the last enrolled device", async () => {
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("···abc123")).toBeTruthy());
    await waitFor(() => expect(screen.getByText("This browser")).toBeTruthy());

    const removeBtn = screen.getByRole("button", { name: "Remove device ending in abc123" });
    expect((removeBtn as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText("Enroll another browser before removing your last passkey device."),
    ).toBeTruthy();
  });

  it("removes a biometric device when 2+ devices are enrolled", async () => {
    devicesResponse = [
      {
        id: LOCAL_DEVICE_HASH,
        token_suffix: "abc123",
        first_seen_at: "2026-07-20T12:00:00.000Z",
        last_seen_at: "2026-07-23T12:00:00.000Z",
      },
      {
        id: OTHER_DEVICE_HASH,
        token_suffix: "xyz999",
        first_seen_at: "2026-07-19T12:00:00.000Z",
        last_seen_at: "2026-07-22T12:00:00.000Z",
      },
    ];
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("···xyz999")).toBeTruthy());

    const removeOther = screen.getByRole("button", { name: "Remove device ending in xyz999" });
    expect((removeOther as HTMLButtonElement).disabled).toBe(false);

    const user = userEvent.setup();
    await user.click(removeOther);

    await waitFor(() =>
      expect(api.apiDelete).toHaveBeenCalledWith(`/v1/vouchflow/devices/${OTHER_DEVICE_HASH}`),
    );
    expect(screen.queryByText("···xyz999")).toBeNull();
    // Remaining single device now has Remove disabled.
    const removeRemaining = screen.getByRole("button", {
      name: "Remove device ending in abc123",
    });
    expect((removeRemaining as HTMLButtonElement).disabled).toBe(true);
  });

  it("enrolls and claims this browser passkey via pairDevice + registerEnrolledDevice", async () => {
    pairing.getPairingState
      .mockResolvedValueOnce({ enrolled: false, deviceId: null })
      .mockResolvedValue({ enrolled: true, deviceId: LOCAL_DEVICE_TOKEN });
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("Not enrolled")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Enroll this browser" }));

    await waitFor(() => expect(pairing.pairDevice).toHaveBeenCalledWith({ forceNew: false }));
    expect(pairing.registerEnrolledDevice).toHaveBeenCalled();
    expect(screen.getByText("Passkey enrolled")).toBeTruthy();
  });
});
