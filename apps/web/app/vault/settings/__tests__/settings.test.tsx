// @vitest-environment happy-dom
import { StrictMode } from "react";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status: number;
    data?: unknown;
    constructor(status: number, message: string, data?: unknown) {
      super(message);
      this.status = status;
      this.data = data;
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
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
  apiPut: api.apiPut,
  apiDelete: api.apiDelete,
  timeAgo: api.timeAgo,
}));
vi.mock("../../../lib/pairing", () => pairing);

import SettingsPage from "../page";

const LOCAL_DEVICE_TOKEN = "vf_local_browser_token_abc123";
const LOCAL_DEVICE_HASH = createHash("sha256").update(LOCAL_DEVICE_TOKEN, "utf8").digest("hex");
const OTHER_DEVICE_HASH = createHash("sha256").update("vf_other_device_xyz999", "utf8").digest("hex");
const LOCAL_DEVICE = {
  id: LOCAL_DEVICE_HASH,
  token_suffix: "abc123",
  first_seen_at: "2026-07-20T12:00:00.000Z",
  last_seen_at: "2026-07-23T12:00:00.000Z",
};
const OTHER_DEVICE = { ...LOCAL_DEVICE, id: OTHER_DEVICE_HASH, token_suffix: "xyz999" };
const LAST_DEVICE_HINT = "Enroll another device before removing your last enrolled device.";
let devicesResponse: Array<typeof LOCAL_DEVICE>;
let devicesLoadError: Error | null;
let proxyResponse: {
  configured: boolean;
  display_server: string | null;
  has_credentials: boolean;
};
let prefsResponse: {
  preferences: {
    registry_enabled: boolean;
    consent_operator_inbox_otp: boolean;
    revision: number;
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  devicesResponse = [LOCAL_DEVICE];
  devicesLoadError = null;
  proxyResponse = { configured: false, display_server: null, has_credentials: false };
  prefsResponse = {
    preferences: {
      registry_enabled: false,
      consent_operator_inbox_otp: true,
      revision: 2,
    },
  };
  pairing.getPairingState.mockResolvedValue({ enrolled: true, deviceId: LOCAL_DEVICE_TOKEN });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.registerEnrolledDevice.mockResolvedValue(true);
  api.apiDelete.mockResolvedValue(undefined);
  api.apiPut.mockResolvedValue({
    configured: true,
    display_server: "socks5://donymac:1080",
    has_credentials: false,
  });
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
    if (path === "/v1/account/proxy") return Promise.resolve(proxyResponse);
    if (path === "/v1/mcp/install/preferences") return Promise.resolve(prefsResponse);
    if (path === "/v1/vouchflow/devices") {
      return devicesLoadError === null
        ? Promise.resolve(devicesResponse)
        : Promise.reject(devicesLoadError);
    }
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
  vi.unstubAllEnvs();
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/vault/settings");
});

