/**
 * Sidebar — the session control centre.
 *
 * Live sessions group by project with truthful run-state indicators; persisted
 * OMP sessions discovered on disk can be resumed with one click. Archiving
 * hides locally and never touches OMP's files.
 */

import { type DiscoveredSession, isActiveRunState } from "@orchestrator/protocol";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import type { DragEvent, JSX, MouseEvent } from "react";
import { useMemo, useRef, useState } from "react";
import { engine } from "../engine-client";
import { composing } from "../lib/keys";
import { modelLabel, useModelLabel } from "../lib/models";
import { basename, projectDisplayName } from "../lib/prefs";
import { sessionStatus, wantsUser } from "../lib/sessionStatus";
import { activeTask, type SessionView, taskPhaseLabel, useStore } from "../store";
import { UpdateButton } from "./Header";
import {
  AlertIcon,
  ArchiveIcon,
  BranchIcon,
  ChartIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  ComposeIcon,
  CopyIcon,
  FolderIcon,
  GearIcon,
  InboxIcon,
  MoonIcon,
  MoreIcon,
  PanelLeftIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  PullRequestIcon,
  SearchIcon,
  StopIcon,
  UnarchiveIcon,
  WorktreeIcon,
} from "./icons";
import { QuotaGlance } from "./QuotaGlance";
import { ResizeHandle } from "./ResizeHandle";
import { Menu, MenuItem, MenuSeparator } from "./ui/Menu";
import { ProjectTile, ProviderIcon } from "./ui/marks";
import { RelativeTime } from "./ui/RelativeTime";

/** Where a menu opens, and the row or button it belongs to. */
interface MenuPoint {
  x: number;
  y: number;
  el: HTMLElement;
}

const pointOf = (e: MouseEvent<HTMLElement>): MenuPoint => ({
  x: e.clientX,
  y: e.clientY,
  el: e.currentTarget,
});

/** A right-click leaves the focus where it is, so its menu can hand it back. */
function keepFocus(e: MouseEvent): void {
  if (e.button === 2 || e.ctrlKey) e.preventDefault();
}

/** One sidebar row inside a project group: a live session or a resume row. */
type GroupRow =
  | { key: string; path?: string; kind: "live"; v: SessionView }
  | { key: string; path: string; kind: "open"; d: DiscoveredSession };

/** Drag-to-reorder wiring shared by both row flavours. */
interface RowDragProps {
  dragging?: boolean;
  dropEdge?: "above" | "below" | null;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onDragOver?: (e: DragEvent) => void;
  onDragLeave?: () => void;
  onDrop?: (e: DragEvent) => void;
}

/**
 * A project group's rows in display order: the user's dragged order (persisted
 * as session paths) wins; sessions never placed sort after those, in creation
 * order; brand-new sessions with no path yet float to the top.
 */
