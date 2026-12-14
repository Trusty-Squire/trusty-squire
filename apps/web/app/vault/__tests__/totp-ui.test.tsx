// @vitest-environment happy-dom

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiPut: vi.fn(),
  apiPatch: vi.fn(),
  apiDelete: vi.fn(),
}));

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
const params = vi.hoisted(() => ({ id: "apr_otp_test_1" }));

vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/vault",
  useParams: () => params,
}));

vi.mock("../../lib/api", () => ({
  ApiError: apiMocks.ApiError,
  apiGet: apiMocks.apiGet,
  apiPost: apiMocks.apiPost,
  apiPut: apiMocks.apiPut,
  apiPatch: apiMocks.apiPatch,
  apiDelete: apiMocks.apiDelete,
  timeAgo: () => "1m ago",
}));

vi.mock("../../lib/pairing", () => ({
  approvalErrorMessage: (err: unknown, fallback: string) =>
    err instanceof Error ? err.message : fallback,
  BIOMETRIC_CANCELLED_MESSAGE: "Cancelled",
  DEVICE_CLAIM_FAILED_MESSAGE: "Claim failed",
  DEVICE_ENROLLMENT_REQUIRED_MESSAGE: "Enroll required",
  PASSKEY_RECOVERY_CANCELLED_OR_MISSING_MESSAGE: "Recovery cancelled",
  WRONG_ACCOUNT_DEVICE_MESSAGE: "Wrong account",
  getPairingState: vi.fn(async () => ({ enrolled: true })),
  isAmbiguousPasskeyRecovery: () => false,
  isBiometricCancelled: () => false,
  isDeviceEnrollmentRequired: () => false,
  isPasskeyRecoveryRequired: () => false,
  isPaymentPasskeyUnavailable: () => false,
  isUnlinkedSigningDevice: () => false,
  pairDevice: vi.fn(),
  registerEnrolledDevice: vi.fn(async () => true),
}));

const vouchflowMocks = vi.hoisted(() => ({
  signPayload: vi.fn(async () => ({ assertion: "signed_mutation_jws" })),
}));

vi.mock("../../lib/vouchflow", () => ({
  getVouchflow: () => ({ signPayload: vouchflowMocks.signPayload }),
}));

import { TotpInput } from "../../components/TotpInput";
import VaultPage from "../page";
import TotpReleaseApprovalPage from "../otp/[id]/page";

