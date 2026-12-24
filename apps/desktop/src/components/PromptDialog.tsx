/**
 * Minimal text-input dialog.
 *
 * WKWebView does not implement window.prompt() — it silently returns null —
 * so anything that needs a one-line answer (rename, names) goes through this.
 */

import type { JSX } from "react";
import { useState } from "react";
import { composing } from "../lib/keys";
import { Modal } from "./ui/Modal";

export function PromptDialog({
  title,
  initial,
  placeholder,
  submitLabel,
  onCancel,
  onSubmit,
}: {
  title: string;
  initial?: string;
  placeholder?: string;
  submitLabel?: string;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}): JSX.Element {
  const [value, setValue] = useState(initial ?? "");
  const submit = () => {
    if (value.trim()) onSubmit(value.trim());
  };

  return (
    <Modal label={title} className="prompt-dialog" onClose={onCancel}>
      <h3>{title}</h3>
      <input
        className="input"
        value={value}
        placeholder={placeholder}
        aria-label={title}
        autoFocus
        onFocus={(e) => e.target.select()}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !composing(e)) submit();
        }}
      />
      <div className="row modal-actions">
        <span className="spacer" />
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" disabled={!value.trim()} onClick={submit}>
          {submitLabel ?? "Save"}
        </button>
      </div>
    </Modal>
  );
}