function sortedRows(
  g: { views: SessionView[]; open: DiscoveredSession[] },
  sessionOrder: string[],
): GroupRow[] {
  const rows: GroupRow[] = [
    ...g.views.map((v) => ({
      key: v.summary.ompSessionPath ?? v.summary.sessionId,
      path: v.summary.ompSessionPath,
      kind: "live" as const,
      v,
    })),
    ...g.open.map((d) => ({ key: d.path, path: d.path, kind: "open" as const, d })),
  ];
  const at = (p?: string) => {
    if (!p) return -1;
    const i = sessionOrder.indexOf(p);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  return rows.sort((a, b) => at(a.path) - at(b.path));
}

export function Sidebar({
  onResume,
  onFork,
}: {
  onResume: (d: DiscoveredSession) => void;
  onFork: (sessionId: string) => void;
}): JSX.Element {
  const sessions = useStore((s) => s.sessions);
  const order = useStore((s) => s.order);
  const visibleId = useStore((s) => s.visibleSessionId);
  const discovered = useStore((s) => s.discovered);
  const prefs = useStore((s) => s.prefs);
  const models = useStore((s) => s.models);
  const select = useStore((s) => s.select);
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<{ id: string; at: MenuPoint } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [dragProject, setDragProject] = useState<string | null>(null);
  const [dropProject, setDropProject] = useState<string | null>(null);
  const [dragRow, setDragRow] = useState<{ key: string; project: string } | null>(null);
  const [dropRow, setDropRow] = useState<string | null>(null);

  const q = query.trim().toLowerCase();

  const liveViews = order.map((id) => sessions[id]).filter(Boolean);
  const openPaths = new Set(
    liveViews.map((v) => v.summary.ompSessionPath).filter(Boolean) as string[],
  );

  const filteredLive = q
    ? liveViews.filter(
        (v) =>
          v.summary.title.toLowerCase().includes(q) ||
          v.summary.projectPath.toLowerCase().includes(q) ||
          projectDisplayName(v.summary.projectPath, prefs.projectAliases)
            .toLowerCase()
            .includes(q) ||
          (v.summary.model ?? "").toLowerCase().includes(q) ||
          modelLabel(models, v.summary.model).toLowerCase().includes(q),
      )
    : liveViews;

  // Sessions that were open in this app before the last quit: they belong in
  // their project group with one-click resume, not in "Previous sessions".
  const openRemembered = useMemo(() => {
    const remembered = new Set(prefs.openSessionPaths);
    return discovered.filter(
      (d) =>
        remembered.has(d.path) &&
        !openPaths.has(d.path) &&
        !d.openInThisApp &&
        !d.cwdMissing &&
        (!q ||
          d.title.toLowerCase().includes(q) ||
          (d.projectPath ?? d.cwd).toLowerCase().includes(q)),
    );
  }, [discovered, openPaths, q, prefs.openSessionPaths]);

  const byProject = useMemo(() => {
    const groups = new Map<string, { views: SessionView[]; open: DiscoveredSession[] }>();
    const group = (key: string) => {
      let g = groups.get(key);
      if (!g) {
        g = { views: [], open: [] };
        groups.set(key, g);
      }
      return g;
    };
    for (const v of filteredLive) group(v.summary.projectPath).views.push(v);
    for (const d of openRemembered) group(d.projectPath ?? d.cwd).open.push(d);
    // Manual drag order wins; projects never dragged fall back to pinned-first
    // alphabetical after the ordered ones.
    const orderIdx = (p: string) => {
      const i = prefs.projectOrder.indexOf(p);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...groups.entries()].sort((a, b) => {
      const ao = orderIdx(a[0]);
      const bo = orderIdx(b[0]);
      if (ao !== bo) return ao - bo;
      const ap = prefs.pinnedProjects.includes(a[0]) ? 0 : 1;
      const bp = prefs.pinnedProjects.includes(b[0]) ? 0 : 1;
      return ap - bp || a[0].localeCompare(b[0]);
    });
  }, [filteredLive, openRemembered, prefs.pinnedProjects, prefs.projectOrder]);

  // Persisted sessions not currently open and not remembered-open, newest
  // first. Windowed with a real load-more — a hard cap with no signal made
  // everything past the newest 20 unreachable forever.
  const [closedLimit, setClosedLimit] = useState(20);
  const allResumable = useMemo(() => {
    const archived = new Set(prefs.archivedSessions);
    const remembered = new Set(prefs.openSessionPaths);
    return discovered
      .filter(
        (d) =>
          !openPaths.has(d.path) && !remembered.has(d.path) && !d.openInThisApp && !d.cwdMissing,
      )
      .filter((d) => showArchived || !archived.has(d.path))
      .filter(
        (d) =>
          !q ||
          d.title.toLowerCase().includes(q) ||
          (d.projectPath ?? d.cwd).toLowerCase().includes(q),
      )
      .sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? ""));
  }, [discovered, openPaths, q, prefs.archivedSessions, prefs.openSessionPaths, showArchived]);
  const resumable = allResumable.slice(0, q ? 50 : closedLimit);
  const resumableHidden = allResumable.length - resumable.length;

  const archivedCount = discovered.filter((d) => prefs.archivedSessions.includes(d.path)).length;

  // Sessions whose project folder no longer exists (moved/renamed/deleted),
  // grouped by their old path. Only remembered-OPEN sessions qualify: those
  // would otherwise vanish from their project group, which reads as data
  // loss, so they render as inert groups with "Locate folder…" / Dismiss
  // actions. Closed sessions with a missing folder stay closed — resurfacing
  // them here once resurrected every dead project the user had ever closed.
  const missingByProject = useMemo(() => {
    const archived = new Set(prefs.archivedSessions);
    const remembered = new Set(prefs.openSessionPaths);
    const groups = new Map<string, DiscoveredSession[]>();
    for (const d of discovered) {
      if (!d.cwdMissing || d.openInThisApp || archived.has(d.path)) continue;
      if (!remembered.has(d.path)) continue;
      if (q && !d.title.toLowerCase().includes(q) && !d.cwd.toLowerCase().includes(q)) continue;
      const g = groups.get(d.cwd);
      if (g) g.push(d);
      else groups.set(d.cwd, [d]);
    }
    return [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [discovered, q, prefs.archivedSessions, prefs.openSessionPaths]);

  const setDiscovered = useStore((s) => s.setDiscovered);
  const [relocating, setRelocating] = useState<string | null>(null);
  const [relocateError, setRelocateError] = useState<{ cwd: string; message: string } | null>(null);

  const locateProject = async (fromCwd: string) => {
    const picked = await openDialog({
      directory: true,
      multiple: false,
      title: `Locate the moved folder (was ${fromCwd})`,
    }).catch(() => null);
    if (typeof picked !== "string" || !picked) return;
    setRelocating(fromCwd);
    setRelocateError(null);
    try {
      const res = await engine.request("sessions.relocate", { fromCwd, toCwd: picked });
      // Session files move to the new project's session directory: migrate
      // every pref that is keyed by session path so remembered-open state,
      // manual ordering and archive flags survive the re-home.
      if (res.moved.length > 0) {
        const map = new Map(res.moved.map((m) => [m.from, m.to]));
        const remap = (paths: string[]) => paths.map((p) => map.get(p) ?? p);
        updatePrefs({
          openSessionPaths: remap(prefs.openSessionPaths),
          sessionOrder: remap(prefs.sessionOrder),
          archivedSessions: remap(prefs.archivedSessions),
        });
      }
      if (res.errors.length > 0) {
        setRelocateError({ cwd: fromCwd, message: res.errors[0] });
      }
      const fresh = await engine.request("sessions.discover", {});
      setDiscovered(fresh.sessions);
    } catch (e) {
      setRelocateError({ cwd: fromCwd, message: (e as Error).message });
    } finally {
      setRelocating(null);
    }
  };

  // Dismiss a missing-folder group: the sessions stop counting as open, so
  // the group disappears. Nothing on disk is touched — if the folder ever
  // comes back (remounted drive, restored from trash) the sessions reappear
  // under "Closed sessions" like any other closed session.
  const dismissMissing = (list: DiscoveredSession[]) => {
    const paths = new Set(list.map((d) => d.path));
    updatePrefs({ openSessionPaths: prefs.openSessionPaths.filter((p) => !paths.has(p)) });
  };

  const updatePrefs = useStore((s) => s.updatePrefs);
  const goHome = useStore((s) => s.goHome);
  const moveSession = useStore((s) => s.moveSession);
  const mainView = useStore((s) => s.mainView);
  const setMainView = useStore((s) => s.setMainView);
  // Publication and actionable task outcomes drive the same badge as the inbox.
  const inboxCount = Object.values(sessions).filter(wantsUser).length;
  const setRenameProjectTarget = useStore((s) => s.setRenameProjectTarget);
  const [projMenu, setProjMenu] = useState<{ path: string; at: MenuPoint } | null>(null);
  const setLastProjectPath = useStore((s) => s.setLastProjectPath);
  const openSettings = useStore((s) => s.openSettings);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const searchRef = useRef<HTMLInputElement>(null);

  // Persist the group's new visible sequence as session paths (survives
  // relaunches); rows from other projects keep their entries untouched.
  const persistRowOrder = (rows: GroupRow[], seq: GroupRow[]) => {
    const groupPaths = new Set(rows.map((r) => r.path).filter(Boolean) as string[]);
    const newPaths = seq.map((r) => r.path).filter(Boolean) as string[];
    updatePrefs({
      sessionOrder: [...newPaths, ...prefs.sessionOrder.filter((p) => !groupPaths.has(p))].slice(
        0,
        400,
      ),
    });
  };

  const dropRowAt = (rows: GroupRow[], dragKey: string, targetKey: string) => {
    const from = rows.findIndex((r) => r.key === dragKey);
    const to = rows.findIndex((r) => r.key === targetKey);
    if (from < 0 || to < 0 || from === to) return;
    const seq = [...rows];
    const [moved] = seq.splice(from, 1);
    // Landing index after removal: below the target when dragging down,
    // above it when dragging up.
    seq.splice(to, 0, moved);
    persistRowOrder(rows, seq);
    // Keep the in-memory order in step for rows that aren't persisted yet.
    const target = rows[to];
    if (moved.kind === "live" && target.kind === "live")
      moveSession(moved.v.summary.sessionId, target.v.summary.sessionId);
  };

  // Drop `drag` in front of `target` and persist the full visible order, so
  // untouched projects keep their current positions too.
  const reorderProjects = (drag: string, target: string) => {
    if (drag === target) return;
    const keys = byProject.map(([p]) => p).filter((p) => p !== drag);
    const at = keys.indexOf(target);
    keys.splice(at === -1 ? keys.length : at, 0, drag);
    updatePrefs({ projectOrder: keys });
  };

  // Collapse is a browsing aid; an active search always shows its matches.
  const isCollapsed = (key: string) => !q && prefs.collapsedProjects.includes(key);
  const toggleCollapsed = (key: string) =>
    updatePrefs({
      collapsedProjects: prefs.collapsedProjects.includes(key)
        ? prefs.collapsedProjects.filter((p) => p !== key)
        : [...prefs.collapsedProjects, key],
    });

  const startIn = (projectPath: string) => {
    goHome();
    setLastProjectPath(projectPath);
  };
  const togglePinned = (path: string) =>
    updatePrefs({
      pinnedProjects: prefs.pinnedProjects.includes(path)
        ? prefs.pinnedProjects.filter((p) => p !== path)
        : [...prefs.pinnedProjects, path],
    });
  const closedCollapsed = isCollapsed("__previous__");

  return (
    <aside className="sidebar">
      <header className="sidebar-header" data-tauri-drag-region>
        <button
          type="button"
          className="icon-btn"
          title="Hide sidebar (⌘1)"
          onClick={() => toggleSidebar()}
        >
          <PanelLeftIcon size={16} />
        </button>
        <span className="wordmark" data-tauri-drag-region>
          The <strong data-tauri-drag-region>Orchestrator</strong>
        </span>
      </header>

      <div className="sidebar-top">
        <div className="sidebar-search">
          <SearchIcon size={15} />
          <input
            ref={searchRef}
            placeholder="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !query || composing(e)) return;
              e.stopPropagation();
              setQuery("");
            }}
            aria-label="Search sessions"
          />
          {query && (
            <button
              type="button"
              className="icon-btn small"
              title="Clear search"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <CloseIcon size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn compose-btn"
            title="New session (⌘N)"
            onClick={() => goHome()}
          >
            <ComposeIcon size={16} />
          </button>
        </div>
        <button
          type="button"
          className={`side-nav${mainView === "inbox" ? " on" : ""}`}
          title="Everything waiting on you"
          onClick={() => setMainView(mainView === "inbox" ? "sessions" : "inbox")}
        >
          <InboxIcon size={15} />
          Inbox
          <span className="spacer" />
          {inboxCount > 0 && <span className="badge">{inboxCount}</span>}
        </button>
      </div>

      <div className="sidebar-scroll">
        {byProject.map(([projectPath, g]) => {
          const workspaceCounts = new Map<string, number>();
          for (const v of g.views) {
            const phase = activeTask(v)?.phase;
            if (
              !isActiveRunState(v.summary.runState) &&
              !["working", "reviewing", "revising", "finalizing"].includes(phase ?? "")
            )
              continue;
            const path = v.summary.workspacePath ?? v.summary.projectPath;
            workspaceCounts.set(path, (workspaceCounts.get(path) ?? 0) + 1);
          }
          const shared = Math.max(0, ...workspaceCounts.values());
          const collapsed = isCollapsed(projectPath);
          const count = g.views.length + g.open.length;
          const rows = sortedRows(g, prefs.sessionOrder);
          const rowIdx = (k: string) => rows.findIndex((r) => r.key === k);
          const name = projectDisplayName(projectPath, prefs.projectAliases);
          return (
            <div
              key={projectPath}
              className={`project-group${dropProject === projectPath ? " drop-target" : ""}${
                dragProject === projectPath ? " dragging" : ""
              }`}
              onDragOver={(e) => {
                if (!dragProject || dragProject === projectPath) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setDropProject(projectPath);
              }}
              onDragLeave={() => setDropProject((p) => (p === projectPath ? null : p))}
              onDrop={(e) => {
                e.preventDefault();
                if (dragProject) reorderProjects(dragProject, projectPath);
                setDragProject(null);
                setDropProject(null);
              }}
            >
              <div className="project-head">
                <button
                  type="button"
                  className="project-toggle"
                  title={`${projectPath}\nDrag to reorder`}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", projectPath);
                    setDragProject(projectPath);
                  }}
                  onDragEnd={() => {
                    setDragProject(null);
                    setDropProject(null);
                  }}
                  onClick={() => toggleCollapsed(projectPath)}
                  onMouseDown={keepFocus}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setProjMenu({ path: projectPath, at: pointOf(e) });
                  }}
                  aria-expanded={!collapsed}
                >
                  <ProjectTile path={projectPath} name={name} />
                  <span className="project-name">{name}</span>
                  {prefs.pinnedProjects.includes(projectPath) && (
                    <PinIcon size={11} className="project-pin" />
                  )}
                  {shared > 1 && (
                    <span
                      className="chip warn"
                      title="These sessions share one working tree; their file changes are not isolated from each other."
                    >
                      {shared} share files
                    </span>
                  )}
                  {collapsed && <span className="project-count">{count}</span>}
                </button>
                <span className="project-actions">
                  <button
                    type="button"
                    className="icon-btn small"
                    title={`More for ${name}`}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      const at = { x: r.left, y: r.bottom, el: e.currentTarget };
                      setProjMenu({ path: projectPath, at });
                    }}
                  >
                    <MoreIcon size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn small"
                    title={`New session in ${name}`}
                    onClick={() => startIn(projectPath)}
                  >
                    <PlusIcon size={14} />
                  </button>
                </span>
              </div>
              {/* A collapsed group still shows the session you are IN — folding
                  the project you're working in must never hide your place. */}
              {rows
                .filter(
                  (r) => !collapsed || (r.kind === "live" && r.v.summary.sessionId === visibleId),
                )
                .map((r) => {
                  const drag = {
                    dragging: dragRow?.key === r.key,
                    dropEdge:
                      dropRow === r.key
                        ? dragRow && rowIdx(dragRow.key) < rowIdx(r.key)
                          ? ("below" as const)
                          : ("above" as const)
                        : null,
                    onDragStart: () => setDragRow({ key: r.key, project: projectPath }),
                    onDragEnd: () => {
                      setDragRow(null);
                      setDropRow(null);
                    },
                    // Reordering is within a project group only — the group is
                    // keyed by project path, so a cross-project drop would
                    // reorder invisibly.
                    onDragOver: (e: DragEvent) => {
                      if (!dragRow || dragRow.key === r.key || dragRow.project !== projectPath)
                        return;
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = "move";
                      setDropRow(r.key);
                    },
                    onDragLeave: () => setDropRow((p) => (p === r.key ? null : p)),
                    onDrop: (e: DragEvent) => {
                      e.preventDefault();
                      e.stopPropagation();
                      if (dragRow) dropRowAt(rows, dragRow.key, r.key);
                      setDragRow(null);
                      setDropRow(null);
                    },
                  };
                  return r.kind === "live" ? (
                    <SessionRow
                      key={r.key}
                      view={r.v}
                      active={mainView === "sessions" && r.v.summary.sessionId === visibleId}
                      onSelect={() => select(r.v.summary.sessionId)}
                      onMenu={(at) => setMenu({ id: r.v.summary.sessionId, at })}
                      {...drag}
                    />
                  ) : (
                    <DiscoveredRow key={r.key} d={r.d} onResume={() => onResume(r.d)} {...drag} />
                  );
                })}
            </div>
          );
        })}

        {missingByProject.map(([cwd, list]) => (
          <div
            key={`missing:${cwd}`}
            className="project-group project-missing"
            title={`${cwd}\nThis folder no longer exists.`}
          >
            <div className="project-head">
              <span className="project-toggle">
                <AlertIcon size={15} className="missing-icon" />
                <span className="project-name">
                  {projectDisplayName(cwd, prefs.projectAliases)}
                </span>
                <span className="missing-hint">Folder not found</span>
              </span>
            </div>
            {list.map((d) => (
              <div key={d.path} className="session-row inert" title={`${d.path}\n${cwd}`}>
                <RowText title={d.title} sub={<DiscoveredSub d={d} />} />
              </div>
            ))}
            <div className="missing-actions">
              <button
                type="button"
                className="btn small"
                disabled={relocating === cwd}
                title={`If ${cwd} was moved or renamed, pick its new location to re-home these sessions.`}
                onClick={() => void locateProject(cwd)}
              >
                {relocating === cwd ? "Relocating…" : "Locate folder…"}
              </button>
              <button
                type="button"
                className="btn small btn-ghost"
                disabled={relocating === cwd}
                title="Stop showing this group. Transcripts stay on disk and reappear under Closed sessions if the folder comes back."
                onClick={() => dismissMissing(list)}
              >
                Dismiss
              </button>
            </div>
            {relocateError?.cwd === cwd && (
              <div className="relocate-error" role="alert">
                {relocateError.message}
              </div>
            )}
          </div>
        ))}

        {resumable.length > 0 && (
          <div className="project-group closed-group">
            <div className="project-head">
              <button
                type="button"
                className="project-toggle"
                onClick={() => toggleCollapsed("__previous__")}
                aria-expanded={!closedCollapsed}
              >
                <span className="group-label">Closed</span>
                <span className="project-count">{allResumable.length}</span>
                {closedCollapsed ? <ChevronRightIcon size={13} /> : <ChevronDownIcon size={13} />}
              </button>
              {archivedCount > 0 && !closedCollapsed && (
                <button
                  type="button"
                  className="btn small btn-ghost"
                  onClick={() => setShowArchived((v) => !v)}
                  title="Archived sessions are hidden locally; transcripts are never deleted."
                >
                  {showArchived ? "Hide archived" : `${archivedCount} archived`}
                </button>
              )}
            </div>
            {!closedCollapsed &&
              resumable.map((d) => (
                <ClosedRow
                  key={d.path}
                  d={d}
                  archived={prefs.archivedSessions.includes(d.path)}
                  onReopen={() => onResume(d)}
                  onToggleArchive={() => {
                    const has = prefs.archivedSessions.includes(d.path);
                    updatePrefs({
                      archivedSessions: has
                        ? prefs.archivedSessions.filter((p) => p !== d.path)
                        : [...prefs.archivedSessions, d.path],
                    });
                  }}
                />
              ))}
            {!closedCollapsed && resumableHidden > 0 && (
              <button
                type="button"
                className="btn small btn-ghost closed-more"
                onClick={() => setClosedLimit((n) => n + 50)}
              >
                Show {Math.min(50, resumableHidden)} more
              </button>
            )}
          </div>
        )}

        {byProject.length === 0 && resumable.length === 0 && missingByProject.length === 0 && (
          <div className="empty">
            {q ? `Nothing matches “${query.trim()}”.` : "Your sessions will appear here."}
          </div>
        )}
      </div>

      <footer className="sidebar-foot">
        <UpdateButton />
        <QuotaGlance onOpen={() => setMainView("usage")} />
        <div className="foot-row">
          <button
            type="button"
            className={`icon-btn${mainView === "settings" ? " on" : ""}`}
            title="Settings (⌘,)"
            aria-pressed={mainView === "settings"}
            onClick={() => (mainView === "settings" ? setMainView("sessions") : openSettings())}
          >
            <GearIcon size={16} />
          </button>
          <button
            type="button"
            className={`icon-btn${mainView === "usage" ? " on" : ""}`}
            title="Usage (⌘U)"
            aria-pressed={mainView === "usage"}
            onClick={() => setMainView(mainView === "usage" ? "sessions" : "usage")}
          >
            <ChartIcon size={16} />
          </button>
          <span className="spacer" />
          <button
            type="button"
            className="palette-btn"
            title="Switch session or run a command (⌘K)"
            onClick={() => useStore.getState().setPalette(true, "sessions")}
          >
            <span className="kbd">⌘K</span>
          </button>
        </div>
      </footer>

      {menu && (
        <SessionMenu
          sessionId={menu.id}
          at={menu.at}
          onClose={() => setMenu(null)}
          onFork={onFork}
        />
      )}

      {projMenu && (
        <Menu anchor={projMenu.at} offset={2} onClose={() => setProjMenu(null)} label="Project">
          <MenuItem
            icon={<PlusIcon />}
            onSelect={() => {
              startIn(projMenu.path);
              setProjMenu(null);
            }}
          >
            New session here
          </MenuItem>
          <MenuItem
            icon={<PencilIcon />}
            onSelect={() => {
              setRenameProjectTarget(projMenu.path);
              setProjMenu(null);
            }}
          >
            Rename…
          </MenuItem>
          <MenuItem
            icon={<PinIcon />}
            onSelect={() => {
              togglePinned(projMenu.path);
              setProjMenu(null);
            }}
          >
            {prefs.pinnedProjects.includes(projMenu.path) ? "Unpin" : "Pin"}
          </MenuItem>
          <MenuItem
            icon={<FolderIcon />}
            onSelect={() => {
              void revealItemInDir(projMenu.path).catch(() => {});
              setProjMenu(null);
            }}
          >
            Reveal in Finder
          </MenuItem>
        </Menu>
      )}

      <ResizeHandle
        side="right"
        width={prefs.sidebarWidth}
        min={220}
        max={440}
        onResize={(w) => updatePrefs({ sidebarWidth: w })}
      />
    </aside>
  );
}

