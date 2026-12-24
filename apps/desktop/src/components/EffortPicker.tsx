/**
 * Reasoning-effort picker.
 *
 * Levels come verbatim from the model (`thinking.efforts`), so new tiers such
 * as `xhigh` or `max` appear without code changes. "auto" is OMP's own mode:
 * it picks an effort every turn from how open-ended the request is, and the
 * level it chose is shown next to it once known.
 */

import type { JSX } from "react";
import { effortName, PERSISTENT_EFFORT } from "../lib/models";
import { Select } from "./ui/Select";

/** OMP's per-turn automatic effort selector. */
const AUTO_EFFORT = "auto";
const MODEL_DEFAULT = "__default";

/** "Auto (high)" once auto has resolved a level, else the plain level name. */
export function effortLabel(level: string | undefined, resolved?: string): string {
  if (!level) return "Default";
  if (level === AUTO_EFFORT && resolved) return `Auto (${effortName(resolved).toLowerCase()})`;
  return effortName(level);
}

export function EffortPicker({
  efforts,
  value,
  resolved,
  onChange,
  variant = "field",
  disabled,
  side,
  allowDefault = true,
}: {
  efforts: string[];
  /** Current level; empty string means the model's default. */
  value: string;
  /** The level "auto" resolved to for the latest turn, when known. */
  resolved?: string;
  onChange: (level: string) => void;
  variant?: "field" | "ghost";
  disabled?: boolean;
  side?: "top" | "bottom";
  /** Offer the model's own setting, as a choice that can still be made. */
  allowDefault?: boolean;
}): JSX.Element | null {
  if (efforts.length === 0) return null;
  // Auto only makes sense for a model with a ladder to choose from.
  const levels = efforts.filter((l) => l !== AUTO_EFFORT);
  return (
    <Select
      label="Reasoning effort"
      title="How long the model thinks before it answers"
      variant={variant}
      side={side}
      disabled={disabled}
      className="effort-select"
      value={value || MODEL_DEFAULT}
      onChange={(v) => onChange(v === MODEL_DEFAULT ? "" : v)}
      options={[
        ...(allowDefault
          ? [{ value: MODEL_DEFAULT, label: "Default", description: "The model's own setting" }]
          : []),
        {
          value: AUTO_EFFORT,
          label: "Auto",
          description: "OMP picks an effort each turn from how open-ended the request is",
        },
        ...levels.map((level, i) => ({
          value: level,
          label: effortName(level),
          description:
            level === PERSISTENT_EFFORT
              ? "Can keep one request working for up to 24 hours, and bills for all of it"
              : undefined,
          separated: i === 0,
        })),
      ]}
    >
      {variant === "ghost" ? (
        <span className="select-value">{value ? effortLabel(value, resolved) : "Effort"}</span>
      ) : undefined}
    </Select>
  );
}
