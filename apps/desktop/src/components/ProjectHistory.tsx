/**
 * Search over past conversations, and the decisions a user saved from them.
 * Both belong to the project, not to the session on screen.
 */

import type { ProjectDecision, SessionSearchHit } from "@orchestrator/protocol";
import type { JSX, KeyboardEvent } from "react";
import { useEffect, useId, useRef, useState } from "react";
import { engine } from "../engine-client";
import { composing } from "../lib/keys";
import { projectDisplayName } from "../lib/prefs";
import { useStore } from "../store";
import {
  AlertIcon,
  BookmarkIcon,
  CheckIcon,
  CloseIcon,
  EyeIcon,
  PencilIcon,
  SearchIcon,
  TrashIcon,
} from "./icons";
import { RelativeTime } from "./ui/RelativeTime";

const message = (e: unknown): string => String((e as { message?: string })?.message ?? e);

/** Marks where a literal, case-insensitive search matched. */
export function Highlight({ text, query }: { text: string; query: string }): JSX.Element {
  const needle = query.trim().replace(/\s+/g, " ").toLowerCase();
  const lower = text.toLowerCase();
  // Lowercasing can change a string's length ("İ"), which would shift every mark.
  if (!needle || lower.length !== text.length) return <>{text}</>;
  const parts: (string | JSX.Element)[] = [];
  let from = 0;
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, from)) {
    parts.push(text.slice(from, at));
    from = at + needle.length;
    parts.push(
      <mark key={at} className="insp-mark">
        {text.slice(at, from)}
      </mark>,
    );
  }
  parts.push(text.slice(from));
  return <>{parts}</>;
}

/**
 * Brings a row to the middle of its own panel. scrollIntoView also moves every
 * clipped ancestor, up to the window itself.
 */
export function centerInPanel(el: HTMLElement | null): void {
  const panel = el?.closest(".insp-scroll");
  if (!el || !panel) return;
  const row = el.getBoundingClientRect();
  const box = panel.getBoundingClientRect();
  panel.scrollTop += row.top - box.top - (box.height - row.height) / 2;
}

/** The search field at the top of a panel. Escape empties it before it does anything else. */
export function PanelSearch({
  label,
  value,
  onChange,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  maxLength?: number;
}): JSX.Element {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div className="search">
      <SearchIcon size={14} />
      <input
        ref={ref}
        className="input"
        type="search"
        placeholder={label}
        aria-label={label}
        maxLength={maxLength}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Escape" || !value || composing(e)) return;
          e.preventDefault();
          e.stopPropagation();
          onChange("");
        }}
      />
      {value && (
        <button
          type="button"
          className="icon-btn small insp-clear"
          title="Clear search"
          onClick={() => {
            onChange("");
            ref.current?.focus();
          }}
        >
          <CloseIcon size={13} />
        </button>
      )}
    </div>
  );
}

/** Stable, so as a ref it runs once, when the element appears. */
const focusOnMount = (el: HTMLElement | null): void => el?.focus({ preventScroll: true });

type Draft = {
  id?: string;
  projectPath: string;
  title: string;
  text: string;
  source: ProjectDecision["source"];
  /** Title of the conversation the source is in, when it was picked from the results. */
  from?: string;
};

const sourceOf = (hit: SessionSearchHit): Pick<Draft, "source" | "from"> => ({
  source: { sessionPath: hit.sessionPath, entryId: hit.entryId },
  from: hit.title || "Untitled session",
});

const isSource = (draft: Draft, hit: SessionSearchHit): boolean =>
  draft.source.sessionPath === hit.sessionPath && draft.source.entryId === hit.entryId;

