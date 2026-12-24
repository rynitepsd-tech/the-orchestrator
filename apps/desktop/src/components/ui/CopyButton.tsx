/** Icon button that copies text and says whether it worked. */

import type { JSX } from "react";
import { useEffect, useRef, useState } from "react";
import { AlertIcon, CheckIcon, CopyIcon } from "../icons";

export function CopyButton({
  text,
  label = "Copy",
  size = 14,
}: {
  text: string;
  label?: string;
  size?: number;
}): JSX.Element {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const show = (next: "done" | "failed") => {
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), next === "done" ? 1500 : 4000);
  };
  return (
    <button
      type="button"
      className={`icon-btn small copy-btn ${state}`}
      title={state === "failed" ? "Could not copy. Select the text instead." : label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(text).then(
          () => show("done"),
          () => show("failed"),
        );
      }}
    >
      {state === "done" ? (
        <CheckIcon size={size} />
      ) : state === "failed" ? (
        <AlertIcon size={size} />
      ) : (
        <CopyIcon size={size} />
      )}
      <span className="visually-hidden" role="status">
        {state === "done" ? "Copied" : state === "failed" ? "Could not copy" : ""}
      </span>
    </button>
  );
}
