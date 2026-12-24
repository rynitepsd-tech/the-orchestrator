/**
 * Command palette (⌘⇧P) and quick session switcher (⌘K).
 *
 * Commands, quick switching, and persisted transcript content search; every
 * entry performs a real action — no dead rows. The text field keeps focus
 * throughout: the arrow keys move a highlight, which the pointer shares.
 */
import type { SessionSearchHit } from "@orchestrator/protocol";
import { isActiveRunState } from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import type { JSX, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { engine } from "../engine-client";
import { composing } from "../lib/keys";
import { modelLabel } from "../lib/models";
import { projectDisplayName } from "../lib/prefs";
import { inSession, showInTab } from "../lib/session-events";
import { sessionStatus } from "../lib/sessionStatus";
import { type SessionView, useStore } from "../store";
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BranchIcon,
  ChartIcon,
  ChevronLeftIcon,
  ChevronsIcon,
  ComposeIcon,
  CpuIcon,
  DashedCircleIcon,
  DiffIcon,
  EnterIcon,
  FolderIcon,
  GearIcon,
  HistoryIcon,
  InboxIcon,
  MoonIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PencilIcon,
  RefreshIcon,
  SearchIcon,
  StopIcon,
  UsersIcon,
} from "./icons";
import { Modal } from "./ui/Modal";
import { OrbitMark, ProjectTile, ProviderIcon } from "./ui/marks";
import { RelativeTime } from "./ui/RelativeTime";

interface Row {
  id: string;
  label: string;
  /** Other words that should find it: what it used to be called, mostly. */
  keywords?: string;
  icon: ReactNode;
  /** Second line. */
  detail?: ReactNode;
  /** Supporting text on the right. */
  hint?: string;
  /** Keyboard shortcut. */
  keys?: string;
  /** Anything else on the right: a session's state, an age. */
  end?: ReactNode;
  /** Drawn in place of the label, for a search hit with its match marked. */
  body?: ReactNode;
  keepOpen?: boolean;
  run: () => void;
}

interface Group {
  label: string;
  rows: Row[];
}

const LIST_ID = "palette-list";
const optionId = (i: number) => `palette-option-${i}`;
/** Focus stays in the field, so typing goes on after a click anywhere else. */
const keepFocus = (e: MouseEvent) => e.preventDefault();