/** Two lines shared by every kind of row: title and state, then the details. */
function RowText({
  title,
  end,
  sub,
  subEnd,
}: {
  title: string;
  end?: JSX.Element | null;
  sub: JSX.Element;
  subEnd?: JSX.Element | null;
}): JSX.Element {
  return (
    <>
      <span className="row-line">
        <span className="session-title">{title}</span>
        {end}
      </span>
      <span className="row-line row-sub">
        {sub}
        {subEnd}
      </span>
    </>
  );
}

function SessionRow({
  view,
  active,
  onSelect,
  onMenu,
  dragging,
  dropEdge,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  view: SessionView;
  active: boolean;
  onSelect: () => void;
  onMenu: (at: MenuPoint) => void;
} & RowDragProps): JSX.Element {
  const s = view.summary;
  const model = useModelLabel(s.model);
  const status = sessionStatus(view);
  const task = activeTask(view);
  // Plan progress, visible without opening the session.
  const todoTasks = view.todoPhases?.flatMap((p) => p.tasks) ?? [];
  const todoDone = todoTasks.filter(
    (t) => t.status === "completed" || t.status === "abandoned",
  ).length;
  const isolated = s.workspaceMode === "isolated";

  return (
    <button
      type="button"
      className={`session-row${active ? " selected" : ""}${s.unread ? " unread" : ""}${
        dragging ? " dragging" : ""
      }${dropEdge ? ` drop-${dropEdge}` : ""}`}
      aria-current={active || undefined}
      onClick={onSelect}
      onMouseDown={keepFocus}
      onContextMenu={(e) => {
        e.preventDefault();
        onMenu(pointOf(e));
      }}
      draggable={Boolean(onDragStart)}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", s.sessionId);
        onDragStart?.();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <RowText
        title={s.title}
        end={
          status ? (
            <span
              className={`row-status ${status.tone}`}
              title={task ? taskPhaseLabel(task.phase) : undefined}
            >
              {status.icon}
              {status.label}
            </span>
          ) : s.runState === "hibernated" ? (
            <span
              className="row-time"
              title="Asleep to free memory. It wakes when you send a message."
            >
              <MoonIcon size={12} />
              <RelativeTime iso={s.lastActivityAt} />
            </span>
          ) : (
            <span className="row-time">
              <RelativeTime iso={s.lastActivityAt} />
            </span>
          )
        }
        sub={
          s.workspaceBranch || isolated ? (
            <span
              className="row-branch"
              title={isolated ? "Isolated git worktree" : "Shared project folder"}
            >
              {isolated ? <WorktreeIcon size={13} /> : <BranchIcon size={13} />}
              <span className="truncate">{s.workspaceBranch ?? "Isolated worktree"}</span>
            </span>
          ) : (
            <span className="truncate">{model}</span>
          )
        }
        subEnd={
          <span className="row-meta">
            {todoTasks.length > 0 && todoDone < todoTasks.length && (
              <span
                className="todo-fraction"
                title={`${todoDone} of ${todoTasks.length} steps done`}
              >
                {todoDone}/{todoTasks.length}
              </span>
            )}
            <span title={model}>
              <ProviderIcon model={s.model} size={13} />
            </span>
          </span>
        }
      />
    </button>
  );
}