export function ProjectHistory({
  projectPath,
  onOpenHit,
}: {
  projectPath: string;
  onOpenHit: (hit: SessionSearchHit) => void;
}): JSX.Element {
  const id = useId();
  const aliases = useStore((s) => s.prefs.projectAliases);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"project" | "all">(projectPath ? "project" : "all");
  /** The last answer. It stays up, dimmed, while the next one is on its way. */
  const [result, setResult] = useState<{ hits: SessionSearchHit[]; truncated: boolean }>();
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [retry, setRetry] = useState(0);
  const [decisionProject, setDecisionProject] = useState(projectPath);
  const [decisions, setDecisions] = useState<ProjectDecision[]>([]);
  const [loadingDecisions, setLoadingDecisions] = useState(false);
  const [decisionError, setDecisionError] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const titleRef = useRef<HTMLInputElement>(null);
  /** The decision whose deletion was just called off: focus goes back to its button. */
  const keptId = useRef<string>(undefined);
  const draftOpen = draft !== null;

  useEffect(() => {
    if (!draftOpen) return;
    centerInPanel(titleRef.current);
    titleRef.current?.focus({ preventScroll: true });
  }, [draftOpen]);

  useEffect(() => {
    setDecisionProject(projectPath);
    setScope(projectPath ? "project" : "all");
    setDraft(null);
    setDeleteId(null);
    setActionError("");
    setNotice("");
  }, [projectPath]);

  useEffect(() => {
    let cancelled = false;
    setSearchError("");
    if (!query.trim()) {
      setResult(undefined);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = setTimeout(() => {
      void engine
        .request("sessions.search", {
          query: query.trim(),
          projectPath: scope === "project" && projectPath ? projectPath : undefined,
          limit: 50,
        })
        .then((answer) => {
          if (!cancelled) setResult(answer);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setResult(undefined);
          setSearchError(message(error));
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, scope, projectPath, retry]);

  useEffect(() => {
    let cancelled = false;
    setDecisions([]);
    setDecisionError("");
    if (!decisionProject) {
      setLoadingDecisions(false);
      return;
    }
    setLoadingDecisions(true);
    void engine
      .request("project.decisions.list", { path: decisionProject })
      .then((result) => {
        if (!cancelled) setDecisions(result.decisions);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDecisionError(message(error));
      })
      .finally(() => {
        if (!cancelled) setLoadingDecisions(false);
      });
    return () => {
      cancelled = true;
    };
  }, [decisionProject, revision]);

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      await engine.request("project.decisions.save", {
        path: draft.projectPath,
        decision: { id: draft.id, title: draft.title, text: draft.text, source: draft.source },
      });
      setDecisionProject(draft.projectPath);
      setDraft(null);
      setRevision((value) => value + 1);
      setNotice("Saved. It will not be added to a model's context on its own.");
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (decision: ProjectDecision) => {
    setBusy(true);
    setActionError("");
    setNotice("");
    try {
      await engine.request("project.decisions.delete", {
        path: decision.projectPath,
        id: decision.id,
      });
      setDeleteId(null);
      if (draft?.id === decision.id) setDraft(null);
      setRevision((value) => value + 1);
      setNotice("Deleted. The conversation it came from is unchanged.");
    } catch (error) {
      setActionError(message(error));
    } finally {
      setBusy(false);
    }
  };

  const openSource = async (decision: ProjectDecision) => {
    setActionError("");
    try {
      const result = await engine.request("sessions.source", decision.source);
      await onOpenHit(result.hit);
    } catch (error) {
      setActionError(message(error));
    }
  };

  const nameOf = (path: string) => projectDisplayName(path, aliases);
  const elsewhere = decisionProject !== projectPath;
  const searched = query.trim();
  const hits = searched && result ? result.hits : [];

  const keep = (id: string) => {
    keptId.current = id;
    setDeleteId(null);
  };

  return (
    <div className="insp-panel">
      <div className="insp-bar insp-bar-search hist-bar">
        <PanelSearch
          // Messages, not titles: the sidebar already searches those.
          label="Search past messages"
          maxLength={1000}
          value={query}
          onChange={setQuery}
        />
        <div className="hist-scope">
          {projectPath && (
            // biome-ignore lint/a11y/useSemanticElements: a fieldset cannot lay out as an inline control
            <div className="segmented" role="group" aria-label="Where to search">
              {(["project", "all"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`seg${scope === value ? " on" : ""}`}
                  aria-pressed={scope === value}
                  title={value === "project" ? nameOf(projectPath) : undefined}
                  onClick={() => setScope(value)}
                >
                  {value === "project" ? "This project" : "All projects"}
                </button>
              ))}
            </div>
          )}
          <span role="status" aria-live="polite" className="hint">
            {searching
              ? "Searching…"
              : searched && result
                ? `${hits.length}${result.truncated ? "+" : ""} found`
                : ""}
          </span>
        </div>
      </div>

      {actionError && (
        <div className="banner insp-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">{actionError}</div>
          <button
            type="button"
            className="icon-btn small"
            title="Dismiss"
            onClick={() => setActionError("")}
          >
            <CloseIcon size={13} />
          </button>
        </div>
      )}

      <div className="insp-scroll hist">
        {searched && (
          <section
            aria-label="Search results"
            aria-busy={searching}
            className={searching ? "hist-stale" : undefined}
          >
            {searchError && (
              <div className="banner" role="alert">
                <AlertIcon size={15} />
                <div className="banner-body">Search did not finish. {searchError}</div>
                <div className="banner-actions">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => setRetry((value) => value + 1)}
                  >
                    Retry
                  </button>
                </div>
              </div>
            )}
            {result && !hits.length && (
              <div className="empty">
                No messages match. Try different words
                {scope === "project" ? " or search all projects." : "."}
              </div>
            )}
            {hits.map((hit) => (
              <article key={`${hit.sessionPath}:${hit.entryId}`} className="hist-hit">
                <button
                  type="button"
                  className="hist-hit-open"
                  title="Open this message"
                  onClick={() => {
                    setActionError("");
                    void Promise.resolve()
                      .then(() => onOpenHit(hit))
                      .catch((error: unknown) => setActionError(message(error)));
                  }}
                >
                  <span className="hist-hit-head">
                    <span className="truncate">{hit.title || "Untitled session"}</span>
                    <RelativeTime iso={hit.at} />
                  </span>
                  <span className="hist-hit-text">
                    <Highlight text={hit.snippet} query={searched} />
                  </span>
                </button>
                <div className="hist-hit-foot">
                  <span className="truncate" title={hit.projectPath}>
                    {hit.role === "user" ? "You" : "Assistant"}
                    {(scope === "all" || hit.projectPath !== projectPath) &&
                      ` in ${nameOf(hit.projectPath)}`}
                  </span>
                  {draft && draft.projectPath === hit.projectPath ? (
                    isSource(draft, hit) ? (
                      <span className="hist-sourced">
                        <CheckIcon size={13} />
                        Source of this decision
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn small btn-ghost"
                        disabled={busy}
                        onClick={() => setDraft({ ...draft, ...sourceOf(hit) })}
                      >
                        Use as source
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      className="btn small btn-ghost"
                      disabled={busy || Boolean(draft)}
                      title="Write down what was decided here, linked to this message"
                      onClick={() => {
                        setDecisionProject(hit.projectPath);
                        setActionError("");
                        setNotice("");
                        setDraft({
                          projectPath: hit.projectPath,
                          title: "",
                          text: "",
                          ...sourceOf(hit),
                        });
                      }}
                    >
                      <BookmarkIcon size={13} />
                      Save a decision
                    </button>
                  )}
                </div>
              </article>
            ))}
            {result?.truncated && (
              <p className="hint insp-note">
                Not every match is listed: there are more, or a saved conversation could not be read
                in full. Narrow your search.
              </p>
            )}
          </section>
        )}

        <section aria-labelledby={`${id}-decisions`}>
          <div className="hist-heading">
            <h3 id={`${id}-decisions`} className="insp-heading">
              Decisions{elsewhere && decisionProject ? ` in ${nameOf(decisionProject)}` : ""}
            </h3>
            {projectPath && elsewhere && (
              <button
                type="button"
                className="btn small btn-ghost"
                disabled={busy || Boolean(draft)}
                onClick={() => setDecisionProject(projectPath)}
              >
                Back to {nameOf(projectPath)}
              </button>
            )}
          </div>
          <p className="hint hist-intro">
            Notes you save from a message. They are never added to a model's context on their own.
          </p>
          {notice && (
            <p role="status" className="hist-notice">
              <CheckIcon size={14} />
              {notice}
            </p>
          )}
          {draft && (
            <form
              className="hist-draft"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <label className="field">
                <span>{draft.id ? "Edit decision" : "New decision"}</span>
                <input
                  ref={titleRef}
                  className="input"
                  aria-label="Title"
                  placeholder="What was decided"
                  required
                  maxLength={160}
                  value={draft.title}
                  disabled={busy}
                  onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                />
              </label>
              <textarea
                className="input"
                aria-label="Decision and rationale"
                placeholder="The decision, and why"
                required
                maxLength={16000}
                rows={5}
                value={draft.text}
                disabled={busy}
                onChange={(event) => setDraft({ ...draft, text: event.target.value })}
              />
              <p className="hint">
                Linked to{" "}
                <span title={`Entry ${draft.source.entryId}`}>
                  {draft.from ? `a message in “${draft.from}”` : "the message it came from"}
                </span>
                . To link another, search above and choose “Use as source”.
              </p>
              <div className="hist-draft-actions">
                <button
                  className="btn small"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setDraft(null);
                    setActionError("");
                  }}
                >
                  Cancel
                </button>
                <button
                  className="btn btn-primary small"
                  type="submit"
                  disabled={busy || !draft.title.trim() || !draft.text.trim()}
                >
                  {busy ? "Saving…" : "Save decision"}
                </button>
              </div>
            </form>
          )}
          {loadingDecisions && (
            <p role="status" className="insp-loading">
              Loading decisions…
            </p>
          )}
          {decisionError && (
            <div className="banner" role="alert">
              <AlertIcon size={15} />
              <div className="banner-body">Could not load the decisions. {decisionError}</div>
              <div className="banner-actions">
                <button
                  type="button"
                  className="btn small"
                  onClick={() => setRevision((value) => value + 1)}
                >
                  Retry
                </button>
              </div>
            </div>
          )}
          {!loadingDecisions && !decisionError && !decisions.length && !draft && (
            <div className="empty insp-empty">
              <BookmarkIcon size={20} />
              <strong>No saved decisions</strong>
              {decisionProject
                ? "Search above, then choose Save a decision on the message it came from."
                : "Search all projects, then save one from the message it came from."}
            </div>
          )}
          {decisions.map((decision) => (
            <article key={decision.id} className="hist-decision">
              <h4>{decision.title}</h4>
              <p className="selectable">{decision.text}</p>
              {deleteId === decision.id ? (
                <div
                  className="hist-confirm"
                  onKeyDown={(e: KeyboardEvent) => {
                    if (e.key !== "Escape" || busy) return;
                    e.stopPropagation();
                    keep(decision.id);
                  }}
                >
                  <div>
                    Delete this decision?
                    <div className="hint">The conversation it came from stays.</div>
                  </div>
                  <button
                    ref={focusOnMount}
                    type="button"
                    className="btn small"
                    disabled={busy}
                    onClick={() => keep(decision.id)}
                  >
                    Keep
                  </button>
                  <button
                    type="button"
                    className="btn small btn-danger"
                    disabled={busy}
                    onClick={() => void remove(decision)}
                  >
                    {busy ? "Deleting…" : "Delete"}
                  </button>
                </div>
              ) : (
                <div className="hist-decision-foot">
                  <span>
                    Saved <RelativeTime iso={decision.updatedAt} suffix />
                  </span>
                  <button
                    type="button"
                    className="icon-btn small"
                    title="Open the source message"
                    onClick={() => void openSource(decision)}
                  >
                    <EyeIcon size={14} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn small"
                    title="Edit decision"
                    disabled={busy || Boolean(draft)}
                    onClick={() => {
                      setDraft({ ...decision });
                      setActionError("");
                      setNotice("");
                    }}
                  >
                    <PencilIcon size={14} />
                  </button>
                  <button
                    ref={(el) => {
                      if (!el || keptId.current !== decision.id) return;
                      keptId.current = undefined;
                      focusOnMount(el);
                    }}
                    type="button"
                    className="icon-btn small"
                    title="Delete decision"
                    disabled={busy}
                    onClick={() => setDeleteId(decision.id)}
                  >
                    <TrashIcon size={14} />
                  </button>
                </div>
              )}
            </article>
          ))}
        </section>
      </div>
    </div>
  );
}