describe("Console Settings", () => {
  it("ignores external setup links and omits routing copy by default", async () => {
    window.history.replaceState(null, "", "/vault/settings?pm=onepassword");
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    render(<SettingsPage />);
    await screen.findByText("Enrolled");
    expect(document.getElementById("pm-section")).toBeNull();
    expect(screen.queryByText(/external password manager routing/i)).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
  });

  it("renders Telegram, biometric passkey, shipped external PM copy without keychain footnote, and OAuth identities", async () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_THIRD_PARTY_VAULTS", "YeS");
    render(<SettingsPage />);
    await waitFor(() => expect(screen.getByText("Connected")).toBeTruthy());
    expect(screen.getByRole("heading", { name: "Vouchflow Biometric Approval" })).toBeTruthy();
    expect(screen.getByText("1Password")).toBeTruthy();
    expect(screen.getByText("Bitwarden")).toBeTruthy();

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

  it("marks the matching device enrolled, hides enrollment, and protects the last device", async () => {
    render(<SettingsPage />);
    await screen.findByText("Enrolled");
    const list = screen.getByRole("list", { name: "Enrolled devices (1)" });
    expect(within(list).getByText("···abc123")).toBeTruthy();
    expect(within(list).getByText("This device")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /enroll this (device|browser)/i })).toBeNull();

    const removeBtn = within(list).getByRole("button", { name: "Remove device ending in abc123" });
    expect((removeBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(LAST_DEVICE_HINT)).toBeTruthy();
  });

  it.each([
    { removed: OTHER_DEVICE, remaining: LOCAL_DEVICE, status: "Enrolled" },
    { removed: LOCAL_DEVICE, remaining: OTHER_DEVICE, status: "Not enrolled" },
  ])(
    "removes device ending in $removed.token_suffix and shows $status",
    async ({ removed, remaining, status }) => {
      devicesResponse = [LOCAL_DEVICE, OTHER_DEVICE];
      render(<SettingsPage />);
      await screen.findByText("Enrolled");

      const remove = screen.getByRole("button", { name: `Remove device ending in ${removed.token_suffix}` });
      expect((remove as HTMLButtonElement).disabled).toBe(false);

      await userEvent.setup().click(remove);

      await screen.findByRole("list", { name: "Enrolled devices (1)" });
      expect(api.apiDelete).toHaveBeenCalledWith(`/v1/vouchflow/devices/${removed.id}`);
      expect(screen.queryByText(`···${removed.token_suffix}`)).toBeNull();
      expect(screen.getByText(status)).toBeTruthy();
      expect(Boolean(screen.queryByRole("button", { name: "Enroll this device" }))).toBe(
        removed === LOCAL_DEVICE,
      );
      const removeRemaining = screen.getByRole("button", {
        name: `Remove device ending in ${remaining.token_suffix}`,
      });
      expect((removeRemaining as HTMLButtonElement).disabled).toBe(true);
    },
  );

  it("reports the last-device conflict and refreshes the enrolled device list", async () => {
    devicesResponse = [LOCAL_DEVICE, OTHER_DEVICE];
    api.apiDelete.mockImplementationOnce(async () => {
      devicesResponse = [LOCAL_DEVICE];
      throw new api.ApiError(409, "last_device");
    });
    render(<SettingsPage />);
    await userEvent.setup().click(await screen.findByRole("button", {
      name: "Remove device ending in abc123",
    }));

    expect((await screen.findByRole("alert")).textContent).toBe(LAST_DEVICE_HINT);
    expect(screen.getByRole("list", { name: "Enrolled devices (1)" })).toBeTruthy();
    expect((screen.getByRole("button", {
      name: "Remove device ending in abc123",
    }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    { enrolled: false, device: "a new device" },
    { enrolled: true, device: "a locally enrolled device missing from the account" },
  ])("enrolls $device on the account", async ({ enrolled }) => {
    devicesResponse = enrolled ? [OTHER_DEVICE] : [];
    pairing.getPairingState.mockResolvedValueOnce({
      enrolled,
      deviceId: enrolled ? LOCAL_DEVICE_TOKEN : null,
    });
    pairing.registerEnrolledDevice.mockImplementationOnce(async () => {
      devicesResponse = [LOCAL_DEVICE, ...devicesResponse];
      return true;
    });
    render(<SettingsPage />);
    await screen.findByText("Not enrolled");
    await userEvent.setup().click(screen.getByRole("button", { name: "Enroll this device" }));

    await screen.findByText("Enrolled");
    expect(pairing.pairDevice).toHaveBeenCalledWith({ forceNew: false });
    expect(pairing.registerEnrolledDevice).toHaveBeenCalledWith();
    expect(screen.queryByRole("button", { name: "Enroll this device" })).toBeNull();
  });

  it("shows the device-list error without assigning account status to the local passkey", async () => {
    devicesLoadError = new Error("Device list unavailable");
    render(<SettingsPage />);
    expect((await screen.findByRole("alert")).textContent).toBe("Device list unavailable");
    expect(screen.queryByText("Enrolled")).toBeNull();
    expect(screen.queryByText("Not enrolled")).toBeNull();
    expect(screen.queryByRole("button", { name: /enroll this (device|browser)/i })).toBeNull();
  });

  it("ignores the old Google Password Manager deep link", async () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_THIRD_PARTY_VAULTS", "YeS");
    window.history.replaceState(null, "", "/vault/settings?pm=google-passwords");
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    render(<SettingsPage />);
    await screen.findByText("Enrolled");
    const passwordManagers = within(screen.getByRole("region", { name: "External Password Managers" }));
    expect(passwordManagers.getByText("Squire Vault")).toBeTruthy();
    expect(passwordManagers.queryByText(/Google Passwords|Google Password Manager/i)).toBeNull();
    expect(document.getElementById("pm-google-passwords")).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    for (const guide of passwordManagers.getAllByRole("button", { name: "Setup guide" })) {
      expect(guide.getAttribute("aria-expanded")).toBe("false");
    }
  });

  it("saves, displays redacted credentials, reports validation errors, and clears Browser Proxy", async () => {
    render(<SettingsPage />);
    const proxySection = within(screen.getByRole("region", { name: "Browser Proxy" }));
    await proxySection.findByText("Direct");
    expect(proxySection.queryByRole("button", { name: "Clear" })).toBeNull();

    const user = userEvent.setup();
    const input = proxySection.getByLabelText("Browser proxy URL") as HTMLInputElement;

    // 1. Validation error from PUT /v1/account/proxy renders inline alert.
    api.apiPut.mockRejectedValueOnce(
      new api.ApiError(400, "Invalid proxy URL. Include a scheme and host."),
    );
    await user.type(input, "donymac:1080");
    await user.click(proxySection.getByRole("button", { name: "Save" }));
    expect((await proxySection.findByRole("alert")).textContent).toContain("Invalid proxy URL");

    // 2. Successful PUT saves credentialed proxy, displays redacted server, and clears input.
    api.apiPut.mockResolvedValueOnce({
      configured: true,
      display_server: "http://donymac:8080",
      has_credentials: true,
    });
    await user.clear(input);
    await user.type(input, "http://alice:super-secret@donymac:8080");
    await user.click(proxySection.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(api.apiPut).toHaveBeenCalledWith("/v1/account/proxy", {
        proxy_url: "http://alice:super-secret@donymac:8080",
      }),
    );
    await proxySection.findByText("Configured");
    expect(proxySection.getByText("http://donymac:8080")).toBeTruthy();
    expect(proxySection.getByText(/\(authenticated\)/)).toBeTruthy();
    expect(input.value).toBe("");
    expect(document.body.textContent ?? "").not.toContain("super-secret");

    // 3. Clicking Clear calls DELETE /v1/account/proxy and returns to Direct.
    await user.click(proxySection.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(api.apiDelete).toHaveBeenCalledWith("/v1/account/proxy"));
    await proxySection.findByText("Direct");
    expect(proxySection.queryByRole("button", { name: "Clear" })).toBeNull();
  });

  it("shows an unknown state while loading or after a load failure and ignores stale GETs after a save", async () => {
    let resolveInitialGet!: (value: typeof proxyResponse) => void;
    const pendingInitialGet = new Promise<typeof proxyResponse>((resolve) => {
      resolveInitialGet = resolve;
    });

    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/account/proxy") return pendingInitialGet;
      if (path === "/v1/mcp/install/preferences") return Promise.resolve(prefsResponse);
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
      if (path === "/v1/vouchflow/devices") return Promise.resolve(devicesResponse);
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

    render(<SettingsPage />);
    const proxySection = within(screen.getByRole("region", { name: "Browser Proxy" }));

    // While initial GET is in flight, must NOT claim Direct.
    expect(proxySection.getByText("Loading…")).toBeTruthy();
    expect(proxySection.queryByText("Direct")).toBeNull();
    expect(proxySection.queryByText(/connect directly/i)).toBeNull();

    // Save a proxy BEFORE the slow initial GET resolves.
    api.apiPut.mockResolvedValueOnce({
      configured: true,
      display_server: "socks5h://donymac:1080",
      has_credentials: false,
    });
    const user = userEvent.setup();
    await user.type(proxySection.getByLabelText("Browser proxy URL"), "socks5h://donymac:1080");
    await user.click(proxySection.getByRole("button", { name: "Save" }));

    await proxySection.findByText("Configured");
    expect(proxySection.getByText("socks5h://donymac:1080")).toBeTruthy();
    expect(proxySection.getByRole("button", { name: "Clear" })).toBeTruthy();

    // Now release the stale earlier GET returning Direct — must NOT clobber Configured or hide Clear!
    resolveInitialGet({ configured: false, display_server: null, has_credentials: false });
    await Promise.resolve();
    await Promise.resolve();

    expect(proxySection.getByText("Configured")).toBeTruthy();
    expect(proxySection.queryByText("Direct")).toBeNull();
    expect(proxySection.getByRole("button", { name: "Clear" })).toBeTruthy();

    // Verify load failure renders Unknown state + alert (not Direct).
    cleanup();
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/account/proxy") return Promise.reject(new Error("Proxy service offline"));
      if (path === "/v1/mcp/install/preferences") return Promise.resolve(prefsResponse);
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
      if (path === "/v1/vouchflow/devices") return Promise.resolve(devicesResponse);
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

    render(<SettingsPage />);
    const failedProxySection = within(screen.getByRole("region", { name: "Browser Proxy" }));
    expect((await failedProxySection.findByRole("alert")).textContent).toBe("Proxy service offline");
    expect(failedProxySection.getByText("Unknown")).toBeTruthy();
    expect(failedProxySection.queryByText("Direct")).toBeNull();
    expect(failedProxySection.queryByText(/connect directly/i)).toBeNull();
  });

  it("preserves the existing proxy and Clear button when an invalid save fails while initial GET is still pending", async () => {
    let resolveInitialGet!: (value: typeof proxyResponse) => void;
    const pendingInitialGet = new Promise<typeof proxyResponse>((resolve) => {
      resolveInitialGet = resolve;
    });

    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/account/proxy") return pendingInitialGet;
      if (path === "/v1/mcp/install/preferences") return Promise.resolve(prefsResponse);
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
      if (path === "/v1/vouchflow/devices") return Promise.resolve(devicesResponse);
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

    render(<SettingsPage />);
    const proxySection = within(screen.getByRole("region", { name: "Browser Proxy" }));
    expect(proxySection.getByText("Loading…")).toBeTruthy();

    // Submit an invalid URL while initial GET is still in flight.
    api.apiPut.mockRejectedValueOnce(
      new api.ApiError(400, "Invalid proxy URL. Include a scheme and host."),
    );
    const user = userEvent.setup();
    await user.type(proxySection.getByLabelText("Browser proxy URL"), "donymac:1080");
    await user.click(proxySection.getByRole("button", { name: "Save" }));
    expect((await proxySection.findByRole("alert")).textContent).toContain("Invalid proxy URL");

    // Now the initial GET finishes with an existing configured proxy.
    resolveInitialGet({
      configured: true,
      display_server: "socks5://donymac:1080",
      has_credentials: false,
    });

    await proxySection.findByText("Configured");
    expect(proxySection.getByText("socks5://donymac:1080")).toBeTruthy();
    expect(proxySection.getByRole("button", { name: "Clear" })).toBeTruthy();
    // Validation error from the rejected save stays visible!
    expect(proxySection.getByRole("alert").textContent).toContain("Invalid proxy URL");
  });

  it("loads and toggles Playbook publishing and Gmail OTP preferences via /v1/mcp/install/preferences", async () => {
    render(<SettingsPage />);
    const prefsSection = within(
      screen.getByRole("region", { name: "Playbooks & Verification" }),
    );

    const publishSwitch = prefsSection.getByRole("switch", { name: "Playbook publishing" });
    const otpSwitch = prefsSection.getByRole("switch", {
      name: "Gmail OTP & verification links",
    });

    await waitFor(() => {
      expect((publishSwitch as HTMLButtonElement).disabled).toBe(false);
      expect(publishSwitch.getAttribute("aria-checked")).toBe("false");
      expect(otpSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(prefsSection.getByText("Off")).toBeTruthy();
    expect(prefsSection.getByText("Enabled")).toBeTruthy();

    const user = userEvent.setup();

    // Enable Playbook publishing
    api.apiPut.mockResolvedValueOnce({
      ok: true,
      revision: 3,
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: 3,
      },
    });
    await user.click(publishSwitch);
    await waitFor(() =>
      expect(api.apiPut).toHaveBeenCalledWith("/v1/mcp/install/preferences", {
        expected_revision: 2,
        registry_enabled: true,
      }),
    );
    await waitFor(() => expect(publishSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByRole("status").textContent).toContain("Playbook publishing enabled.");

    // Turn off Gmail OTP & verification links
    api.apiPut.mockResolvedValueOnce({
      ok: true,
      revision: 4,
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: false,
        revision: 4,
      },
    });
    await user.click(otpSwitch);
    await waitFor(() =>
      expect(api.apiPut).toHaveBeenCalledWith("/v1/mcp/install/preferences", {
        expected_revision: 3,
        consent_operator_inbox_otp: false,
      }),
    );
    await waitFor(() => expect(otpSwitch.getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByRole("status").textContent).toContain(
      "Gmail OTP & verification links turned off.",
    );
  });

  it("retries once on 409 revision_conflict with fresh revision and surfaces an alert on repeated conflict or error", async () => {
    render(<SettingsPage />);
    const prefsSection = within(
      screen.getByRole("region", { name: "Playbooks & Verification" }),
    );
    const publishSwitch = prefsSection.getByRole("switch", { name: "Playbook publishing" });
    const otpSwitch = prefsSection.getByRole("switch", {
      name: "Gmail OTP & verification links",
    });

    await waitFor(() => expect((publishSwitch as HTMLButtonElement).disabled).toBe(false));
    const user = userEvent.setup();

    // 1. Single 409 conflict: updates from err.data.preferences and retries once with fresh revision.
    api.apiPut
      .mockRejectedValueOnce(
        new api.ApiError(409, "revision_conflict", {
          error: "revision_conflict",
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: false,
            revision: 7,
          },
        }),
      )
      .mockResolvedValueOnce({
        ok: true,
        revision: 8,
        preferences: {
          registry_enabled: true,
          consent_operator_inbox_otp: false,
          revision: 8,
        },
      });

    await user.click(publishSwitch);

    await waitFor(() => expect(api.apiPut).toHaveBeenCalledTimes(2));
    expect(api.apiPut).toHaveBeenNthCalledWith(1, "/v1/mcp/install/preferences", {
      expected_revision: 2,
      registry_enabled: true,
    });
    expect(api.apiPut).toHaveBeenNthCalledWith(2, "/v1/mcp/install/preferences", {
      expected_revision: 7,
      registry_enabled: true,
    });
    expect(publishSwitch.getAttribute("aria-checked")).toBe("true");
    expect(otpSwitch.getAttribute("aria-checked")).toBe("false");
    expect(prefsSection.queryByRole("alert")).toBeNull();

    // 2. Second consecutive 409 shows inline alert and preserves latest server state.
    api.apiPut
      .mockRejectedValueOnce(
        new api.ApiError(409, "revision_conflict", {
          error: "revision_conflict",
          preferences: {
            registry_enabled: true,
            consent_operator_inbox_otp: false,
            revision: 9,
          },
        }),
      )
      .mockRejectedValueOnce(
        new api.ApiError(409, "revision_conflict", {
          error: "revision_conflict",
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: true,
            revision: 10,
          },
        }),
      );

    await user.click(publishSwitch);
    expect((await prefsSection.findByRole("alert")).textContent).toContain(
      "Settings changed in another tab or device",
    );
    expect(publishSwitch.getAttribute("aria-checked")).toBe("false");
    expect(otpSwitch.getAttribute("aria-checked")).toBe("true");

    // 3. Non-409 error shows inline alert and preserves current server state.
    api.apiPut.mockRejectedValueOnce(new api.ApiError(500, "Preferences store unavailable"));
    await user.click(publishSwitch);
    expect((await prefsSection.findByRole("alert")).textContent).toBe(
      "Preferences store unavailable",
    );
    expect(publishSwitch.getAttribute("aria-checked")).toBe("false");
  });

  it("shows loading/unknown states and ignores a slow earlier preferences GET after a toggle save", async () => {
    let resolveFirstGet!: (value: typeof prefsResponse) => void;
    const firstGet = new Promise<typeof prefsResponse>((resolve) => {
      resolveFirstGet = resolve;
    });
    let prefsGetCount = 0;

    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/preferences") {
        prefsGetCount += 1;
        if (prefsGetCount === 1) return firstGet;
        return Promise.resolve({
          preferences: {
            registry_enabled: false,
            consent_operator_inbox_otp: true,
            revision: 5,
          },
        });
      }
      if (path === "/v1/account/proxy") return Promise.resolve(proxyResponse);
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
      if (path === "/v1/vouchflow/devices") return Promise.resolve(devicesResponse);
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

    render(
      <StrictMode>
        <SettingsPage />
      </StrictMode>,
    );
    const prefsSection = within(
      screen.getByRole("region", { name: "Playbooks & Verification" }),
    );
    const publishSwitch = prefsSection.getByRole("switch", { name: "Playbook publishing" });
    await waitFor(() => expect((publishSwitch as HTMLButtonElement).disabled).toBe(false));

    // Toggle and save Playbook publishing ON while first GET is still unresolved.
    api.apiPut.mockResolvedValueOnce({
      ok: true,
      revision: 6,
      preferences: {
        registry_enabled: true,
        consent_operator_inbox_otp: true,
        revision: 6,
      },
    });
    await userEvent.setup().click(publishSwitch);
    await waitFor(() => expect(publishSwitch.getAttribute("aria-checked")).toBe("true"));

    // Resolve the stale first GET with registry_enabled: false — must NOT overwrite saved state!
    resolveFirstGet({
      preferences: {
        registry_enabled: false,
        consent_operator_inbox_otp: false,
        revision: 1,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(publishSwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      prefsSection
        .getByRole("switch", { name: "Gmail OTP & verification links" })
        .getAttribute("aria-checked"),
    ).toBe("true");

    // Verify load failure renders Unknown state + alert with disabled switches.
    cleanup();
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/mcp/install/preferences") {
        return Promise.reject(new Error("Preferences offline"));
      }
      if (path === "/v1/account/proxy") return Promise.resolve(proxyResponse);
      if (path === "/v1/telegram/status") return Promise.resolve({ connected: true });
      if (path === "/v1/vouchflow/devices") return Promise.resolve(devicesResponse);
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

    render(<SettingsPage />);
    const failedSection = within(
      screen.getByRole("region", { name: "Playbooks & Verification" }),
    );
    expect((await failedSection.findByRole("alert")).textContent).toBe("Preferences offline");
    expect(failedSection.getAllByText("Unknown")).toHaveLength(2);
    expect(
      (failedSection.getByRole("switch", { name: "Playbook publishing" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});
