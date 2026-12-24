/**
 * Main column header: where you are, and the few things worth reaching from
 * anywhere in a session.
 *
 * The sidebar and inspector own the header strip above themselves, so this one
 * only has to clear the traffic lights when the sidebar is closed.
 * `data-tauri-drag-region` is what makes the window draggable in Tauri;
 * `-webkit-app-region` is an Electron-ism and does nothing here.
 */

import { isActiveRunState } from "@orchestrator/protocol";
import type { JSX } from "react";
import { projectDisplayName } from "../lib/prefs";
import { installUpdate } from "../lib/updater";
import {
  activeTask,
  inspectable,
  runStateLabel,
  type SessionView,
  taskPhaseLabel,
  useStore,
} from "../store";
import { AdvisorsButton } from "./AdvisorsButton";
import { ComposeIcon, DownloadIcon, GlobeIcon, PanelLeftIcon, PanelRightIcon } from "./icons";
import { OrbitMark, ProjectTile } from "./ui/marks";

const STAGE_LABEL: Record<string, string> = {
  starting: "Starting engine",
  "loading-config": "Loading OMP configuration",
  "loading-models": "Loading models",
  ready: "Ready",
  stopping: "Stopping",
  offline: "Engine offline",
};

const VIEW_TITLE = { inbox: "Inbox", usage: "Usage", settings: "Settings" } as const;

/** What the visible session is doing, or undefined when it is at rest. */
function statusOf(view: SessionView): string | undefined {
  const task = activeTask(view);
  if (task && task.phase !== "complete") return taskPhaseLabel(task.phase);
  if (isActiveRunState(view.summary.runState))
    return view.summary.activity ?? runStateLabel(view.summary.runState);
  return undefined;
}

export function UpdateButton(): JSX.Element | null {
  const update = useStore((s) => s.updateAvailable);
  const busy = useStore((s) => s.updateBusy);
  if (!update) return null;
  return (
    <button
      type="button"
      className="update-btn"
      disabled={busy}
      title={
        busy
          ? "Downloading the update"
          : `Version ${update.version} is available. Click to install.`
      }
      onClick={() => void installUpdate()}
    >
      <DownloadIcon size={13} />
      {busy ? "Updating…" : `Update to ${update.version}`}
    </button>
  );
}

export function Header({
  view,
  showInspector,
  previewOpen,
  onTogglePreview,
}: {
  view?: SessionView;
  showInspector: boolean;
  previewOpen: boolean;
  onTogglePreview: () => void;
}): JSX.Element {
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const toggleInspector = useStore((s) => s.toggleInspector);
  const goHome = useStore((s) => s.goHome);
  const canInspect = useStore(inspectable);
  const setRenameTarget = useStore((s) => s.setRenameTarget);
  const mainView = useStore((s) => s.mainView);
  const stage = useStore((s) => s.engineStage);
  const aliases = useStore((s) => s.prefs.projectAliases);

  const session = mainView === "sessions" ? view : undefined;
  const status = session ? statusOf(session) : undefined;
  const project = session ? projectDisplayName(session.summary.projectPath, aliases) : "";

  return (
    <header className={`main-header${sidebarOpen ? "" : " inset"}`} data-tauri-drag-region>
      {!sidebarOpen && (
        <>
          <button
            type="button"
            className="icon-btn"
            title="Show sidebar (⌘1)"
            onClick={toggleSidebar}
          >
            <PanelLeftIcon size={16} />
          </button>
          <button type="button" className="icon-btn" title="New session (⌘N)" onClick={goHome}>
            <ComposeIcon size={16} />
          </button>
        </>
      )}

      {mainView !== "sessions" && (
        <span className="header-view" data-tauri-drag-region>
          {VIEW_TITLE[mainView]}
        </span>
      )}

      {session && (
        <div className="crumbs" data-tauri-drag-region>
          <ProjectTile path={session.summary.projectPath} name={project} size={18} />
          <span
            className="crumb-project"
            title={session.summary.projectPath}
            data-tauri-drag-region
          >
            {project}
          </span>
          <span className="crumb-sep" data-tauri-drag-region>
            /
          </span>
          <button
            type="button"
            className="crumb-title"
            title="Rename session"
            onClick={() => setRenameTarget(session.summary.sessionId)}
          >
            {session.summary.title}
          </button>
          {status && (
            <span className="crumb-status" data-tauri-drag-region>
              {status}
            </span>
          )}
        </div>
      )}

      <span className="spacer" data-tauri-drag-region />

      {stage !== "ready" && (
        <span className="header-stage" role="status" data-tauri-drag-region>
          {stage === "offline" ? <span className="dot error" /> : <OrbitMark size={15} spinning />}
          {STAGE_LABEL[stage] ?? stage}
        </span>
      )}
      {!sidebarOpen && <UpdateButton />}
      {session && <AdvisorsButton view={session} />}
      {session?.previewUrl && (
        <button
          type="button"
          className={`header-btn${previewOpen ? " on" : ""}`}
          title={`${previewOpen ? "Hide" : "Show"} the live preview of ${session.previewUrl}`}
          aria-pressed={previewOpen}
          onClick={onTogglePreview}
        >
          <GlobeIcon size={14} />
          <span className="header-btn-label">{new URL(session.previewUrl).host}</span>
        </button>
      )}
      {!showInspector && canInspect && (
        <button
          type="button"
          className="icon-btn"
          title="Show inspector (⌘2)"
          onClick={toggleInspector}
        >
          <PanelRightIcon size={16} />
        </button>
      )}
    </header>
  );
}
