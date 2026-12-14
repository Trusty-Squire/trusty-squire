// @vitest-environment happy-dom
// edit_payment_card's human half. The ceremony hands the page the sealed
// blob; the card is decrypted HERE with the passkey PRF, edited HERE, and
// re-encrypted HERE before anything is submitted. Load-bearing assertions:
// the sealed blob / PAN never render outside the edit form, the signed
// payload carries the exact re-encrypted card as mutation.after, and a
// malformed stored expiry (the DBS bug) can be corrected in place — no
// delete-and-re-add required.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as PairingModule from "../../../../lib/pairing";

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
}));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const navigation = vi.hoisted(() => ({ navigateTo: vi.fn() }));
const vouchflow = vi.hoisted(() => ({ signPayload: vi.fn() }));
const pairing = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn().mockResolvedValue(true),
}));
const passkey = vi.hoisted(() => ({ evaluatePrf: vi.fn() }));
const e2e = vi.hoisted(() => ({ decryptCard: vi.fn(), encryptCard: vi.fn() }));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "card_mutation_1" }),
  useRouter: () => router,
  usePathname: () => "/vault/mutate-card/card_mutation_1",
}));
vi.mock("../../../../lib/navigation", () => navigation);
vi.mock("../../../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
}));
vi.mock("../../../../lib/vouchflow", () => ({ getVouchflow: () => vouchflow }));
vi.mock("../../../../lib/pairing", async (importOriginal) => ({
  ...(await importOriginal<typeof PairingModule>()),
  ...pairing,
}));
vi.mock("../../../../lib/passkey", () => passkey);
vi.mock("@trusty-squire/vault/e2e", () => e2e);

import CardMutationApprovalPage from "../page";

const CEREMONY = {
  approval_id: "card_mutation_1",
  status: "pending" as const,
  operation: "edit_card" as const,
  card: { id: "card_a", label: "Personal", brand: "Visa", last4: "4242" },
  before: { label: "Personal", brand: "Visa", last4: "4242" },
  after: null,
  expires_at: "2026-08-22T12:10:00.000Z",
  payload: { mutation: { operation: "card.edit_card", after: null } },
  payload_sha256: "payload-hash",
  blob: JSON.stringify({
    v: 1,
    cipher: "aes-256-gcm",
    iv: "aXY=",
    ct: "c2VhbGVk",
    prf_salt: btoa("synthetic-salt"),
  }),
};

// Synthetic card only — never real data in fixtures. The malformed
// exp_month mirrors the DBS card stored with an invalid expiry.
const DECRYPTED = {
  pan: "4242424242424242",
  exp_month: "13",
  exp_year: "99",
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

const RE_ENCRYPTED = {
  v: 1,
  cipher: "aes-256-gcm",
  iv: "bmV3LWl2",
  ct: "bmV3LWN0",
};

beforeEach(() => {
  vi.clearAllMocks();
  pairing.getPairingState.mockResolvedValue({ enrolled: true });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.registerEnrolledDevice.mockResolvedValue(true);
  passkey.evaluatePrf.mockResolvedValue(new Uint8Array(32));
  e2e.decryptCard.mockResolvedValue({ ...DECRYPTED, billing: { ...DECRYPTED.billing } });
  e2e.encryptCard.mockResolvedValue({ ...RE_ENCRYPTED });
  vouchflow.signPayload.mockResolvedValue({ assertion: "signed-card-mutation-jws" });
  let approved = false;
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
    if (path === "/v1/vault/e2e") return Promise.resolve([]);
    if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
      return Promise.resolve({ ...CEREMONY, status: approved ? "approved" : "pending" });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  api.apiPost.mockImplementation((path: string) => {
    if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/approve") {
      approved = true;
      return Promise.resolve({ status: "approved" });
    }
    return Promise.reject(new Error(`unexpected POST ${path}`));
  });
});

afterEach(() => cleanup());

