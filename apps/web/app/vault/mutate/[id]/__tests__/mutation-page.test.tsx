// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as PairingModule from "../../../../lib/pairing";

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
const pairing = vi.hoisted(() => ({
  getPairingState: vi.fn(),
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "mutation_1" }),
  useRouter: () => router,
  usePathname: () => "/vault/mutate/mutation_1",
}));
vi.mock("../../../../lib/navigation", () => navigation);
vi.mock("../../../../lib/api", () => ({
  ApiError: api.ApiError,
  apiGet: api.apiGet,
  apiPost: api.apiPost,
}));
vi.mock("../../../../lib/vouchflow", () => ({ getVouchflow: () => vouchflow }));
// The unlinked-device wording and its predicate are pure and live in the
// same module as the mocked device calls; keep the REAL ones so the page
// tests exercise the shipped copy rather than a stub of it.
vi.mock("../../../../lib/pairing", async (importOriginal) => ({
  ...(await importOriginal<typeof PairingModule>()),
  getPairingState: pairing.getPairingState,
  pairDevice: pairing.pairDevice,
  registerEnrolledDevice: pairing.registerEnrolledDevice,
}));

import CredentialMutationApprovalPage from "../page";

const ceremony = {
  approval_id: "mutation_1",
  status: "pending" as const,
  operation: "edit" as const,
  requested_by: "Codex",
  credential: {
    reference: "vault://account/subscription/credential",
    service: "OpenAI",
    name: "prod",
  },
  before: {
    label: "prod",
    allowed_hosts: ["api.openai.com"],
    login_hosts: [],
    auth_strategy: null,
  },
  after: {
    label: "prod",
    allowed_hosts: ["api.openai.com", "uploads.openai.com"],
    login_hosts: [],
    auth_strategy: null,
  },
  expires_at: "2026-08-22T12:10:00.000Z",
  payload: { mutation: { operation: "credential.edit" } },
  payload_sha256: "payload-hash",
};

beforeEach(() => {
  vi.clearAllMocks();
  pairing.getPairingState.mockResolvedValue({ enrolled: true });
  pairing.pairDevice.mockResolvedValue(undefined);
  pairing.registerEnrolledDevice.mockResolvedValue(false);
  vouchflow.signPayload.mockResolvedValue({ assertion: "signed-mutation-jws" });
  let approved = false;
  api.apiGet.mockImplementation((path: string) => {
    if (path === "/v1/status") return Promise.resolve({ billing_enabled: false });
    if (path === "/v1/vault/e2e") return Promise.resolve([]);
    if (path === "/v1/vault/mutation-approvals/mutation_1/ceremony") {
      return Promise.resolve({ ...ceremony, status: approved ? "approved" : "pending" });
    }
    return Promise.reject(new Error(`unexpected GET ${path}`));
  });
  api.apiPost.mockImplementation((path: string) => {
    if (path === "/v1/vault/mutation-approvals/mutation_1/approve") {
      approved = true;
      return Promise.resolve({ status: "approved" });
    }
    return Promise.reject(new Error(`unexpected POST ${path}`));
  });
});

afterEach(() => cleanup());

