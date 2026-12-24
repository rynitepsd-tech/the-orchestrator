/**
 * Home — the no-session-selected opening screen.
 *
 * One question over a launch composer: type, hit Enter, and a session starts
 * with your default preset in your last-worked folder. Both are changeable
 * inline, and the preset choice sticks. "More options" opens the full sheet
 * for advisor surgery.
 */

import type { ApprovalMode, SessionLaunchConfig } from "@orchestrator/protocol";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { JSX } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attachment } from "../lib/attachments";
import { composing } from "../lib/keys";
import { effortName, modelLabel, modelMissing } from "../lib/models";
import { projectDisplayName, projectParent, type SessionPreset } from "../lib/prefs";
import { useAttachments } from "../lib/useAttachments";
import { useAutosize } from "../lib/useAutosize";
import { defaultProjectPath, useStore } from "../store";
import { AttachmentChips } from "./AttachmentChips";
import { ApprovalSelect, AttachButton, PresetSelect, SendButton } from "./ComposerParts";
import { AlertIcon, FolderPlusIcon, SlidersIcon, UsersIcon } from "./icons";
import { PresetForm } from "./PresetForm";
import { Modal } from "./ui/Modal";
import { OrbitMark, ProjectTile, ProviderIcon } from "./ui/marks";
import { Select } from "./ui/Select";
import { useWorkspaceChoice, WorkspaceChoice } from "./WorkspaceChoice";

const BROWSE = "__browse";

