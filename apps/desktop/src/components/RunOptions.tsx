/**
 * Speed and context switches for the current model.
 *
 * Each trades money or latency, so each says what it costs. One that is on is
 * named on the button itself: paying for priority should never be a surprise.
 * Options the model does not have are left out rather than shown dead.
 */

import type { JSX, ReactNode } from "react";
import { useRef, useState } from "react";
import { findModel, formatWindow, modelLabel } from "../lib/models";
import { toggleOption } from "../lib/run-options";
import { type SessionView, useStore } from "../store";
import { BoltIcon, ExpandIcon, HourglassIcon, SlidersIcon } from "./icons";
import { Popover } from "./ui/Popover";

export function RunOptions({
  view,
  disabled,
}: {
  view: SessionView;
  disabled?: boolean;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const { summary } = view;
  const models = useStore((s) => s.models);
  const model = findModel(models, summary.model);
  const id = summary.sessionId;
  const fast = Boolean(summary.fastMode);
  const slow = Boolean(summary.slowMode);
  const extended = Boolean(summary.extendedContext);
  // The catalogue's figure is a floor: OMP can resolve a larger live window,
  // so once on, show what the worker actually reports.
  const window_ =
    extended && view.liveContextWindow ? view.liveContextWindow : model?.extendedContextWindow;

  const on = [
    fast && { key: "fast", icon: <BoltIcon size={13} />, label: "Fast" },
    slow && { key: "slow", icon: <HourglassIcon size={13} />, label: view.slowModeLabel ?? "Slow" },
    extended && {
      key: "ctx",
      icon: <ExpandIcon size={13} />,
      label: window_ ? formatWindow(window_) : "Extended",
    },
  ].filter((x): x is { key: string; icon: JSX.Element; label: string } => Boolean(x));

  const nothing =
    view.fastModeAvailable === false && !fast && !view.slowModeAvailable && !(window_ && model);

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`select select-ghost run-options${open ? " open" : ""}${on.length ? " on" : ""}`}
        title={on.length ? "Speed and context options" : "Speed and context options: all standard"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Speed and context: ${on.map((o) => o.label).join(", ") || "standard"}`}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {on.length === 0 ? (
          <SlidersIcon size={15} />
        ) : (
          on.map((o) => (
            <span key={o.key} className="run-flag">
              {o.icon}
              <span className="ctl-label">{o.label}</span>
            </span>
          ))
        )}
      </button>
      {open && (
        <Popover
          anchor={ref}
          side="top"
          onClose={() => setOpen(false)}
          label="Speed and context"
          className="options-pop"
        >
          {(view.fastModeAvailable !== false || fast) && (
            <OptionRow
              icon={<BoltIcon />}
              title="Fast mode"
              on={fast}
              onChange={(v) => void toggleOption("session.setFastMode", id, v)}
            >
              Priority service from OpenAI or Anthropic. Uses your plan or credit much faster.
              {view.fastMayUseApiKey && (
                <span className="option-caution">
                  {" "}
                  You also have an API key saved for this provider. If your plan does not include
                  fast mode, requests use the key and are billed per token.
                </span>
              )}
            </OptionRow>
          )}
          {nothing && (
            <p className="hint options-none">
              {modelLabel(models, summary.model)} runs at one speed with one context size.
            </p>
          )}
          {view.slowModeAvailable && (
            <OptionRow
              icon={<HourglassIcon />}
              title="Slow mode"
              on={slow}
              onChange={(v) => void toggleOption("session.setSlowMode", id, v)}
            >
              Cheaper, lower-priority service. Can also keep a Claude subscription working after its
              limit.
              {view.slowModeLabel && <strong> {view.slowModeLabel}</strong>}
            </OptionRow>
          )}
          {window_ && model && (
            <OptionRow
              icon={<ExpandIcon />}
              title="Extended context"
              on={extended}
              onChange={(v) => void toggleOption("session.setExtendedContext", id, v)}
            >
              Up to {formatWindow(window_)} tokens instead of {formatWindow(model.contextWindow)}.
              Long prompts may be billed at a higher rate.
            </OptionRow>
          )}
        </Popover>
      )}
    </>
  );
}

function OptionRow({
  icon,
  title,
  on,
  onChange,
  children,
}: {
  icon: JSX.Element;
  title: string;
  on: boolean;
  onChange: (on: boolean) => void;
  children: ReactNode;
}): JSX.Element {
  return (
    <label className="option-row">
      <span className="menu-icon">{icon}</span>
      <span className="option-text">
        <span className="option-title">{title}</span>
        <span className="menu-description">{children}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={on}
        checked={on}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}
