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
const nav = vi.hoisted(() => ({ pathname: "/vault" }));
const mandate = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  registerEnrolledDevice: vi.fn(),
  signPayload: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => nav.pathname,
  useParams: () => ({}),
}));

vi.mock("../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
  apiPatch: api.apiPatch,
  apiDelete: api.apiDelete,
  timeAgo: () => "2d ago",
}));

vi.mock("../../lib/pairing", () => ({
  approvalErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error ? err.message : fallback,
  getPairingState: mandate.getPairingState,
  isDeviceEnrollmentRequired: (err: unknown) =>
    err instanceof api.ApiError &&
    err.status === 409 &&
    err.message === "device_enrollment_required",
  registerEnrolledDevice: mandate.registerEnrolledDevice,
}));
vi.mock("../../lib/vouchflow", () => ({
  getVouchflow: () => ({ signPayload: mandate.signPayload }),
}));

import VaultPage from "../page";
import { AppShell } from "../../components/AppShell";
import { CLIPBOARD_CLEAR_MS, resetClipboardClearTimerForTest } from "../../lib/console";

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
const PAYMENT_AUDIT_EVENTS = [
  {
    id: "pay_1",
    type: "vault.payment_executed",
    card_ref: "card_a",
    merchant: "Shopify",
    amount_cents: 3900,
    currency: "USD",
    last4: "4242",
    payment_status: "merchant_order_confirmed",
    emitted_at: "2026-07-10T00:00:00.000Z",
  },
];

