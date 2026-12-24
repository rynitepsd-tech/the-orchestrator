/** Controls shared by the in-session composer and the home launcher. */

import type { ApprovalMode } from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import type { JSX } from "react";
import { modelLabel, modelMissing } from "../lib/models";
import type { SessionPreset } from "../lib/prefs";
import { useStore } from "../store";
import {
  ArrowUpIcon,
  LayersIcon,
  PaperclipIcon,
  PlusIcon,
  ShieldAskIcon,
  ShieldCheckIcon,
  StopIcon,
  UnlockIcon,
} from "./icons";
import { ProviderIcon } from "./ui/marks";
import { Select, type SelectOption } from "./ui/Select";

export const APPROVAL_OPTIONS: SelectOption<ApprovalMode>[] = [
  {
    value: "always-ask",
    label: "Manual",
    icon: <ShieldAskIcon />,
    description:
      "Every tool that changes something asks first. A subagent, once allowed, works on its own",
  },
  {
    value: "write",
    label: "Auto edits",
    icon: <ShieldCheckIcon />,
    description: "Edits run. Commands, deletes, renames and starting a subagent still ask",
  },
  {
    value: "yolo",
    label: "Full access",
    icon: <UnlockIcon />,
    description: "Commands and edits run without asking, inside and outside the project",
  },
];

/** Asked before Full access is turned on, wherever that happens. */
export function confirmFullAccess(scope: "session" | "launch"): Promise<boolean> {
  return ask(
    `Full access lets the agent run commands and edit files without asking first, also outside the project. ${
      scope === "session" ? "Turn it on for this session?" : "Start sessions this way?"
    }`,
    { title: "Full access", kind: "warning" },
  );
}

/** Permission mode. Enforced by the worker; this is only the switch. */
export function ApprovalSelect({
  value,
  onChange,
  disabled,
  scope,
}: {
  value: ApprovalMode;
  onChange: (mode: ApprovalMode) => void;
  disabled?: boolean;
  /** What full access applies to, for the confirmation. */
  scope: "session" | "launch";
}): JSX.Element {
  const pick = async (mode: ApprovalMode) => {
    if (mode === "yolo" && !(await confirmFullAccess(scope))) return;
    onChange(mode);
  };
  return (
    <Select
      label="Approvals"
      title="What the agent may do without asking"
      variant="ghost"
      side="top"
      className={`approval-select${value === "yolo" ? " full" : ""}`}
      value={value}
      options={APPROVAL_OPTIONS}
      onChange={(m) => void pick(m)}
      disabled={disabled}
    />
  );
}

const NEW_PRESET = "__new";

/** One line saying what a preset launches with. */
export function usePresetSummary(): (p: SessionPreset) => string {
  const models = useStore((s) => s.models);
  return (p) => {
    const advisors = p.advisors.filter((a) => a.enabled).length;
    if (modelMissing(models, p.model))
      return `${modelLabel(models, p.model)} is no longer available`;
    return [
      modelLabel(models, p.model),
      p.thinkingLevel,
      p.fastMode && "fast",
      p.slowMode && "slow",
      p.extendedContext && "extended context",
      advisors ? `${advisors} advisor${advisors === 1 ? "" : "s"}` : undefined,
    ]
      .filter(Boolean)
      .join(", ");
  };
}

export function PresetSelect({
  value,
  onPick,
  onNew,
  disabled,
  title,
}: {
  value?: string;
  onPick: (preset: SessionPreset) => void;
  onNew: () => void;
  disabled?: boolean;
  title: string;
}): JSX.Element {
  const presets = useStore((s) => s.prefs.presets);
  const defaultPreset = useStore((s) => s.prefs.defaultPreset);
  const summary = usePresetSummary();
  return (
    <Select
      label="Preset"
      title={title}
      variant="ghost"
      side="top"
      className="preset-select"
      value={value ?? ""}
      placeholder={presets.length ? "Custom" : "No preset"}
      disabled={disabled}
      options={[
        ...presets.map((p) => ({
          value: p.name,
          label: p.name,
          icon: <ProviderIcon model={p.model} size={15} />,
          description: summary(p),
          hint: p.name === defaultPreset ? "Default" : undefined,
        })),
        {
          value: NEW_PRESET,
          label: "New preset…",
          icon: <PlusIcon />,
          separated: presets.length > 0,
        },
      ]}
      onChange={(v) => {
        if (v === NEW_PRESET) return onNew();
        const p = presets.find((x) => x.name === v);
        if (p) onPick(p);
      }}
    >
      <LayersIcon size={14} />
      <span className="select-value ctl-label">
        {value ?? (presets.length ? "Custom" : "No preset")}
      </span>
    </Select>
  );
}

export function AttachButton({
  onClick,
  disabled,
}: {
  onClick: () => void;
  disabled?: boolean;
}): JSX.Element {
  return (
    <button
      type="button"
      className="icon-btn attach-btn"
      title="Attach images or files. You can also paste or drop them."
      onClick={onClick}
      disabled={disabled}
    >
      <PaperclipIcon size={16} />
    </button>
  );
}

export function SendButton({
  onClick,
  disabled,
  title,
}: {
  onClick: () => void;
  disabled?: boolean;
  title: string;
}): JSX.Element {
  return (
    <button
      type="button"
      className="send-btn"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label="Send"
    >
      <ArrowUpIcon size={17} strokeWidth={2.25} />
    </button>
  );
}

export function StopButton({ onClick }: { onClick: () => void }): JSX.Element {
  return (
    <button type="button" className="send-btn stop" onClick={onClick} title="Stop (Esc)">
      <StopIcon size={11} fill="currentColor" />
    </button>
  );
}
