/**
 * New-session sheet: every launch option, in the order you decide them.
 *
 * Project and workspace → primary agent → advisors → approvals. Advisors come
 * from OMP's own WATCHDOG discovery for the chosen project and can be
 * overridden per session (model, effort, enable) or extended with a
 * session-only custom advisor. Session overrides never write config files;
 * the note under the roster says so because it is true.
 */

import type {
  AdvisorConfig,
  ApprovalMode,
  ModelInfo,
  SessionLaunchConfig,
} from "@orchestrator/protocol";
import { ask, open as openDialog } from "@tauri-apps/plugin-dialog";
import type { JSX, ReactNode } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { composing } from "../lib/keys";
import { effortName, findModel, formatWindow, modelLabel, modelMissing } from "../lib/models";
import { projectDisplayName, projectParent, type SessionPreset } from "../lib/prefs";
import { defaultProjectPath, useStore } from "../store";
import { APPROVAL_OPTIONS, usePresetSummary } from "./ComposerParts";
import { EffortPicker } from "./EffortPicker";
import {
  AlertIcon,
  BoltIcon,
  BookmarkIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  ExpandIcon,
  FolderPlusIcon,
  HourglassIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "./icons";
import { ModelPicker } from "./ModelPicker";
import { Modal } from "./ui/Modal";
import { OrbitMark, ProjectTile, ProviderIcon } from "./ui/marks";
import { Select } from "./ui/Select";
import { useWorkspaceChoice, WorkspaceChoice } from "./WorkspaceChoice";

const TYPE_PATH = "__type";

export function NewSession({
  models,
  discoverAdvisors,
  busy,
  onCancel,
  onCreate,
}: {
  models: ModelInfo[];
  discoverAdvisors: (projectPath: string) => Promise<AdvisorConfig[]>;
  busy: boolean;
  onCancel: () => void;
  onCreate: (config: SessionLaunchConfig) => void;
}): JSX.Element {
  const prefs = useStore((s) => s.prefs);
  const addPreset = useStore((s) => s.addPreset);
  const removePreset = useStore((s) => s.removePreset);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const engineError = useStore((s) => s.engineError);
  const presetSummary = usePresetSummary();

  const [projectPath, setProjectPath] = useState(() => defaultProjectPath(useStore.getState()));
  const workspace = useWorkspaceChoice(projectPath);
  const [title, setTitle] = useState("");
  const [modelKey, setModelKey] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<string>("");
  const [fastMode, setFastMode] = useState(false);
  const [slowMode, setSlowMode] = useState(false);
  const [extendedContext, setExtendedContext] = useState(false);
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>("always-ask");
  const [advisors, setAdvisors] = useState<AdvisorConfig[]>([]);
  const [advisorsLoading, setAdvisorsLoading] = useState(false);
  const [advisorsSource, setAdvisorsSource] = useState<"project" | "session">("project");
  const [editingAdvisor, setEditingAdvisor] = useState<string | null>(null);
  /** Advisor just added, so typing carries on in its instructions. */
  const [addedAdvisor, setAddedAdvisor] = useState<string | null>(null);
  // WKWebView has no window.prompt(); names are collected with inline inputs.
  const [advisorDraft, setAdvisorDraft] = useState<string | null>(null);
  const [presetDraft, setPresetDraft] = useState<string | null>(null);
  const [presetSaved, setPresetSaved] = useState(false);
  // The app's error banner is behind this sheet, so a refused start is
  // repeated here. An error from before the attempt is not ours to show.
  const [attempted, setAttempted] = useState(false);
  // WATCHDOG discovery resolves asynchronously; once the user has chosen
  // advisors (preset or manual edit), a late discovery result must not
  // silently replace them. A ref, because the promise callback would
  // otherwise close over a stale advisorsSource.
  const advisorOverride = useRef(false);

  const selectedModel = findModel(models, modelKey);
  const efforts = selectedModel?.thinking?.efforts ?? [];
  const hasFastMode = !selectedModel || Boolean(selectedModel.fastMode);

  const lookup = useRef(0);

  const readAdvisors = useCallback(
    (path: string) => {
      const turn = ++lookup.current;
      if (advisorOverride.current || !path) {
        // The lookup this one replaces will not come back to say it is over.
        setAdvisorsLoading(false);
        if (!advisorOverride.current) setAdvisors([]);
        return;
      }
      setAdvisorsLoading(true);
      void discoverAdvisors(path).then((list) => {
        if (turn !== lookup.current) return;
        if (!advisorOverride.current) {
          setAdvisors(list);
          setAdvisorsSource("project");
        }
        setAdvisorsLoading(false);
      });
    },
    [discoverAdvisors],
  );
  useEffect(() => {
    readAdvisors(projectPath.trim());
    return () => {
      lookup.current += 1;
    };
  }, [projectPath, readAdvisors]);

  /** The way back from a preset or an edit to what the project itself says. */
  const restoreAdvisors = () => {
    advisorOverride.current = false;
    setEditingAdvisor(null);
    readAdvisors(projectPath.trim());
  };

  // "Connect" next to a model leads to Settings, which this sheet would cover.
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  useEffect(
    () =>
      useStore.subscribe((s, was) => {
        if (
          s.mainView === "settings" &&
          (was.mainView !== "settings" || s.settingsSection !== was.settingsSection)
        )
          cancelRef.current();
      }),
    [],
  );

  // An inline input that closes hands focus back to the button it replaced.
  const addRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const drafting = useRef<"add" | "save" | null>(null);
  useEffect(() => {
    if (drafting.current && document.activeElement === document.body)
      (drafting.current === "add" ? addRef : saveRef).current?.focus({ preventScroll: true });
    drafting.current = advisorDraft !== null ? "add" : presetDraft !== null ? "save" : null;
  }, [advisorDraft, presetDraft]);
  useEffect(() => {
    if (!presetSaved) return;
    const timer = setTimeout(() => setPresetSaved(false), 2500);
    return () => clearTimeout(timer);
  }, [presetSaved]);

  // Rows and inline inputs come and go. Focus that goes with one would land on
  // <body>, outside the dialog's focus trap.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) bodyRef.current?.focus({ preventScroll: true });
  });

  // OMP retires models; a preset can outlive the one it names. Starting it
  // would fail in the worker, so the home screen refuses it too.
  const missing = modelMissing(models, modelKey);
  const canStart = projectPath.trim().length > 0 && workspace.ready && !missing && !busy;

  const start = () => {
    if (!canStart) return;
    if (modelKey) {
      updatePrefs({
        recentModels: [modelKey, ...prefs.recentModels.filter((k) => k !== modelKey)].slice(0, 10),
      });
    }
    setAttempted(true);
    onCreate({
      projectPath: projectPath.trim(),
      workspaceMode: workspace.mode,
      title: title.trim() || undefined,
      model: modelKey,
      thinkingLevel: effort || undefined,
      // Only send what the chosen model can honour. OMP's default model is
      // unknown here, so the last two stay off for it.
      fastMode: (fastMode && hasFastMode) || undefined,
      slowMode: (slowMode && selectedModel?.slowMode) || undefined,
      extendedContext:
        (extendedContext && Boolean(selectedModel?.extendedContextWindow)) || undefined,
      approvalMode: approvalMode === "always-ask" ? undefined : approvalMode,
      advisors,
    });
  };

  const applyPreset = (p: SessionPreset) => {
    setModelKey(p.model);
    setEffort(p.thinkingLevel ?? "");
    setFastMode(Boolean(p.fastMode));
    setSlowMode(Boolean(p.slowMode));
    setExtendedContext(Boolean(p.extendedContext));
    // A preset without advisors means "runs alone", as it does from the home
    // screen, not "keep whatever the last preset put here".
    advisorOverride.current = true;
    setAdvisors(p.advisors.map((a) => ({ ...a })));
    setAdvisorsSource("session");
    setAdvisorsLoading(false);
    setEditingAdvisor(null);
  };

  const current: SessionPreset = {
    name: "",
    model: modelKey,
    thinkingLevel: effort || undefined,
    fastMode: fastMode || undefined,
    slowMode: slowMode || undefined,
    extendedContext: extendedContext || undefined,
    advisors,
  };

  const saveAsPreset = () => {
    const name = presetDraft?.trim();
    if (!name) return;
    addPreset({ ...current, name });
    setPresetDraft(null);
    setPresetSaved(true);
  };

  const deletePreset = (p: SessionPreset) => {
    void ask(
      `Are you sure you want to delete the “${p.name}” preset? You will have to set it up again.`,
      { title: "Delete preset", kind: "warning" },
    ).then((yes) => {
      if (yes) removePreset(p.name);
    });
  };

  const pickApproval = async (mode: ApprovalMode) => {
    if (mode === "yolo") {
      const yes = await ask(
        "Full access lets the agent run commands and edit files without asking first. Start this session that way?",
        { title: "Full access", kind: "warning" },
      );
      if (!yes) return;
    }
    setApprovalMode(mode);
  };

  const patchAdvisor = (id: string, patch: Partial<AdvisorConfig>) => {
    advisorOverride.current = true;
    setAdvisors((list) =>
      list.map((a) => (a.id === id ? { ...a, ...patch, origin: "session" } : a)),
    );
    setAdvisorsSource("session");
  };

  const draftName = advisorDraft?.trim() ?? "";
  const duplicate = advisors.some((a) => a.id === `advisor:${draftName}`);
  const addCustomAdvisor = () => {
    if (!draftName || duplicate) return;
    const id = `advisor:${draftName}`;
    advisorOverride.current = true;
    setAdvisors((list) => [...list, { id, name: draftName, enabled: true, origin: "session" }]);
    setAdvisorsSource("session");
    setEditingAdvisor(id);
    setAddedAdvisor(id);
    setAdvisorDraft(null);
  };

  // An edit marks its advisor as the session's own. Worth saying on the row
  // only while others still come from the project.
  const mixed = advisors.some((a) => a.origin !== "session");
  const problem = !projectPath.trim()
    ? "Choose a project folder first"
    : workspace.error
      ? "Choose another folder"
      : missing
        ? "Choose another model"
        : undefined;

  return (
    <Modal
      label="New session"
      className="ns"
      onClose={onCancel}
      onKeyDown={(e) => {
        // Menus portal their keys through here; only the sheet's own count.
        if (!e.currentTarget.contains(e.target as Node)) return;
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !composing(e)) start();
      }}
    >
      <header className="ns-head">
        <h2>New session</h2>
        <button type="button" className="icon-btn" title="Close" onClick={onCancel}>
          <CloseIcon size={16} />
        </button>
      </header>

      <div ref={bodyRef} className="ns-body" tabIndex={-1}>
        {prefs.presets.length > 0 && (
          <Group title="Preset" about="Fills in the agent and advisors below.">
            <div className="ns-presets">
              {prefs.presets.map((p) => (
                <span key={p.name} className={`ns-preset${samePreset(p, current) ? " on" : ""}`}>
                  <button
                    type="button"
                    className="ns-preset-use"
                    aria-pressed={samePreset(p, current)}
                    title={presetTitle(presetSummary(p), p)}
                    onClick={() => applyPreset(p)}
                  >
                    <ProviderIcon model={p.model} size={14} />
                    <span className="truncate">{p.name}</span>
                  </button>
                  <button
                    type="button"
                    className="ns-preset-del"
                    title="Delete preset"
                    aria-label={`Delete preset ${p.name}`}
                    onClick={() => deletePreset(p)}
                  >
                    <TrashIcon size={12} />
                  </button>
                </span>
              ))}
            </div>
          </Group>
        )}

        <Group title="Project and workspace" about="The folder to work in, and where edits land.">
          <Field label="Folder">
            <ProjectField value={projectPath} onChange={setProjectPath} />
            {workspace.error && (
              <div className="banner" role="alert">
                <AlertIcon size={15} />
                <div className="banner-body">{workspace.error}</div>
              </div>
            )}
          </Field>
          <Field label="Workspace">
            {projectPath.trim() && !workspace.error ? (
              <WorkspaceChoice variant="field" workspace={workspace} disabled={busy} />
            ) : (
              // It would offer, or be checking, a folder that is not there.
              <Select
                label="Workspace"
                value=""
                options={[]}
                placeholder={
                  workspace.error ? "Choose another folder first" : "Choose a folder first"
                }
                onChange={() => {}}
                disabled
              />
            )}
            {workspace.git !== null && !workspace.error && (
              <span className="hint">
                {workspace.mode === "isolated"
                  ? "Starts from the last commit in a separate checkout, kept when you close the session. Uncommitted changes, untracked files and installed dependencies are not copied."
                  : "Works in the folder as it is, uncommitted changes included. Sessions here share files, so their edits can overlap."}
                {!workspace.git && " Isolation needs a git repository with at least one commit."}
              </span>
            )}
          </Field>
          <Field label="Title" optional>
            <input
              className="input"
              aria-label="Session title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="OMP writes one if left blank"
            />
          </Field>
        </Group>

        <Group
          title="Primary agent"
          about="The model that does the work. All of this can change during the session."
        >
          <ModelAndEffort
            models={models}
            model={modelKey}
            efforts={efforts}
            effort={effort}
            onModel={(k) => {
              // Clear effort HERE, on a manual pick — not in a [modelKey]
              // effect, which also fired when a preset set model+effort
              // together and silently wiped the preset's effort level.
              setModelKey(k);
              setEffort("");
            }}
            onEffort={setEffort}
          />
          <div className="ns-list">
            {hasFastMode && (
              <Toggle
                icon={<BoltIcon />}
                title="Fast mode"
                on={fastMode}
                onChange={(on) => {
                  setFastMode(on);
                  if (on) setSlowMode(false);
                }}
              >
                Priority service from the provider. Uses your plan or credit much faster. If you
                also have an API key for the provider and your plan does not include fast mode,
                requests use the key and are billed per token.
              </Toggle>
            )}
            {selectedModel?.slowMode && (
              <Toggle
                icon={<HourglassIcon />}
                title="Slow mode"
                on={slowMode}
                onChange={(on) => {
                  setSlowMode(on);
                  if (on) setFastMode(false);
                }}
              >
                Cheaper, lower-priority service. Can also keep a Claude subscription working after
                its limit.
              </Toggle>
            )}
            {selectedModel?.extendedContextWindow && (
              <Toggle
                icon={<ExpandIcon />}
                title="Extended context"
                on={extendedContext}
                onChange={setExtendedContext}
              >
                Up to {formatWindow(selectedModel.extendedContextWindow)} tokens instead of{" "}
                {formatWindow(selectedModel.contextWindow)}. Long prompts may cost more.
              </Toggle>
            )}
          </div>
        </Group>

        <Group title="Advisors" about="Models that read along and flag problems as it works.">
          <div className="ns-list ns-roster">
            {!projectPath.trim() && advisors.length === 0 ? (
              <p className="ns-note">Choose a project to see its advisors.</p>
            ) : advisorsLoading ? (
              <p className="ns-note" role="status">
                <OrbitMark size={15} spinning />
                Reading the project's WATCHDOG configuration
              </p>
            ) : advisors.length === 0 ? (
              <p className="ns-note">
                {advisorsSource === "session"
                  ? "No advisors. The primary agent runs alone."
                  : "This project has no advisors configured. Add one for this session if you want a second opinion."}
              </p>
            ) : (
              advisors.map((a) => (
                <AdvisorRow
                  key={a.id}
                  advisor={a}
                  models={models}
                  sessionOnly={mixed && a.origin === "session"}
                  open={editingAdvisor === a.id}
                  added={addedAdvisor === a.id}
                  onOpen={(open) => {
                    setAddedAdvisor(null);
                    setEditingAdvisor(open ? a.id : null);
                  }}
                  onPatch={(patch) => patchAdvisor(a.id, patch)}
                  onRemove={
                    a.origin === "session"
                      ? () => {
                          setAdvisors((list) => list.filter((x) => x.id !== a.id));
                          setEditingAdvisor(null);
                        }
                      : undefined
                  }
                />
              ))
            )}
            {advisorDraft === null ? (
              <button
                ref={addRef}
                type="button"
                className="ns-add"
                onClick={() => setAdvisorDraft("")}
              >
                <PlusIcon size={15} />
                Add advisor
              </button>
            ) : (
              <div className="ns-draft">
                <input
                  className="input"
                  value={advisorDraft}
                  placeholder="Name, for example Security"
                  aria-label="Advisor name"
                  aria-invalid={duplicate}
                  autoFocus
                  onChange={(e) => setAdvisorDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (composing(e)) return;
                    if (e.key === "Enter") {
                      // Focus moves on, and must not take this Enter with it.
                      e.preventDefault();
                      addCustomAdvisor();
                    }
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setAdvisorDraft(null);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={!draftName || duplicate}
                  onClick={addCustomAdvisor}
                >
                  Add
                </button>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setAdvisorDraft(null)}
                >
                  Cancel
                </button>
                {duplicate && (
                  <span className="ns-draft-problem" role="alert">
                    There is already an advisor called {draftName}.
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="ns-roster-foot">
            <p className="hint">
              {advisorsSource === "session"
                ? "For this session only."
                : `${advisors.length > 0 ? "The default for this project. " : ""}Changes here apply to this session only.`}{" "}
              Your WATCHDOG file is not modified.
            </p>
            {advisorsSource === "session" && projectPath.trim() && (
              <button
                type="button"
                className="btn small btn-ghost"
                title="Drop these changes and use the advisors this project is set up with"
                onClick={restoreAdvisors}
              >
                Use project default
              </button>
            )}
          </div>
        </Group>

        <Group title="Approvals" about="What the agent may do without asking you.">
          <ApprovalField value={approvalMode} onChange={(m) => void pickApproval(m)} />
        </Group>
      </div>

      {attempted && !busy && engineError && (
        <div className="banner ns-failed" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">
            <strong>The session did not start.</strong>
            <p>{engineError.message}</p>
          </div>
        </div>
      )}

      <footer className="ns-foot">
        {presetDraft === null ? (
          <button
            ref={saveRef}
            type="button"
            className={`btn btn-ghost ns-save${presetSaved ? " saved" : ""}`}
            title="Save this agent and these advisors as a preset"
            onClick={() => setPresetDraft("")}
          >
            {presetSaved ? <CheckIcon size={14} /> : <BookmarkIcon size={14} />}
            <span role="status">{presetSaved ? "Preset saved" : "Save as preset"}</span>
          </button>
        ) : (
          <span className="ns-preset-draft">
            <input
              className="input"
              value={presetDraft}
              placeholder="Preset name"
              aria-label="Preset name"
              autoFocus
              onChange={(e) => setPresetDraft(e.target.value)}
              onKeyDown={(e) => {
                if (composing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  saveAsPreset();
                }
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setPresetDraft(null);
                }
              }}
            />
            <button
              type="button"
              className="btn"
              disabled={!presetDraft.trim()}
              onClick={saveAsPreset}
            >
              {/* Saving under a name in use replaces that preset; say so first. */}
              {prefs.presets.some((p) => p.name === presetDraft.trim()) ? "Replace" : "Save"}
            </button>
            <button
              type="button"
              className="icon-btn"
              title="Do not save a preset"
              onClick={() => setPresetDraft(null)}
            >
              <CloseIcon size={14} />
            </button>
          </span>
        )}
        <span className="spacer" />
        {/* A disabled button cannot be hovered for its reason. */}
        {busy ? (
          <OrbitMark size={16} spinning />
        ) : (
          problem && <span className="hint truncate ns-problem">{problem}</span>
        )}
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-primary ns-start"
          disabled={!canStart}
          title={
            busy
              ? "Starting the session"
              : (problem ?? (workspace.ready ? "Start session (⌘↩)" : "Checking the project"))
          }
          onClick={start}
        >
          {busy ? "Starting" : "Start session"}
        </button>
      </footer>
    </Modal>
  );
}

/** One decision: what it is on the left, how to make it on the right. */
function Group({
  title,
  about,
  children,
}: {
  title: string;
  about: string;
  children: ReactNode;
}): JSX.Element {
  const id = useId();
  return (
    <section className="ns-group" aria-labelledby={id}>
      <div className="ns-group-head">
        <h3 id={id}>{title}</h3>
        <p>{about}</p>
      </div>
      <div className="ns-group-body">{children}</div>
    </section>
  );
}

/** A div, not a label: the controls are buttons, and a wrapping label would
    pass every click inside it on to the first one. */
function Field({
  label,
  optional,
  children,
}: {
  label: string;
  optional?: boolean;
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="ns-field">
      <span className="ns-label">
        {label}
        {optional && <span className="ns-optional">Optional</span>}
      </span>
      {children}
    </div>
  );
}

/** Remembered folders in a list, any other by browsing or typing its path. */
function ProjectField({
  value,
  onChange,
}: {
  value: string;
  onChange: (path: string) => void;
}): JSX.Element {
  const { pinnedProjects, recentProjects, projectAliases } = useStore((s) => s.prefs);
  const [typing, setTyping] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (typing || !returnFocus.current) return;
    returnFocus.current = false;
    ref.current?.querySelector("button")?.focus();
  }, [typing]);
  const known = useMemo(
    () => [...new Set([...pinnedProjects, ...recentProjects])],
    [pinnedProjects, recentProjects],
  );
  // A folder that was browsed or typed is not remembered until it is used.
  const choices = value && !known.includes(value) ? [value, ...known] : known;
  const name = value && projectDisplayName(value, projectAliases);

  return (
    <div ref={ref} className="ns-project">
      {typing ? (
        <input
          className="input"
          value={value}
          placeholder="/path/to/project"
          aria-label="Project folder path"
          spellCheck={false}
          autoFocus
          onFocus={(e) => e.target.select()}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (!composing(e) && (e.key === "Enter" || e.key === "Escape")) {
              // One Escape leaves the field, not the sheet.
              if (e.key === "Escape") e.stopPropagation();
              // Nor does Enter go on to press the button that takes the focus.
              e.preventDefault();
              returnFocus.current = true;
              setTyping(false);
            }
          }}
          onBlur={(e) => {
            // Still the active element: the window lost focus, not the field,
            // most likely to copy a path from Finder.
            if (document.activeElement !== e.currentTarget) setTyping(false);
          }}
        />
      ) : (
        <Select
          label="Project folder"
          title={value || undefined}
          menuClassName="project-menu"
          value={value}
          onChange={(v) => (v === TYPE_PATH ? setTyping(true) : onChange(v))}
          options={[
            ...choices.map((p) => {
              const label = projectDisplayName(p, projectAliases);
              return {
                value: p,
                label,
                icon: <ProjectTile path={p} name={label} size={18} />,
                description: projectParent(p),
                hint: pinnedProjects.includes(p) ? "Pinned" : undefined,
              };
            }),
            {
              value: TYPE_PATH,
              label: "Enter a path",
              icon: (
                <span className="ns-path-icon">
                  <PencilIcon />
                </span>
              ),
              separated: choices.length > 0,
            },
          ]}
        >
          {name ? (
            <>
              <ProjectTile path={value} name={name} size={18} />
              {/* Whole or not at all: cut short, the path loses the end that
                  tells one project from another. */}
              <span className="ns-project-text">
                <span className="truncate">{name}</span>
                <span className="hint">{projectParent(value, 32)}</span>
              </span>
            </>
          ) : (
            <span className="select-value placeholder">Choose a folder</span>
          )}
        </Select>
      )}
      <button
        type="button"
        className="btn ns-browse"
        onClick={() =>
          void openDialog({ directory: true, multiple: false }).then((p) => {
            if (typeof p === "string") onChange(p);
          })
        }
      >
        <FolderPlusIcon size={14} />
        Browse…
      </button>
    </div>
  );
}

