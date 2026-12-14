"use client";

import { useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import styles from "./Modal.module.css";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.closest("[hidden]")) return false;
    return true;
  });
}

// Accessible Daylight Ledger modal dialog: focus-trapped, restores focus on
// close, locks Escape/backdrop clicks when `preventClose` is true, and uses a
// scrollable body with an optional sticky hairline footer.
export function Modal({
  title,
  subtitle,
  onClose,
  preventClose = false,
  returnFocusRef,
  variant = "default",
  footer,
  className,
  bodyClassName,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  preventClose?: boolean;
  returnFocusRef?: RefObject<HTMLElement | null>;
  variant?: "default" | "ledger";
  footer?: ReactNode;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const returnFocusTargetRef = useRef<RefObject<HTMLElement | null> | undefined>(returnFocusRef);

  useEffect(() => {
    returnFocusTargetRef.current = returnFocusRef;
  }, [returnFocusRef]);

  // Capture trigger focus on mount, place initial focus inside dialog, and
  // restore focus to the opener on unmount.
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const dialog = dialogRef.current;
    if (dialog !== null) {
      const focusables = getFocusableElements(dialog);
      const initialTarget = focusables[0] ?? dialog;
      initialTarget.focus();
    }

    return () => {
      const target = returnFocusTargetRef.current?.current ?? previousFocusRef.current;
      if (target !== null && target.isConnected) {
        target.focus();
      }
    };
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!preventClose) onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (dialog === null) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        e.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !(active instanceof Node) || !dialog.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !(active instanceof Node) || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, preventClose]);

  const isLedger = variant === "ledger";
  const backdropClass = isLedger ? styles.backdrop : "modal-backdrop";
  const baseDialogClass = isLedger ? styles.dialog : "modal";
  const dialogClass = className !== undefined ? `${baseDialogClass} ${className}` : baseDialogClass;

  return (
    <div
      className={backdropClass}
      onClick={() => {
        if (!preventClose) onClose();
      }}
      role="presentation"
    >
      <div
        ref={dialogRef}
        className={dialogClass}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {isLedger ? (
          <>
            <div className={styles.head}>
              <h2 id={titleId} className={styles.title}>
                {title}
              </h2>
              {subtitle !== undefined && <p className={styles.sub}>{subtitle}</p>}
            </div>
            <div
              className={
                bodyClassName !== undefined ? `${styles.body} ${bodyClassName}` : styles.body
              }
            >
              {children}
            </div>
            {footer !== undefined && <div className={styles.foot}>{footer}</div>}
          </>
        ) : (
          <>
            <h2 id={titleId}>{title}</h2>
            {subtitle !== undefined && <p className="modal-sub">{subtitle}</p>}
            {children}
            {footer !== undefined && footer}
          </>
        )}
      </div>
    </div>
  );
}
