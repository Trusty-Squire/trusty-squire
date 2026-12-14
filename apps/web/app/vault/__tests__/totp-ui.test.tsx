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

vi.mock("../../lib/vouchflow", () => ({
  getVouchflow: () => ({ signPayload: vi.fn() }),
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
  it("validates Base32 and otpauth://totp keys and defaults Vouchflow checkbox to ON", () => {
    const onChange = vi.fn();
    const onToggle = vi.fn();
    const { rerender } = render(
      <TotpInput
        id="test-totp"
        optional
        value=""
        onChange={onChange}
        requireVouchflow={true}
        onRequireVouchflowChange={onToggle}
      />,
    );

    expect(screen.queryByRole("checkbox")).toBeNull();

    rerender(
      <TotpInput
        id="test-totp"
        optional
        value="otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP&counter=1"
        onChange={onChange}
        requireVouchflow={true}
        onRequireVouchflowChange={onToggle}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain("HOTP");

    rerender(
      <TotpInput
        id="test-totp"
        optional
        value="otpauth://totp/GitHub:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=GitHub"
        onChange={onChange}
        requireVouchflow={true}
        onRequireVouchflowChange={onToggle}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Valid 6-digit TOTP");
    expect(screen.getByRole("status").textContent).toContain("GitHub");
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    expect(onToggle).toHaveBeenCalledWith(false);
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

describe("VaultPage Add 2FA modal default policy", () => {
  it("defaults Require Vouchflow to ON when attaching the first 2FA key to an existing Website Login", async () => {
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
              // List API reports false before TOTP is attached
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
          ],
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
    apiMocks.apiPut.mockResolvedValue({
      field_names: ["login", "password", "totp_secret"],
      rotated_at: "2026-12-14T19:00:00.000Z",
      has_totp: true,
      require_vouchflow_for_2fa: true,
    });

    render(<VaultPage />);

    // Row overflow menu stays strictly 4 verbs even on logins; 2FA management lives in the row detail.
    const actionsBtn = await screen.findByRole("button", { name: "Actions for github.com" });
    fireEvent.click(actionsBtn);
    const menuItems = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(menuItems).toEqual(["Show", "Copy", "Edit", "Delete"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Expand the login row and open Add 2FA from its detail drawer.
    fireEvent.click(screen.getByRole("button", { name: /^github\.com/i }));
    const add2faBtn = await screen.findByRole("button", { name: "Add 2FA" });
    fireEvent.click(add2faBtn);

    const checkbox = (await screen.findByRole("checkbox")) as HTMLInputElement;
    // Must default to checked (ON) even though list API reported require_vouchflow_for_2fa: false
    expect(checkbox.checked).toBe(true);

    const keyInput = screen.getByLabelText("Authenticator key (2FA)");
    fireEvent.change(keyInput, { target: { value: "JBSWY3DPEHPK3PXP" } });

    // Save WITHOUT touching the checkbox
    fireEvent.click(screen.getByRole("button", { name: "Save 2FA key" }));

    await waitFor(() => {
      expect(apiMocks.apiPut).toHaveBeenCalledWith("/v1/vault/credentials/cred_login_1/totp", {
        totp_secret: "JBSWY3DPEHPK3PXP",
        require_vouchflow_for_2fa: true,
      });
    });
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