/** Decode an uncompressed/standard RGBA PNG (colorType 6, bitDepth 8) into RGBA bytes for canvas tests. */
function decodeRgbaPng(buf: Buffer): { width: number; height: number; data: Uint8ClampedArray } {
  let off = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const chunk = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
    } else if (type === "IDAT") {
      idat.push(chunk);
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const stride = width * bpp;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]!;
    const rowStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const val = raw[rowStart + x]!;
      const left = x >= bpp ? out[dstStart + x - bpp]! : 0;
      const up = y > 0 ? out[dstStart - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? out[dstStart - stride + x - bpp]! : 0;
      let recon = val;
      if (filter === 1) recon = (val + left) & 0xff;
      else if (filter === 2) recon = (val + up) & 0xff;
      else if (filter === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        recon = (val + pr) & 0xff;
      }
      out[dstStart + x] = recon;
    }
  }
  return { width, height, data: out };
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("TotpInput", () => {
  it("validates Base32 and otpauth://totp keys without rendering any Vouchflow gating checkbox", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <TotpInput id="test-totp" optional value="" onChange={onChange} />,
    );

    expect(screen.queryByRole("checkbox")).toBeNull();

    rerender(
      <TotpInput
        id="test-totp"
        optional
        value="otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP&counter=1"
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("HOTP");

    rerender(
      <TotpInput
        id="test-totp"
        optional
        value="otpauth://totp/GitHub:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub"
        onChange={onChange}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Valid 6-digit TOTP");
    expect(screen.getByRole("status").textContent).toContain("GitHub");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("decodes a real QR PNG image locally through the jsQR fallback decoder (BarcodeDetector absent)", async () => {
    const pngPath = path.resolve(__dirname, "fixtures/totp-qr.png");
    const pngBytes = fs.readFileSync(pngPath);
    const decodedPng = decodeRgbaPng(pngBytes);

    // Ensure BarcodeDetector is absent so decodeQrFromImageFile exercises jsQR fallback.
    const prevDetector = (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;
    delete (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;

    // happy-dom lacks native PNG/canvas rasterization, so supply createImageBitmap +
    // canvas 2D getImageData from the real decoded PNG bytes while running real decodeQrFromImageFile + real jsQR.
    const prevCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn(async () => ({
      width: decodedPng.width,
      height: decodedPng.height,
      close: vi.fn(),
    }));
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({
        drawImage: vi.fn(),
        getImageData: () => ({
          data: decodedPng.data,
          width: decodedPng.width,
          height: decodedPng.height,
        }),
      } as unknown as CanvasRenderingContext2D);

    try {
      const onChange = vi.fn();
      render(<TotpInput id="qr-totp" value="" onChange={onChange} />);

      const fileInput = screen.getByLabelText("Upload authenticator QR code image");
      const file = new File([pngBytes], "totp-qr.png", { type: "image/png" });
      fireEvent.change(fileInput, { target: { files: [file] } });

      await waitFor(() => {
        expect(onChange).toHaveBeenCalledWith(
          "otpauth://totp/GitHub:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub",
        );
      });
    } finally {
      getContextSpy.mockRestore();
      if (prevDetector !== undefined) {
        (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector = prevDetector;
      }
      if (prevCreateImageBitmap !== undefined) {
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap = prevCreateImageBitmap;
      } else {
        delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
      }
    }
  });
});

describe("VaultPage 2FA UI", () => {
  it("attaches 2FA inside Edit modal with one Vouchflow ceremony, zero Vouchflow checkbox, and plain 2FA badge", async () => {
    apiMocks.apiGet.mockImplementation(async (url: string) => {
      if (url === "/v1/auth/me") {
        return {
          account: { id: "acct_1", email: "alice@example.com", display_name: "Alice" },
        };
      }
      if (url === "/v1/vault/credentials") {
        return {
          credentials: [
            {
              id: "cred_login_1",
              reference: "vault://acct_1/github.com/default",
              service: "github.com",
              label: "default",
              field_names: ["login", "password"],
              key_name: null,
              type: "username_password",
              allowed_hosts: [],
              auth_strategy: "username_password",
              login_hosts: ["github.com"],
              has_totp: false,
              require_vouchflow_for_2fa: false,
              favicon_domain: "github.com",
              created_at: "2026-12-10T00:00:00.000Z",
              rotated_at: null,
              last_retrieved_at: null,
              retrieval_count: 0,
              last_changed_at: "2026-12-10T00:00:00.000Z",
              age_days: 4,
              stale: false,
            },
            {
              id: "cred_login_2",
              reference: "vault://acct_1/gitlab.com/default",
              service: "gitlab.com",
              label: "default",
              field_names: ["login", "password", "totp_secret"],
              key_name: null,
              type: "username_password",
              allowed_hosts: [],
              auth_strategy: "username_password",
              login_hosts: ["gitlab.com"],
              has_totp: true,
              // Even if a legacy row has true, badge MUST be plain "2FA"
              require_vouchflow_for_2fa: true,
              favicon_domain: "gitlab.com",
              created_at: "2026-12-10T00:00:00.000Z",
              rotated_at: null,
              last_retrieved_at: null,
              retrieval_count: 0,
              last_changed_at: "2026-12-10T00:00:00.000Z",
              age_days: 4,
              stale: false,
            },
          ],
        };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_1/ceremony") {
        return { payload: { approval_id: "apr_fetch_1", operation: "fetch" } };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_1") {
        return {
          status: "approved",
          fields: { login: "alice@example.com", password: "pw-initial" },
          edit_token: "tok_edit_github_1",
        };
      }
      if (url === "/v1/status") return { billing_enabled: false };
      if (url === "/v1/auth/whoami") {
        return {
          signed_in: true,
          email: "alice@example.com",
          display_name: "Alice",
          identities: ["google"],
        };
      }
      if (url === "/v1/vault/e2e") return [];
      if (url === "/v1/account/oauth-identities") return { identities: [] };
      if (url.startsWith("/v1/vault/audit")) return { events: [], next_before: null };
      return {};
    });
    apiMocks.apiPost.mockImplementation(async (url: string) => {
      if (url === "/v1/vault/fetch-approvals") {
        return { approval_id: "apr_fetch_1" };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_1/approve") {
        return { status: "approved" };
      }
      return {};
    });
    apiMocks.apiPatch.mockResolvedValue({
      id: "cred_login_1",
      reference: "vault://acct_1/github.com/default",
      label: "default",
      allowed_hosts: [],
      login_hosts: ["github.com"],
      field_names: ["login", "password", "totp_secret"],
      has_totp: true,
    });

    render(<VaultPage />);

    // Login row with 2FA shows plain "2FA", never "2FA · Vouchflow"
    expect(await screen.findByText("2FA")).toBeTruthy();
    expect(screen.queryByText(/2FA\s*·\s*Vouchflow/i)).toBeNull();

    // Expanding the login row adds no extra Add 2FA / Manage 2FA buttons.
    fireEvent.click(screen.getByRole("button", { name: /^github\.com/i }));
    expect(screen.queryByRole("button", { name: /Add 2FA|Manage 2FA/i })).toBeNull();

    // Row overflow menu stays strictly 4 verbs even on logins; clicking Edit opens unified modal.
    const actionsBtn = await screen.findByRole("button", { name: "Actions for github.com" });
    fireEvent.click(actionsBtn);
    const menuItems = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(menuItems).toEqual(["Show", "Copy", "Edit", "Delete"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit" }));

    const keyInput = (await screen.findByLabelText("Authenticator key (2FA)")) as HTMLInputElement;
    expect(keyInput.type).toBe("text");
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Invalid HOTP key disables Save and displays an inline alert beside the authenticator input (not above Label).
    fireEvent.change(keyInput, {
      target: { value: "otpauth://hotp/GitHub?secret=JBSWY3DPEHPK3PXP&counter=1" },
    });
    const hotpAlert = screen.getByRole("alert");
    const labelInput = screen.getByLabelText("Label");
    expect(hotpAlert.textContent).toContain("HOTP");
    expect(hotpAlert.id).toBeTruthy();
    expect(keyInput.getAttribute("aria-invalid")).toBe("true");
    expect(keyInput.getAttribute("aria-describedby")).toBe(hotpAlert.id);
    expect(labelInput.compareDocumentPosition(hotpAlert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(keyInput.compareDocumentPosition(hotpAlert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(hotpAlert.closest(`div`)?.parentElement?.contains(keyInput)).toBe(true);
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);

    // Entering a valid Base32 key enables Save and shows TOTP status linked via aria-describedby without any checkbox.
    fireEvent.change(keyInput, { target: { value: "jbsw y3dp ehpk 3pxp" } });
    const statusEl = screen.getByRole("status");
    expect(statusEl.textContent).toContain("Valid 6-digit TOTP");
    expect(keyInput.getAttribute("aria-invalid")).toBeNull();
    expect(keyInput.getAttribute("aria-describedby")).toBe(statusEl.id);
    expect(screen.queryByRole("checkbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(apiMocks.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_login_1", {
        edit_token: "tok_edit_github_1",
        fields: {
          login: "alice@example.com",
          password: "pw-initial",
          totp_secret: "JBSWY3DPEHPK3PXP",
        },
      });
    });
    // Exactly ONE Vouchflow signature (on Edit open) — zero second ceremony on Save.
    expect(vouchflowMocks.signPayload).toHaveBeenCalledTimes(1);
  });

  it("edits and removes existing login 2FA alongside label and sign-in hosts in one PATCH with zero Vouchflow checkbox", async () => {
    apiMocks.apiGet.mockImplementation(async (url: string) => {
      if (url === "/v1/auth/me") {
        return {
          account: { id: "acct_1", email: "alice@example.com", display_name: "Alice" },
        };
      }
      if (url === "/v1/vault/credentials") {
        return {
          credentials: [
            {
              id: "cred_login_2",
              reference: "vault://acct_1/gitlab.com/default",
              service: "gitlab.com",
              label: "default",
              field_names: ["login", "password", "totp_secret"],
              key_name: null,
              type: "username_password",
              allowed_hosts: [],
              auth_strategy: "username_password",
              login_hosts: ["gitlab.com"],
              has_totp: true,
              require_vouchflow_for_2fa: false,
              favicon_domain: "gitlab.com",
              created_at: "2026-12-10T00:00:00.000Z",
              rotated_at: null,
              last_retrieved_at: null,
              retrieval_count: 0,
              last_changed_at: "2026-12-10T00:00:00.000Z",
              age_days: 4,
              stale: false,
            },
          ],
        };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_2/ceremony") {
        return { payload: { approval_id: "apr_fetch_2", operation: "fetch" } };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_2") {
        return {
          status: "approved",
          fields: {
            login: "alice@example.com",
            password: "pw-gitlab",
            totp_secret: "JBSWY3DPEHPK3PXP",
          },
          edit_token: "tok_edit_gitlab_2",
        };
      }
      if (url === "/v1/status") return { billing_enabled: false };
      if (url === "/v1/auth/whoami") {
        return {
          signed_in: true,
          email: "alice@example.com",
          display_name: "Alice",
          identities: ["google"],
        };
      }
      if (url === "/v1/vault/e2e") return [];
      if (url === "/v1/account/oauth-identities") return { identities: [] };
      if (url.startsWith("/v1/vault/audit")) return { events: [], next_before: null };
      return {};
    });
    apiMocks.apiPost.mockImplementation(async (url: string) => {
      if (url === "/v1/vault/fetch-approvals") {
        return { approval_id: "apr_fetch_2" };
      }
      if (url === "/v1/vault/fetch-approvals/apr_fetch_2/approve") {
        return { status: "approved" };
      }
      return {};
    });
    apiMocks.apiPatch.mockResolvedValue({
      id: "cred_login_2",
      reference: "vault://acct_1/gitlab.com/default",
      label: "work",
      allowed_hosts: [],
      login_hosts: ["gitlab.com", "auth.gitlab.com"],
      field_names: ["login", "password"],
      has_totp: false,
    });

    render(<VaultPage />);

    const actionsBtn = await screen.findByRole("button", { name: "Actions for gitlab.com" });
    fireEvent.click(actionsBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));

    const labelInput = await screen.findByLabelText("Label");
    const hostsInput = screen.getByLabelText("Sign-in hosts");
    const keyInput = screen.getByLabelText("Authenticator key (2FA)") as HTMLInputElement;

    // Existing totp_secret is shown in plain text inside Authenticator key (2FA) and NOT duplicated in Fields.
    expect(keyInput.value).toBe("JBSWY3DPEHPK3PXP");
    expect(screen.queryByDisplayValue("totp_secret")).toBeNull();

    // Obsolete Vouchflow 2FA checkbox must not appear in Edit modal.
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByText(/Require Vouchflow passkey approval for 2FA codes/i)).toBeNull();

    // Remove 2FA key + update label and sign-in hosts in one Save with zero second Face ID ceremony.
    fireEvent.click(screen.getByRole("button", { name: "Remove 2FA key" }));
    expect(keyInput.value).toBe("");
    fireEvent.change(labelInput, { target: { value: "work" } });
    fireEvent.change(hostsInput, { target: { value: "gitlab.com\nauth.gitlab.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(apiMocks.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_login_2", {
        edit_token: "tok_edit_gitlab_2",
        fields: {
          login: "alice@example.com",
          password: "pw-gitlab",
        },
        label: "work",
        login_hosts: ["gitlab.com", "auth.gitlab.com"],
      });
    });
    expect(vouchflowMocks.signPayload).toHaveBeenCalledTimes(1);
  });

  it("matches API website-login classification: shows 2FA for legacy type=username_password logins and hides it for API keys with a TOTP-named field", async () => {
    const credentials = [
      {
        id: "cred_legacy_login",
        reference: "vault://acct_1/legacy.example.com/default",
        service: "legacy.example.com",
        label: "default",
        field_names: ["username", "pin"],
        key_name: null,
        type: "username_password",
        allowed_hosts: [],
        auth_strategy: null,
        login_hosts: ["legacy.example.com"],
        has_totp: false,
        require_vouchflow_for_2fa: false,
        favicon_domain: "legacy.example.com",
        created_at: "2026-12-10T00:00:00.000Z",
        rotated_at: null,
        last_retrieved_at: null,
        retrieval_count: 0,
        last_changed_at: "2026-12-10T00:00:00.000Z",
        age_days: 4,
        stale: false,
      },
      {
        id: "cred_api_with_totp_field",
        reference: "vault://acct_1/acme-api/default",
        service: "acme-api",
        label: "default",
        field_names: ["api_key", "totp_secret"],
        key_name: "ACME_API_KEY",
        type: "api_key",
        allowed_hosts: ["api.acme.example"],
        auth_strategy: null,
        login_hosts: [],
        has_totp: true,
        require_vouchflow_for_2fa: false,
        favicon_domain: "acme.example",
        created_at: "2026-12-10T00:00:00.000Z",
        rotated_at: null,
        last_retrieved_at: null,
        retrieval_count: 0,
        last_changed_at: "2026-12-10T00:00:00.000Z",
        age_days: 4,
        stale: false,
      },
    ];

    let approvalSeq = 0;
    apiMocks.apiGet.mockImplementation(async (url: string) => {
      if (url === "/v1/auth/me") {
        return {
          account: { id: "acct_1", email: "alice@example.com", display_name: "Alice" },
        };
      }
      if (url === "/v1/vault/credentials") return { credentials };
      if (url === "/v1/vault/fetch-approvals/apr_cls_1/ceremony") {
        return { payload: { approval_id: "apr_cls_1", operation: "fetch" } };
      }
      if (url === "/v1/vault/fetch-approvals/apr_cls_1") {
        return {
          status: "approved",
          fields: { username: "alice", pin: "1234" },
          edit_token: "tok_cls_1",
        };
      }
      if (url === "/v1/vault/fetch-approvals/apr_cls_2/ceremony") {
        return { payload: { approval_id: "apr_cls_2", operation: "fetch" } };
      }
      if (url === "/v1/vault/fetch-approvals/apr_cls_2") {
        return {
          status: "approved",
          fields: { api_key: "sk_live_123", totp_secret: "JBSWY3DPEHPK3PXP" },
          edit_token: "tok_cls_2",
        };
      }
      if (url === "/v1/status") return { billing_enabled: false };
      if (url === "/v1/auth/whoami") {
        return {
          signed_in: true,
          email: "alice@example.com",
          display_name: "Alice",
          identities: ["google"],
        };
      }
      if (url === "/v1/vault/e2e") return [];
      if (url === "/v1/account/oauth-identities") return { identities: [] };
      if (url.startsWith("/v1/vault/audit")) return { events: [], next_before: null };
      return {};
    });
    apiMocks.apiPost.mockImplementation(async (url: string) => {
      if (url === "/v1/vault/fetch-approvals") {
        approvalSeq += 1;
        return { approval_id: `apr_cls_${approvalSeq}` };
      }
      if (url.endsWith("/approve")) return { status: "approved" };
      return {};
    });

    render(<VaultPage />);

    // 1. Legacy login with type: "username_password" and auth_strategy: null shows Authenticator key (2FA) and Sign-in hosts.
    fireEvent.click(await screen.findByRole("button", { name: "Actions for legacy.example.com" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByLabelText("Authenticator key (2FA)")).toBeTruthy();
    expect(screen.getByLabelText("Sign-in hosts")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // 2. API key with a totp_secret field (has_totp: true) does NOT expose Authenticator key (2FA);
    //    totp_secret remains editable in the generic Fields list.
    fireEvent.click(screen.getByRole("button", { name: "Actions for acme-api" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(await screen.findByLabelText("Allowed hosts")).toBeTruthy();
    expect(screen.queryByLabelText("Authenticator key (2FA)")).toBeNull();
    expect(screen.getByDisplayValue("totp_secret")).toBeTruthy();
    expect(screen.getByDisplayValue("JBSWY3DPEHPK3PXP")).toBeTruthy();
  });

  it("preserves multiple untouched authenticator aliases on label-only and non-TOTP edits, and renders QR errors beside the authenticator input", async () => {
    const credentials = [
      {
        id: "cred_multi_totp",
        reference: "vault://acct_1/multi.example.com/default",
        service: "multi.example.com",
        label: "default",
        field_names: ["login", "password", "totp_secret", "otp_secret"],
        key_name: null,
        type: "username_password",
        allowed_hosts: [],
        auth_strategy: "username_password",
        login_hosts: ["multi.example.com"],
        has_totp: true,
        require_vouchflow_for_2fa: false,
        favicon_domain: "multi.example.com",
        created_at: "2026-12-10T00:00:00.000Z",
        rotated_at: null,
        last_retrieved_at: null,
        retrieval_count: 0,
        last_changed_at: "2026-12-10T00:00:00.000Z",
        age_days: 4,
        stale: false,
      },
    ];

    let approvalSeq = 0;
    apiMocks.apiGet.mockImplementation(async (url: string) => {
      if (url === "/v1/auth/me") {
        return {
          account: { id: "acct_1", email: "alice@example.com", display_name: "Alice" },
        };
      }
      if (url === "/v1/vault/credentials") return { credentials };
      if (url.endsWith("/ceremony")) {
        return { payload: { approval_id: `apr_multi_${approvalSeq}`, operation: "fetch" } };
      }
      if (url.startsWith("/v1/vault/fetch-approvals/")) {
        return {
          status: "approved",
          fields: {
            login: "alice@example.com",
            password: "pw-initial",
            totp_secret: "JBSWY3DPEHPK3PXP",
            otp_secret: "MFRGGZDFMZTWQ2LK",
          },
          edit_token: `tok_multi_${approvalSeq}`,
        };
      }
      if (url === "/v1/status") return { billing_enabled: false };
      if (url === "/v1/auth/whoami") {
        return {
          signed_in: true,
          email: "alice@example.com",
          display_name: "Alice",
          identities: ["google"],
        };
      }
      if (url === "/v1/vault/e2e") return [];
      if (url === "/v1/account/oauth-identities") return { identities: [] };
      if (url.startsWith("/v1/vault/audit")) return { events: [], next_before: null };
      return {};
    });
    apiMocks.apiPost.mockImplementation(async (url: string) => {
      if (url === "/v1/vault/fetch-approvals") {
        approvalSeq += 1;
        return { approval_id: `apr_multi_${approvalSeq}` };
      }
      if (url.endsWith("/approve")) return { status: "approved" };
      return {};
    });
    apiMocks.apiPatch.mockResolvedValue({
      id: "cred_multi_totp",
      reference: "vault://acct_1/multi.example.com/default",
      label: "work",
      allowed_hosts: [],
      login_hosts: ["multi.example.com"],
      field_names: ["login", "password", "totp_secret", "otp_secret"],
      has_totp: true,
    });

    const prevDetector = (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector;
    const prevCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector = class {
      async detect() {
        return [{ rawValue: "otpauth://hotp/Multi?secret=JBSWY3DPEHPK3PXP&counter=1" }];
      }
    };
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn(async () => ({
      width: 2,
      height: 2,
      close: vi.fn(),
    }));

    try {
      render(<VaultPage />);

      // 1. Open Edit, trigger a QR upload error, verify it renders inside the Authenticator section linked to the input.
      fireEvent.click(await screen.findByRole("button", { name: "Actions for multi.example.com" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));

      const labelInput = await screen.findByLabelText("Label");
      const keyInput = screen.getByLabelText("Authenticator key (2FA)") as HTMLInputElement;
      expect(keyInput.value).toBe("JBSWY3DPEHPK3PXP");

      const qrFileInput = screen.getByLabelText("Upload authenticator QR code image");
      fireEvent.change(qrFileInput, {
        target: { files: [new File([new Uint8Array([0, 1, 2])], "hotp.png", { type: "image/png" })] },
      });

      const qrAlert = await screen.findByRole("alert");
      expect(qrAlert.textContent).toContain("counter-based (HOTP)");
      expect(keyInput.getAttribute("aria-invalid")).toBe("true");
      expect(keyInput.getAttribute("aria-describedby")).toBe(qrAlert.id);
      expect(labelInput.compareDocumentPosition(qrAlert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(keyInput.compareDocumentPosition(qrAlert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // 2. Label-only Save does NOT send `fields` and does NOT delete `otp_secret`.
      fireEvent.change(labelInput, { target: { value: "work" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(apiMocks.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_multi_totp", {
          edit_token: "tok_multi_1",
          label: "work",
        });
      });

      // 3. Re-open Edit and change only `password`: both `totp_secret` and `otp_secret` are preserved in `fields`.
      apiMocks.apiPatch.mockClear();
      fireEvent.click(await screen.findByRole("button", { name: "Actions for multi.example.com" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));

      const passwordInput = await screen.findByLabelText("password value");
      fireEvent.change(passwordInput, { target: { value: "pw-rotated" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(apiMocks.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_multi_totp", {
          edit_token: "tok_multi_2",
          fields: {
            login: "alice@example.com",
            password: "pw-rotated",
            totp_secret: "JBSWY3DPEHPK3PXP",
            otp_secret: "MFRGGZDFMZTWQ2LK",
          },
        });
      });

      // 4. Re-open Edit and explicitly replace the authenticator key: replaces aliases with the new canonical totp_secret.
      apiMocks.apiPatch.mockClear();
      fireEvent.click(await screen.findByRole("button", { name: "Actions for multi.example.com" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));

      const replaceKeyInput = (await screen.findByLabelText(
        "Authenticator key (2FA)",
      )) as HTMLInputElement;
      fireEvent.change(replaceKeyInput, { target: { value: "nbsw y3dp ehpk 3pxp" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(apiMocks.apiPatch).toHaveBeenCalledWith("/v1/vault/credentials/cred_multi_totp", {
          edit_token: "tok_multi_3",
          fields: {
            login: "alice@example.com",
            password: "pw-initial",
            totp_secret: "NBSWY3DPEHPK3PXP",
          },
        });
      });
    } finally {
      if (prevDetector !== undefined) {
        (globalThis as { BarcodeDetector?: unknown }).BarcodeDetector = prevDetector;
      }
      if (prevCreateImageBitmap !== undefined) {
        (globalThis as { createImageBitmap?: unknown }).createImageBitmap = prevCreateImageBitmap;
      } else {
        delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
      }
    }
  });
});

describe("TotpReleaseApprovalPage copy", () => {
  it("describes code release rather than browser fill when status is consumed", async () => {
    apiMocks.apiGet.mockResolvedValue({
      approval_id: "apr_otp_test_1",
      status: "consumed",
      credential: {
        reference: "vault://acct_1/github.com/default",
        service: "github.com",
        name: "github.com",
      },
      target_host: "github.com",
      agent: "codex",
      requested_by: "codex",
      reason: null,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      payload: {},
      payload_sha256: "abc",
    });

    render(<TotpReleaseApprovalPage />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("released to the broker");
    expect(status.textContent).not.toContain("was filled");
  });
});
