// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const api = vi.hoisted(() => {
  class ApiError extends Error {
    constructor(
      message: string,
      public readonly status: number,
    ) {
      super(message);
    }
  }

  return { ApiError, apiGet: vi.fn(), apiPost: vi.fn() };
});
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const navigation = vi.hoisted(() => ({ navigateTo: vi.fn() }));
const vouchflow = vi.hoisted(() => ({ signPayload: vi.fn() }));
const vault = vi.hoisted(() => ({ decryptCard: vi.fn() }));
const pairing = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn().mockResolvedValue(true),
  isPaymentPasskeyUnavailable: vi.fn((_err: unknown) => false),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "appr_1" }),
  useRouter: () => router,
  usePathname: () => "/vault/pay/appr_1",
}));
vi.mock("../../../../lib/navigation", () => navigation);

vi.mock("../../../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
}));

// Avoid loading the WebAuthn/vouchflow machinery — the sensitive add flow is
// covered by the shared CardEntry's own path; here we drive its onSaved.
vi.mock("../../../../lib/vouchflow", () => ({
  getVouchflow: () => vouchflow,
}));

vi.mock("../../../../lib/pairing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../../lib/pairing")>()),
  ...pairing,
}));

vi.mock("@trusty-squire/vault/e2e", () => ({
  decryptCard: vault.decryptCard,
}));

vi.mock("@trusty-squire/vault/hpke", () => ({
  sealToRecipient: vi.fn().mockResolvedValue("sealed-card"),
}));

vi.mock("../../../../components/CardEntry", () => ({
  CardEntry: (props: {
    onSaved?: (r: { id: string; label: string; last4: string | null }) => void;
  }) => (
    <button
      type="button"
      data-testid="card-entry"
      onClick={() => props.onSaved?.({ id: "card_new", label: "Personal", last4: "4242" })}
    >
      add card (stub)
    </button>
  ),
}));

import PaymentApprovalPage from "../page";

// The ceremony response carries the server-bound card needed for authorization.
const BOUND_CARD = {
  id: "card_new",
  label: "Personal",
  brand: "Visa",
  last4: "4242",
  createdAt: "2026-07-01T00:00:00.000Z",
};
const LEGACY_BOUND_CARD = {
  ...BOUND_CARD,
  brand: null,
  last4: null,
};
const OTHER_BOUND_CARD = {
  ...BOUND_CARD,
  id: "card_other",
  label: "Work",
  last4: "1111",
};

let bound = false;
let cardListFailures = 0;
let ceremonyUnauthorizedAfterBind = false;
let failCardListAfterBind = false;
let bindFailures = 0;
let loseBindResponse = false;
let lostResponseCardRef = "card_new";
let cardListOverride: unknown[] | null = null;
let approvalAmountCents = 6000;
let approvalCurrency = "USD";
let approvalReason = "gift";
let approvalItem = "phone case";

function approvalBody() {
  const metadata =
    cardListOverride?.[0] ?? (lostResponseCardRef === "card_other" ? OTHER_BOUND_CARD : BOUND_CARD);
  return {
    id: "appr_1",
    status: "pending",
    merchant: "CASETiFY",
    checkout_origin: "https://casetify.com",
    amount_cents: approvalAmountCents,
    currency: approvalCurrency,
    nonce: "nonce",
    card_ref: bound ? lostResponseCardRef : null,
    operator_pubkey: "AAAA",
    account_binding: "opaque-account-binding",
    expires_at: "2026-07-01T00:10:00.000Z",
    item: approvalItem,
    reason: approvalReason,
    agent: "claude-code",
    card: bound
      ? {
          blob: JSON.stringify({ prf_salt: "AAAA", ciphertext: "encrypted" }),
          brand: (metadata as typeof BOUND_CARD).brand,
          last4: (metadata as typeof BOUND_CARD).last4,
        }
      : null,
  };
}

function ceremonyBody() {
  const current = approvalBody();
  return {
    ...current,
    approval_payload_sha256: "synthetic-approval-payload-hash",
    card:
      current.card === null
        ? null
        : {
            blob: current.card.blob,
            label:
              (cardListOverride?.[0] as typeof BOUND_CARD | undefined)?.label ??
              (lostResponseCardRef === "card_other" ? OTHER_BOUND_CARD.label : BOUND_CARD.label),
            last4: current.card.last4,
          },
  };
}

