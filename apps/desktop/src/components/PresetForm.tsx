/**
 * Preset editor — shared by first-run setup and Settings → Presets.
 *
 * A preset is a launch template: primary model + effort + a set of advisors.
 * Presets are Orchestrator-local; they never write OMP configuration.
 */

import type { AdvisorConfig, ModelInfo } from "@orchestrator/protocol";
import type { JSX, ReactNode } from "react";
import { useRef, useState } from "react";
import { formatWindow, modelMissing } from "../lib/models";
import type { SessionPreset } from "../lib/prefs";
import { useStore } from "../store";
import { EffortPicker } from "./EffortPicker";
import { BoltIcon, ExpandIcon, HourglassIcon, PlusIcon, TrashIcon } from "./icons";
import { ModelPicker } from "./ModelPicker";

export const RECOMMENDED_ADVISORS: AdvisorConfig[] = [
  {
    id: "advisor:Reviewer",
    name: "Reviewer",
    enabled: true,
    origin: "session",
    instructions: "Watch for bugs, regressions, and risky changes. Flag blockers early.",
  },
  {
    id: "advisor:Architect",
    name: "Architect",
    enabled: true,
    origin: "session",
    instructions: "Watch the overall approach: simplicity, structure, and scope creep.",
  },
];

/**
 * The names the advisors will be saved under. A name doubles as the advisor's
 * id, so a repeated one gets a number; one left blank is not saved.
 */
function savedNames(advisors: AdvisorConfig[]): string[] {
  const taken = new Set<string>();
  return advisors.map((a) => {
    const name = a.name.trim();
    let free = name;
    for (let n = 2; taken.has(free); n += 1) free = `${name} ${n}`;
    if (free) taken.add(free);
    return free;
  });
}