/** Secondary line under a session on disk: `[folder ·] N messages`. */
function DiscoveredSub({ d, folder }: { d: DiscoveredSession; folder?: boolean }): JSX.Element {
  return (
    <span className="truncate">
      {folder && `${basename(d.projectPath ?? d.cwd)} · `}
      {d.messageCount} message{d.messageCount === 1 ? "" : "s"}
    </span>
  );
}

function DiscoveredRow({
  d,
  onResume,
  dragging,
  dropEdge,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  d: DiscoveredSession;
  onResume: () => void;
} & RowDragProps): JSX.Element {
  return (
    // The whole row opens the session — no hunting for a Resume button.
    <button
      type="button"
      className={`session-row parked${dragging ? " dragging" : ""}${dropEdge ? ` drop-${dropEdge}` : ""}`}
      title={`${d.path}\nClick to open`}
      onClick={onResume}
      draggable={Boolean(onDragStart)}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", d.path);
        onDragStart?.();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <RowText
        title={d.title}
        end={
          <span className="row-time">
            <RelativeTime iso={d.modified} />
          </span>
        }
        sub={<DiscoveredSub d={d} />}
      />
    </button>
  );
}

/**
 * A closed session: inert until deliberately reopened. Clicking the row does
 * nothing; only the Reopen button, which hover or focus reveals, starts a
 * worker, so browsing history can't accidentally spin sessions up.
 */