/** Side by side when the model has effort levels, full width when it does not. */
function ModelAndEffort({
  models,
  model,
  efforts,
  effort,
  onModel,
  onEffort,
}: {
  models: ModelInfo[];
  model?: string;
  efforts: string[];
  effort: string;
  onModel: (key: string | undefined) => void;
  onEffort: (level: string) => void;
}): JSX.Element {
  return (
    <div className={`ns-model${efforts.length > 0 ? " with-effort" : ""}`}>
      <Field label="Model">
        <ModelPicker value={model} onChange={onModel} unsaved />
      </Field>
      {efforts.length > 0 && (
        <Field label="Effort">
          <EffortPicker efforts={efforts} value={effort} onChange={onEffort} />
        </Field>
      )}
      {modelMissing(models, model) && (
        <div className="banner warn field-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">
            {modelLabel(models, model)} is no longer available. Choose another model.
          </div>
        </div>
      )}
    </div>
  );
}

function Toggle({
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
    <label className="ns-toggle">
      <span className="ns-toggle-icon">{icon}</span>
      <span className="ns-toggle-text">
        <span className="ns-toggle-title">{title}</span>
        <span className="hint">{children}</span>
      </span>
      <input
        type="checkbox"
        role="switch"
        checked={on}
        aria-checked={on}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

function AdvisorRow({
  advisor,
  models,
  sessionOnly,
  open,
  added,
  onOpen,
  onPatch,
  onRemove,
}: {
  advisor: AdvisorConfig;
  models: ModelInfo[];
  sessionOnly: boolean;
  open: boolean;
  added: boolean;
  onOpen: (open: boolean) => void;
  onPatch: (patch: Partial<AdvisorConfig>) => void;
  onRemove?: () => void;
}): JSX.Element {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLButtonElement>(null);
  const model = findModel(models, advisor.model);
  // The editor opens downwards, often under the footer.
  useEffect(() => {
    if (open) ref.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <div ref={ref} className={`ns-advisor${advisor.enabled ? "" : " off"}`}>
      <div className="ns-advisor-row">
        <button
          ref={mainRef}
          type="button"
          className="ns-advisor-main"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          title={open ? undefined : `Configure ${advisor.name}`}
          onClick={() => onOpen(!open)}
        >
          <ChevronRightIcon size={14} className="ns-advisor-chevron" />
          <span className="ns-advisor-text">
            <span className="ns-advisor-line">
              <span className="ns-advisor-name truncate">{advisor.name}</span>
              <span className="ns-advisor-model">
                <ProviderIcon model={advisor.model} provider={model?.provider} size={13} />
                <span className="truncate">
                  {advisor.model ? modelLabel(models, advisor.model) : "OMP default model"}
                  {advisor.thinkingLevel && ` · ${effortName(advisor.thinkingLevel)}`}
                </span>
              </span>
              {sessionOnly && <span className="chip teal">This session</span>}
            </span>
            {!open && advisor.instructions && (
              <span className="hint truncate">{advisor.instructions}</span>
            )}
          </span>
        </button>
        <input
          type="checkbox"
          role="switch"
          aria-label={advisor.name}
          title={advisor.enabled ? "Turn off for this session" : "Turn on for this session"}
          checked={advisor.enabled}
          aria-checked={advisor.enabled}
          onChange={(e) => onPatch({ enabled: e.target.checked })}
        />
      </div>
      {open && (
        <div className="ns-advisor-editor" id={id}>
          <ModelAndEffort
            models={models}
            model={advisor.model}
            efforts={model?.thinking?.efforts ?? []}
            effort={advisor.thinkingLevel ?? ""}
            onModel={(k) => onPatch({ model: k, thinkingLevel: undefined })}
            onEffort={(lvl) => onPatch({ thinkingLevel: lvl || undefined })}
          />
          <Field label="Instructions">
            <textarea
              className="input"
              rows={3}
              autoFocus={added}
              aria-label={`Instructions for ${advisor.name}`}
              value={advisor.instructions ?? ""}
              placeholder="What should this advisor watch for?"
              onChange={(e) => onPatch({ instructions: e.target.value || undefined })}
            />
          </Field>
          <div className="ns-advisor-actions">
            {onRemove && (
              <button type="button" className="btn small btn-ghost ns-remove" onClick={onRemove}>
                <TrashIcon size={13} />
                Remove advisor
              </button>
            )}
            <span className="spacer" />
            <button
              type="button"
              className="btn small"
              onClick={() => {
                mainRef.current?.focus();
                onOpen(false);
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function ApprovalField({
  value,
  onChange,
}: {
  value: ApprovalMode;
  onChange: (mode: ApprovalMode) => void;
}): JSX.Element {
  return (
    <div className={`ns-approvals${value === "yolo" ? " full" : ""}`}>
      <div className="segmented">
        {APPROVAL_OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            className={`seg${o.value === value ? " on" : ""}`}
            aria-pressed={o.value === value}
            title={typeof o.description === "string" ? o.description : undefined}
            onClick={() => o.value !== value && onChange(o.value)}
          >
            {o.icon}
            {o.label}
          </button>
        ))}
      </div>
      <p className="hint" role="status">
        {APPROVAL_OPTIONS.find((o) => o.value === value)?.description}.
      </p>
    </div>
  );
}

function presetTitle(summary: string, p: SessionPreset): string {
  const on = p.advisors.filter((a) => a.enabled).map((a) => a.name);
  return on.length ? `${summary}\nAdvised by ${on.join(", ")}` : summary;
}

/** Whether the form still says exactly what the preset does. */
function samePreset(a: SessionPreset, b: SessionPreset): boolean {
  const key = (p: SessionPreset) =>
    JSON.stringify([
      p.model ?? "",
      p.thinkingLevel ?? "",
      Boolean(p.fastMode),
      Boolean(p.slowMode),
      Boolean(p.extendedContext),
      p.advisors.map((x) => [x.name, x.enabled, x.model, x.thinkingLevel, x.instructions]),
    ]);
  return key(a) === key(b);
}
