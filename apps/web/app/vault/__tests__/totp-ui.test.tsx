// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TotpInput } from "../../components/TotpInput";

vi.mock("../../lib/qr", () => ({
  decodeQrFromImageFile: vi.fn(),
}));

import { decodeQrFromImageFile } from "../../lib/qr";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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

    // Checkbox stays hidden until a TOTP key is entered on an optional form
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Enter an invalid HOTP URI -> clear error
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

    // Enter a valid TOTP URI -> valid status + checked Vouchflow toggle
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

  it("decodes QR image locally and populates the TOTP URI", async () => {
    vi.mocked(decodeQrFromImageFile).mockResolvedValueOnce(
      "otpauth://totp/Stripe:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Stripe",
    );
    const onChange = vi.fn();
    render(<TotpInput id="qr-totp" value="" onChange={onChange} />);

    const fileInput = screen.getByLabelText("Upload authenticator QR code image");
    const file = new File([new Uint8Array([1, 2, 3])], "qr.png", { type: "image/png" });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith(
        "otpauth://totp/Stripe:alice@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Stripe",
      );
    });
  });
});