function ClosedRow({
  d,
  archived,
  onReopen,
  onToggleArchive,
}: {
  d: DiscoveredSession;
  archived: boolean;
  onReopen: () => void;
  onToggleArchive: () => void;
}): JSX.Element {
  return (
    <div className="session-row closed-row" title={d.path}>
      <RowText
        title={d.title}
        end={
          <span className="row-time">
            <RelativeTime iso={d.modified} />
          </span>
        }
        sub={<DiscoveredSub d={d} folder />}
      />
      <span className="closed-actions">
        <button
          type="button"
          className="icon-btn small"
          title={
            archived
              ? "Unarchive: show this session normally again"
              : "Archive: hide from this list. The transcript is never deleted."
          }
          onClick={onToggleArchive}
        >
          {archived ? <UnarchiveIcon size={14} /> : <ArchiveIcon size={14} />}
        </button>
        <button type="button" className="btn small" onClick={onReopen}>
          Reopen
        </button>
      </span>
    </div>
  );
}

function SessionMenu({
  sessionId,
  at,
  onClose,
  onFork,
}: {
  sessionId: string;
  at: MenuPoint;
  onClose: () => void;
  onFork: (sessionId: string) => void;
}): JSX.Element | null {
  const view = useStore((s) => s.sessions[sessionId]);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const prefs = useStore((s) => s.prefs);
  const removeSession = useStore((s) => s.removeSession);
  const setRenameTarget = useStore((s) => s.setRenameTarget);
  if (!view) return null;
  const s = view.summary;
  const running = isActiveRunState(s.runState);

  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };

  return (
    <Menu anchor={at} offset={2} onClose={onClose} label={s.title}>
      <MenuItem icon={<PencilIcon />} onSelect={act(() => setRenameTarget(sessionId))}>
        Rename…
      </MenuItem>
      <MenuItem
        icon={<PullRequestIcon />}
        disabled={!s.ompSessionPath}
        title={s.ompSessionPath ? undefined : "This session has not been saved yet."}
        onSelect={act(() => onFork(sessionId))}
      >
        Fork
      </MenuItem>
      {running && (
        <MenuItem
          icon={<StopIcon />}
          onSelect={act(() => void engine.request("session.abort", { sessionId }).catch(() => {}))}
        >
          Stop
        </MenuItem>
      )}
      <MenuSeparator />
      {s.ompSessionPath && (
        <MenuItem
          icon={<ClockIcon />}
          onSelect={act(() => void revealItemInDir(s.ompSessionPath!).catch(() => {}))}
        >
          Reveal transcript in Finder
        </MenuItem>
      )}
      <MenuItem
        icon={<CopyIcon />}
        onSelect={act(() => void navigator.clipboard.writeText(s.ompSessionId ?? sessionId))}
      >
        Copy session ID
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        icon={<CloseIcon />}
        onSelect={act(() => {
          // Close the live worker and drop the row. The OMP transcript is
          // untouched and reappears under "Closed" — an explicit
          // close is the one action that demotes a session from its project
          // group across relaunches.
          void engine.request("sessions.close", { sessionId }).catch(() => {});
          if (s.ompSessionPath) {
            updatePrefs({
              openSessionPaths: prefs.openSessionPaths.filter((p) => p !== s.ompSessionPath),
            });
          }
          removeSession(sessionId);
        })}
      >
        {running ? "Stop and close" : "Close"}
      </MenuItem>
      {s.ompSessionPath && (
        <MenuItem
          icon={<ArchiveIcon />}
          onSelect={act(() => {
            // Close AND hide from the closed-sessions list. Local-only: the
            // OMP transcript on disk is never touched.
            void engine.request("sessions.close", { sessionId }).catch(() => {});
            updatePrefs({
              openSessionPaths: prefs.openSessionPaths.filter((p) => p !== s.ompSessionPath),
              archivedSessions: prefs.archivedSessions.includes(s.ompSessionPath!)
                ? prefs.archivedSessions
                : [...prefs.archivedSessions, s.ompSessionPath!],
            });
            removeSession(sessionId);
          })}
        >
          {running ? "Stop, close and archive" : "Close and archive"}
        </MenuItem>
      )}
    </Menu>
  );
}