export function PresetForm({
  models,
  initial,
  saveLabel,
  losesDraft,
  onSave,
  onCancel,
}: {
  models: ModelInfo[];
  initial?: SessionPreset;
  saveLabel?: string;
  /** Opening the providers page closes this form, and what is in it goes. */
  losesDraft?: boolean;
  onSave: (p: SessionPreset) => void;
  onCancel?: () => void;
}): JSX.Element {
  const [name, setName] = useState(initial?.name ?? "");
  const [model, setModel] = useState<string | undefined>(initial?.model);
  const [effort, setEffort] = useState(initial?.thinkingLevel ?? "");
  const [fastMode, setFastMode] = useState(Boolean(initial?.fastMode));
  const [slowMode, setSlowMode] = useState(Boolean(initial?.slowMode));
  const [extendedContext, setExtendedContext] = useState(Boolean(initial?.extendedContext));
  const [advisors, setAdvisors] = useState<AdvisorConfig[]>(
    initial?.advisors.map((a) => ({ ...a })) ?? RECOMMENDED_ADVISORS.map((a) => ({ ...a })),
  );

  /** Advisor just added, so its name field takes focus. */
  const [added, setAdded] = useState<number>();
  const addRef = useRef<HTMLButtonElement>(null);
  const names = savedNames(advisors);
  const replaces = useStore((s) => {
    const trimmed = name.trim();
    return trimmed !== initial?.name && s.prefs.presets.some((p) => p.name === trimmed);
  });

  const selectedModel = model ? models.find((m) => m.key === model) : undefined;
  const efforts = selectedModel?.thinking?.efforts ?? [];

  const patchAdvisor = (idx: number, patch: Partial<AdvisorConfig>) => {
    setAdvisors((list) =>
      list.map((a, i) =>
        i === idx
          ? {
              ...a,
              ...patch,
              // Keep the derived id in sync when the name changes.
              id: patch.name !== undefined ? `advisor:${patch.name}` : a.id,
            }
          : a,
      ),
    );
  };

  const addAdvisor = () => {
    // The id is the name, so counting rows would repeat one after a removal.
    const taken = new Set(advisors.map((a) => a.name));
    let n = advisors.length + 1;
    while (taken.has(`Advisor ${n}`)) n += 1;
    setAdded(advisors.length);
    setAdvisors((list) => [
      ...list,
      { id: `advisor:Advisor ${n}`, name: `Advisor ${n}`, enabled: true, origin: "session" },
    ]);
  };

  const preset: SessionPreset = {
    name: name.trim(),
    model,
    thinkingLevel: effort || undefined,
    fastMode: fastMode || undefined,
    slowMode: slowMode || undefined,
    extendedContext: extendedContext || undefined,
    advisors: advisors
      .map((a, i) => ({ ...a, name: names[i], id: `advisor:${names[i]}` }))
      .filter((a) => a.name),
  };
  const state = JSON.stringify(preset);
  const [untouched] = useState(state);
  const unsaved = losesDraft && state !== untouched;

  const save = () => {
    if (preset.name) onSave(preset);
  };

  return (
    <div className="preset-form">
      <label className="field pf-name">
        <span>Preset name</span>
        <input
          className="input"
          value={name}
          placeholder="For example, Deep work"
          autoFocus={!initial?.name}
          onChange={(e) => setName(e.target.value)}
        />
        {replaces && (
          <span className="pf-note" role="status">
            Saving replaces your existing “{name.trim()}” preset.
          </span>
        )}
      </label>

      <section className="pf-part" aria-label="Primary agent">
        <div className="pf-head">
          <span className="dot pf-primary" />
          <h3>Primary agent</h3>
          <span className="hint">Does the work</span>
        </div>
        <div className={`pf-pair${efforts.length > 0 ? " two" : ""}`}>
          <div className="field">
            <span>Model</span>
            <ModelPicker
              value={model}
              onChange={(k) => {
                setModel(k);
                setEffort("");
              }}
              unsaved={unsaved}
            />
            {modelMissing(models, model) && <Retired />}
          </div>
          {efforts.length > 0 && (
            <div className="field">
              <span>Effort</span>
              <EffortPicker efforts={efforts} value={effort} onChange={setEffort} />
            </div>
          )}
        </div>

        <div className="pf-options">
          {/* OMP's default model is unknown here, so it stays on offer for it. */}
          {(!selectedModel || selectedModel.fastMode || fastMode) && (
            <Option
              icon={<BoltIcon />}
              title="Fast mode"
              on={fastMode}
              onChange={(on) => {
                setFastMode(on);
                if (on) setSlowMode(false);
              }}
            >
              Priority service from the provider. Uses your plan or credit much faster. If you also
              have an API key for the provider and your plan does not include fast mode, requests
              use the key and are billed per token.
            </Option>
          )}
          {(selectedModel?.slowMode || slowMode) && (
            <Option
              icon={<HourglassIcon />}
              title="Slow mode"
              on={slowMode}
              onChange={(on) => {
                setSlowMode(on);
                if (on) setFastMode(false);
              }}
            >
              Cheaper, lower-priority service. Can also keep a Claude subscription working after its
              limit.
            </Option>
          )}
          {(selectedModel?.extendedContextWindow || extendedContext) && (
            <Option
              icon={<ExpandIcon />}
              title="Extended context"
              on={extendedContext}
              onChange={setExtendedContext}
            >
              {selectedModel?.extendedContextWindow
                ? `Up to ${formatWindow(selectedModel.extendedContextWindow)} tokens instead of ${formatWindow(selectedModel.contextWindow)}.`
                : "A larger window where the model has one."}{" "}
              Long prompts may be billed at a higher rate.
            </Option>
          )}
        </div>
      </section>

      <section className="pf-part" aria-label="Advisors">
        <div className="pf-head">
          <span className="dot teal" />
          <h3>Advisors</h3>
          <span className="hint">Review the work as it happens</span>
        </div>
        <div className="pf-advisors">
          {advisors.map((a, i) => {
            const advisorModel = a.model ? models.find((m) => m.key === a.model) : undefined;
            const advisorEfforts = advisorModel?.thinking?.efforts ?? [];
            const label = a.name.trim() || `Advisor ${i + 1}`;
            return (
              <div key={i} className={`pf-advisor${a.enabled ? "" : " off"}`}>
                <div className="pf-advisor-head">
                  <input
                    className="input"
                    value={a.name}
                    placeholder="Advisor name"
                    aria-label="Advisor name"
                    autoFocus={i === added}
                    onFocus={(e) => {
                      if (i !== added) return;
                      e.target.select();
                      e.target.closest(".pf-advisor")?.scrollIntoView({ block: "nearest" });
                    }}
                    onBlur={() => i === added && setAdded(undefined)}
                    onChange={(e) => patchAdvisor(i, { name: e.target.value })}
                  />
                  <input
                    type="checkbox"
                    role="switch"
                    aria-checked={a.enabled}
                    checked={a.enabled}
                    title={a.enabled ? "On" : "Off: saved with the preset, but not used"}
                    aria-label={`Use ${label}`}
                    onChange={(e) => patchAdvisor(i, { enabled: e.target.checked })}
                  />
                  <button
                    type="button"
                    className="icon-btn pf-remove"
                    title={`Remove ${label}`}
                    onClick={() => {
                      setAdvisors((list) => list.filter((_, j) => j !== i));
                      addRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <TrashIcon size={14} />
                  </button>
                </div>
                {names[i] !== a.name.trim() && (
                  <p className="pf-note" role="status">
                    Another advisor has this name, so this one is saved as “{names[i]}”.
                  </p>
                )}
                {!names[i] && (
                  <p className="pf-note" role="status">
                    An advisor without a name is not saved.
                  </p>
                )}
                <div className={`pf-pair${advisorEfforts.length > 0 ? " two" : ""}`}>
                  <div className="field">
                    <span>Model</span>
                    <ModelPicker
                      value={a.model}
                      onChange={(k) => patchAdvisor(i, { model: k, thinkingLevel: undefined })}
                      unsaved={unsaved}
                    />
                    {modelMissing(models, a.model) && <Retired />}
                  </div>
                  {advisorEfforts.length > 0 && (
                    <div className="field">
                      <span>Effort</span>
                      <EffortPicker
                        efforts={advisorEfforts}
                        value={a.thinkingLevel ?? ""}
                        onChange={(lvl) => patchAdvisor(i, { thinkingLevel: lvl || undefined })}
                      />
                    </div>
                  )}
                </div>
                <textarea
                  className="input"
                  rows={2}
                  value={a.instructions ?? ""}
                  placeholder="What should this advisor watch for?"
                  aria-label={`What ${label} watches for`}
                  onChange={(e) => patchAdvisor(i, { instructions: e.target.value || undefined })}
                />
              </div>
            );
          })}
          {advisors.length === 0 && (
            <div className="empty">No advisors. The primary agent runs alone.</div>
          )}
          {/* Last, because that is where the new one appears. */}
          <button ref={addRef} type="button" className="pf-add" onClick={addAdvisor}>
            <PlusIcon size={14} />
            Add advisor
          </button>
        </div>
      </section>

      <div className="pf-foot">
        {onCancel && (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
        )}
        <button
          type="button"
          className="btn btn-primary"
          disabled={!name.trim()}
          title={name.trim() ? undefined : "Give the preset a name first"}
          onClick={save}
        >
          {saveLabel ?? "Save preset"}
        </button>
      </div>
    </div>
  );
}

/** The preset names a model OMP has dropped; it cannot start with it. */
function Retired(): JSX.Element {
  return (
    <p className="pf-note" role="status">
      OMP no longer offers this model. Choose another.
    </p>
  );
}

/** A launch switch that costs money or time, and says so. */
function Option({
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
    <label className="pf-option">
      {icon}
      <span className="pf-option-text">
        <span className="pf-option-title">{title}</span>
        <span className="pf-option-hint">{children}</span>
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
