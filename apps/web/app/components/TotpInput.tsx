"use client";

import { useCallback, useMemo, useRef, useState } from "react";
import { validateTotpSecret } from "@trusty-squire/vault/totp";
import { decodeQrFromImageFile } from "../lib/qr";

export interface TotpInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  optional?: boolean;
  /** When defined, renders the "Require Vouchflow for 2FA" checkbox (default ON). */
  requireVouchflow?: boolean;
  onRequireVouchflowChange?: (next: boolean) => void;
  disabled?: boolean;
}

export function TotpInput({
  id,
  value,
  onChange,
  optional = false,
  requireVouchflow,
  onRequireVouchflowChange,
  disabled = false,
}: TotpInputProps) {
  const [reveal, setReveal] = useState(false);
  const [qrBusy, setQrBusy] = useState(false);
  const [qrError, setQrError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const trimmed = value.trim();
  const validation = useMemo(
    () => (trimmed.length === 0 ? null : validateTotpSecret(trimmed)),
    [trimmed],
  );

  const handleQrFile = useCallback(
    async (file: File | null | undefined) => {
      if (!file) return;
      setQrBusy(true);
      setQrError(null);
      try {
        const decoded = await decodeQrFromImageFile(file);
        if (decoded === null) {
          setQrError("Couldn't find a QR code in that image. Try cropping closer or pasting the setup key.");
          return;
        }
        const checked = validateTotpSecret(decoded);
        if (!checked.ok) {
          setQrError(
            checked.error === "unsupported_otp_type"
              ? "That QR code is counter-based (HOTP). Trusty Squire supports time-based (TOTP) authenticators."
              : "That QR code doesn't contain a valid TOTP authenticator key.",
          );
          return;
        }
        onChange(checked.normalized);
      } catch {
        setQrError("Couldn't read that image file. Try PNG or JPG, or paste the setup key directly.");
      } finally {
        setQrBusy(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [onChange],
  );

  const showPolicyToggle =
    requireVouchflow !== undefined &&
    onRequireVouchflowChange !== undefined &&
    (!optional || trimmed.length > 0);

  return (
    <>
      <div className="field">
        <label htmlFor={id}>
          Authenticator key (2FA){optional ? " — optional" : ""}
        </label>
        <input
          id={id}
          className="mono"
          type={reveal ? "text" : "password"}
          value={value}
          onChange={(e) => {
            setQrError(null);
            onChange(e.target.value);
          }}
          placeholder="Base32 setup key or otpauth://totp/…"
          autoComplete="off"
          disabled={disabled || qrBusy}
        />
        <div className="field-row-actions">
          <button
            type="button"
            className="linkbtn"
            onClick={() => setReveal((r) => !r)}
            disabled={disabled}
          >
            {reveal ? "hide" : "show"}
          </button>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            className="linkbtn"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || qrBusy}
          >
            {qrBusy ? "reading QR…" : "upload QR image"}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            aria-label="Upload authenticator QR code image"
            style={{ display: "none" }}
            onChange={(e) => void handleQrFile(e.target.files?.[0])}
          />
        </div>
        <span className="field-hint">
          Paste the setup key or upload a QR screenshot (decoded locally in your browser — the
          image is never uploaded). The seed stays server-side; agents only receive one-time codes.
        </span>
        {qrError !== null && (
          <div className="form-err" role="alert">
            {qrError}
          </div>
        )}
        {validation !== null && !validation.ok && qrError === null && (
          <div className="form-err" role="alert">
            {validation.error === "unsupported_otp_type"
              ? "Counter-based (HOTP) keys aren't supported — use a time-based (TOTP) authenticator key."
              : "Enter a valid Base32 setup key (at least 16 characters) or otpauth://totp/… URI."}
          </div>
        )}
        {validation !== null && validation.ok && (
          <span className="field-hint" role="status">
            Valid {validation.config.digits}-digit TOTP ({validation.config.period}s
            {validation.config.issuer ? ` · ${validation.config.issuer}` : ""}
            {validation.config.accountName ? ` (${validation.config.accountName})` : ""})
          </span>
        )}
      </div>

      {showPolicyToggle && (
        <div className="field">
          <label
            htmlFor={`${id}-vouchflow`}
            style={{ display: "flex", alignItems: "flex-start", gap: "8px", cursor: "pointer" }}
          >
            <input
              id={`${id}-vouchflow`}
              type="checkbox"
              checked={requireVouchflow}
              onChange={(e) => onRequireVouchflowChange(e.target.checked)}
              disabled={disabled}
              style={{ width: "auto", marginTop: "3px" }}
            />
            <span>Require Vouchflow passkey approval for 2FA codes</span>
          </label>
          <span className="field-hint">
            {requireVouchflow
              ? "Recommended for sensitive accounts: your phone approves each 2FA code with Face ID / passkey before filling."
              : "Zero-touch auto-fill: agents fill 2FA codes automatically on allowed sign-in hosts without prompting you."}
          </span>
        </div>
      )}
    </>
  );
}