function mockLists(
  cards: unknown[],
  creds: unknown[] = [],
  paymentEvents: unknown[] | Error = PAYMENT_AUDIT_EVENTS,
) {
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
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
    if (path === "/v1/vault/e2e/card_legacy") {
      return Promise.resolve({ blob: JSON.stringify({ prf_salt: btoa("legacy") }) });
    }
    if (path.includes("type=vault.payment_executed")) {
      if (paymentEvents instanceof Error) return Promise.reject(paymentEvents);
      return Promise.resolve({ events: paymentEvents, next_before: null });
    }
    if (path.startsWith("/v1/vault/audit")) {
      return Promise.resolve({ events: [{ id: "a1" }, { id: "a2" }], next_before: null });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  nav.pathname = "/vault";
  mandate.getPairingState.mockResolvedValue({ enrolled: true, deviceId: "dev_1" });
  mandate.registerEnrolledDevice.mockResolvedValue(true);
  mandate.signPayload.mockResolvedValue({ assertion: "signed-mandate" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetClipboardClearTimerForTest();
  vi.useRealTimers();
  cleanup();
});

describe("vault console v4 — Payment Cards, Credentials & Approvals", () => {
  it("renders Payment Cards above Credentials with real last-spend summary and inactive tab counts", async () => {
    mockLists([FULL_CARD], [SAMPLE_CRED]);
    const { container } = render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Payment Cards")).toBeTruthy());
    expect(screen.queryByText("Payment")).toBeNull();
    expect(screen.queryByText(/Already keep logins/)).toBeNull();
    const text = container.textContent ?? "";
    expect(text.indexOf("Payment Cards")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Payment Cards")).toBeLessThan(text.indexOf("Credentials"));
    expect(screen.getByText(/Visa •••• 4242/)).toBeTruthy();
    expect(screen.getByText("Last approved spend 2d ago · Shopify ($39.00)")).toBeTruthy();
    // Both active Vault count (2) and inactive Activity count (2) render.
    await waitFor(() => {
      const navEl = screen.getByRole("navigation", { name: "Console sections" });
      expect(within(navEl).getByText("Vault").parentElement?.textContent).toContain("2");
      expect(within(navEl).getByText("Activity").parentElement?.textContent).toContain("2");
      expect(within(navEl).getByRole("link", { name: "Settings" }).getAttribute("href"))
        .toBe("/vault/settings");
    });
  });

  it("links only to the host-local password manager setup guides", async () => {
    vi.stubEnv("NEXT_PUBLIC_ENABLE_THIRD_PARTY_VAULTS", "YeS");
    mockLists([]);
    render(<VaultPage />);
    expect(await screen.findByText(/without copying secrets to Squire Cloud/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "1Password · op://" }).getAttribute("href"))
      .toBe("/vault/settings?pm=onepassword#pm-onepassword");
    expect(screen.getByRole("link", { name: "Bitwarden · bw://" }).getAttribute("href"))
      .toBe("/vault/settings?pm=bitwarden#pm-bitwarden");
    expect(screen.queryByRole("link", { name: /Google Passwords|Google Password Manager/i })).toBeNull();
    expect(screen.queryByText(/Chrome profile autofill/i)).toBeNull();
  });

  it("renders honest empty-spend copy when no payment audit exists for a card", async () => {
    mockLists([FULL_CARD], [], []);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("No approved spends yet")).toBeTruthy());
  });

  it("attributes completed spends strictly by card_ref, ignores pending payments, and shows unavailable when audit lacks card_ref", async () => {
    const secondCardSameLast4 = {
      id: "card_b",
      label: "Business",
      brand: "Visa",
      last4: "4242",
      createdAt: "2026-07-02T00:00:00.000Z",
    };

    mockLists([FULL_CARD, secondCardSameLast4], [], [
      {
        id: "pay_pending",
        type: "vault.payment_executed",
        card_ref: "card_b",
        merchant: "PendingShop",
        amount_cents: 9900,
        currency: "USD",
        last4: "4242",
        payment_status: "approval_pending",
        emitted_at: "2026-07-12T00:00:00.000Z",
      },
      {
        id: "pay_pending_2",
        type: "vault.payment_executed",
        card_ref: "card_b",
        merchant: "InFlight",
        amount_cents: 5000,
        currency: "USD",
        last4: "4242",
        payment_status: "pending",
        emitted_at: "2026-07-12T00:00:00.000Z",
      },
      {
        id: "pay_confirmed",
        type: "vault.payment_executed",
        card_ref: "card_a",
        merchant: "Shopify",
        amount_cents: 3900,
        currency: "USD",
        last4: "4242",
        payment_status: "merchant_order_confirmed",
        emitted_at: "2026-07-10T00:00:00.000Z",
      },
    ]);
    const { unmount } = render(<VaultPage />);
    expect(await screen.findByText("Last approved spend 2d ago · Shopify ($39.00)")).toBeTruthy();
    expect(screen.getByText("No approved spends yet")).toBeTruthy();
    expect(screen.queryByText(/PendingShop/)).toBeNull();
    expect(screen.queryByText(/InFlight/)).toBeNull();
    unmount();

    mockLists([FULL_CARD, secondCardSameLast4], [], [
      {
        id: "pay_unattributed",
        type: "vault.payment_executed",
        merchant: "LegacyMerchant",
        amount_cents: 1500,
        currency: "USD",
        last4: "4242",
        payment_status: "approved",
        emitted_at: "2026-07-11T00:00:00.000Z",
      },
    ]);
    const second = render(<VaultPage />);
    const unavailableNodes = await screen.findAllByText("Last approved spend unavailable");
    expect(unavailableNodes).toHaveLength(2);
    expect(screen.queryByText(/LegacyMerchant/)).toBeNull();
    second.unmount();

    mockLists([FULL_CARD], [], new Error("audit unreachable"));
    render(<VaultPage />);
    expect(await screen.findByText("Last approved spend unavailable")).toBeTruthy();
  });

  it("follows next_before to find a confirmed spend on a later audit page and shows unavailable if history is truncated", async () => {
    const secondCard = {
      id: "card_b",
      label: "Business",
      brand: "Visa",
      last4: "4242",
      createdAt: "2026-07-02T00:00:00.000Z",
    };

    // Page 1 has only pending events + next_before; page 2 has a confirmed spend for card_a.
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "user@example.test",
          display_name: "Test User",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
      if (path === "/v1/vault/e2e") return Promise.resolve([FULL_CARD, secondCard]);
      if (path === "/v1/vault/audit?type=vault.payment_executed&limit=50") {
        return Promise.resolve({
          events: [
            {
              id: "pay_p1",
              type: "vault.payment_executed",
              card_ref: "card_a",
              merchant: "PendingOnly",
              amount_cents: 1200,
              currency: "USD",
              last4: "4242",
              payment_status: "approval_pending",
              emitted_at: "2026-07-12T00:00:00.000Z",
            },
          ],
          next_before: "2026-07-11T00:00:00.000Z",
        });
      }
      if (
        path ===
        "/v1/vault/audit?type=vault.payment_executed&limit=50&before=2026-07-11T00%3A00%3A00.000Z"
      ) {
        return Promise.resolve({
          events: [
            {
              id: "pay_p2",
              type: "vault.payment_executed",
              card_ref: "card_a",
              merchant: "Shopify",
              amount_cents: 3900,
              currency: "USD",
              last4: "4242",
              payment_status: "merchant_order_confirmed",
              emitted_at: "2026-07-10T00:00:00.000Z",
            },
          ],
          next_before: null,
        });
      }
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({ events: [{ id: "a1" }], next_before: null });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const first = render(<VaultPage />);
    expect(await screen.findByText("Last approved spend 2d ago · Shopify ($39.00)")).toBeTruthy();
    expect(screen.getByText("No approved spends yet")).toBeTruthy();
    expect(screen.queryByText(/PendingOnly/)).toBeNull();
    first.unmount();

    // Truncated history (every page returns next_before past the page cap) -> unresolved cards show unavailable.
    let pageCounter = 0;
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "user@example.test",
          display_name: "Test User",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
      if (path === "/v1/vault/e2e") return Promise.resolve([FULL_CARD, secondCard]);
      if (path.includes("type=vault.payment_executed")) {
        pageCounter += 1;
        return Promise.resolve({
          events: [
            {
              id: `pay_trunc_${pageCounter}`,
              type: "vault.payment_executed",
              card_ref: "card_a",
              merchant: "PendingFlood",
              amount_cents: 1000,
              currency: "USD",
              last4: "4242",
              payment_status: "approval_pending",
              emitted_at: "2026-07-10T00:00:00.000Z",
            },
          ],
          next_before: `cursor_${pageCounter + 1}`,
        });
      }
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({ events: [], next_before: null });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<VaultPage />);
    const unavailable = await screen.findAllByText("Last approved spend unavailable");
    expect(unavailable).toHaveLength(2);
    expect(screen.queryByText("No approved spends yet")).toBeNull();
  });

  it("keeps unresolved cards in a loading state while a later payment audit page is still in flight", async () => {
    const secondCard = {
      id: "card_b",
      label: "Business",
      brand: "Visa",
      last4: "4242",
      createdAt: "2026-07-02T00:00:00.000Z",
    };

    let resolvePage2!: (value: unknown) => void;
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "user@example.test",
          display_name: "Test User",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
      if (path === "/v1/vault/e2e") return Promise.resolve([FULL_CARD, secondCard]);
      if (path === "/v1/vault/audit?type=vault.payment_executed&limit=50") {
        return Promise.resolve({
          events: [
            {
              id: "pay_p1_delayed",
              type: "vault.payment_executed",
              card_ref: "card_a",
              merchant: "PendingOnly",
              amount_cents: 1200,
              currency: "USD",
              last4: "4242",
              payment_status: "approval_pending",
              emitted_at: "2026-07-12T00:00:00.000Z",
            },
          ],
          next_before: "cursor_page_2",
        });
      }
      if (path === "/v1/vault/audit?type=vault.payment_executed&limit=50&before=cursor_page_2") {
        return new Promise((resolve) => {
          resolvePage2 = resolve;
        });
      }
      if (path.startsWith("/v1/vault/audit")) {
        return Promise.resolve({ events: [], next_before: null });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<VaultPage />);

    // While page 2 is still open, unresolved cards must show loading, NEVER "No approved spends yet".
    const loadingNodes = await screen.findAllByText("Loading spend history…");
    expect(loadingNodes).toHaveLength(2);
    expect(screen.queryByText("No approved spends yet")).toBeNull();

    resolvePage2({
      events: [
        {
          id: "pay_p2_confirmed",
          type: "vault.payment_executed",
          card_ref: "card_a",
          merchant: "Shopify",
          amount_cents: 3900,
          currency: "USD",
          last4: "4242",
          payment_status: "merchant_order_confirmed",
          emitted_at: "2026-07-10T00:00:00.000Z",
        },
      ],
      next_before: null,
    });

    expect(await screen.findByText("Last approved spend 2d ago · Shopify ($39.00)")).toBeTruthy();
    expect(screen.getByText("No approved spends yet")).toBeTruthy();
    expect(screen.queryByText("Loading spend history…")).toBeNull();
  });

  it("renders a legacy card row with the re-add nudge, not a fake last4", async () => {
    mockLists([LEGACY_CARD]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Old card")).toBeTruthy());
    expect(screen.getByText(/Re-add to show/)).toBeTruthy();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Old card" }));
    await user.click(screen.getByRole("menuitem", { name: "Show details" }));
    expect(mandate.signPayload).toHaveBeenCalledWith(expect.objectContaining({
      payload: { card_id: LEGACY_CARD.id },
      prfSalt: new TextEncoder().encode("legacy"),
    }));
    expect((await screen.findByRole("alert")).textContent).toContain("PRF unavailable");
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

  it("routes card deletion through Vouchflow card-mutation-approvals (never direct DELETE)", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
      if (path === "/v1/vault/e2e") return Promise.resolve([FULL_CARD]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path === "/v1/vault/card-mutation-approvals/cma_1/ceremony") {
        return Promise.resolve({ payload: { operation: "card.delete_card" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals") {
        return Promise.resolve({ approval_id: "cma_1" });
      }
      if (path === "/v1/vault/card-mutation-approvals/cma_1/approve") {
        return Promise.resolve({ status: "approved", operation: "delete_card" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete card" }));
    const confirmRow = screen.getByText(/Delete this card/).parentElement as HTMLElement;
    await user.click(within(confirmRow).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/card-mutation-approvals", {
        operation: "delete_card",
        card_id: "card_a",
      }),
    );
    expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/card-mutation-approvals/cma_1/approve", {
      jws: "signed-mandate",
    });
    expect(api.apiDelete).not.toHaveBeenCalled();
    expect(screen.queryByText(/Visa •••• 4242/)).toBeNull();
  });

  it("leaves the card intact when passkey confirmation for card deletion is cancelled", async () => {
    const cancelErr = Object.assign(new Error("User cancelled"), { code: "biometric_cancelled" });
    mandate.signPayload.mockRejectedValueOnce(cancelErr);
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
      if (path === "/v1/vault/e2e") return Promise.resolve([FULL_CARD]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path === "/v1/vault/card-mutation-approvals/cma_cancel/ceremony") {
        return Promise.resolve({ payload: { operation: "card.delete_card" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockResolvedValue({ approval_id: "cma_cancel" });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for Personal" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete card" }));
    const confirmRow = screen.getByText(/Delete this card/).parentElement as HTMLElement;
    await user.click(within(confirmRow).getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("cancelled"));
    expect(screen.getByText(/Visa •••• 4242/)).toBeTruthy();
    expect(api.apiPost).not.toHaveBeenCalledWith(
      expect.stringContaining("/approve"),
      expect.anything(),
    );
  });

  it("routes credential deletion through Vouchflow mutation-approvals and preserves Undo restore", async () => {
    let credList = [SAMPLE_CRED];
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: credList });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path === "/v1/vault/mutation-approvals/ma_del/ceremony") {
        return Promise.resolve({ payload: { operation: "delete" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/mutation-approvals") return Promise.resolve({ approval_id: "ma_del" });
      if (path === "/v1/vault/mutation-approvals/ma_del/approve") {
        credList = [];
        return Promise.resolve({ status: "approved" });
      }
      if (path === "/v1/vault/credentials/cred_a/restore") {
        credList = [SAMPLE_CRED];
        return Promise.resolve({ id: "cred_a", restored: true });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    // DeleteModal preserves the default shared modal classes (ledger styling is scoped strictly to Edit).
    const deleteDialog = screen.getByRole("dialog", { name: "Delete OpenAI?" });
    expect(deleteDialog.className).toBe("modal");
    expect(deleteDialog.parentElement?.className).toBe("modal-backdrop");
    await user.click(screen.getByRole("button", { name: "Delete credential" }));

    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/mutation-approvals", {
        operation: "delete",
        reference: SAMPLE_CRED.reference,
      }),
    );
    expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/mutation-approvals/ma_del/approve", {
      jws: "signed-mandate",
    });
    expect(api.apiDelete).not.toHaveBeenCalled();
    expect(screen.queryByText("OpenAI")).toBeNull();

    // Undo restores the credential.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/credentials/cred_a/restore"),
    );
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());
  });

  it("leaves the credential intact when passkey confirmation for credential deletion is cancelled", async () => {
    const cancelErr = Object.assign(new Error("User cancelled"), { code: "biometric_cancelled" });
    mandate.signPayload.mockRejectedValueOnce(cancelErr);
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path === "/v1/vault/mutation-approvals/ma_cancel/ceremony") {
        return Promise.resolve({ payload: { operation: "delete" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockResolvedValue({ approval_id: "ma_cancel" });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    // DeleteModal preserves the default shared modal classes (ledger styling is scoped strictly to Edit).
    const deleteDialog = screen.getByRole("dialog", { name: "Delete OpenAI?" });
    expect(deleteDialog.className).toBe("modal");
    expect(deleteDialog.parentElement?.className).toBe("modal-backdrop");
    await user.click(screen.getByRole("button", { name: "Delete credential" }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("cancelled"));
    await user.click(screen.getByRole("button", { name: "Keep it" }));
    expect(screen.getByText("OpenAI")).toBeTruthy();
  });

  it("runs a fresh Vouchflow fetch-approval for primary Copy even after Show is already visible", async () => {
    let fetchCount = 0;
    let storedClipboard = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (t: string) => {
          storedClipboard = t;
        }),
        readText: vi.fn(async () => storedClipboard),
      },
    });

    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path.endsWith("/ceremony")) {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path.startsWith("/v1/vault/fetch-approvals/fa_")) {
        return Promise.resolve({ status: "consumed", fields: { value: "sk_live_secret_123" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") {
        fetchCount += 1;
        return Promise.resolve({ approval_id: `fa_${fetchCount}` });
      }
      if (path.endsWith("/approve")) return Promise.resolve({ status: "approved" });
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup({ writeToClipboard: false });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (t: string) => {
          storedClipboard = t;
        }),
        readText: vi.fn(async () => storedClipboard),
      },
    });
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Show" }));
    await waitFor(() => expect(screen.getByText("sk_live_secret_123")).toBeTruthy());
    expect(fetchCount).toBe(1);
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);

    // Primary Copy while secret is already revealed MUST trigger a second fresh approval!
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(storedClipboard).toBe("sk_live_secret_123"));
    expect(fetchCount).toBe(2);
    expect(mandate.signPayload).toHaveBeenCalledTimes(2);
  });

  it("keeps 30s clipboard clear active after navigating away (unmounting VaultPage)", async () => {
    let storedClipboard = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async (t: string) => {
          storedClipboard = t;
        }),
        readText: vi.fn(async () => storedClipboard),
      },
    });
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
      if (path === "/v1/vault/fetch-approvals/fa_nav/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_nav") {
        return Promise.resolve({ status: "consumed", fields: { value: "sk_nav_secret" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_nav" });
      if (path === "/v1/vault/fetch-approvals/fa_nav/approve") return Promise.resolve({ status: "approved" });
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    const { unmount } = render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(storedClipboard).toBe("sk_nav_secret");

    // Navigate away (unmount VaultPage) — clipboard cleanup must STILL fire at 30s!
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLIPBOARD_CLEAR_MS);
    });
    expect(storedClipboard).toBe("");
  });

  it("enforces elapsed-time deadline on the reveal strip even if background timers are throttled", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") return Promise.resolve({ signed_in: true, email: "u@e.test", display_name: "U", identities: [] });
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/payments/audit")) return Promise.resolve({ events: [] });
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [] });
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

    const baseNow = Date.now();
    vi.useFakeTimers({ now: baseNow });
    fireEvent.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Show" }));
    await act(async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    });
    expect(screen.getByText("sk_live_secret_123")).toBeTruthy();

    // Jump wall clock forward 31s without running 30 separate ticks and fire visibilitychange.
    vi.setSystemTime(baseNow + 31_000);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.queryByText("sk_live_secret_123")).toBeNull();
  });

  it("links to device enrollment and leaves the secret masked when a passkey is not enrolled", async () => {
    mandate.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    mockLists([], [SAMPLE_CRED]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Show" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    const enrollLink = screen.getByRole("link", { name: "Enroll this device" });
    expect(enrollLink.getAttribute("href")).toBe("/vault/settings#biometric-approval");
    expect(api.apiPost).not.toHaveBeenCalled();
  });

  it("opens unified Edit after ONE Face ID ceremony, displays plain-text fields + auto-spawning row, and commits fields + metadata in one PATCH with zero second challenge", async () => {
    const luluCred = {
      ...SAMPLE_CRED,
      id: "cred_lulu",
      reference: "vault://acct/sub/cred_lulu",
      service: "lulu.com",
      label: "default",
      field_names: ["username", "password"],
      allowed_hosts: ["lulu.com"],
      auth_strategy: "username_password",
      login_hosts: ["lulu.com"],
      favicon_domain: "lulu.com",
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "u@e.test",
          display_name: "U",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [luluCred] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [], next_before: null });
      if (path === "/v1/vault/fetch-approvals/fa_edit_1/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_edit_1") {
        return Promise.resolve({
          status: "consumed",
          fields: { username: "ops@whitejade.xyz", password: "old-secret-value" },
          edit_token: "cet1.sealed_edit_token_lulu",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_edit_1" });
      if (path === "/v1/vault/fetch-approvals/fa_edit_1/approve") {
        return Promise.resolve({ status: "approved" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    api.apiPatch.mockResolvedValue({
      rotated_at: "2026-07-02T00:00:00.000Z",
      id: "cred_lulu",
      label: "prod",
      allowed_hosts: ["lulu.com", "api.lulu.com"],
      field_names: ["username", "client_key"],
    });

    render(<VaultPage />);
    const trigger = await screen.findByRole("button", { name: "Actions for lulu.com" });

    const user = userEvent.setup();
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit lulu.com" });
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe("Edit lulu.com");
    // Initial focus starts on Label inside the modal, and Shift+Tab wraps to the last focusable control (Save).
    const initialLabelInput = within(dialog).getByLabelText("Label");
    expect(document.activeElement).toBe(initialLabelInput);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Save" }));
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(initialLabelInput);
    // Plain-text fields shown immediately with no subtitle, badges, or mask toggle.
    expect(within(dialog).queryByText(/Mask values/i)).toBeNull();
    expect(within(dialog).queryByText(/Hides in/i)).toBeNull();

    const usernameVal = within(dialog).getByLabelText("username value") as HTMLInputElement;
    const passwordVal = within(dialog).getByLabelText("password value") as HTMLInputElement;
    expect(usernameVal.type).toBe("text");
    expect(usernameVal.value).toBe("ops@whitejade.xyz");
    expect(passwordVal.type).toBe("text");
    expect(passwordVal.value).toBe("old-secret-value");

    // Typing into the trailing empty row spawns a fresh trailing empty row while keeping focus.
    const newNameInput = within(dialog).getByLabelText("New field name") as HTMLInputElement;
    await user.click(newNameInput);
    await user.type(newNameInput, "client_key");
    expect(document.activeElement).toBe(newNameInput);
    expect(within(dialog).getByLabelText("New field name")).not.toBe(newNameInput);

    const clientKeyValue = within(dialog).getByLabelText("client_key value");
    await user.type(clientKeyValue, "lulu_live_9a4f8c21");

    // Remove the old password field.
    await user.click(within(dialog).getByRole("button", { name: "Remove password field" }));
    expect(within(dialog).queryByLabelText("password value")).toBeNull();

    // Update Label and Sign-in hosts.
    const labelInput = within(dialog).getByLabelText("Label");
    await user.clear(labelInput);
    await user.type(labelInput, "prod");

    const hostsInput = within(dialog).getByLabelText("Sign-in hosts");
    await user.clear(hostsInput);
    await user.type(hostsInput, "lulu.com{Enter}api.lulu.com");

    // Save commits fields + metadata in ONE PATCH with ZERO second Face ID ceremony.
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_lulu", {
        edit_token: "cet1.sealed_edit_token_lulu",
        fields: {
          username: "ops@whitejade.xyz",
          client_key: "lulu_live_9a4f8c21",
        },
        label: "prod",
        login_hosts: ["lulu.com", "api.lulu.com"],
      }),
    );
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);
    expect(api.apiPost).not.toHaveBeenCalledWith("/v1/vault/mutation-approvals", expect.anything());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("validates duplicates, half-filled rows, and 0 fields inline, retries server 400/409 without re-auth, and locks Escape/backdrop while saving", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "u@e.test",
          display_name: "U",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [SAMPLE_CRED] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [], next_before: null });
      if (path === "/v1/vault/fetch-approvals/fa_val/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_val") {
        return Promise.resolve({
          status: "consumed",
          fields: { value: "sk_initial" },
          edit_token: "cet1.retry_token",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_val" });
      if (path === "/v1/vault/fetch-approvals/fa_val/approve") {
        return Promise.resolve({ status: "approved" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    let resolveSecondPatch!: (v: unknown) => void;
    api.apiPatch
      .mockRejectedValueOnce(new api.ApiError("credential_name_conflict", 409))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondPatch = resolve;
          }),
      );

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit OpenAI" });
    const saveBtn = () => within(dialog).getByRole("button", { name: /^Save|Saving…$/ }) as HTMLButtonElement;

    // 1. Duplicate field name triggers inline crimson alert and disables Save.
    const dupName = within(dialog).getByLabelText("New field name");
    await user.type(dupName, "value");
    const dupVal = within(dialog).getAllByLabelText("value value")[1]!;
    await user.type(dupVal, "sk_dup");
    expect(within(dialog).getByRole("alert").textContent).toContain('Duplicate field "value".');
    expect(saveBtn().disabled).toBe(true);
    expect(dupName.getAttribute("aria-invalid")).toBe("true");

    // 2. Removing both fields (0 fields) triggers inline error and disables Save.
    const removeButtons = within(dialog).getAllByRole("button", { name: /^Remove / });
    await user.click(removeButtons[1]!);
    await user.click(within(dialog).getByRole("button", { name: "Remove value field" }));
    expect(within(dialog).getByRole("alert").textContent).toContain("Add at least one field.");
    expect(saveBtn().disabled).toBe(true);

    // 3. Name-first incomplete row disables Save IMMEDIATELY (even before blur), then alerts on blur.
    const freshName = within(dialog).getByLabelText("New field name");
    await user.type(freshName, "api_key");
    expect(saveBtn().disabled).toBe(true);
    const labelInput = within(dialog).getByLabelText("Label");
    await user.click(labelInput);
    expect(within(dialog).getByRole("alert").textContent).toContain('Enter a value for "api_key".');
    expect(saveBtn().disabled).toBe(true);

    // Fill the value -> validation clears and Save re-enables.
    await user.type(within(dialog).getByLabelText("api_key value"), "sk_updated");
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(saveBtn().disabled).toBe(false);

    // 3b. Value-first incomplete row also disables Save IMMEDIATELY before blur, then alerts on blur.
    const valueFirst = within(dialog).getByLabelText("New field value");
    await user.type(valueFirst, "orphan_secret");
    expect(saveBtn().disabled).toBe(true);
    await user.click(labelInput);
    expect(within(dialog).getByRole("alert").textContent).toContain("Enter a field name for every value.");
    expect(saveBtn().disabled).toBe(true);

    // 3c. Forbidden field name "__proto__" is rejected inline before Save.
    const orphanName = within(dialog).getByLabelText("Field 2 name");
    await user.type(orphanName, "__proto__");
    expect(within(dialog).getByRole("alert").textContent).toContain('Field name "__proto__" is not allowed.');
    expect(saveBtn().disabled).toBe(true);

    // Remove the invalid 2nd row -> clean single valid field remains.
    await user.click(within(dialog).getByRole("button", { name: "Remove __proto__ field" }));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(saveBtn().disabled).toBe(false);

    // 4. Server 409 conflict keeps modal open and lets user fix label & retry with same edit_token (0 re-prompts).
    await user.clear(labelInput);
    await user.type(labelInput, "staging");
    await user.click(saveBtn());
    await waitFor(() =>
      expect(within(dialog).getByRole("alert").textContent).toContain("already uses that label"),
    );
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);

    // Fix label and save again -> enters Saving… lock state.
    await user.clear(labelInput);
    await user.type(labelInput, "prod");
    await user.click(saveBtn());
    await waitFor(() => expect(saveBtn().textContent).toBe("Saving…"));
    expect(saveBtn().disabled).toBe(true);
    expect((within(dialog).getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);

    // Pressing Escape or clicking backdrop while Saving… MUST NOT close the modal.
    await user.keyboard("{Escape}");
    fireEvent.click(dialog.parentElement!);
    expect(screen.getByRole("dialog", { name: "Edit OpenAI" })).toBeTruthy();

    resolveSecondPatch({ rotated_at: "2026-07-02T00:00:00.000Z" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.apiPatch).toHaveBeenLastCalledWith("/v1/vault/credentials/cred_a", {
      edit_token: "cet1.retry_token",
      fields: { api_key: "sk_updated" },
      label: "prod",
    });
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);
  });

  it("preserves untouched existing field names with surrounding whitespace on a label-only Save", async () => {
    const paddedCred = {
      ...SAMPLE_CRED,
      id: "cred_padded",
      reference: "vault://acct/sub/cred_padded",
      service: "LegacySvc",
      label: "default",
      field_names: [" padded_key "],
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "u@e.test",
          display_name: "U",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [paddedCred] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [], next_before: null });
      if (path === "/v1/vault/fetch-approvals/fa_pad/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_pad") {
        return Promise.resolve({
          status: "consumed",
          fields: { " padded_key ": "sk_keep_verbatim" },
          edit_token: "cet1.pad_token",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_pad" });
      if (path === "/v1/vault/fetch-approvals/fa_pad/approve") {
        return Promise.resolve({ status: "approved" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    api.apiPatch.mockResolvedValue({
      id: "cred_padded",
      label: "prod",
      allowed_hosts: ["api.openai.com"],
      login_hosts: [],
      field_names: [" padded_key "],
    });

    render(<VaultPage />);
    const trigger = await screen.findByRole("button", { name: "Actions for LegacySvc" });
    const user = userEvent.setup();
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));

    const dialog = await screen.findByRole("dialog", { name: "Edit LegacySvc" });
    const labelInput = within(dialog).getByLabelText("Label");
    await user.clear(labelInput);
    await user.type(labelInput, "prod");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(api.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_padded", {
        edit_token: "cet1.pad_token",
        label: "prod",
      }),
    );
    expect(mandate.signPayload).toHaveBeenCalledTimes(1);
  });

  it.each(["/vault", "/agents", "/billing"])("renders %s with the daylight console and account links", async (path) => {
    api.apiGet.mockResolvedValue({ billing_enabled: true });
    nav.pathname = path;
    const { container } = render(
      <AppShell>
        <div>Console content</div>
      </AppShell>,
    );
    expect(container.querySelector(".app-shell")).toBeNull();
    expect(screen.getByRole("navigation", { name: "Console sections" })).toBeTruthy();
    const signOutButtons = screen.getAllByRole("button", { name: "Sign out" });
    expect(signOutButtons.length).toBeGreaterThanOrEqual(2);
    const footer = screen.getByRole("contentinfo", { name: "Account links" });
    const agents = within(footer).getByRole("link", { name: "Agents" });
    const billing = await within(footer).findByRole("link", { name: "Billing" });
    expect(agents.getAttribute("href")).toBe("/agents");
    expect(agents.getAttribute("aria-current")).toBe(path === "/agents" ? "page" : null);
    expect(billing.getAttribute("href")).toBe("/billing");
    expect(billing.getAttribute("aria-current")).toBe(path === "/billing" ? "page" : null);
    expect(within(footer).getByRole("link", { name: "Services" })).toBeTruthy();
  });

  it("keeps a removed browser unclaimed and does not open Edit when Face ID is unenrolled or cancelled", async () => {
    mockLists([], [SAMPLE_CRED]);
    const removedTokens = new Set(["removed_browser"]);
    const claimedTokens = new Set(["other_device"]);
    mandate.registerEnrolledDevice.mockImplementation(async (opts?: { auto?: boolean }) => {
      if (opts?.auto === true && removedTokens.has("removed_browser")) {
        throw new api.ApiError("device_enrollment_required", 409);
      }
      claimedTokens.add("removed_browser");
      return true;
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Actions for OpenAI" }));
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));

    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("link", { name: "Enroll this device" }).getAttribute("href")).toBe(
      "/vault/settings#biometric-approval",
    );
    expect(mandate.registerEnrolledDevice).toHaveBeenCalledWith({ auto: true });
    expect(claimedTokens.has("removed_browser")).toBe(false);
    expect(api.apiPost).not.toHaveBeenCalled();
    expect(mandate.signPayload).not.toHaveBeenCalled();
  });

  it("groups multi-key services, drops Auth/Rotate row pills, uses one plain verb-only menu, and collapses reactively on delete/undo", async () => {
    const exaOne = {
      ...SAMPLE_CRED,
      id: "cred_exa_1",
      reference: "vault://acct/sub/cred_exa_1",
      service: "exa",
      label: "trusty-squire-rc14-native-2026-09-11",
      allowed_hosts: ["api.exa.ai"],
      favicon_domain: "exa.ai",
      retrieval_count: 4,
      last_retrieved_at: "2026-07-09T00:00:00.000Z",
      stale: false,
    };
    const exaTwo = {
      ...SAMPLE_CRED,
      id: "cred_exa_2",
      reference: "vault://acct/sub/cred_exa_2",
      service: " Exa ",
      label: "trusty-squire-rc14-selector-2026-09-11",
      allowed_hosts: ["api.exa.ai"],
      favicon_domain: "exa.ai",
      retrieval_count: 2,
      last_retrieved_at: "2026-07-08T00:00:00.000Z",
      stale: true,
    };
    const groqStale = {
      ...SAMPLE_CRED,
      id: "cred_groq_1",
      reference: "vault://acct/sub/cred_groq_1",
      service: "groq",
      label: "trusty-squire-rc14-native-2026-09-11",
      allowed_hosts: ["api.groq.com"],
      favicon_domain: "groq.com",
      retrieval_count: 2,
      last_retrieved_at: "2026-07-05T00:00:00.000Z",
      stale: true,
    };
    const namelessOne = {
      ...SAMPLE_CRED,
      id: "cred_null_1",
      reference: "vault://acct/sub/cred_null_1",
      service: null,
      label: "first-unnamed",
      allowed_hosts: ["one.example.com"],
      favicon_domain: "example.com",
    };
    const namelessTwo = {
      ...SAMPLE_CRED,
      id: "cred_null_2",
      reference: "vault://acct/sub/cred_null_2",
      service: null,
      label: "second-unnamed",
      allowed_hosts: ["two.example.com"],
      favicon_domain: "example.com",
    };

    let credList = [groqStale, exaOne, exaTwo, namelessOne, namelessTwo];
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "u@e.test",
          display_name: "U",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: credList });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [], next_before: null });
      if (path === "/v1/vault/mutation-approvals/ma_exa/ceremony") {
        return Promise.resolve({ payload: { operation: "delete" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/credentials/cred_exa_2/health") {
        return Promise.resolve({ healthy: true });
      }
      if (path === "/v1/vault/mutation-approvals") {
        return Promise.resolve({ approval_id: "ma_exa" });
      }
      if (path === "/v1/vault/mutation-approvals/ma_exa/approve") {
        credList = credList.filter((c) => c.id !== "cred_exa_2");
        return Promise.resolve({ status: "approved" });
      }
      if (path === "/v1/vault/credentials/cred_exa_2/restore") {
        credList = [groqStale, exaOne, exaTwo, namelessOne, namelessTwo];
        return Promise.resolve({ id: "cred_exa_2", restored: true });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("4 services · 5 keys")).toBeTruthy());

    // Zero redundant Auth pills or row-level Rotate badges outside the menu.
    expect(screen.queryByText("Auth")).toBeNull();
    expect(screen.queryByText("Rotate")).toBeNull();

    // Service-less credentials remain separate rows (2 "Unknown service" rows).
    expect(screen.getAllByText("Unknown service")).toHaveLength(2);

    // Multi-key exa group collapses into a single row with muted count.
    expect(screen.getByText("2 keys")).toBeTruthy();
    expect(screen.queryByText(/rc14-selector-2026-09-11/)).toBeNull();

    // Tapping a single-key row opens its detail drawer with full label & usage,
    // omitting a duplicate Service row when the service name is not truncated.
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^groq/i }));
    expect(screen.getByText("Used 2 times · Last used 2d ago")).toBeTruthy();
    expect(screen.queryByText("Service")).toBeNull();

    // Expand exa group to inspect sub-rows and verb-only monochrome menu.
    await user.click(screen.getByRole("button", { name: /exa.*2 keys/i }));
    expect(screen.getByTitle("trusty-squire-rc14-selector-2026-09-11").textContent).toBe(
      "trusty-squire-rc14-selector-2026-09-11",
    );

    await user.click(
      screen.getByRole("button", {
        name: "Actions for exa (trusty-squire-rc14-selector-2026-09-11)",
      }),
    );
    const menu = screen.getByRole("menu");
    const menuItems = within(menu).getAllByRole("menuitem");
    expect(menuItems.map((el) => el.textContent?.trim())).toEqual([
      "Show",
      "Copy",
      "Edit",
      "Delete",
    ]);
    // Every menu item uses the exact same monochrome class (no danger/color override).
    const classNames = new Set(menuItems.map((el) => el.className));
    expect(classNames.size).toBe(1);

    // Deleting down from 2 keys to 1 reactively collapses the group to a single row.
    await user.click(within(menu).getByRole("menuitem", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete credential" }));

    await waitFor(() => expect(screen.queryByText("2 keys")).toBeNull());
    expect(screen.getByText("4 services · 4 keys")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Actions for exa" })).toBeTruthy();

    // Undo restores the deleted key and re-forms the 2-key group cleanly.
    await user.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(screen.getByText("2 keys")).toBeTruthy());
    expect(screen.getByText("4 services · 5 keys")).toBeTruthy();
  });

  it("moves focus into the credential menu on open, supports arrow/Home/End navigation, and restores focus on Escape", async () => {
    mockLists([], [SAMPLE_CRED]);
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("OpenAI")).toBeTruthy());

    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "Actions for OpenAI" });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Show" }));

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Copy" }));

    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Show" }));

    // Wrap backward from first item to last item.
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete" }));

    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Show" }));

    await user.keyboard("{End}");
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "Delete" }));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("invalidates pending Show and Copy approvals when a grouped service collapses before resolution", async () => {
    const exaOne = {
      ...SAMPLE_CRED,
      id: "cred_exa_1",
      reference: "vault://acct/sub/cred_exa_1",
      service: "exa",
      label: "key-one",
      allowed_hosts: ["api.exa.ai"],
      favicon_domain: "exa.ai",
    };
    const exaTwo = {
      ...SAMPLE_CRED,
      id: "cred_exa_2",
      reference: "vault://acct/sub/cred_exa_2",
      service: "exa",
      label: "key-two",
      allowed_hosts: ["api.exa.ai"],
      favicon_domain: "exa.ai",
    };

    const writeText = vi.fn(async () => undefined);

    let approvalSeq = 0;
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/auth/whoami") {
        return Promise.resolve({
          signed_in: true,
          email: "u@e.test",
          display_name: "U",
          identities: ["google"],
        });
      }
      if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [exaOne, exaTwo] });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path.startsWith("/v1/vault/audit")) return Promise.resolve({ events: [], next_before: null });
      if (path.endsWith("/ceremony")) {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path.startsWith("/v1/vault/fetch-approvals/fa_")) {
        return Promise.resolve({ status: "consumed", fields: { value: "sk_late_secret" } });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") {
        approvalSeq += 1;
        return Promise.resolve({ approval_id: `fa_${approvalSeq}` });
      }
      if (path.endsWith("/approve")) return Promise.resolve({ status: "approved" });
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    let resolveShowSign!: (value: { assertion: string }) => void;
    let resolveCopySign!: (value: { assertion: string }) => void;
    mandate.signPayload
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveShowSign = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCopySign = resolve;
          }),
      );

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    render(<VaultPage />);
    await waitFor(() => expect(screen.getByText("2 keys")).toBeTruthy());

    const user = userEvent.setup({ writeToClipboard: false });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText: vi.fn(async () => "") },
    });
    const groupToggle = screen.getByRole("button", { name: /exa.*2 keys/i });

    // 1. Start Show, collapse group before passkey resolves, then resolve late.
    await user.click(groupToggle);
    await user.click(screen.getByRole("button", { name: "Actions for exa (key-one)" }));
    await user.click(screen.getByRole("menuitem", { name: "Show" }));
    await waitFor(() => expect(mandate.signPayload).toHaveBeenCalledTimes(1));

    await user.click(groupToggle);
    expect(screen.queryByRole("button", { name: "Actions for exa (key-one)" })).toBeNull();

    setIntervalSpy.mockClear();
    await act(async () => {
      resolveShowSign({ assertion: "late-show-jws" });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();

    // 2. Re-expand, start Copy, collapse before passkey resolves, then resolve late.
    await user.click(groupToggle);
    await user.click(screen.getByRole("button", { name: "Actions for exa (key-one)" }));
    await user.click(screen.getByRole("menuitem", { name: "Copy" }));
    await waitFor(() => expect(mandate.signPayload).toHaveBeenCalledTimes(2));

    await user.click(groupToggle);
    setIntervalSpy.mockClear();
    await act(async () => {
      resolveCopySign({ assertion: "late-copy-jws" });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();

    setIntervalSpy.mockRestore();
  });

  it("shows the full Service line in the single-key drawer only when the row name is truncated", async () => {
    const longName = "acme-enterprise-production-billing-gateway-us-east-1-credentials";
    const longCred = {
      ...SAMPLE_CRED,
      id: "cred_long",
      service: longName,
      label: "default",
      allowed_hosts: ["billing.acme.example.com"],
      favicon_domain: null,
    };
    mockLists([], [longCred]);
    render(<VaultPage />);
    const nameEl = await screen.findByTitle(longName);

    // Simulate CSS ellipsis clipping on the row title span.
    Object.defineProperty(nameEl, "scrollWidth", { configurable: true, value: 420 });
    Object.defineProperty(nameEl, "clientWidth", { configurable: true, value: 180 });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: new RegExp(`^${longName}`) }));
    expect(screen.getByText("Service")).toBeTruthy();
    expect(screen.getAllByText(longName)).toHaveLength(2);
  });

  it("keeps single and grouped login menus strictly to Show, Copy, Edit, and Delete while keeping 2FA management accessible", async () => {
    const singleLogin = {
      ...SAMPLE_CRED,
      id: "cred_login_single",
      reference: "vault://acct_1/sub_1/lulu",
      service: "lulu.com",
      label: "default",
      field_names: ["username", "password"],
      type: "username_password",
      auth_strategy: "username_password",
      allowed_hosts: [],
      login_hosts: ["lulu.com"],
      has_totp: false,
      require_vouchflow_for_2fa: false,
      favicon_domain: "lulu.com",
    };
    const groupedLoginNo2fa = {
      ...singleLogin,
      id: "cred_gh_personal",
      reference: "vault://acct_1/sub_1/gh_personal",
      service: "github.com",
      label: "personal",
      login_hosts: ["github.com"],
      favicon_domain: "github.com",
    };
    const groupedLoginWith2fa = {
      ...groupedLoginNo2fa,
      id: "cred_gh_work",
      reference: "vault://acct_1/sub_1/gh_work",
      label: "work",
      field_names: ["username", "password", "totp_secret"],
      has_totp: true,
      require_vouchflow_for_2fa: true,
    };

    mockLists([], [singleLogin, groupedLoginNo2fa, groupedLoginWith2fa]);
    render(<VaultPage />);

    const user = userEvent.setup();
    const singleActionsBtn = await screen.findByRole("button", { name: "Actions for lulu.com" });

    // 1. Single login overflow menu has strictly 4 verbs (no Add 2FA / Manage 2FA menuitem).
    await user.click(singleActionsBtn);
    expect(
      within(screen.getByRole("menu"))
        .getAllByRole("menuitem")
        .map((el) => el.textContent?.trim()),
    ).toEqual(["Show", "Copy", "Edit", "Delete"]);
    await user.keyboard("{Escape}");

    // Expanding the single login row shows no extra Add 2FA / Manage 2FA buttons.
    await user.click(screen.getByRole("button", { name: /^lulu\.com/i }));
    expect(screen.queryByRole("button", { name: /Add 2FA|Manage 2FA/i })).toBeNull();

    // 2. Grouped login rows (both without 2FA and with 2FA enabled) keep strictly 4 verbs in their menus
    //    and no extra 2FA buttons on the sub-rows.
    await user.click(screen.getByRole("button", { name: /^github\.com.*2 keys/i }));
    expect(screen.queryByRole("button", { name: /Add 2FA|Manage 2FA/i })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Actions for github.com (personal)" }));
    expect(
      within(screen.getByRole("menu"))
        .getAllByRole("menuitem")
        .map((el) => el.textContent?.trim()),
    ).toEqual(["Show", "Copy", "Edit", "Delete"]);
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Actions for github.com (work)" }));
    expect(
      within(screen.getByRole("menu"))
        .getAllByRole("menuitem")
        .map((el) => el.textContent?.trim()),
    ).toEqual(["Show", "Copy", "Edit", "Delete"]);

    // 3. Clicking Edit on the 2FA-enabled grouped login folds 2FA directly into EditCredentialModal.
    const baseGet = api.apiGet.getMockImplementation();
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals/fa_gh_work/ceremony") {
        return Promise.resolve({ payload: { purpose: "credential.reveal" }, payload_sha256: "abc" });
      }
      if (path === "/v1/vault/fetch-approvals/fa_gh_work") {
        return Promise.resolve({
          status: "consumed",
          fields: {
            username: "work@example.com",
            password: "pw-work",
            totp_secret: "JBSWY3DPEHPK3PXP",
          },
          edit_token: "tok_gh_work",
        });
      }
      return baseGet ? baseGet(path) : Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/fetch-approvals") return Promise.resolve({ approval_id: "fa_gh_work" });
      if (path === "/v1/vault/fetch-approvals/fa_gh_work/approve") {
        return Promise.resolve({ status: "approved" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit github.com" });
    const totpInput = within(dialog).getByLabelText("Authenticator key (2FA)") as HTMLInputElement;
    expect(totpInput.value).toBe("JBSWY3DPEHPK3PXP");

    // Typing totp_secret into the generic Fields list is flagged cleanly so keys never collide.
    await user.type(within(dialog).getByLabelText("New field name"), "totp_secret");
    await user.type(within(dialog).getByLabelText("totp_secret value"), "JBSWY3DPEHPK3PXP");
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "Use the Authenticator key (2FA) field below",
    );
    expect((within(dialog).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
