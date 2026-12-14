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
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const e2e = vi.hoisted(() => ({ decryptCard: vi.fn(), encryptCard: vi.fn() }));
const signPayload = vi.hoisted(() => vi.fn());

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
vi.mock("@trusty-squire/vault/e2e", () => e2e);
vi.mock("../../lib/vouchflow", () => ({ getVouchflow: () => ({ signPayload }) }));

import VaultPage from "../page";

const CARD = {
  id: "card_a",
  label: "Personal",
  brand: "Visa",
  last4: "4242",
  createdAt: "2026-07-01T00:00:00.000Z",
};

// Synthetic card only — never real data in fixtures.
const DECRYPTED = {
  pan: "4242424242424242",
  exp_month: "12",
  exp_year: "30",
  name: "Ada Lovelace",
  cvv: "987",
  billing: {
    line1: "1 Synthetic St",
    line2: "",
    city: "Testville",
    state: "",
    postal_code: "12345",
    country: "US",
  },
};

const BLOB = JSON.stringify({
  v: 1,
  cipher: "aes-256-gcm",
  iv: "aXY=",
  ct: "c2VhbGVk",
  prf_salt: btoa("synthetic-salt"),
});

beforeEach(() => {
  vi.clearAllMocks();
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
    if (path === "/v1/vault/credentials") return Promise.resolve({ credentials: [] });
    if (path === "/v1/vault/e2e") return Promise.resolve([CARD]);
    if (path === "/v1/vault/e2e/card_a") return Promise.resolve({ ...CARD, blob: BLOB });
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  signPayload.mockResolvedValue({ prfResult: new Uint8Array(32) });
  e2e.decryptCard.mockResolvedValue({ ...DECRYPTED });
});
afterEach(() => cleanup());

async function openDetails() {
  render(<VaultPage />);
  await waitFor(() => expect(screen.getByText("Personal")).toBeTruthy());
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Details for Personal" }));
  return user;
}

describe("card detail view", () => {
  it("starts one unlock and disables both entry points until it finishes", async () => {
    let finish!: (key: Uint8Array) => void;
    const pending = new Promise<Uint8Array>((resolve) => {
      finish = resolve;
    });
    signPayload.mockReturnValueOnce(pending.then((prfResult) => ({ prfResult })));
    const user = await openDetails();
    const title = screen.getByRole("button", { name: "Details for Personal" });
    const menu = screen.getByRole("button", { name: "Actions for Personal" });
    expect(screen.getByText("Revealing…")).toBeTruthy();
    expect(title.hasAttribute("disabled")).toBe(true);
    expect(menu.hasAttribute("disabled")).toBe(true);
    await user.click(title);
    await user.click(menu);
    expect(api.apiGet.mock.calls.filter(([path]) => path === "/v1/vault/e2e/card_a")).toHaveLength(1);
    expect(signPayload).toHaveBeenCalledTimes(1);
    expect(title.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector(".card-details")).toBeNull();
    finish(new Uint8Array(32));
    await screen.findByText("Ada Lovelace");
    expect(title.getAttribute("aria-expanded")).toBe("true");
  });

  it("reveals directly from the title and never displays the CVV", async () => {
    const key = new Uint8Array(32).fill(7);
    signPayload.mockResolvedValueOnce({ prfResult: key });
    await openDetails();
    await screen.findByText("4242 4242 4242 4242");
    expect(key).toEqual(new Uint8Array(32));
    expect(screen.getByText(/added /)).toBeTruthy();
    expect(signPayload).toHaveBeenCalledTimes(1);
    expect(signPayload).toHaveBeenCalledWith({
      context: "vault_card_reveal",
      payload: { card_id: CARD.id },
      minConfidence: "low",
      prfSalt: new TextEncoder().encode("synthetic-salt"),
    });
    expect(e2e.decryptCard).toHaveBeenCalledTimes(1);
    expect(e2e.decryptCard.mock.calls[0][0]).toBe(key);
    expect(screen.getByText("Ada Lovelace")).toBeTruthy();
    expect(screen.getByText("12 / 30")).toBeTruthy();
    expect(screen.getByText("1 Synthetic St, Testville, 12345, US")).toBeTruthy();

    // THE invariant: the decrypted CVV value and any cvv field label are
    // absent from the entire document.
    expect(document.body.textContent).not.toContain("987");
    expect(document.body.textContent?.toLowerCase()).not.toContain("cvv");
  });

  it("shares reveal and collapse across the menu, title and Hide button", async () => {
    render(<VaultPage />);
    const user = userEvent.setup();
    const menu = await screen.findByRole("button", { name: "Actions for Personal" });
    const title = screen.getByRole("button", { name: "Details for Personal" });
    await user.click(menu);
    await user.click(screen.getByRole("menuitem", { name: "Show details" }));
    await screen.findByText("Ada Lovelace");
    await user.click(title);
    expect(document.querySelector(".card-details")).toBeNull();
    await user.click(title);
    await user.click(menu);
    await user.click(screen.getByRole("menuitem", { name: "Hide details" }));
    expect(document.querySelector(".card-details")).toBeNull();
    await user.click(title);
    await user.click(await screen.findByRole("button", { name: "Hide" }));
    expect(document.querySelector(".card-details")).toBeNull();
    expect(signPayload).toHaveBeenCalledTimes(3);
  });

  it("keeps the row collapsed when signing returns no card key", async () => {
    signPayload.mockResolvedValueOnce({});
    await openDetails();
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This passkey couldn't unlock your card (PRF unavailable).",
    );
    expect(e2e.decryptCard).not.toHaveBeenCalled();
    expect(document.querySelector(".card-details")).toBeNull();
  });

  it.each([
    new DOMException("Cancelled", "NotAllowedError"),
    Object.assign(new Error("Cancelled"), { code: "biometric_cancelled" }),
  ])("allows retry after passkey cancellation (%s)", async (error) => {
    signPayload.mockRejectedValueOnce(error);
    await openDetails();
    expect((await screen.findByRole("alert")).textContent).toContain("cancelled");
    expect(signPayload).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".card-details")).toBeNull();
    expect(screen.getByLabelText("Details for Personal").hasAttribute("disabled")).toBe(false);
    expect(e2e.decryptCard).not.toHaveBeenCalled();
  });

  it("explains an empty WebCrypto decrypt failure without destroying the old card", async () => {
    const key = new Uint8Array(32).fill(3);
    signPayload.mockResolvedValueOnce({ prfResult: key });
    e2e.decryptCard.mockRejectedValue(new DOMException("", "OperationError"));
    await openDetails();
    await screen.findByText(
      "This card was saved with a different passkey. Open this link where you saved it, or add the card again here.",
    );
    expect(key).toEqual(new Uint8Array(32));
    expect(document.querySelector(".card-details")).toBeNull();
    expect(screen.queryByText("4242 4242 4242 4242")).toBeNull();
    expect(screen.getByRole("alert").textContent).not.toContain("remove the card");
  });
});