export function CommandPalette(): JSX.Element {
  const store = useStore();
  const [historySearch, setHistorySearch] = useState(false);
  const mode = historySearch ? "history" : store.paletteMode;
  const [searchHits, setSearchHits] = useState<SessionSearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState("");
  /** The highlighted row, once the arrows or the pointer have chosen one. */
  const [sel, setSel] = useState<number>();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [mode]);

  // ⌘K or ⌘⇧P pressed inside a transcript search leaves the search.
  const { paletteMode } = store;
  useEffect(() => {
    if (paletteMode) setHistorySearch(false);
  }, [paletteMode]);

  useEffect(() => {
    let cancelled = false;
    setSearchHits([]);
    setSearchError("");
    setTruncated(false);
    if (!historySearch || !query.trim()) {
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      void engine
        .request("sessions.search", { query: query.trim(), limit: 50 })
        .then((result) => {
          if (!cancelled) {
            setSearchHits(result.hits);
            setTruncated(result.truncated);
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) setSearchError(String((error as { message?: string })?.message ?? error));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [historySearch, query, retry]);

  const close = () => store.setPalette(false);
  const switchTo = (next: "sessions" | "commands") => {
    setQuery("");
    setHistorySearch(false);
    store.setPalette(true, next);
  };

  const view = store.visibleSessionId ? store.sessions[store.visibleSessionId] : undefined;

  const commands = useMemo((): Group[] => {
    const groups: Group[] = [
      {
        label: "Go to",
        rows: [
          {
            id: "new-session",
            label: "New session",
            icon: <ComposeIcon size={16} />,
            keys: "⌘N",
            run: () => store.goHome(),
          },
          {
            id: "switch-session",
            label: "Switch session…",
            icon: <ChevronsIcon size={16} />,
            keys: "⌘K",
            keepOpen: true,
            run: () => switchTo("sessions"),
          },
          {
            id: "inbox",
            label: "Inbox",
            keywords: "open inbox",
            icon: <InboxIcon size={16} />,
            run: () => store.setMainView("inbox"),
          },
          {
            id: "search-history",
            label: "Search saved transcripts…",
            keywords: "search all saved transcripts",
            icon: <HistoryIcon size={16} />,
            keepOpen: true,
            run: () => {
              setHistorySearch(true);
              setQuery("");
            },
          },
          {
            id: "usage",
            label: "Usage",
            keywords: "open usage center",
            icon: <ChartIcon size={16} />,
            keys: "⌘U",
            run: () => store.setMainView("usage"),
          },
          {
            id: "settings",
            label: "Settings",
            icon: <GearIcon size={16} />,
            keys: "⌘,",
            run: () => store.setMainView("settings"),
          },
        ],
      },
    ];

    if (view) {
      const id = view.summary.sessionId;
      const rows: Row[] = [];
      if (isActiveRunState(view.summary.runState)) {
        rows.push({
          id: "abort",
          label: "Stop session",
          keywords: "abort session",
          icon: <StopIcon size={16} />,
          keys: "⌘.",
          run: () => void engine.request("session.abort", { sessionId: id }).catch(() => {}),
        });
      }
      rows.push(
        {
          id: "rename",
          label: "Rename session…",
          icon: <PencilIcon size={16} />,
          run: () => store.setRenameTarget(id),
        },
        {
          id: "change-model",
          label: "Change model…",
          icon: <CpuIcon size={16} />,
          hint: modelLabel(store.models, view.summary.model),
          keys: "⌘⇧M",
          run: () => inSession("change-model"),
        },
        {
          id: "configure-advisors",
          label: "Configure advisors…",
          icon: <UsersIcon size={16} />,
          keys: "⌘⇧A",
          run: () => inSession("configure-advisors"),
        },
        {
          id: "compact",
          label: "Compact context",
          keywords: "compact session context",
          icon: <DashedCircleIcon size={16} />,
          run: () =>
            void engine
              .request("session.compact", { sessionId: id })
              .catch((e) => store.setEngineError(e)),
        },
      );
      if (view.summary.ompSessionPath) {
        rows.push({
          id: "fork",
          label: "Fork session",
          icon: <BranchIcon size={16} />,
          run: () => {
            window.dispatchEvent(
              new CustomEvent("orchestrator:fork", { detail: { sessionId: id } }),
            );
          },
        });
      }
      groups.push({ label: "This session", rows });
    }

    groups.push(
      {
        label: "View",
        rows: [
          {
            id: "toggle-sidebar",
            label: "Toggle sidebar",
            icon: <PanelLeftIcon size={16} />,
            keys: "⌘1",
            run: () => store.toggleSidebar(),
          },
          // The inspector is about a session, so without one it has nothing to show.
          ...(view
            ? [
                {
                  id: "toggle-inspector",
                  label: "Toggle inspector",
                  icon: <PanelRightIcon size={16} />,
                  keys: "⌘2",
                  run: () => store.toggleInspector(),
                },
                {
                  id: "view-changes",
                  label: "Open changes",
                  icon: <DiffIcon size={16} />,
                  keys: "⌘G",
                  run: () => showInTab("changes"),
                },
                {
                  id: "view-files",
                  label: "Open files",
                  icon: <FolderIcon size={16} />,
                  run: () => showInTab("files"),
                },
              ]
            : []),
        ],
      },
      {
        label: "Engine",
        rows: [
          {
            id: "restart-engine",
            label: "Restart engine",
            icon: <RefreshIcon size={16} />,
            hint: "Stops all sessions",
            // The most destructive action in the app must not fire off three
            // typed characters and a Return.
            run: () =>
              void ask(
                "Restarting the engine stops every running session mid-turn. Transcripts are preserved. Restart now?",
                { title: "Restart engine", kind: "warning" },
              ).then((yes) => {
                if (yes) void engine.restart();
              }),
          },
        ],
      },
    );
    return groups;
  }, [store, view]);

  const q = query.trim().toLowerCase();
  /** The session on screen, if one is: there is nothing to switch to in it. */
  const currentId = store.mainView === "sessions" ? view?.summary.sessionId : undefined;

  const groups = useMemo((): Group[] => {
    if (mode === "history") {
      return [
        {
          label: `${searchHits.length} matching ${searchHits.length === 1 ? "message" : "messages"}`,
          rows: searchHits.map((hit) => {
            const project = projectDisplayName(hit.projectPath, store.prefs.projectAliases);
            return {
              id: `${hit.sessionPath}:${hit.entryId}`,
              label: hit.snippet,
              body: <Marked text={hit.snippet} match={q} />,
              icon: <ProjectTile path={hit.projectPath} name={project} size={26} />,
              detail: `${hit.role === "user" ? "You" : "Assistant"} in ${hit.title} · ${project}`,
              end: <RelativeTime iso={hit.at} />,
              run: () =>
                window.dispatchEvent(new CustomEvent("orchestrator:open-history", { detail: hit })),
            };
          }),
        },
      ].filter((g) => g.rows.length > 0);
    }
    if (mode === "sessions") {
      const views = store.order
        .map((id) => store.sessions[id])
        .filter(Boolean)
        .filter(({ summary: { title, projectPath, model } }) =>
          // Project and model match by the name shown as well as by the real one.
          [
            title,
            projectPath,
            projectDisplayName(projectPath, store.prefs.projectAliases),
            model ?? "",
            modelLabel(store.models, model),
          ].some((text) => text.toLowerCase().includes(q)),
        );
      return [
        {
          label: "Open sessions",
          rows: views.map((v) => {
            const { sessionId, title, projectPath, model } = v.summary;
            const project = projectDisplayName(projectPath, store.prefs.projectAliases);
            return {
              id: sessionId,
              label: title,
              icon: <ProjectTile path={projectPath} name={project} size={26} />,
              detail: (
                <>
                  {project} · <ProviderIcon model={model} size={12} />{" "}
                  {modelLabel(store.models, model)}
                </>
              ),
              hint: sessionId === currentId ? "Current" : undefined,
              end: <SessionState view={v} current={sessionId === currentId} />,
              run: () => store.select(sessionId),
            };
          }),
        },
        {
          label: "Past conversations",
          rows: [
            {
              id: "search-history",
              label: q
                ? `Search saved transcripts for “${query.trim()}”`
                : "Search saved transcripts…",
              icon: (
                <span className="palette-glyph">
                  <HistoryIcon size={15} />
                </span>
              ),
              detail: "Includes closed sessions and older messages",
              keepOpen: true,
              run: () => setHistorySearch(true),
            },
          ],
        },
      ].filter((g) => g.rows.length > 0);
    }
    return commands
      .map((g) => ({
        label: g.label,
        rows: g.rows.filter(
          (r) => !q || `${r.label}\n${r.keywords ?? ""}`.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.rows.length > 0);
  }, [mode, q, query, commands, store, searchHits, currentId]);

  const rows = groups.flatMap((g) => g.rows);

  useEffect(() => setSel(undefined), [q, mode]);
  // Until something is typed, Return goes to another session, not to this one.
  const start = q ? 0 : rows.findIndex((r) => r.id !== currentId);
  // Sessions come and go under an open palette.
  const at = Math.max(0, Math.min(sel ?? start, rows.length - 1));

  /** Moves the highlight and keeps it on screen, heading included for the first row. */
  const move = (to: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, to));
    setSel(next);
    if (next === 0) listRef.current?.scrollTo({ top: 0 });
    else document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
  };

  const runRow = (i: number) => {
    const row = rows[i];
    if (!row) return;
    // Unmounting hands focus back to where it was. That has to be over before
    // the command runs, or it would take focus from the dialog this opens.
    if (!row.keepOpen) flushSync(close);
    row.run();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows belong to the input method while it is composing.
    if (composing(e)) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(at + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(at - 1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      runRow(at);
    } else if (e.key === "Backspace" && !query && mode === "history") {
      e.preventDefault();
      setHistorySearch(false);
    }
  };

  const label =
    mode === "history"
      ? "Search all saved transcripts"
      : mode === "sessions"
        ? "Switch session"
        : "Run command";
  const previous = store.paletteMode === "sessions" ? "sessions" : "commands";

  let index = -1;
  return (
    <Modal label={label} className="palette" onClose={close}>
      <div className="palette-field">
        {mode === "history" ? (
          <button
            type="button"
            className="icon-btn palette-back"
            title={`Back to ${previous}`}
            onClick={() => {
              setHistorySearch(false);
              setQuery("");
            }}
          >
            <ChevronLeftIcon size={18} />
          </button>
        ) : (
          <SearchIcon size={18} />
        )}
        <input
          ref={inputRef}
          role="combobox"
          aria-label={label}
          aria-expanded="true"
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={rows.length > 0 ? optionId(at) : undefined}
          maxLength={mode === "history" ? 1000 : undefined}
          placeholder={
            mode === "history"
              ? "Search all saved transcripts"
              : mode === "sessions"
                ? "Switch to a session"
                : "Run a command"
          }
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {searching && <OrbitMark size={18} spinning />}
      </div>

      {searchError && (
        <div className="banner palette-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">
            The search did not finish.
            <p>{searchError}</p>
          </div>
          <div className="banner-actions">
            <button
              type="button"
              className="btn small"
              onClick={() => {
                setRetry((value) => value + 1);
                inputRef.current?.focus();
              }}
            >
              Retry search
            </button>
          </div>
        </div>
      )}

      <div
        ref={listRef}
        id={LIST_ID}
        className={`palette-list${mode === "history" ? " history" : ""}`}
        role="listbox"
        aria-label={label}
        aria-busy={searching}
        // Chromium makes a scroll area a Tab stop; the arrows scroll this one.
        tabIndex={-1}
        onMouseDown={keepFocus}
      >
        {mode === "sessions" && q && rows.length === 1 && (
          <p className="palette-none">No open session matches “{query.trim()}”.</p>
        )}
        {truncated && rows.length > 0 && (
          <p className="palette-none">
            Results are incomplete. Refine your search; some transcripts may be unreadable.
          </p>
        )}
        {groups.map((g) => (
          // biome-ignore lint/a11y/useSemanticElements: a listbox groups its options with role="group"; a fieldset would read as a form
          <div key={g.label} className="palette-group" role="group" aria-label={g.label}>
            <div className="palette-heading" aria-hidden="true">
              {g.label}
            </div>
            {g.rows.map((r) => {
              index += 1;
              const i = index;
              return (
                <button
                  key={r.id}
                  id={optionId(i)}
                  type="button"
                  className={`palette-item${r.detail ? " tall" : ""}${i === at ? " selected" : ""}`}
                  role="option"
                  aria-selected={i === at}
                  tabIndex={-1}
                  // Move, not enter: rows scrolling under a resting pointer
                  // must not steal the highlight from the keyboard.
                  onPointerMove={() => i !== at && setSel(i)}
                  onClick={() => runRow(i)}
                >
                  <span className="palette-icon">{r.icon}</span>
                  <span className="palette-text">
                    <span className="palette-label">{r.body ?? r.label}</span>
                    {r.detail && <span className="palette-detail">{r.detail}</span>}
                  </span>
                  {r.hint && <span className="palette-hint">{r.hint}</span>}
                  {r.end && <span className="palette-hint">{r.end}</span>}
                  {r.keys && <kbd className="kbd">{r.keys}</kbd>}
                </button>
              );
            })}
          </div>
        ))}
        {rows.length === 0 && !searchError && (
          <div className="empty">
            {mode !== "history"
              ? "No matching commands."
              : searching
                ? "Searching saved transcripts…"
                : q
                  ? "No matching messages. Try different words."
                  : "Find a conversation by what was said in it, in any project. Closed sessions are included."}
            {truncated && (
              <p>
                The search was cut short, so there may be more. Some transcripts may be unreadable.
              </p>
            )}
          </div>
        )}
      </div>
      {mode === "history" && (
        <span className="visually-hidden" role="status">
          {searching
            ? "Searching saved transcripts…"
            : !q
              ? "Search message content across all projects."
              : `${searchHits.length} matching messages`}
        </span>
      )}

      <footer className="palette-foot" onMouseDown={keepFocus}>
        <span className="palette-tip">
          <kbd className="kbd">
            <ArrowUpIcon size={11} strokeWidth={2.2} />
          </kbd>
          <kbd className="kbd">
            <ArrowDownIcon size={11} strokeWidth={2.2} />
          </kbd>
          Move
        </span>
        <span className="palette-tip">
          <kbd className="kbd">
            <EnterIcon size={11} strokeWidth={2.2} />
          </kbd>
          {mode === "commands" ? "Run" : "Open"}
        </span>
        <span className="palette-tip">
          <kbd className="kbd">esc</kbd>
          Close
        </span>
        <span className="spacer" />
        {mode !== "sessions" && (
          <button type="button" className="palette-switch" onClick={() => switchTo("sessions")}>
            Sessions <kbd className="kbd">⌘K</kbd>
          </button>
        )}
        {mode !== "commands" && (
          <button type="button" className="palette-switch" onClick={() => switchTo("commands")}>
            Commands <kbd className="kbd">⌘⇧P</kbd>
          </button>
        )}
      </footer>
    </Modal>
  );
}

/** What a session wants or does, else its age. On screen already, its age is no news. */
function SessionState({
  view,
  current,
}: {
  view: SessionView;
  current: boolean;
}): JSX.Element | null {
  const status = sessionStatus(view);
  if (status)
    return (
      <span className={`row-status ${status.tone}`}>
        {status.icon}
        {status.label}
      </span>
    );
  if (current) return null;
  return (
    <span className="row-time">
      {view.summary.runState === "hibernated" && <MoonIcon size={12} />}
      <RelativeTime iso={view.summary.lastActivityAt} />
    </span>
  );
}

/** Text with every occurrence of the search marked. */
function Marked({ text, match }: { text: string; match: string }): JSX.Element {
  // A match written with odd spacing was found in text that has none.
  const needle = match.replace(/\s+/g, " ");
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (let i = lower.indexOf(needle); i !== -1; i = lower.indexOf(needle, from)) {
    parts.push(text.slice(from, i), <mark key={i}>{text.slice(i, i + needle.length)}</mark>);
    from = i + needle.length;
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}