async function openEditor() {
  render(<CardMutationApprovalPage />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Unlock & edit" }));
  await waitFor(() => expect(e2e.decryptCard).toHaveBeenCalled());
  return user;
}

describe("card mutation approval page", () => {
  it("names the signed-in account and switches back to this card approval", async () => {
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
    const user = await openEditor();
    const expiry = screen.getByLabelText("Expiration");
    await user.clear(expiry);
    await user.type(expiry, "1230");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));
    expect(await screen.findByText(/signed in as other@example.com/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Switch account" }));
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith(
        "/login?next=%2Fvault%2Fmutate-card%2Fcard_mutation_1",
      ),
    );
  });

  it("sends a signed-out visitor to login with the approval link", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.reject(new api.ApiError("web_session_required", 401));
      }
      return Promise.resolve({ billing_enabled: false });
    });

    render(<CardMutationApprovalPage />);

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith(
        "/login?next=/vault/mutate-card/card_mutation_1",
      ),
    );
    expect(api.apiPost).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("shows only display metadata before the passkey ceremony — never the blob", async () => {
    render(<CardMutationApprovalPage />);
    expect(await screen.findByRole("heading", { name: "Personal ··4242" })).toBeTruthy();
    expect(screen.getByText("Visa ··4242")).toBeTruthy();
    const html = document.body.innerHTML ?? "";
    expect(html).not.toContain("c2VhbGVk");
    expect(html).not.toContain("4242424242424242");
    expect(screen.queryByRole("button", { name: /save and confirm/i })).toBeNull();
  });

  it("decrypts into the prefilled edit form after the passkey PRF ceremony", async () => {
    await openEditor();

    expect(passkey.evaluatePrf).toHaveBeenCalledTimes(1);
    expect(e2e.decryptCard).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("Card number") as HTMLInputElement).value).toBe(
      "4242424242424242",
    );
    expect((screen.getByLabelText("Expiration") as HTMLInputElement).value).toBe("13/99");
    expect((screen.getByLabelText("Label") as HTMLInputElement).value).toBe("Personal");
    expect((screen.getByLabelText("Name on card") as HTMLInputElement).value).toBe("Ada Lovelace");
    expect((screen.getByLabelText("City") as HTMLInputElement).value).toBe("Testville");
  });

  it.each([false, true])("denies the card request without signing (editor open: %s)", async (editing) => {
    api.apiPost.mockResolvedValueOnce({});
    if (editing) await openEditor();
    else render(<CardMutationApprovalPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Deny" }));

    expect(await screen.findByText("Denied — no change made.")).toBeTruthy();
    expect(api.apiPost.mock.calls).toEqual([["/v1/approvals/card_mutation_1/deny", {}]]);
    expect(screen.queryByLabelText("Card number")).toBeNull();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
    if (!editing) expect(e2e.decryptCard).not.toHaveBeenCalled();
  });

  it("returns to this card approval after sign-in when denial requires a session", async () => {
    api.apiPost.mockRejectedValueOnce(new api.ApiError("web_session_required", 401));
    render(<CardMutationApprovalPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith(
        "/login?next=/vault/mutate-card/card_mutation_1",
      ),
    );
    expect(screen.queryByText("Denied — no change made.")).toBeNull();
    expect(e2e.decryptCard).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("corrects a malformed stored expiry in place and submits the re-encrypted card", async () => {
    const user = await openEditor();
    const expiry = screen.getByLabelText("Expiration") as HTMLInputElement;

    // The stored blob's malformed DBS expiry (13/99) is corrected — the card
    // never has to be deleted and re-added.
    await user.clear(expiry);
    await user.type(expiry, "1230");
    expect(expiry.value).toBe("12/30");

    await user.click(screen.getByRole("button", { name: "Save and confirm" }));

    await waitFor(() => expect(api.apiPost).toHaveBeenCalled());
    expect(e2e.encryptCard).toHaveBeenCalledTimes(1);
    const [encryptKey, encryptCard] = e2e.encryptCard.mock.calls[0] as unknown[];
    expect(encryptKey).toBe(passkey.evaluatePrf.mock.results[0]!.value);
    expect(encryptCard).toMatchObject({
      pan: "4242424242424242",
      exp_month: "12",
      exp_year: "30",
      name: "Ada Lovelace",
      cvv: "987",
    });

    // The signed payload carries the exact re-encrypted blob as
    // mutation.after, preserving the PRF salt, with brand/last4 derived
    // from the PAN in this browser.
    const signedCall = vouchflow.signPayload.mock.calls[0]![0] as {
      context: string;
      payload: {
        mutation: { after: { label: string; blob: string; brand: string; last4: string } };
      };
      minConfidence: string;
    };
    expect(signedCall.context).toBe("vault_credential_mutation");
    expect(signedCall.minConfidence).toBe("low");
    expect(signedCall.payload.mutation.after.label).toBe("Personal");
    expect(signedCall.payload.mutation.after.brand).toBe("Visa");
    expect(signedCall.payload.mutation.after.last4).toBe("4242");
    const submittedBlob = JSON.parse(signedCall.payload.mutation.after.blob) as {
      ct: string;
      prf_salt: string;
    };
    expect(submittedBlob.ct).toBe("bmV3LWN0");
    expect(submittedBlob.prf_salt).toBe(btoa("synthetic-salt"));

    // The POST submits the new opaque blob + display metadata + JWS — and
    // no card value beyond the metadata the wallet already shows.
    expect(api.apiPost).toHaveBeenCalledWith(
      "/v1/vault/card-mutation-approvals/card_mutation_1/approve",
      {
        jws: "signed-card-mutation-jws",
        blob: signedCall.payload.mutation.after.blob,
        label: "Personal",
        brand: "Visa",
        last4: "4242",
      },
    );

    expect(await screen.findByText(/card updated/i)).toBeTruthy();
  });

  it("refuses to submit a still-malformed or past expiry", async () => {
    const user = await openEditor();
    const expiry = screen.getByLabelText("Expiration") as HTMLInputElement;

    await user.clear(expiry);
    await user.type(expiry, "13/30");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));
    expect(await screen.findByText(/valid future month/i)).toBeTruthy();
    expect(e2e.encryptCard).not.toHaveBeenCalled();
    expect(api.apiPost).not.toHaveBeenCalled();

    await user.clear(expiry);
    await user.type(expiry, "0120");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));
    expect(await screen.findByText(/valid future month/i)).toBeTruthy();
    expect(e2e.encryptCard).not.toHaveBeenCalled();
    expect(api.apiPost).not.toHaveBeenCalled();
  });

  it("sends an expired approval session to login", async () => {
    const user = await openEditor();
    api.apiPost.mockRejectedValue(new api.ApiError("web_session_required", 401));
    const expiry = screen.getByLabelText("Expiration") as HTMLInputElement;
    await user.clear(expiry);
    await user.type(expiry, "1230");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));
    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith(
        "/login?next=/vault/mutate-card/card_mutation_1",
      ),
    );
  });

  it("opens and saves card edits directly when local IndexedDB enrollment is cold", async () => {
    pairing.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    pairing.registerEnrolledDevice.mockResolvedValue(false);
    const user = await openEditor();
    const expiry = screen.getByLabelText("Expiration") as HTMLInputElement;
    await user.clear(expiry);
    await user.type(expiry, "1230");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));

    await waitFor(() => expect(vouchflow.signPayload).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/card updated/i)).toBeTruthy();
  });

  it("shows PasskeySetup inside the edit form when Save and confirm requires recovery and preserves edits", async () => {
    vouchflow.signPayload
      .mockRejectedValueOnce(
        Object.assign(new Error("Recovery required"), {
          code: "passkey_recovery_required",
          reason: "unregistered_passkey",
        }),
      )
      .mockResolvedValueOnce({ assertion: "signed-card-mutation-jws" });
    const user = await openEditor();
    const expiry = screen.getByLabelText("Expiration") as HTMLInputElement;
    await user.clear(expiry);
    await user.type(expiry, "1230");
    await user.click(screen.getByRole("button", { name: "Save and confirm" }));

    // Edit form stays open and renders PasskeySetup visibly.
    const setupBtn = await screen.findByRole("button", { name: "Sign in and set up passkey" });
    expect((screen.getByLabelText("Expiration") as HTMLInputElement).value).toBe("12/30");

    // Clicking setup checks /v1/vault/e2e, pairs, claims, and restores Save and confirm with edits intact.
    await user.click(setupBtn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save and confirm" })).toBeTruthy(),
    );
    expect(api.apiGet).toHaveBeenCalledWith("/v1/vault/e2e");
    expect(pairing.pairDevice).toHaveBeenCalledWith({ forceNew: false });
    expect((screen.getByLabelText("Expiration") as HTMLInputElement).value).toBe("12/30");

    await user.click(screen.getByRole("button", { name: "Save and confirm" }));
    expect(await screen.findByText(/card updated/i)).toBeTruthy();
  });

  it("reveals PasskeySetup when unlock fails because passkey is unavailable", async () => {
    passkey.evaluatePrf.mockRejectedValueOnce(
      Object.assign(new Error("PRF unsupported"), { code: "prf_unsupported" }),
    );
    render(<CardMutationApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Unlock & edit" }));
    expect(e2e.decryptCard).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /set up passkey/i })).toBeTruthy();
  });

  it("renders a deletion confirmation for delete_card and signs without decrypting the card", async () => {
    let deleted = false;
    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve({
          ...deleteCeremony,
          status: deleted ? "approved" : "pending",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/approve") {
        deleted = true;
        return Promise.resolve({ status: "approved", operation: "delete_card" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<CardMutationApprovalPage />);
    expect(await screen.findByRole("heading", { name: "Approve card delete" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unlock & edit" })).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Approve delete" }));

    expect(await screen.findByText(/card removed/i)).toBeTruthy();
    expect(passkey.evaluatePrf).not.toHaveBeenCalled();
    expect(e2e.decryptCard).not.toHaveBeenCalled();
    expect(e2e.encryptCard).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).toHaveBeenCalledWith({
      context: "vault_credential_mutation",
      payload: deleteCeremony.payload,
      minConfidence: "low",
    });
    expect(api.apiPost).toHaveBeenCalledWith(
      "/v1/vault/card-mutation-approvals/card_mutation_1/approve",
      { jws: "signed-card-mutation-jws" },
    );
  });

  it("awaits delayed passkey device registration before signing and submitting delete_card", async () => {
    let resolveClaim!: (claimed: boolean) => void;
    pairing.registerEnrolledDevice.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveClaim = resolve;
        }),
    );

    let deleted = false;
    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve({
          ...deleteCeremony,
          status: deleted ? "approved" : "pending",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/approve") {
        deleted = true;
        return Promise.resolve({ status: "approved", operation: "delete_card" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<CardMutationApprovalPage />);
    const approveBtn = await screen.findByRole("button", { name: "Approve delete" });
    const user = userEvent.setup();
    await user.click(approveBtn);

    // Registration is still in flight — signing and approval MUST wait for it.
    await waitFor(() => expect(pairing.registerEnrolledDevice).toHaveBeenCalledTimes(1));
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
    expect(api.apiPost).not.toHaveBeenCalled();

    resolveClaim(true);
    expect(await screen.findByText(/card removed/i)).toBeTruthy();
    expect(vouchflow.signPayload).toHaveBeenCalledTimes(1);
    expect(api.apiPost).toHaveBeenCalledWith(
      "/v1/vault/card-mutation-approvals/card_mutation_1/approve",
      { jws: "signed-card-mutation-jws" },
    );
  });

  it("deletes directly without pre-gating when local IndexedDB enrollment is cold", async () => {
    pairing.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    pairing.registerEnrolledDevice.mockResolvedValue(false);

    let deleted = false;
    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve({
          ...deleteCeremony,
          status: deleted ? "approved" : "pending",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/approve") {
        deleted = true;
        return Promise.resolve({ status: "approved", operation: "delete_card" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<CardMutationApprovalPage />);
    const approveBtn = await screen.findByRole("button", { name: "Approve delete" });
    await userEvent.setup().click(approveBtn);

    expect(await screen.findByText(/card removed/i)).toBeTruthy();
    expect(vouchflow.signPayload).toHaveBeenCalledTimes(1);
    expect(api.apiPost).toHaveBeenCalledWith(
      "/v1/vault/card-mutation-approvals/card_mutation_1/approve",
      { jws: "signed-card-mutation-jws" },
    );
  });

  it("preserves Approve delete on cold-cache not_found_or_cancelled while offering setup", async () => {
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Passkey recovery could not complete."), {
        code: "passkey_recovery_required",
        reason: "not_found_or_cancelled",
      }),
    );
    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve(deleteCeremony);
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<CardMutationApprovalPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Approve delete" }));

    expect(await screen.findByText(/cancelled or no passkey was found/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve delete" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in and set up passkey" })).toBeTruthy();
  });

  it("redirects to sign-in when mount claim fails with 401 instead of showing passkey setup", async () => {
    pairing.registerEnrolledDevice.mockRejectedValue(
      new api.ApiError("web_session_required", 401),
    );

    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve(deleteCeremony);
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<CardMutationApprovalPage />);
    const approveBtn = await screen.findByRole("button", { name: "Approve delete" });
    await userEvent.setup().click(approveBtn);

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith(
        "/login?next=/vault/mutate-card/card_mutation_1",
      ),
    );
    expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("re-enrolls and completes delete on the first setup click after a 409 device_enrollment_required refusal", async () => {
    let deleted = false;
    pairing.registerEnrolledDevice.mockImplementation(async (opts?: { auto?: boolean }) => {
      if (opts?.auto === true) {
        throw new api.ApiError("device_enrollment_required", 409);
      }
      return true;
    });

    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/e2e") return Promise.resolve([]);
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve({
          ...deleteCeremony,
          status: deleted ? "approved" : "pending",
        });
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.apiPost.mockImplementation((path: string) => {
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/approve") {
        deleted = true;
        return Promise.resolve({ status: "approved", operation: "delete_card" });
      }
      return Promise.reject(new Error(`unexpected POST ${path}`));
    });

    render(<CardMutationApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Approve delete" }));

    const setupBtn = await screen.findByRole("button", { name: /set up passkey/i });
    expect(navigation.navigateTo).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();

    // First setup click claims the device and immediately completes approval without bouncing back to setup.
    await user.click(setupBtn);
    expect(await screen.findByText(/card removed/i)).toBeTruthy();
    expect(api.apiGet).toHaveBeenCalledWith("/v1/vault/e2e");
    expect(vouchflow.signPayload).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
  });

  it("checks session on setup click (401 -> login) and keeps setup visible if claim returns false", async () => {
    pairing.registerEnrolledDevice.mockRejectedValueOnce(
      new api.ApiError("device_enrollment_required", 409),
    );
    const deleteCeremony = {
      ...CEREMONY,
      operation: "delete_card" as const,
      blob: null,
      payload: { mutation: { operation: "card.delete_card", after: null } },
    };
    let e2eUnauthorized = true;
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
      if (path === "/v1/vault/e2e") {
        return e2eUnauthorized
          ? Promise.reject(new api.ApiError("web_session_required", 401))
          : Promise.resolve([]);
      }
      if (path === "/v1/vault/card-mutation-approvals/card_mutation_1/ceremony") {
        return Promise.resolve(deleteCeremony);
      }
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<CardMutationApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Approve delete" }));
    await user.click(await screen.findByRole("button", { name: "Sign in and set up passkey" }));

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith(
        "/login?next=/vault/mutate-card/card_mutation_1",
      ),
    );
    expect(pairing.pairDevice).not.toHaveBeenCalled();

    // Signed-in 200 where claim resolves false keeps setup visible with error.
    e2eUnauthorized = false;
    pairing.registerEnrolledDevice.mockResolvedValue(false);
    await user.click(screen.getByRole("button", { name: "Sign in and set up passkey" }));
    expect(await screen.findByText(/couldn't verify this device's passkey/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in and set up passkey" })).toBeTruthy();
  });
});
