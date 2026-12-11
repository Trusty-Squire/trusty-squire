// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const mandate = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  registerEnrolledDevice: vi.fn(),
  signPayload: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/vault",
  useParams: () => ({}),
}));

vi.mock("../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
  apiPatch: api.apiPatch,
  apiDelete: api.apiDelete,
  timeAgo: () => "1d ago",
}));

vi.mock("../../lib/pairing", () => ({
  approvalErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error ? err.message : fallback,
  getPairingState: mandate.getPairingState,
  registerEnrolledDevice: mandate.registerEnrolledDevice,
}));
vi.mock("../../lib/vouchflow", () => ({
  getVouchflow: () => ({ signPayload: mandate.signPayload }),
}));

import VaultPage from "../page";

const FULL_CARD = {
  id: "card_a",
  label: "Personal",
  brand: "Visa",
  last4: "4242",
  createdAt: "2026-07-01T00:00:00.000Z",
};
const LEGACY_CARD = {
  id: "card_legacy",
  label: "Old card",
  brand: null,
  last4: null,
  createdAt: "2026-06-01T00:00:00.000Z",
};
const SAMPLE_CRED = {
  id: "cred_a",
  reference: "vault://acct/sub/cred_a",
  service: "OpenAI",
  label: "default",
  field_names: ["value"],
  key_name: null,
  type: "api_key",
  allowed_hosts: ["api.openai.com"],
  auth_strategy: null,
  login_hosts: [],
  favicon_domain: "openai.com",
  created_at: "2026-07-01T00:00:00.000Z",
  last_retrieved_at: null,
  retrieval_count: 0,
  rotated_at: null,
  last_changed_at: "2026-07-01T00:00:00.000Z",
  age_days: 1,
  stale: false,
};

