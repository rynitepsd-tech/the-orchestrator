/** Centred dialog: backdrop, focus trap, Escape, and focus return in one place. */

import type { JSX, KeyboardEvent, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { composing } from "../../lib/keys";

const FOCUSABLE =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])';

export function Modal({
  label,
  className,
  role = "dialog",
  onClose,
  onKeyDown,
  children,
}: {
  label: string;
  className?: string;
  role?: "dialog" | "alertdialog";
  /** Omit for a dialog that has to be finished, such as first-run setup. */
  onClose?: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  // Read while rendering: by the time effects run, an autofocused field inside
  // already has the focus.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  /** The field that focused itself, so a second run of the effect finds it again. */
  const inner = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    const at = document.activeElement as HTMLElement | null;
    if (el?.contains(at)) inner.current = at;
    else (inner.current ?? el)?.focus({ preventScroll: true });
    return () => {
      // Opened from a menu that closed with it: go back to where typing goes.
      const back = opener?.isConnected
        ? opener
        : document.querySelector<HTMLElement>(".main-page .composer-input");
      back?.focus({ preventScroll: true });
    };
  }, [opener]);

  return (
    <div
      className="modal-backdrop"
      // Only on the backdrop itself. Stopping the event inside the dialog would
      // also hide it from Tauri, which moves the window on it.
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is always dialog or alertdialog */}
      <div
        ref={ref}
        className={`modal${className ? ` ${className}` : ""}`}
        role={role}
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.key === "Escape" && onClose && !composing(e)) {
            e.stopPropagation();
            onClose();
          }
          if (e.key !== "Tab") return;
          const items = [...e.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
            (n) => n.offsetParent !== null,
          );
          if (!items.length) return;
          const first = items[0];
          const last = items[items.length - 1];
          const at = document.activeElement;
          if (e.shiftKey && (at === first || at === e.currentTarget)) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && at === last) {
            e.preventDefault();
            first.focus();
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
