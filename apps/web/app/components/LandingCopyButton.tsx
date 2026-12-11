"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./PublicHeader.module.css";

const INSTALL_CMD = "npx @trusty-squire/mcp connect";

interface LandingCopyButtonProps {
  ariaLabel?: string;
}

export function LandingCopyButton({
  ariaLabel = "Copy install command",
}: LandingCopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(INSTALL_CMD);
    } catch {
      // Clipboard may be denied in non-HTTPS or restricted contexts; fail silently without false confirmation.
      return;
    }
    setCopied(true);
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
    }
    timerRef.current = setTimeout(() => {
      setCopied(false);
      timerRef.current = null;
    }, 1400);
  }

  return (
    <button
      className={styles.install}
      type="button"
      onClick={handleCopy}
      aria-label={ariaLabel}
    >
      <span>$ {INSTALL_CMD}</span>
      <span className={styles.installStatus} aria-live="polite">
        {copied ? (
          "Copied"
        ) : (
          <svg
            width="13"
            height="13"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="square"
            aria-hidden="true"
          >
            <rect x="5.5" y="5.5" width="8" height="8" />
            <path d="M3 10.5H2.5V2.5H10.5V3" />
          </svg>
        )}
      </span>
    </button>
  );
}