export function Home({
  disabled,
  onLaunch,
}: {
  disabled?: boolean;
  onLaunch: (
    config: SessionLaunchConfig,
    firstMessage: string,
    presetName?: string,
    attachments?: Attachment[],
  ) => Promise<boolean>;
}): JSX.Element {
  const prefs = useStore((s) => s.prefs);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const setNewSession = useStore((s) => s.setNewSession);
  const setLastProjectPath = useStore((s) => s.setLastProjectPath);
  const addPreset = useStore((s) => s.addPreset);
  const models = useStore((s) => s.models);
  const requested = useStore((s) => s.lastProjectPath);
  const [presetDraft, setPresetDraft] = useState(false);

  // Last-worked folder first: recents are unshifted on every project open.
  const projects = useMemo(
    () => [...new Set([...prefs.recentProjects, ...prefs.pinnedProjects])],
    [prefs.recentProjects, prefs.pinnedProjects],
  );
  // A task half written here survives a look at another page or session.
  const [kept] = useState(() => useStore.getState().homeDraft);
  // Seed from the session the user just left; fall back to the recents list.
  const [projectPath, setProjectPath] = useState(
    () => kept?.projectPath || defaultProjectPath(useStore.getState()) || projects[0] || "",
  );
  const workspace = useWorkspaceChoice(projectPath, disabled);
  // The store hears of it too. Otherwise "New session in …" for the folder it
  // still remembers would look like no change, and the task would run here.
  const choose = useCallback(
    (path: string) => {
      setProjectPath(path);
      setLastProjectPath(path);
    },
    [setLastProjectPath],
  );
  // "New session in this project" while Home is already open.
  const was = useRef(requested);
  useEffect(() => {
    if (requested && requested !== was.current) setProjectPath(requested);
    was.current = requested;
  }, [requested]);
  const [text, setText] = useState(kept?.text ?? "");
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(
    kept?.approvalMode ?? "always-ask",
  );
  /** The task here is on its way: `launch` clears the page, or leaves it to be sent again. */
  const [starting, setStarting] = useState(false);
  const files = useAttachments(
    kept?.attachments ?? [],
    (late) => useStore.getState().giveBackHome({ ...draft.current, text: "", attachments: late }),
    starting,
  );
  const { attachments, setAttachments } = files;
  const draft = useRef({ text, attachments, approvalMode, projectPath });
  draft.current = { text, attachments, approvalMode, projectPath };
  const gone = useRef(false);
  useEffect(() => {
    const st = useStore.getState();
    // The page has it now, and puts it back when it leaves.
    st.setHomeDraft(undefined);
    return () => {
      const { text, attachments } = draft.current;
      const keep = !gone.current && (text.trim() || attachments.length > 0);
      if (keep) st.setHomeDraft(draft.current);
    };
  }, []);
  // A task that could not be started comes back while another is being written.
  const homeRev = useStore((s) => s.homeRev);
  const seenRev = useRef(homeRev);
  useEffect(() => {
    const st = useStore.getState();
    if (seenRev.current === homeRev || !st.homeDraft) return;
    seenRev.current = homeRev;
    const back = st.homeDraft;
    const { text, attachments } = draft.current;
    // It was written for its own folder. What is being written now is for this one.
    setText((typed) => [back.text, typed].filter((t) => t.trim()).join("\n\n"));
    setAttachments((now) => [...back.attachments, ...now]);
    st.setHomeDraft(undefined);
    if (back.projectPath && !text.trim() && !attachments.length) choose(back.projectPath);
  }, [homeRev, setAttachments, choose]);
  const taRef = useRef<HTMLTextAreaElement>(null);
  useAutosize(taRef, text, 320);

  const preset: SessionPreset | undefined =
    prefs.presets.find((p) => p.name === prefs.defaultPreset) ?? prefs.presets[0];

  const folder = projectPath ? projectDisplayName(projectPath, prefs.projectAliases) : undefined;
  // OMP retires models; a preset can outlive the one it names. Starting it would
  // fail in the worker, so say so here, where another preset is one click away.
  const missingModel = modelMissing(models, preset?.model);
  // Attachments alone are a valid first message (a screenshot IS the prompt).
  const canLaunch = Boolean(
    (text.trim() || attachments.length || files.uploading) &&
      projectPath &&
      workspace.ready &&
      !missingModel &&
      !starting &&
      !disabled,
  );

  const launch = async () => {
    if (!canLaunch || gone.current) return;
    gone.current = true;
    setStarting(true);
    const task = { text, approvalMode, attachments, projectPath };
    const uploads = await Promise.allSettled(files.takeUploads().map((u) => u.stored));
    let failure: unknown;
    for (const r of uploads) {
      if (r.status === "fulfilled") task.attachments = [...task.attachments, r.value];
      // The task was written with this file in mind: do not start it without.
      else failure = r.reason;
    }
    if (failure) useStore.getState().setEngineError(failure as never);
    const started =
      !failure &&
      (await onLaunch(
        {
          projectPath,
          workspaceMode: workspace.mode,
          model: preset?.model,
          thinkingLevel: preset?.thinkingLevel,
          fastMode: preset?.fastMode || undefined,
          slowMode: preset?.slowMode || undefined,
          extendedContext: preset?.extendedContext || undefined,
          advisors: preset?.advisors ?? [],
          approvalMode: approvalMode === "always-ask" ? undefined : approvalMode,
        },
        task.text.trim(),
        preset?.name,
        task.attachments,
      ));
    // When it could not start, this is the one copy.
    if (!started && !taRef.current) return useStore.getState().giveBackHome(task);
    gone.current = false;
    setStarting(false);
    if (started) setText("");
    setAttachments(started ? [] : task.attachments);
  };

  const pickProject = (value: string) => {
    if (value !== BROWSE) return choose(value);
    void openDialog({ directory: true, multiple: false }).then((p) => {
      if (typeof p === "string") choose(p);
    });
  };
  // A folder picked through Browse is not in the recents until it is used.
  const choices =
    projectPath && !projects.includes(projectPath) ? [projectPath, ...projects] : projects;
  const advisors = preset?.advisors.filter((a) => a.enabled) ?? [];

  return (
    <div className="home">
      <div className="home-inner">
        <OrbitMark size={44} className="home-mark" />
        <h1 className="home-title">
          {folder ? (
            <>
              What should we build in <span className="home-project">{folder}</span>?
            </>
          ) : (
            "What should we build?"
          )}
        </h1>

        <div className={`composer-card${files.dragOver ? " drag-over" : ""}`} {...files.dropZone}>
          {attachments.length > 0 && (
            <AttachmentChips attachments={attachments} onRemove={files.remove} />
          )}
          <textarea
            ref={taRef}
            className="composer-input home-input"
            aria-label="Task"
            placeholder="Describe a task to start a session"
            value={text}
            rows={2}
            autoFocus
            disabled={disabled}
            // What is typed now would miss the message, which is on its way.
            readOnly={starting}
            onChange={(e) => setText(e.target.value)}
            onPaste={files.onPaste}
            onKeyDown={(e) => {
              // Mid-IME Enter confirms the composition; launching a session (and
              // a worker process) on a half-composed word would be brutal.
              if (e.key === "Enter" && !e.shiftKey && !composing(e)) {
                e.preventDefault();
                void launch();
              }
            }}
          />
          <div className="composer-controls">
            <AttachButton onClick={() => void files.pick()} disabled={disabled || starting} />
            {/* The launch contract, changeable and sticky. */}
            <PresetSelect
              value={preset?.name}
              title="Preset for new sessions. Your choice is remembered."
              onPick={(p) => updatePrefs({ defaultPreset: p.name })}
              onNew={() => setPresetDraft(true)}
            />
            <ApprovalSelect value={approvalMode} scope="launch" onChange={setApprovalMode} />
            <span className="spacer" />
            {(starting || files.uploading) && <OrbitMark size={18} spinning />}
            <SendButton
              onClick={() => void launch()}
              disabled={!canLaunch}
              title={
                starting
                  ? "Starting the session"
                  : missingModel
                    ? "This preset's model is no longer available"
                    : projectPath
                      ? "Start session (↩)"
                      : "Choose a project folder first"
              }
            />
          </div>
        </div>

        <div className="home-context">
          <Select
            label="Project folder"
            title={projectPath || "Choose a project folder"}
            variant="ghost"
            className="home-project-trigger"
            menuClassName="project-menu"
            value={projectPath}
            onChange={pickProject}
            options={[
              ...choices.map((p) => {
                const name = projectDisplayName(p, prefs.projectAliases);
                return {
                  value: p,
                  label: name,
                  icon: <ProjectTile path={p} name={name} size={18} />,
                  description: projectParent(p),
                  // Pinned folders keep their place in the recents order; the
                  // tag is what makes them findable, not a reshuffle.
                  hint: prefs.pinnedProjects.includes(p) ? "Pinned" : undefined,
                };
              }),
              {
                value: BROWSE,
                label: "Browse…",
                icon: <FolderPlusIcon />,
                separated: choices.length > 0,
              },
            ]}
          >
            {folder ? (
              <>
                <ProjectTile path={projectPath} name={folder} size={16} />
                <span className="select-value">{folder}</span>
              </>
            ) : (
              <>
                <FolderPlusIcon size={14} />
                <span className="select-value">Choose a folder</span>
              </>
            )}
          </Select>
          {projectPath && !disabled && (
            <WorkspaceChoice workspace={workspace} disabled={starting} />
          )}
          <span className="spacer" />
          <button
            type="button"
            className="btn small btn-ghost"
            onClick={() => {
              // Carry the folder picked here into the sheet instead of re-seeding from recents.
              if (projectPath) setLastProjectPath(projectPath);
              setNewSession(true);
            }}
          >
            <SlidersIcon size={13} />
            More options
          </button>
        </div>

        {workspace.error && (
          <div className="banner" role="alert">
            <AlertIcon size={15} />
            <div className="banner-body">{workspace.error}</div>
          </div>
        )}

        {missingModel && preset && (
          <div className="banner warn" role="alert">
            <AlertIcon size={15} />
            <div className="banner-body">
              {preset.name} uses {modelLabel(models, preset.model)}, which is no longer available.
              Choose another preset, or give this one a new model.
            </div>
            <div className="banner-actions">
              <button
                type="button"
                className="btn small"
                onClick={() => useStore.getState().openSettings("presets")}
              >
                Edit presets
              </button>
            </div>
          </div>
        )}

        {/* Say who will be working: advisors used to be invisible here. */}
        {preset && (
          <div className="crew">
            <span className="crew-member">
              <ProviderIcon model={preset.model} size={14} />
              {modelLabel(models, preset.model)}
              {preset.thinkingLevel && (
                <span className="crew-detail">{effortName(preset.thinkingLevel)}</span>
              )}
            </span>
            {advisors.length > 0 ? (
              <>
                <span className="crew-join">
                  <UsersIcon size={13} /> advised by
                </span>
                {advisors.map((a) => (
                  <span
                    key={a.id}
                    className="crew-member advisor"
                    title={modelLabel(models, a.model)}
                  >
                    <ProviderIcon model={a.model} size={14} />
                    {a.name}
                  </span>
                ))}
              </>
            ) : (
              <span className="crew-join">no advisors</span>
            )}
          </div>
        )}
      </div>

      {presetDraft && (
        <Modal label="New preset" className="preset-dialog" onClose={() => setPresetDraft(false)}>
          <h2>New preset</h2>
          <PresetForm
            models={models}
            onSave={(p) => {
              addPreset(p);
              updatePrefs({ defaultPreset: p.name });
              setPresetDraft(false);
            }}
            onCancel={() => setPresetDraft(false)}
          />
        </Modal>
      )}
    </div>
  );
}