function mockLists(cards: unknown[], creds: unknown[] = []) {
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/auth/whoami") {
      return Promise.resolve({
        signed_in: true,
        email: "user@example.test",
        display_name: "Test User",
        identities: ["google"],
      });
    }
    if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: creds });
    if (path === "/v1/vault/e2e") return Promise.resolve(cards);
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mandate.getPairingState.mockResolvedValue({ enrolled: true, deviceId: "dev_1" });
  mandate.registerEnrolledDevice.mockResolvedValue(true);
  mandate.signPayload.mockResolvedValue({ assertion: "signed-mandate" });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe("vault console v4 — Payment Cards & Credentials", () => {
  it("renders Payment Cards above Credentials", async () => {
    mockLists([FULL_CARD], [SAMPLE_CRED]);
    const { container } = render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Payment Cards")).toBeTruthy());
    const text = container.textContent ?? "";
    expect(text.indexOf("Payment Cards")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Payment Cards")).toBeLessThan(text.indexOf("Credentials"));
  });

  it("renders a full card row with brand + last4 and label tag", async () => {
    mockLists([FULL_CARD]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());
    expect(screen.getByText(/Visa •••• 4242/)).toBeTruthy();
  });

  it("renders a legacy card row with the re-add nudge, not a fake last4", async () => {
    mockLists([LEGACY_CARD]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Old card")).toBeTruthy());
    expect(screen.getByText(/Re-add to show/)).toBeTruthy();
  });

  it("shows an actionable empty-cards state, not a bare 'No saved cards.'", async () => {
    mockLists([]);
    render(<VaultPage />);
    await waitFor(() =>
      expect(
        screen.getByText("No card yet — add one so agents can pay on your behalf."),
      ).toBeTruthy(),
    );
    const link = screen.getByRole("link", { name: "Add card" });
    expect(link.getAttribute("href")).toBe("/vault/card");
    expect(screen.queryByText("No saved cards.")).toBeNull();
  });

  it("renames a card inline via PATCH .../label", async () => {
    mockLists([FULL_CARD]);
    api.apiPatch.mockResolvedValue({ id: "card_a", label: "Travel" });
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename card" }));

    const input = screen.getByLabelText("Card label");
    await user.clear(input);
    await user.type(input, "Travel");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith("/v1/vault/e2e/card_a/label", {
        label: "Travel",
      }),
    );
  });

  it("deletes a card inline via DELETE and drops the row", async () => {
    mockLists([FULL_CARD]);
    api.apiDelete.mockResolvedValue(undefined);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete card" }));
    const confirmRow = screen.getByText("Delete this card?").parentElement as HTMLElement;
    await user.click(within(confirmRow).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(api.apiDelete).toHaveBeenCalledWith("/v1/vault/e2e/card_a"));
  });

  it("redirects to login when inline card rename sees an expired session", async () => {
    mockLists([FULL_CARD]);
    api.apiPatch.mockRejectedValue(new api.ApiError("unauthorized", 401));
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Rename card" }));
    const input = screen.getByLabelText("Card label");
    await user.clear(input);
    await user.type(input, "Travel");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login?next=/vault"));
    expect(screen.queryByText("unauthorized")).toBeNull();
  });

  it("redirects to login when inline card delete sees an expired session", async () => {
    mockLists([FULL_CARD]);
    api.apiDelete.mockRejectedValue(new api.ApiError("unauthorized", 401));
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete card" }));
    const confirmRow = screen.getByText("Delete this card?").parentElement as HTMLElement;
    await user.click(within(confirmRow).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/login?next=/vault"));
    expect(screen.queryByText("unauthorized")).toBeNull();
  });

  it("gates Show through Vouchflow fetch-approvals and auto-hides after 30s", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: true, email: "u@example.test", display_name: "U", identities: ["google"] });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/fetch-approvals/fa_1/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_1") {
        return Promise.resolve({ status: "consumed", fields: { value: "sk_live_secret_123" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_1" });
      if (path === "/v1/vault/fetch-approvals/fa_1/approve") return Promise.resolve({ status: "approved" });
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText("sk_live_secret_123")).toBeTruthy();
    expect(screen.getByText("Hides in 30s")).toBeTruthy();
    expect(api.apiPost).not.toHaveBeenCalledWith(expect.stringContaining("/reveal"), expect.anything());
    expect(mandate.signPayload).toHaveBeenCalledWith({
      context: "vault_credential_fetch",
      payload: { purpose: "credential.reveal" },
      minConfidence: "low",
    });

    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.queryByText("sk_live_secret_123")).toBeNull();
  });

  it("shows Enroll this browser recovery error and leaves secret masked when passkey is not enrolled", async () => {
    mandate.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    mockLists([], [SAMPLE_CRED]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    const enrollLink = screen.getByRole("link", { name: "Enroll this browser" });
    expect(enrollLink.getAttribute("href")).toBe("/vault/settings#biometric-approval");
    expect(api.apiPost).not.toHaveBeenCalled();
  });

  it("leaves secret masked and surfaces message when biometric prompt is cancelled", async () => {
    const cancelErr = Object.assign(new Error("User cancelled"), { code: "biometric_cancelled" });
    mandate.signPayload.mockRejectedValueOnce(cancelErr);
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/fetch-approvals/fa_cancel/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_cancel" });
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Show" }));

    await waitFor(() =>
      expect(screen.getByText(/Biometric verification was cancelled/)).toBeTruthy(),
    );
    expect(api.apiPost).not.toHaveBeenCalledWith(
      expect.stringContaining("/approve"),
      expect.anything(),
    );
  });

  it("signs credential metadata edits via mutation-approvals without calling /reveal", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: ["google"] });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/mutation-approvals/approval_a/ceremony") {
        return Promise.resolve({ payload: { operation: "edit" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/mutation-approvals") {
        return Promise.resolve({ approval_id: "approval_a" });
      }
      if (path === "/v1/vault/mutation-approvals/approval_a/approve") {
        return Promise.resolve({ status: "approved" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit credential" }));
    const label = screen.getByLabelText("Label");
    await user.clear(label);
    await user.type(label, "prod");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/mutation-approvals", {
        operation: "edit",
        reference: SAMPLE_CRED.reference,
        changes: { label: "prod" },
      }),
    );
    expect(mandate.signPayload).toHaveBeenCalledWith({
      context: "vault_credential_mutation",
      payload: { operation: "edit" },
      minConfidence: "low",
    });
    expect(api.apiPost).not.toHaveBeenCalledWith(expect.stringContaining("/reveal"));
  });

  it("rotates a secret via PATCH without ever calling /reveal", async () => {
    mockLists([], [SAMPLE_CRED]);
    api.apiPatch.mockResolvedValue({ rotated_at: "2026-07-02T00:00:00.000Z" });
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Rotate secret" }));

    const secretInput = screen.getByLabelText("Secret");
    await user.type(secretInput, "sk_rotated_999");
    await user.click(screen.getByRole("button", { name: "Replace secret" }));

    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_a", {
        fields: { value: "sk_rotated_999" },
      }),
    );
    expect(api.apiPost).not.toHaveBeenCalled();
  });
});