beforeEach(() => {
  bound = false;
  cardListFailures = 0;
  ceremonyUnauthorizedAfterBind = false;
  failCardListAfterBind = false;
  bindFailures = 0;
  loseBindResponse = false;
  lostResponseCardRef = "card_new";
  cardListOverride = null;
  approvalAmountCents = 6000;
  approvalCurrency = "USD";
  approvalReason = "gift";
  approvalItem = "phone case";
  vi.clearAllMocks();
  pairing.getPairingState.mockResolvedValue({ enrolled: true });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.isPaymentPasskeyUnavailable.mockReturnValue(false);
  vouchflow.signPayload.mockImplementation(async ({ payload }: { payload: unknown }) => ({
    assertion: "e30.synthetic.signature",
    payload: JSON.stringify(payload),
    prfResult: new Uint8Array(32),
  }));
  vault.decryptCard.mockResolvedValue({ pan: "4242424242424242" });
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
    if (path === "/v1/vault/e2e") return Promise.resolve(cardListOverride ?? [BOUND_CARD]);
    if (path === "/v1/pay/approvals/appr_1/ceremony") {
      if (ceremonyUnauthorizedAfterBind && bound) {
        return Promise.reject(new api.ApiError("web_session_required", 401));
      }
      if (cardListFailures > 0) {
        cardListFailures -= 1;
        return Promise.reject(new Error("card unavailable"));
      }
      return Promise.resolve(ceremonyBody());
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  api.apiPost.mockImplementation((path: string) => {
    if (path === "/v1/pay/approvals/appr_1/bind-card") {
      if (loseBindResponse) {
        loseBindResponse = false;
        bound = true;
        return Promise.reject(new Error("bind response lost"));
      }
      if (bindFailures > 0) {
        bindFailures -= 1;
        return Promise.reject(new Error("bind unavailable"));
      }
      bound = true;
      if (failCardListAfterBind) cardListFailures += 1;
      return Promise.resolve({ card_ref: "card_new" });
    }
    if (path === "/v1/pay/approvals/appr_1/approve") {
      const { card, ...approval } = approvalBody();
      void card;
      const metadata = cardListOverride?.[0] ?? BOUND_CARD;
      return Promise.resolve({
        status: "verified",
        approval,
        card: {
          brand: (metadata as typeof BOUND_CARD).brand,
          last4: (metadata as typeof BOUND_CARD).last4,
        },
      });
    }
    return Promise.resolve({});
  });
});
afterEach(() => cleanup());

describe("pay page — JIT add-card ceremony", () => {
  it("names the signed-in account and switches back to this payment", async () => {
    bound = true;
    const originalGet = api.apiGet.getMockImplementation()!;
    api.apiGet.mockImplementation((path: string) =>
      path === "/v1/auth/whoami"
        ? Promise.resolve({ signed_in: true, email: "other@example.com" })
        : originalGet(path),
    );
    api.apiPost.mockImplementation((path: string) =>
      path === "/v1/auth/logout"
        ? Promise.resolve({ ok: true })
        : Promise.reject(new api.ApiError("mandate_signer_not_authorized", 403)),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    expect(await screen.findByText(/signed in as other@example.com/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Switch account" }));
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/login?next=%2Fvault%2Fpay%2Fappr_1"),
    );
  });

  it("starts in add-card mode for a card-less approval (no Approve yet)", async () => {
    approvalAmountCents = 6600;
    approvalCurrency = "JPY";
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByText("Add a card to pay")).toBeTruthy());
    expect(screen.getByTestId("card-entry")).toBeTruthy();
    // The card is impossible to tap past — no approve action exists yet.
    expect(screen.queryByRole("button", { name: /Approve payment/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ }).textContent).toContain("6,600");
    expect(screen.getByText("Card entered at checkout")).toBeTruthy();
    expect(screen.queryByText("We couldn't load the saved card for this payment.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("add → bind shows the server record before one passkey approval", async () => {
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    // Binds the stored card to the approval, server-side.
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/pay/approvals/appr_1/bind-card", {
        card_ref: "card_new",
      }),
    );

    const approve = await screen.findByRole("button", { name: /Approve payment/ });
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(screen.getByText("casetify.com")).toBeTruthy();
    expect(screen.getByText("phone case")).toBeTruthy();
    expect(screen.getByText("gift")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ }).textContent).toContain("$60.00");
    const boundLine = screen.getByText("Personal ··4242");
    expect(boundLine.textContent).toContain("Personal ··4242");
    expect(boundLine.textContent).not.toContain("4242424242424242");
    expect(approve.hasAttribute("disabled")).toBe(false);
    expect(vouchflow.signPayload).not.toHaveBeenCalled();

    await user.click(approve);
    await waitFor(() => expect(vouchflow.signPayload).toHaveBeenCalledTimes(1));
    expect(vouchflow.signPayload).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ account_binding: "opaque-account-binding" }),
      }),
    );
  });

  it("discloses server-record details before authorization without OAuth or account navigation", async () => {
    bound = true;
    render(<PaymentApprovalPage />);
    await screen.findByRole("button", { name: /Approve payment/ });
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.getByText("casetify.com")).toBeTruthy();
    expect(screen.getByText("phone case")).toBeTruthy();
    expect(screen.getByText("gift")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ }).textContent).toContain("$60.00");
    expect(api.apiGet).not.toHaveBeenCalledWith("/v1/pay/approvals/appr_1");
    expect(api.apiGet).not.toHaveBeenCalledWith("/v1/vault/e2e");
    expect(api.apiGet).not.toHaveBeenCalledWith("/v1/vault/e2e/card_new");
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByTestId("card-entry")).toBeNull();
    expect(screen.queryByRole("button", { name: "Account" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Vault" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Cards" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Activity" })).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("/");
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("shows an initial ceremony error without redirecting the link holder to login", async () => {
    bound = true;
    ceremonyUnauthorizedAfterBind = true;
    render(<PaymentApprovalPage />);
    await screen.findByText("Failed to load payment approval.");
    expect(router.replace).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("lets the human deny and makes the page terminal without a passkey", async () => {
    bound = true;
    render(<PaymentApprovalPage />);
    const deny = await screen.findByRole("button", { name: "Deny" });

    await userEvent.setup().click(deny);

    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith("/v1/pay/approvals/appr_1/deny", {}),
    );
    expect(screen.getByText("Denied — no payment made.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve payment/ })).toBeNull();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("shows approval errors without sending the signer to web login", async () => {
    bound = true;
    api.apiPost.mockRejectedValue(new api.ApiError("web_session_required", 401));
    render(<PaymentApprovalPage />);

    await userEvent.setup().click(await screen.findByRole("button", { name: /Approve payment/ }));

    await screen.findByText("Failed to submit the payment approval.");
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("sends an expired approval session to login before denial", async () => {
    bound = true;
    api.apiPost.mockRejectedValue(new api.ApiError("web_session_required", 401));
    render(<PaymentApprovalPage />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Deny" }));

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith("/login?next=/vault/pay/appr_1"),
    );
  });

  it("shows normal payment copy for a genuine zero-dollar approval", async () => {
    bound = true;
    approvalAmountCents = 0;
    approvalCurrency = "USD";
    render(<PaymentApprovalPage />);
    await screen.findByRole("button", { name: /Approve payment/ });

    const paymentLine = screen.getByRole("heading", { level: 2, name: /to CASETiFY/ });
    expect(paymentLine.textContent).toContain("$0.00");
  });

  it("shows total not readable instead of 0 when the checkout amount could not be read", async () => {
    bound = true;
    approvalAmountCents = 0;
    approvalItem = "phone case — total not readable";
    approvalReason = "buy the case Dana asked for";
    render(<PaymentApprovalPage />);
    await screen.findByRole("button", { name: /Approve payment/ });

    const paymentLine = screen.getByRole("heading", { level: 2, name: /to CASETiFY/ });
    expect(paymentLine.textContent).toContain("total not readable");
    expect(paymentLine.textContent).not.toContain("$0.00");
    expect(screen.getByText("buy the case Dana asked for")).toBeTruthy();
  });

  it("blocks JIT approval when the server-bound card metadata cannot be loaded", async () => {
    failCardListAfterBind = true;
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByRole("button", { name: /Approve payment/ })).toBeNull();
    expect(screen.getByText(/Personal ··4242/i)).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.getByText("card unavailable")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(
      api.apiPost.mock.calls.some(([path]) => path === "/v1/pay/approvals/appr_1/approve"),
    ).toBe(false);
  });

  it("keeps the pre-bound legacy-card approval path enabled", async () => {
    bound = true;
    cardListOverride = [LEGACY_BOUND_CARD];
    render(<PaymentApprovalPage />);

    const approve = await screen.findByRole("button", { name: /Approve payment/ });
    expect(approve.hasAttribute("disabled")).toBe(false);
    expect(screen.getByText("Personal")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("preserves a successful bind when metadata refresh fails and retries only metadata", async () => {
    failCardListAfterBind = true;
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    expect(screen.queryByRole("button", { name: /Approve payment/ })).toBeNull();
    expect(screen.queryByTestId("card-entry")).toBeNull();
    expect(screen.getByText(/Personal ··4242/i)).toBeTruthy();
    expect(screen.getByText("card unavailable")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Retry" }));
    const approve = await screen.findByRole("button", { name: /Approve payment/ });
    expect(approve.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(
      api.apiPost.mock.calls.filter(([path]) => path === "/v1/pay/approvals/appr_1/bind-card"),
    ).toHaveLength(1);
  });

  it("shows ceremony refresh errors without requiring web login", async () => {
    ceremonyUnauthorizedAfterBind = true;
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    await userEvent.setup().click(screen.getByTestId("card-entry"));

    await screen.findByText("Failed to load the saved card details.");
    expect(router.replace).not.toHaveBeenCalled();
    expect(api.apiPost).toHaveBeenCalledWith("/v1/pay/approvals/appr_1/bind-card", {
      card_ref: "card_new",
    });
  });

  it("retries binding the same saved card without reopening card entry", async () => {
    bindFailures = 1;
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    const retry = await screen.findByRole("button", { name: "Retry attaching card" });
    expect(screen.queryByTestId("card-entry")).toBeNull();
    expect(screen.getByText("bind unavailable")).toBeTruthy();

    await user.click(retry);
    await screen.findByRole("button", { name: /Approve payment/ });
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.queryByTestId("card-entry")).toBeNull();

    const bindCalls = api.apiPost.mock.calls.filter(
      ([path]) => path === "/v1/pay/approvals/appr_1/bind-card",
    );
    expect(bindCalls).toEqual([
      ["/v1/pay/approvals/appr_1/bind-card", { card_ref: "card_new" }],
      ["/v1/pay/approvals/appr_1/bind-card", { card_ref: "card_new" }],
    ]);
  });

  it("reconciles an already-committed bind after its response is lost", async () => {
    loseBindResponse = true;
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    await screen.findByRole("button", { name: /Approve payment/ });
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.queryByTestId("card-entry")).toBeNull();
    expect(screen.queryByText("bind response lost")).toBeNull();
    expect(
      api.apiGet.mock.calls.filter(([path]) => path === "/v1/pay/approvals/appr_1/ceremony"),
    ).toHaveLength(2);
  });

  it("blocks a JIT approval reconciled to a different card", async () => {
    loseBindResponse = true;
    lostResponseCardRef = "card_other";
    render(<PaymentApprovalPage />);
    await waitFor(() => expect(screen.getByTestId("card-entry")).toBeTruthy());

    const user = userEvent.setup();
    await user.click(screen.getByTestId("card-entry"));

    await screen.findByText(
      "This payment was attached to a different card than the one you added.",
    );
    expect(screen.queryByRole("button", { name: /Approve payment/ })).toBeNull();
    expect(
      screen.getByText("This payment was attached to a different card than the one you added."),
    ).toBeTruthy();
    expect(screen.getByText("Work ··1111")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
  });
});

describe("pay page — single payment authorization", () => {
  it("shows a JPY approval as a whole-yen amount", async () => {
    bound = true;
    approvalAmountCents = 9845;
    approvalCurrency = "JPY";
    render(<PaymentApprovalPage />);

    const paymentLine = await screen.findByRole("heading", { level: 2, name: /to CASETiFY/ });
    expect(paymentLine.textContent).toContain("9,845");
    expect(paymentLine.textContent).not.toMatch(/9,845\.00/);
  });

  it("renders canonical payment details and names the bound card before authorization", async () => {
    bound = true;
    render(<PaymentApprovalPage />);
    await screen.findByRole("button", { name: /Approve payment/ });
    expect(screen.getByRole("heading", { level: 2, name: /to CASETiFY/ })).toBeTruthy();
    expect(screen.getByText("casetify.com")).toBeTruthy();
    expect(screen.getByText("phone case")).toBeTruthy();
    expect(screen.getByText("gift")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "$60.00 to CASETiFY" })).toBeTruthy();
    const namedLine = screen.getByText("Personal ··4242");
    // The bound card is named by non-secret label + last4; the sealed PAN
    // never appears in rendered text.
    expect(namedLine.textContent).toContain("Personal ··4242");
    expect(namedLine.textContent).not.toContain("4242424242424242");
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("signs the displayed canonical values exactly once and submits without OAuth", async () => {
    bound = true;
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await waitFor(() =>
      expect(vouchflow.signPayload).toHaveBeenCalledWith({
        context: "purchase",
        payload: {
          account_binding: "opaque-account-binding",
          approval_id: "appr_1",
          merchant: "CASETiFY",
          checkout_origin: "https://casetify.com",
          amount_cents: 6000,
          currency: "USD",
          nonce: "nonce",
          card_ref: "card_new",
          recipient_pubkey_hash: expect.any(String),
          item: "phone case",
          reason: "gift",
          agent: "claude-code",
        },
        minConfidence: "low",
        prfSalt: expect.any(Uint8Array),
      }),
    );
    expect(vouchflow.signPayload).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(api.apiPost).toHaveBeenCalledWith(
        "/v1/pay/approvals/appr_1/approve",
        expect.objectContaining({
          jws: "e30.synthetic.signature",
          sealed_card: "sealed-card",
        }),
      ),
    );
    expect(
      api.apiPost.mock.calls.filter(([path]) => path === "/v1/pay/approvals/appr_1/approve"),
    ).toHaveLength(1);
    expect(await screen.findByText("Approved — completing checkout.")).toBeTruthy();
    expect(screen.queryByText(/payment (?:confirmed|completed)|checkout complete\b/i)).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("signs and approves directly without OAuth when local IndexedDB enrollment is cold", async () => {
    bound = true;
    pairing.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await waitFor(() => expect(vouchflow.signPayload).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Approved — completing checkout.")).toBeTruthy();
    expect(navigation.navigateTo).not.toHaveBeenCalled();
  });

  it("uses OAuth only as the setup fallback when signPayload reports recovery required", async () => {
    bound = true;
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Recovery required"), {
        code: "passkey_recovery_required",
        reason: "unregistered_passkey",
      }),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    const setup = await screen.findByRole("button", { name: /Sign in and set up passkey/ });
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    await user.click(setup);
    await waitFor(() => expect(pairing.pairDevice).toHaveBeenCalledTimes(1));
    expect(pairing.registerEnrolledDevice).toHaveBeenCalledTimes(1);
    expect(api.apiGet).toHaveBeenCalledWith("/v1/vault/e2e");
    expect(
      api.apiPost.mock.calls.some(([path]) => path === "/v1/pay/approvals/appr_1/approve"),
    ).toBe(false);
  });

  it("preserves Approve payment on cold-cache not_found_or_cancelled while offering setup", async () => {
    bound = true;
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Passkey recovery could not complete."), {
        code: "passkey_recovery_required",
        reason: "not_found_or_cancelled",
      }),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    expect(await screen.findByText(/cancelled or no passkey was found/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve payment/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Sign in and set up passkey/ })).toBeTruthy();
  });

  it("keeps Approve payment and hides setup when biometric signing is cancelled", async () => {
    bound = true;
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Cancelled"), { code: "biometric_cancelled" }),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    expect(await screen.findByText(/Passkey verification was cancelled/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Approve payment/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
  });

  it("redirects top-level on 401 and keeps setup visible if claim returns false", async () => {
    bound = true;
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Recovery required"), {
        code: "passkey_recovery_required",
        reason: "unregistered_passkey",
      }),
    );
    const originalGet = api.apiGet.getMockImplementation()!;
    let e2eUnauthorized = true;
    api.apiGet.mockImplementation((path: string) =>
      path === "/v1/vault/e2e" && e2eUnauthorized
        ? Promise.reject(new api.ApiError("web_session_required", 401))
        : originalGet(path),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await user.click(await screen.findByRole("button", { name: /Sign in and set up passkey/ }));

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith("/login?next=/vault/pay/appr_1"),
    );
    expect(pairing.pairDevice).not.toHaveBeenCalled();

    e2eUnauthorized = false;
    pairing.registerEnrolledDevice.mockResolvedValueOnce(false);
    await user.click(screen.getByRole("button", { name: /Sign in and set up passkey/ }));
    expect(await screen.findByText(/couldn't verify this device's passkey/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Sign in and set up passkey/ })).toBeTruthy();
  });

  it("hands off to a window when passkey recovery fails inside an embedded payment sheet", async () => {
    bound = true;
    const parent = { postMessage: vi.fn() };
    Object.defineProperty(window, "parent", { value: parent, configurable: true });
    window.history.replaceState(
      {},
      "",
      `/vault/pay/appr_1?embed=sheet&return_origin=${encodeURIComponent("https://app.example.test")}`,
    );
    try {
      vouchflow.signPayload.mockRejectedValueOnce(
        Object.assign(new Error("Passkey recovery could not complete."), {
          code: "passkey_recovery_required",
          reason: "not_found_or_cancelled",
        }),
      );
      render(<PaymentApprovalPage />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
      expect(await screen.findByRole("button", { name: "Continue in a new window" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
    } finally {
      Object.defineProperty(window, "parent", { value: window, configurable: true });
      window.history.replaceState({}, "", "/vault/pay/appr_1");
    }
  });

  it("does not prepare or submit when the passkey cannot decrypt this account's card", async () => {
    bound = true;
    vault.decryptCard.mockRejectedValue(new Error("card decrypt failed"));
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await screen.findByText("card decrypt failed");
    expect(screen.getByRole("button", { name: /Approve payment/ })).toBeTruthy();
    expect(vouchflow.signPayload).toHaveBeenCalledTimes(1);
    expect(
      api.apiPost.mock.calls.some(([path]) => path === "/v1/pay/approvals/appr_1/approve"),
    ).toBe(false);
  });

  it("names the card unlock failure when decrypt rejects with an empty message", async () => {
    bound = true;
    // Chrome rejects a failed AES-GCM decrypt with an OperationError whose
    // message is "".
    vault.decryptCard.mockRejectedValue(new DOMException("", "OperationError"));
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await screen.findByText(/This card was saved with a different passkey/);
    const banner = document.querySelector(".app-banner.err");
    expect(banner?.textContent?.trim()).not.toBe("");
    expect(banner?.textContent).not.toContain("4242424242424242");
    expect(
      api.apiPost.mock.calls.some(([path]) => path === "/v1/pay/approvals/appr_1/approve"),
    ).toBe(false);
  });

  it("names the submit step when the approve request fails with an empty message", async () => {
    bound = true;
    api.apiPost.mockImplementation((path: string) =>
      path === "/v1/pay/approvals/appr_1/approve"
        ? Promise.reject(new api.ApiError("", 502))
        : Promise.resolve({}),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await screen.findByText("Failed to submit the payment approval.");
  });

  it("names the card-key mismatch when decrypt rejects with a non-empty OperationError", async () => {
    bound = true;
    vault.decryptCard.mockRejectedValue(
      new DOMException("The operation failed for an operation-specific reason", "OperationError"),
    );
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await screen.findByText(/This card was saved with a different passkey/);
  });

  it("shows an error instead of passkey setup when an enrolled passkey returns no card key", async () => {
    bound = true;
    pairing.isPaymentPasskeyUnavailable.mockImplementation((err: unknown) =>
      err instanceof Error ? err.message.toLowerCase().includes("prf result") : false,
    );
    vouchflow.signPayload.mockImplementation(async ({ payload }: { payload: unknown }) => ({
      assertion: "e30.synthetic.signature",
      payload: JSON.stringify(payload),
      prfResult: undefined,
    }));
    render(<PaymentApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Approve payment/ }));
    await screen.findByText(/did not return the key that unlocks this card/);
    expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
    expect(pairing.pairDevice).not.toHaveBeenCalled();
  });
});