describe("credential mutation approval page", () => {
  // The ceremony is sessionless, so an approval link opened signed-out loads
  // normally; a failure to load is a failure to report, not a login prompt.
  it("shows a load failure in place rather than bouncing to login", async () => {
    api.apiGet.mockImplementation((path: string) => {
      if (path === "/v1/vault/mutation-approvals/mutation_1/ceremony") {
        return Promise.reject(new api.ApiError("credential_mutation_approval_not_found", 404));
      }
      return Promise.resolve({ billing_enabled: false });
    });

    render(<CredentialMutationApprovalPage />);

    await waitFor(() =>
      expect(screen.getByText("This approval link is invalid or was already used.")).toBeTruthy(),
    );
    expect(router.replace).not.toHaveBeenCalled();
    expect(api.apiPost).not.toHaveBeenCalled();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("shows the credential, requester, and only the changed metadata", async () => {
    render(<CredentialMutationApprovalPage />);
    expect(await screen.findByRole("heading", { name: "OpenAI (prod)" })).toBeTruthy();
    expect(screen.getByText("api.openai.com → api.openai.com, uploads.openai.com")).toBeTruthy();
    expect(screen.getByText("Codex")).toBeTruthy();
    expect(screen.queryByText("Login hosts")).toBeNull();
    expect(screen.queryByText("Authentication")).toBeNull();
    expect(screen.queryByText(/vault:\/\//)).toBeNull();
  });

  it("shows a rename to an em dash alongside a host change", async () => {
    const before = { ...ceremony.before, label: "default", allowed_hosts: ["api.stripe.com"] };
    api.apiGet.mockResolvedValue({
      ...ceremony,
      credential: { ...ceremony.credential, service: "Stripe", name: "default" },
      before,
      after: { ...before, label: "—", allowed_hosts: ["api.stripe.com", "files.stripe.com"] },
    });
    render(<CredentialMutationApprovalPage />);

    expect(await screen.findByRole("heading", { name: "Stripe", level: 2 })).toBeTruthy();
    expect(screen.getByText("Unnamed → “—”")).toBeTruthy();
    expect(screen.getByText("api.stripe.com → api.stripe.com, files.stripe.com")).toBeTruthy();
    expect(screen.queryByText("Login hosts")).toBeNull();
  });

  it("shows current metadata without a default name when an edit has no diff", async () => {
    const before = { ...ceremony.before, label: "default" };
    api.apiGet.mockResolvedValue({
      ...ceremony,
      credential: { ...ceremony.credential, name: "default" },
      before,
      after: before,
    });
    render(<CredentialMutationApprovalPage />);
    expect(await screen.findByRole("heading", { name: "OpenAI", level: 2 })).toBeTruthy();
    expect(screen.getByText("api.openai.com")).toBeTruthy();
    expect(screen.queryByText("default")).toBeNull();
    expect(screen.queryByText("Name")).toBeNull();
  });

  it("denies the request without signing or submitting a mutation", async () => {
    api.apiPost.mockResolvedValueOnce({});
    render(<CredentialMutationApprovalPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByText("Denied — no change made.")).toBeTruthy();
    expect(api.apiPost.mock.calls).toEqual([["/v1/approvals/mutation_1/deny", {}]]);
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("returns to this approval after sign-in when denial requires a session", async () => {
    api.apiPost.mockRejectedValueOnce(new api.ApiError("web_session_required", 401));
    render(<CredentialMutationApprovalPage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith("/login?next=/vault/mutate/mutation_1"),
    );
    expect(screen.queryByText("Denied — no change made.")).toBeNull();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
  });

  it("signs with the credential-mutation context and submits only the JWS", async () => {
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() =>
      expect(vouchflow.signPayload).toHaveBeenCalledWith({
        context: "vault_credential_mutation",
        payload: ceremony.payload,
        minConfidence: "low",
      }),
    );
    expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/mutation-approvals/mutation_1/approve", {
      jws: "signed-mutation-jws",
    });
    expect(await screen.findByText(/credential updated/i)).toBeTruthy();
  });

  // The only thing a visitor can be missing on a sessionless ceremony is a
  // device this account has claimed — say that, not the raw refusal code.
  // A signed-in browser opening the link claims its own passkey, so an owner
  // who enrolled long before this binding existed can answer the approval
  // without detouring through the vault to register first.
  it("claims this browser's enrolled device on mount", async () => {
    render(<CredentialMutationApprovalPage />);
    await screen.findByRole("button", { name: "Approve edit" });
    expect(pairing.registerEnrolledDevice).toHaveBeenCalledTimes(1);
  });

  // An unclaimed passkey is recoverable, not a dead end: signing in claims this
  // browser's device on the way back, so the human returns to a link that works
  // instead of reading an instruction to go do it themselves.
  it("sends an unclaimed signing device through login and back to this approval", async () => {
    api.apiPost.mockRejectedValue(new api.ApiError("mandate_signer_not_authorized", 403));
    render(<CredentialMutationApprovalPage />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith("/login?next=/vault/mutate/mutation_1"),
    );
    expect(screen.queryByText(/mandate_signer_not_authorized/)).toBeNull();
    // One attempt, never a retry loop.
    expect(
      api.apiPost.mock.calls.filter(
        ([path]: [string]) => path === "/v1/vault/mutation-approvals/mutation_1/approve",
      ),
    ).toHaveLength(1);
  });

  // Once the claim HAS landed this browser holds a session, so the same refusal
  // means that session is a different account. Another trip to login would just
  // return to the same 403, so the page has to stop and say so.
  it("stops redirecting once the device is claimed and the refusal persists", async () => {
    const originalGet = api.apiGet.getMockImplementation()!;
    api.apiGet.mockImplementation((path: string) =>
      path === "/v1/auth/whoami"
        ? Promise.resolve({ signed_in: true, email: "other@example.com" })
        : originalGet(path),
    );
    pairing.registerEnrolledDevice.mockResolvedValue(true);
    api.apiPost.mockImplementation((path: string) =>
      path === "/v1/auth/logout"
        ? Promise.resolve({ ok: true })
        : Promise.reject(new api.ApiError("mandate_signer_not_authorized", 403)),
    );
    render(<CredentialMutationApprovalPage />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() =>
      expect(screen.getByText(/request belongs to another Trusty Squire account/i)).toBeTruthy(),
    );
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByText(/mandate_signer_not_authorized/)).toBeNull();
    expect(await screen.findByText(/signed in as other@example.com/)).toBeTruthy();
    await userEvent.setup().click(screen.getByRole("button", { name: "Switch account" }));
    await waitFor(() => expect(api.apiPost).toHaveBeenCalledWith("/v1/auth/logout"));
    expect(router.replace).toHaveBeenCalledWith(
      `/login?next=${encodeURIComponent("/vault/mutate/mutation_1")}`,
    );
  });

  // Unlike an unlinked device, an assertion that named no device at all is not
  // something signing in can fix, so the page must say something a human can
  // act on rather than echo the wire code.
  it("explains an assertion that named no signing device, without redirecting", async () => {
    api.apiPost.mockRejectedValue(new api.ApiError("missing_device_token", 403));
    render(<CredentialMutationApprovalPage />);

    await userEvent.setup().click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() =>
      expect(screen.getByText(/couldn't verify which device signed/i)).toBeTruthy(),
    );
    expect(screen.queryByText(/missing_device_token/)).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  // A passkey enrolled mid-flow claims this browser, so the refusal that
  // follows is a wrong-account one — bouncing to login could not help.
  it("treats a passkey enrolled mid-flow as a claim, then explains rather than redirects", async () => {
    vouchflow.signPayload
      .mockRejectedValueOnce(
        Object.assign(new Error("Recovery required"), {
          code: "passkey_recovery_required",
          reason: "unregistered_passkey",
        }),
      )
      .mockResolvedValue({ assertion: "signed-mutation-jws" });
    // The mount claim finds nothing enrolled yet; only the setup below claims.
    pairing.registerEnrolledDevice.mockResolvedValueOnce(false).mockResolvedValue(true);
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));
    await user.click(await screen.findByRole("button", { name: /set up passkey/i }));
    await waitFor(() => expect(pairing.registerEnrolledDevice).toHaveBeenCalledTimes(2));

    api.apiPost.mockRejectedValue(new api.ApiError("mandate_signer_not_authorized", 403));
    await user.click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() =>
      expect(screen.getByText(/request belongs to another Trusty Squire account/i)).toBeTruthy(),
    );
    expect(navigation.navigateTo).not.toHaveBeenCalled();
  });

  it("signs directly without login even when local IndexedDB enrollment is cold", async () => {
    pairing.getPairingState.mockResolvedValue({ enrolled: false, deviceId: null });
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));

    await waitFor(() => expect(vouchflow.signPayload).toHaveBeenCalledTimes(1));
    expect(api.apiPost).toHaveBeenCalledWith("/v1/vault/mutation-approvals/mutation_1/approve", {
      jws: "signed-mutation-jws",
    });
    expect(await screen.findByText(/credential updated/i)).toBeTruthy();
    expect(navigation.navigateTo).not.toHaveBeenCalled();
  });

  it("reveals PasskeySetup only when signPayload reports recovery required or passkey unavailable", async () => {
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Recovery required"), {
        code: "passkey_recovery_required",
        reason: "unregistered_passkey",
      }),
    );
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));
    expect(api.apiPost).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /set up passkey/i })).toBeTruthy();
  });

  it("preserves Approve edit on cold-cache not_found_or_cancelled while offering setup", async () => {
    vouchflow.signPayload
      .mockRejectedValueOnce(
        Object.assign(new Error("Passkey recovery could not complete."), {
          code: "passkey_recovery_required",
          reason: "not_found_or_cancelled",
        }),
      )
      .mockResolvedValueOnce({ assertion: "signed-mutation-jws" });
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));

    expect(await screen.findByText(/cancelled or no passkey was found/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve edit" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in and set up passkey" })).toBeTruthy();

    // Retrying Approve directly succeeds without signing in.
    await user.click(screen.getByRole("button", { name: "Approve edit" }));
    expect(await screen.findByText(/credential updated/i)).toBeTruthy();
    expect(navigation.navigateTo).not.toHaveBeenCalled();
  });

  it("keeps Approve edit and hides setup when biometric signing is cancelled", async () => {
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Cancelled"), { code: "biometric_cancelled" }),
    );
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));

    expect(await screen.findByText(/Passkey verification was cancelled/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve edit" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /set up passkey/i })).toBeNull();
  });

  it("checks session before pairing and navigates top-level on 401 when clicking setup", async () => {
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Recovery required"), {
        code: "passkey_recovery_required",
        reason: "unregistered_passkey",
      }),
    );
    const originalGet = api.apiGet.getMockImplementation()!;
    api.apiGet.mockImplementation((path: string) =>
      path === "/v1/vault/e2e"
        ? Promise.reject(new api.ApiError("web_session_required", 401))
        : originalGet(path),
    );
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));
    await user.click(await screen.findByRole("button", { name: "Sign in and set up passkey" }));

    await waitFor(() =>
      expect(navigation.navigateTo).toHaveBeenCalledWith("/login?next=/vault/mutate/mutation_1"),
    );
    expect(pairing.pairDevice).not.toHaveBeenCalled();
  });

  it("keeps setup visible with an error if device claim returns false", async () => {
    vouchflow.signPayload.mockRejectedValueOnce(
      Object.assign(new Error("Recovery required"), {
        code: "passkey_recovery_required",
        reason: "unregistered_passkey",
      }),
    );
    pairing.registerEnrolledDevice.mockResolvedValue(false);
    render(<CredentialMutationApprovalPage />);
    const user = userEvent.setup();

    await user.click(await screen.findByRole("button", { name: "Approve edit" }));
    await user.click(await screen.findByRole("button", { name: "Sign in and set up passkey" }));

    expect(await screen.findByText(/couldn't verify this device's passkey/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in and set up passkey" })).toBeTruthy();
  });

  it("keeps a removed browser unclaimed on mount and requires explicit re-enrollment", async () => {
    const claimedTokens = new Set(["other_device"]);
    pairing.registerEnrolledDevice.mockImplementation(async (opts?: { auto?: boolean }) => {
      if (opts?.auto === true && !claimedTokens.has("removed_browser") && claimedTokens.size > 0) {
        throw new api.ApiError("device_enrollment_required", 409);
      }
      claimedTokens.add("removed_browser");
      return true;
    });

    render(<CredentialMutationApprovalPage />);
    const approveBtn = await screen.findByRole("button", { name: "Approve edit" });

    expect(pairing.registerEnrolledDevice).toHaveBeenCalledWith({ auto: true });
    expect(claimedTokens.has("removed_browser")).toBe(false);

    const user = userEvent.setup();
    await user.click(approveBtn);
    expect(await screen.findByText(/enroll this device to approve/i)).toBeTruthy();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(claimedTokens.has("removed_browser")).toBe(false);

    await user.click(screen.getByRole("button", { name: /set up passkey/i }));
    await waitFor(() => expect(claimedTokens.has("removed_browser")).toBe(true));
  });

  it("awaits an in-flight mount claim before deciding approval recovery on an immediate click", async () => {
    let rejectClaim!: (err: unknown) => void;
    pairing.registerEnrolledDevice.mockImplementation(
      () =>
        new Promise<boolean>((_resolve, reject) => {
          rejectClaim = reject;
        }),
    );

    render(<CredentialMutationApprovalPage />);
    const approveBtn = await screen.findByRole("button", { name: "Approve edit" });

    const clickPromise = userEvent.setup().click(approveBtn);
    await waitFor(() => expect(pairing.registerEnrolledDevice).toHaveBeenCalledWith({ auto: true }));
    expect(vouchflow.signPayload).not.toHaveBeenCalled();

    rejectClaim(new api.ApiError("device_enrollment_required", 409));
    await clickPromise;

    expect(await screen.findByText(/enroll this device to approve/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /set up passkey/i })).toBeTruthy();
    expect(vouchflow.signPayload).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});
