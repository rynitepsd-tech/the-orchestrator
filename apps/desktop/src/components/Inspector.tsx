/**
 * Right-hand inspector: Changes, Files, History, Usage, and the file preview.
 *
 * The Usage tab is the product's answer to "which models are consuming my
 * usage". It never invents a number: absent cost or quota is stated plainly
 * rather than shown as zero. The Changes tab shows the WHOLE working tree —
 * labelled as such, because concurrent sessions share it.
 */

import {
  type GitChanges,
  type GitDiff,
  isActiveRunState,
  type ProviderQuota,
  type TokenCounts,
} from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { JSX, KeyboardEvent, ReactNode } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { engine } from "../engine-client";
import { modelLabel } from "../lib/models";
import { basename, projectDisplayName } from "../lib/prefs";
import {
  type FilePreview,
  fmtCost,
  fmtCount,
  fmtTokens,
  type InspectorTab,
  providerLabel,
  type SessionView,
  useStore,
} from "../store";
import {
  AlertIcon,
  BranchIcon,
  ChartIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  DiffIcon,
  ExternalIcon,
  EyeIcon,
  FileIcon,
  FolderIcon,
  HistoryIcon,
  type IconComponent,
  PanelRightIcon,
  RefreshIcon,
  TerminalIcon,
} from "./icons";
import { Markdown } from "./Markdown";
import { centerInPanel, Highlight, PanelSearch, ProjectHistory } from "./ProjectHistory";
import { ResizeHandle } from "./ResizeHandle";
import { Diff, DiffStat } from "./ToolCard";
import { CopyButton } from "./ui/CopyButton";
import { Menu, MenuItem } from "./ui/Menu";
import { ProviderIcon } from "./ui/marks";

const message = (e: unknown): string => String((e as { message?: string })?.message ?? e);

/** The folder part of a relative path. */
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Too long, a path loses its start: its last folders are the ones that identify it. */
function PathTail({ children }: { children: ReactNode }): JSX.Element {
  return (
    <span className="insp-path">
      <bdi>{children}</bdi>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function sumT(t: TokenCounts): number {
  return t.inputTokens + t.outputTokens + t.cacheReadTokens + t.cacheWriteTokens;
}

/** Same thresholds as the context gauge and the sidebar's limits. */
function level(fraction: number): string {
  return fraction >= 0.9 ? " critical" : fraction >= 0.75 ? " high" : "";
}

/** "200k", not "200.0k": next to a percentage, the decimal says nothing. */
const roundTokens = (n: number): string => fmtTokens(n).replace(/\.0(?=\D)/, "");

type Actor = "primary" | "advisor" | "subagent";

function UsageRow({
  actor,
  icon,
  label,
  detail,
  tokens,
  cost,
  showCost,
}: {
  /** Draws the key for the share bar above the table. */
  actor?: Actor;
  icon?: ReactNode;
  label: string;
  detail?: string;
  tokens: number;
  cost?: number;
  showCost?: boolean;
}): JSX.Element {
  return (
    <tr>
      <th scope="row">
        <span className="insp-usage-name">
          {actor && <span className={`insp-usage-key ${actor}`} />}
          {icon}
          <span className="truncate" title={detail ? `${label}, ${detail}` : label}>
            {label}
            {detail && <span className="insp-usage-detail"> {detail}</span>}
          </span>
        </span>
      </th>
      <td>{fmtTokens(tokens)}</td>
      {showCost && <td>{fmtCost(cost) ?? ""}</td>}
    </tr>
  );
}

function UsageTab({ view }: { view: SessionView }): JSX.Element {
  const u = view.usage;
  const ctx = view.context;
  const sessionId = view.summary.sessionId;
  const models = useStore((s) => s.models);

  // Live events populate this during a turn; on resume/relaunch the panel
  // would otherwise sit empty until the next turn — pull the persisted
  // breakdown from the engine's usage index instead.
  useEffect(() => {
    if (u) return;
    void engine
      .request("usage.session", { sessionId })
      .then((res) => {
        if (res.breakdown) useStore.getState().setSessionUsage(sessionId, res.breakdown);
      })
      .catch(() => {});
  }, [u, sessionId]);

  const total = u ? sumT(u.total) : 0;
  const hasCost = typeof u?.total.cost === "number";
  const actors = u
    ? [
        {
          key: "primary",
          actor: "primary" as Actor,
          label: "Primary",
          detail: view.summary.model ? modelLabel(models, view.summary.model) : undefined,
          tokens: sumT(u.primary),
          cost: u.primary.cost,
        },
        ...u.advisors.map((a) => ({
          key: a.actorId,
          actor: "advisor" as Actor,
          label: a.actorName ?? a.actorId,
          detail: undefined,
          tokens: sumT(a.tokens),
          cost: a.cost,
        })),
        ...(u.subagents.runs > 0
          ? [
              {
                key: "subagents",
                actor: "subagent" as Actor,
                label: "Subagents",
                detail: `${fmtCount(u.subagents.runs)} run${u.subagents.runs === 1 ? "" : "s"}`,
                tokens: sumT(u.subagents.tokens),
                cost: u.subagents.cost,
              },
            ]
          : []),
      ]
    : [];

  return (
    <div className="insp-scroll insp-usage">
      {ctx && (
        <section>
          <h3 className="insp-heading">Context window</h3>
          <div className="insp-usage-hero">
            <strong>{Math.round(ctx.fraction * 100)}%</strong>
            <span>
              {roundTokens(ctx.usedTokens)} of {roundTokens(ctx.maxTokens)}
            </span>
          </div>
          <div className={`insp-meter${level(ctx.fraction)}`}>
            <span style={{ width: `${Math.min(100, ctx.fraction * 100)}%` }} />
          </div>
          <p className="hint">
            What fits in the window right now, not the total tokens you were billed for.
          </p>
        </section>
      )}

      <section>
        <h3 className="insp-heading">This session</h3>
        {!u ? (
          <p className="hint">No usage recorded yet.</p>
        ) : (
          <>
            {total > 0 && (
              <div className="insp-usage-share" aria-hidden="true">
                {actors
                  .filter((a) => a.tokens > 0)
                  .map((a) => (
                    <span
                      key={a.key}
                      className={a.actor}
                      style={{ flexGrow: a.tokens }}
                      title={`${a.label}: ${fmtTokens(a.tokens)} tokens, ${Math.round((a.tokens / total) * 100)}%`}
                    />
                  ))}
              </div>
            )}
            <table className="insp-usage-table">
              <thead>
                <tr>
                  <th scope="col">
                    <span className="visually-hidden">Who</span>
                  </th>
                  <th scope="col">Tokens</th>
                  {hasCost && <th scope="col">Cost</th>}
                </tr>
              </thead>
              <tbody>
                {actors.map(({ key, ...row }) => (
                  <UsageRow key={key} {...row} showCost={hasCost} />
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td>{fmtTokens(total)}</td>
                  {hasCost && <td>{fmtCost(u.total.cost)}</td>}
                </tr>
              </tfoot>
            </table>
            {!hasCost ? (
              <p className="hint">These models did not report a cost.</p>
            ) : (
              u.costPartial && (
                <p className="hint">Cost is partial: some models did not report it.</p>
              )
            )}
          </>
        )}
      </section>

      {u && u.byModel.length > 0 && (
        <section>
          <h3 className="insp-heading">By model</h3>
          <table className="insp-usage-table">
            <tbody>
              {u.byModel.map((m) => (
                <UsageRow
                  key={`${m.provider}/${m.model}`}
                  icon={<ProviderIcon model={m.model} provider={m.provider} size={13} />}
                  label={modelLabel(models, `${m.provider}/${m.model}`)}
                  tokens={sumT(m.tokens)}
                  cost={m.cost}
                  showCost={hasCost}
                />
              ))}
            </tbody>
          </table>
        </section>
      )}

      {u && (
        <section>
          <h3 className="insp-heading">Tokens by type</h3>
          <table className="insp-usage-table">
            <tbody>
              <UsageRow label="Input" tokens={u.total.inputTokens} />
              <UsageRow label="Output" tokens={u.total.outputTokens} />
              {u.total.cacheReadTokens > 0 && (
                <UsageRow label="Cache read" tokens={u.total.cacheReadTokens} />
              )}
              {u.total.cacheWriteTokens > 0 && (
                <UsageRow label="Cache write" tokens={u.total.cacheWriteTokens} />
              )}
            </tbody>
          </table>
        </section>
      )}

      <QuotaSection />
    </div>
  );
}

/** "16:40" today, "Thu 14:00" after that. */
function resetTime(iso?: string): string | undefined {
  if (!iso) return undefined;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return undefined;
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(
    undefined,
    today
      ? { hour: "numeric", minute: "2-digit" }
      : { weekday: "short", hour: "numeric", minute: "2-digit" },
  );
}

/** Also shown on the Usage page, so it sizes to whatever it is put in. */
export function QuotaSection(): JSX.Element {
  const quotas = useStore((s) => s.quotas);

  return (
    <section className="quota-section">
      <h3 className="quota-heading">Provider limits</h3>
      {quotas.length === 0 ? (
        // Rendering nothing here read as "no limits", which is a claim we
        // cannot make: a provider with no usage endpoint and a fetch that
        // failed look identical from here.
        <p className="hint">No provider reported a usage limit.</p>
      ) : (
        <div className="quota-providers">
          {quotas.map((q: ProviderQuota) => (
            <div key={`${q.provider}-${q.accountLabel ?? ""}`} className="quota-provider">
              <div className="quota-provider-head">
                <ProviderIcon provider={q.provider} size={14} />
                <span className="truncate" title={providerLabel(q.provider)}>
                  {providerLabel(q.provider)}
                </span>
                {q.accountLabel && (
                  <span className="quota-account truncate" title={q.accountLabel}>
                    {q.accountLabel}
                  </span>
                )}
              </div>
              {q.unavailableReason ? (
                <p className="hint">{q.unavailableReason}</p>
              ) : (
                q.windows.map((w) => {
                  const reset = resetTime(w.resetsAt);
                  return (
                    <div key={w.id} className="quota-window">
                      <div className="quota-window-head">
                        <span className="truncate" title={w.label}>
                          {w.label}
                        </span>
                        {reset && !w.limited && <span className="quota-reset">resets {reset}</span>}
                        <span className={`quota-value${w.limited ? " reached" : ""}`}>
                          {w.limited
                            ? `Limit reached${reset ? `, until ${reset}` : ""}`
                            : w.fraction !== undefined
                              ? `${Math.round(w.fraction * 100)}% used`
                              : "Not reported"}
                        </span>
                      </div>
                      {w.fraction !== undefined && (
                        <div className={`insp-meter${level(w.fraction)}`}>
                          <span style={{ width: `${Math.min(100, w.fraction * 100)}%` }} />
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ))}
        </div>
      )}
      <p className="hint">
        Reported by the provider through OMP. Never estimated from token volume.
      </p>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Changes
// ---------------------------------------------------------------------------

type ChangedFile = GitChanges["files"][number];

/** Porcelain letters as words. Modified is the usual case, so its row stays quiet. */
const STATUS: Record<string, { label: string; title: string; tone?: string }> = {
  M: { label: "Modified", title: "Modified" },
  A: { label: "New", title: "New file, added to git", tone: " ok" },
  "?": { label: "New", title: "New file, not tracked by git yet", tone: " ok" },
  D: { label: "Deleted", title: "Deleted", tone: " danger" },
  R: { label: "Renamed", title: "Renamed", tone: "" },
  C: { label: "Copied", title: "Copied", tone: "" },
  U: { label: "Conflict", title: "Has merge conflicts to resolve", tone: " warn" },
};

/** Both sides of a rename have to be committed together. */
const pathsOf = (f: ChangedFile): string[] => (f.renamedFrom ? [f.path, f.renamedFrom] : [f.path]);

type DiffState =
  | { file: string; state: "loading" }
  | { file: string; state: "failed"; error: string }
  | { file: string; state: "ready"; diff: GitDiff };

function ChangeDiff({ shown, onRetry }: { shown: DiffState; onRetry: () => void }): JSX.Element {
  if (shown.state === "loading") return <p className="insp-loading">Loading diff…</p>;
  if (shown.state === "failed") {
    return (
      <div className="banner" role="alert">
        <AlertIcon size={15} />
        <div className="banner-body">Could not load this diff. {shown.error}</div>
        <div className="banner-actions">
          <button type="button" className="btn small" onClick={onRetry}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  const { diff } = shown;
  if (diff.binary) return <p className="hint">Binary file, so there is no text diff.</p>;
  if (!diff.diff) {
    return (
      <p className="hint">
        {diff.truncated ? "This file is too large to show here." : "No textual changes."}
      </p>
    );
  }
  return (
    <>
      {diff.untracked ? (
        // An untracked file comes back as its plain text, not as a diff. Drawn
        // as a diff, its own "- list items" would read as deleted lines.
        <div className="code-surface">
          <CopyButton text={diff.diff} label="Copy file" />
          <CodeLines text={diff.diff} name={shown.file} />
        </div>
      ) : (
        <Diff diff={diff.diff} />
      )}
      {diff.untracked && (
        <p className="hint">Not tracked by git yet, so the whole file is shown.</p>
      )}
      {diff.truncated && <p className="hint">Cut short: the rest is too large to show here.</p>}
    </>
  );
}

function ChangesTab({ view }: { view: SessionView }): JSX.Element {
  const workspacePath = view.summary.workspacePath ?? view.summary.projectPath;
  const changes = useStore((s) => s.changes[workspacePath]);
  const setChanges = useStore((s) => s.setChanges);
  const sessions = useStore((s) => s.sessions);
  const aliases = useStore((s) => s.prefs.projectAliases);
  const [shown, setShown] = useState<DiffState | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [shipping, setShipping] = useState(false);
  const [shipped, setShipped] = useState<{ prUrl?: string; branch: string; note?: string } | null>(
    null,
  );
  const [shipError, setShipError] = useState<string | null>(null);
  const [shipPaths, setShipPaths] = useState<string[]>([]);
  const [integration, setIntegration] = useState<{ ok: boolean; text: string } | null>(null);
  // The file whose diff was asked for last: a slow answer for an earlier one
  // must not land under it.
  const wanted = useRef<string | null>(null);

  const loadDiff = useCallback(
    async (file: string) => {
      try {
        const diff = await engine.request("project.diff", { path: workspacePath, file });
        if (wanted.current === file) setShown({ file, state: "ready", diff });
      } catch (e) {
        if (wanted.current === file) setShown({ file, state: "failed", error: message(e) });
      }
    },
    [workspacePath],
  );

  const refresh = useCallback(async () => {
    try {
      const c = await engine.request("project.changes", { path: workspacePath });
      setChanges(workspacePath, c);
      setFailed(false);
      setShipPaths((paths) =>
        paths.filter((path) =>
          c.files.some((file) => file.path === path || file.renamedFrom === path),
        ),
      );
      // An open diff goes stale with the list around it.
      const open = wanted.current;
      if (open && c.files.some((file) => file.path === open)) void loadDiff(open);
    } catch {
      setFailed(true);
    }
  }, [workspacePath, setChanges, loadDiff]);

  // Refresh when the panel opens and again whenever this project's sessions
  // settle (a finished turn usually means files changed).
  const projectRunStates = Object.values(sessions)
    .filter((v) => (v.summary.workspacePath ?? v.summary.projectPath) === workspacePath)
    .map((v) => `${v.summary.runState}:${v.summary.taskPhase ?? ""}`)
    .join(",");
  useEffect(() => {
    void refresh();
  }, [projectRunStates, refresh]);

  const toggleDiff = (file: string) => {
    if (shown?.file === file) {
      wanted.current = null;
      setShown(null);
      return;
    }
    wanted.current = file;
    setShown({ file, state: "loading" });
    void loadDiff(file);
  };

  const busyAt = (path: string) =>
    Object.values(sessions).some(
      (session) =>
        (session.summary.workspacePath ?? session.summary.projectPath) === path &&
        (isActiveRunState(session.summary.runState) ||
          ["working", "reviewing", "revising", "finalizing"].includes(
            session.summary.taskPhase ?? "",
          )),
    );
  const activeHere = busyAt(workspacePath);
  const isolated = view.summary.workspaceMode === "isolated";
  const projectBusy = isolated && busyAt(view.summary.projectPath);
  const project = projectDisplayName(view.summary.projectPath, aliases);
  const files = changes?.files ?? [];
  const selectedFiles = files.filter((file) => shipPaths.includes(file.path));

  const integrate = async () => {
    if (shipping || activeHere || busyAt(view.summary.projectPath)) return;
    const yes = await ask(
      `Merge this worktree's commits into ${view.summary.projectPath}? Both folders must be clean and all work stopped. Conflicts are reported without resetting either folder.`,
      { title: `Merge into ${project}`, kind: "info" },
    );
    if (!yes) return;
    setShipping(true);
    setShipError(null);
    setIntegration(null);
    try {
      const result = await engine.request("project.integrate", { path: workspacePath }, 180_000);
      setIntegration({
        ok: result.integrated,
        text: result.integrated
          ? `This worktree's commits are now in ${project}.`
          : [
              result.note ?? "There are merge conflicts. Both folders are kept as they were.",
              ...result.conflicts,
            ].join("\n"),
      });
      await refresh();
    } catch (error) {
      setShipError(message(error));
    } finally {
      setShipping(false);
    }
  };

  // Selection includes entire paths, never claims same-file hunk attribution.
  const ship = async () => {
    if (!changes || shipping || activeHere || !selectedFiles.length) return;
    const onDefault = changes.branch === "main" || changes.branch === "master";
    const yes = await ask(
      `Commit ${fmtCount(selectedFiles.length)} selected file${selectedFiles.length === 1 ? "" : "s"}${
        onDefault
          ? `, on a new branch (you're on ${changes.branch})`
          : ` on ${changes.branch ?? "the current branch"}`
      }, push, and open a pull request? All working-copy edits in these files are included; unrelated staged paths are excluded.`,
      { title: "Commit, push and open a pull request", kind: "info" },
    );
    if (!yes) return;
    setShipping(true);
    setShipError(null);
    setShipped(null);
    try {
      const res = await engine.request(
        "project.ship",
        { path: workspacePath, title: view.summary.title, files: shipPaths },
        180_000,
      );
      setShipped({ prUrl: res.prUrl, branch: res.branch, note: res.note });
      await refresh();
    } catch (e) {
      setShipError(message(e));
    } finally {
      setShipping(false);
    }
  };

  const allPaths = files.flatMap(pathsOf);
  const allSelected = files.length > 0 && selectedFiles.length === files.length;
  const locked = shipping || activeHere;
  // gitChanges answers with an empty list for a folder git does not manage.
  const noGit = changes && !changes.branch && !changes.detached && files.length === 0;

  // With nothing ticked the button is off, so the line above it says what to do.
  const tick = selectedFiles.length > 0 ? "" : "Tick the files to commit. ";
  const footHint = activeHere
    ? "An agent is still working here or being reviewed. Commit once it has finished."
    : files.length > 0
      ? isolated
        ? `${tick}Commit everything here before merging it into ${project}.`
        : `${tick}Each file goes in whole, including edits other sessions made to it.`
      : projectBusy
        ? `Work is still running in ${project}. Merge once it has stopped.`
        : `Merging brings this worktree's commits into ${project}.`;

  return (
    <div className="insp-panel">
      <div className="insp-bar">
        <div className="insp-bar-text">
          <div className="insp-bar-title">
            {changes?.branch ? (
              <>
                <BranchIcon size={14} />
                <span className="truncate" title={changes.branch}>
                  {changes.branch}
                </span>
                {changes.detached && <span className="chip">Detached</span>}
              </>
            ) : (
              <span className="truncate">{basename(workspacePath)}</span>
            )}
          </div>
          <div className="insp-bar-sub" title={workspacePath}>
            {isolated ? "Isolated worktree" : "Shared folder"} ·{" "}
            <PathTail>{workspacePath}</PathTail>
          </div>
        </div>
        <button
          type="button"
          className={`icon-btn small${refreshing ? " insp-spin" : ""}`}
          title="Refresh changes"
          disabled={refreshing}
          onClick={() => {
            setRefreshing(true);
            void refresh().finally(() => setRefreshing(false));
          }}
        >
          <RefreshIcon size={14} />
        </button>
      </div>

      <div className="insp-scroll chg">
        {files.length > 0 ? (
          <>
            <label className="chg-all">
              <input
                type="checkbox"
                checked={allSelected}
                ref={(el) => {
                  if (el) el.indeterminate = selectedFiles.length > 0 && !allSelected;
                }}
                disabled={locked}
                onChange={() => setShipPaths(allSelected ? [] : allPaths)}
              />
              <span>
                {fmtCount(files.length)} changed file{files.length === 1 ? "" : "s"}
              </span>
            </label>
            <ul className="chg-list">
              {files.map((f) => {
                const status = STATUS[f.status] ?? { label: f.status, title: f.status, tone: "" };
                const open = shown?.file === f.path;
                return (
                  <li key={f.path} className={open ? "open" : undefined}>
                    <div className="chg-row">
                      <input
                        type="checkbox"
                        aria-label={`Include ${f.path} in commit`}
                        checked={shipPaths.includes(f.path)}
                        disabled={locked}
                        onChange={(event) => {
                          const paths = pathsOf(f);
                          setShipPaths((current) =>
                            event.target.checked
                              ? [...new Set([...current, ...paths])]
                              : current.filter((path) => !paths.includes(path)),
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="chg-open"
                        aria-expanded={open}
                        title={
                          f.renamedFrom
                            ? `${f.path}\nRenamed from ${f.renamedFrom}`
                            : `${f.path}\n${status.title}`
                        }
                        onClick={() => toggleDiff(f.path)}
                      >
                        <span className="insp-file">
                          <span className="insp-file-name">{basename(f.path)}</span>
                          <PathTail>{parentOf(f.path)}</PathTail>
                        </span>
                        {status.tone === undefined ? (
                          <span className="visually-hidden">{status.label}</span>
                        ) : (
                          <span className={`chip${status.tone}`}>{status.label}</span>
                        )}
                        {open &&
                          shown.state === "ready" &&
                          !shown.diff.binary &&
                          // Both are zero for a change of mode, or a file too large to count.
                          shown.diff.additions + shown.diff.deletions > 0 && (
                            <DiffStat
                              additions={shown.diff.additions}
                              deletions={shown.diff.deletions}
                            />
                          )}
                        <span className="disclosure">
                          <ChevronRightIcon size={13} />
                        </span>
                      </button>
                    </div>
                    {open && (
                      <div className="chg-diff">
                        <ChangeDiff
                          shown={shown}
                          onRetry={() => {
                            setShown({ file: f.path, state: "loading" });
                            void loadDiff(f.path);
                          }}
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        ) : !changes && !failed ? (
          <p className="insp-loading">Checking for changes…</p>
        ) : !changes || noGit ? (
          <div className="empty insp-empty">
            <BranchIcon size={20} />
            <strong>No changes to show</strong>
            This folder is not a git repository, or git is unavailable.
          </div>
        ) : (
          <div className="empty insp-empty">
            <CheckCircleIcon size={20} />
            <strong>No uncommitted changes</strong>
            Edits made in this folder will be listed here.
          </div>
        )}
      </div>

      {(files.length > 0 || isolated || shipped || integration || shipError) && (
        <footer className="chg-foot">
          {shipError && (
            <div className="banner" role="alert">
              <AlertIcon size={15} />
              <div className="banner-body selectable">{shipError}</div>
              <button
                type="button"
                className="icon-btn small"
                title="Dismiss"
                onClick={() => setShipError(null)}
              >
                <CloseIcon size={13} />
              </button>
            </div>
          )}
          {integration &&
            (integration.ok ? (
              <div className="chg-result" role="status">
                <CheckCircleIcon size={15} />
                <div className="chg-result-body">{integration.text}</div>
              </div>
            ) : (
              <div className="banner warn" role="status">
                <AlertIcon size={15} />
                <div className="banner-body chg-conflicts selectable">{integration.text}</div>
              </div>
            ))}
          {shipped && (
            <div className="chg-result" role="status">
              <CheckCircleIcon size={15} />
              <div className="chg-result-body">
                {shipped.prUrl ? "Pull request ready" : "Pushed"}
                <div className="hint mono truncate selectable" title={shipped.branch}>
                  {shipped.branch}
                </div>
                {shipped.note && <div className="hint selectable">{shipped.note}</div>}
              </div>
              {shipped.prUrl && (
                <button
                  type="button"
                  className="btn small"
                  title={shipped.prUrl}
                  onClick={() => void openUrl(shipped.prUrl!)}
                >
                  Open
                  <ExternalIcon size={12} />
                </button>
              )}
            </div>
          )}
          {(files.length > 0 || isolated) && (
            <p className="chg-hint">
              {(activeHere || (projectBusy && !files.length)) && <ClockIcon size={14} />}
              <span>{footHint}</span>
            </p>
          )}
          {(files.length > 0 || isolated) && (
            <div className="chg-actions">
              {files.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={locked || selectedFiles.length === 0}
                  onClick={() => void ship()}
                  title="Commits the selected files, pushes the branch and opens a pull request. Other staged files are left out."
                >
                  {shipping
                    ? "Working…"
                    : selectedFiles.length > 0
                      ? `Commit ${fmtCount(selectedFiles.length)} file${selectedFiles.length === 1 ? "" : "s"} and open PR`
                      : "Commit and open PR"}
                </button>
              )}
              {isolated && (
                <button
                  type="button"
                  className={`btn${files.length === 0 ? " btn-primary" : ""}`}
                  disabled={locked || projectBusy || files.length > 0}
                  onClick={() => void integrate()}
                  title={`Merges this worktree's commits into ${view.summary.projectPath}. Nothing is reset or stashed.`}
                >
                  <span className="truncate">
                    {shipping && files.length === 0 ? "Working…" : `Merge into ${project}`}
                  </span>
                </button>
              )}
            </div>
          )}
        </footer>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** Unfiltered, the list is a tree, so it can afford to be long. */
const TREE_LIMIT = 2_000;
const MATCH_LIMIT = 500;
/** Small projects start unfolded; big ones start with the top level only. */
const OPEN_ALL_MAX = 40;

interface Dir {
  path: string;
  dirs: Map<string, Dir>;
  files: string[];
}

type TreeRow =
  | { kind: "dir"; path: string; label: string; depth: number; open: boolean }
  | { kind: "file"; path: string; depth: number };

function buildTree(files: string[]): Dir {
  const root: Dir = { path: "", dirs: new Map(), files: [] };
  for (const file of files) {
    let at = root;
    const parts = file.split("/");
    for (const part of parts.slice(0, -1)) {
      let next = at.dirs.get(part);
      if (!next) {
        next = { path: at.path ? `${at.path}/${part}` : part, dirs: new Map(), files: [] };
        at.dirs.set(part, next);
      }
      at = next;
    }
    at.files.push(file);
  }
  return root;
}

function treeRows(dir: Dir, isOpen: (path: string) => boolean, depth = 0): TreeRow[] {
  const rows: TreeRow[] = [];
  for (const [name, child] of dir.dirs) {
    let label = name;
    let at = child;
    // A folder holding only one folder is a step nobody needs to click through.
    while (at.files.length === 0 && at.dirs.size === 1) {
      const [[only, next]] = at.dirs;
      label += `/${only}`;
      at = next;
    }
    const open = isOpen(at.path);
    rows.push({ kind: "dir", path: at.path, label, depth, open });
    if (open) rows.push(...treeRows(at, isOpen, depth + 1));
  }
  for (const path of dir.files) rows.push({ kind: "file", path, depth });
  return rows;
}

/** Up and down walk from the filter through the rows, as in a palette; left and right fold a folder. */
function moveThroughRows(e: KeyboardEvent<HTMLDivElement>): void {
  const folder = (e.target as HTMLElement).closest<HTMLElement>(".ftree-row.dir");
  if (folder && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
    e.preventDefault();
    if (folder.getAttribute("aria-expanded") !== String(e.key === "ArrowRight")) folder.click();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const stops = [...e.currentTarget.querySelectorAll<HTMLElement>("input, .ftree-row")];
  const next =
    stops[stops.indexOf(document.activeElement as HTMLElement) + (e.key === "ArrowDown" ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

function FilesTab({ view }: { view: SessionView }): JSX.Element {
  const workspacePath = view.summary.workspacePath ?? view.summary.projectPath;
  const openFilePreview = useStore((s) => s.openFilePreview);
  const previewPath = useStore((s) => s.filePreview?.path);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ files: string[]; truncated: boolean; query: string }>();
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  /** Folders flipped from however they started. */
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let cancelled = false;
    const wanted = query.trim();
    const t = setTimeout(
      () => {
        void engine
          .request("project.files", {
            path: workspacePath,
            query: wanted || undefined,
            limit: wanted ? MATCH_LIMIT : TREE_LIMIT,
          })
          .then((r) => {
            if (cancelled) return;
            setResult({ ...r, query: wanted });
            setError(undefined);
          })
          .catch((e) => {
            if (!cancelled) setError(message(e));
          });
      },
      wanted ? 150 : 0,
    );
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [workspacePath, query, retry]);

  const rows = useMemo<TreeRow[]>(() => {
    if (!result) return [];
    if (result.query) return result.files.map((path) => ({ kind: "file", path, depth: 0 }));
    const startOpen = result.files.length <= OPEN_ALL_MAX;
    return treeRows(buildTree(result.files), (path) => flipped.has(path) !== startOpen);
  }, [result, flipped]);

  const toggleDir = (path: string) =>
    setFlipped((current) => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <div className="insp-panel" onKeyDown={moveThroughRows}>
      <div className="insp-bar insp-bar-search">
        <PanelSearch label="Filter files" value={query} onChange={setQuery} />
      </div>
      <div className="insp-scroll">
        {error && (
          <div className="banner" role="alert">
            <AlertIcon size={15} />
            <div className="banner-body">Could not list the files. {error}</div>
            <div className="banner-actions">
              <button type="button" className="btn small" onClick={() => setRetry((n) => n + 1)}>
                Retry
              </button>
            </div>
          </div>
        )}
        {!result && !error && <p className="insp-loading">Listing files…</p>}
        {rows.map((row) =>
          row.kind === "dir" ? (
            <button
              key={`${row.path}/`}
              type="button"
              className="ftree-row dir"
              style={{ paddingLeft: 9 + row.depth * 15 }}
              aria-expanded={row.open}
              onClick={() => toggleDir(row.path)}
            >
              <span className="disclosure">
                <ChevronRightIcon size={13} />
              </span>
              <span className="truncate">{row.label}</span>
            </button>
          ) : (
            <button
              key={row.path}
              type="button"
              className={`ftree-row${previewPath === `${workspacePath}/${row.path}` ? " on" : ""}`}
              style={{ paddingLeft: 9 + row.depth * 15 }}
              title={result?.query ? row.path : undefined}
              onClick={() =>
                openFilePreview({
                  path: `${workspacePath}/${row.path}`,
                  projectPath: workspacePath,
                })
              }
            >
              <FileIcon size={13} />
              {result?.query ? (
                <span className="insp-file">
                  <span className="insp-file-name">
                    <Highlight text={basename(row.path)} query={result.query} />
                  </span>
                  <PathTail>
                    <Highlight text={parentOf(row.path)} query={result.query} />
                  </PathTail>
                </span>
              ) : (
                <span className="truncate">{basename(row.path)}</span>
              )}
            </button>
          ),
        )}
        {result?.truncated && (
          <p className="hint insp-note">
            Only the first {fmtCount(result.files.length)} are listed.{" "}
            {result.query ? "Narrow the filter to see the rest." : "Filter to find the others."}
          </p>
        )}
        {result?.files.length === 0 && (
          <div className="empty insp-empty">
            <FileIcon size={20} />
            <strong>{result.query ? "No files match" : "No files here"}</strong>
            {result.query
              ? `Nothing in this folder has “${result.query}” in its path.`
              : "Files added to this folder will be listed here."}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// File preview
// ---------------------------------------------------------------------------

/** Beyond this, line-numbered rendering gets sluggish — fall back to plain text. */
const NUMBERED_LINES_MAX = 4000;

const MARKDOWN_EXT_RX = /\.(md|markdown|mdx)$/i;

/** Extensions hljs does not know by that name. */
const LANGUAGE: Record<string, string> = {
  mts: "ts",
  cts: "ts",
  vue: "xml",
  svelte: "xml",
  plist: "xml",
  jsonc: "json",
  makefile: "makefile",
};

/**
 * Highlighted markup, one string per line. hljs spans can cross lines (block
 * comments, template strings), so each line closes what is open and the next
 * reopens it.
 */
function highlightLines(text: string, name: string): string[] | null {
  const h = (globalThis as { hljs?: any }).hljs;
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const language = LANGUAGE[ext] ?? ext;
  if (!h?.getLanguage?.(language)) return null;
  try {
    const html = h.highlight(text, { language, ignoreIllegals: true }).value as string;
    const open: string[] = [];
    return html.split("\n").map((line) => {
      const before = open.join("");
      for (const tag of line.match(/<span[^>]*>|<\/span>/g) ?? []) {
        if (tag === "</span>") open.pop();
        else open.push(tag);
      }
      return before + line + "</span>".repeat(open.length);
    });
  } catch {
    return null;
  }
}

/** A file's text with line numbers and syntax colours. */
const CodeLines = memo(function CodeLines({
  text,
  name,
  line,
}: {
  text: string;
  name: string;
  /** 1-based line to mark and bring into view. */
  line?: number;
}): JSX.Element {
  const lineRef = useRef<HTMLDivElement>(null);
  // A closing newline ends the last line; it does not start another one.
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n"), [text]);
  const numbered = lines.length <= NUMBERED_LINES_MAX;
  const html = useMemo(
    () => (numbered ? highlightLines(text, basename(name)) : null),
    [text, name, numbered],
  );

  // Jump to the cited line once content is in.
  useEffect(() => {
    centerInPanel(lineRef.current);
  }, [text, line]);

  // "md-code" lends the transcript's syntax colours.
  if (!numbered) return <pre className="md-code code-lines plain">{text}</pre>;
  return (
    <pre className="md-code code-lines">
      <div
        className="code-lines-inner"
        style={{ "--digits": `${String(lines.length).length}ch` } as React.CSSProperties}
      >
        {lines.map((l, i) => {
          const marked = i + 1 === line;
          return (
            <div
              key={i}
              ref={marked ? lineRef : undefined}
              className={`code-line${marked ? " marked" : ""}`}
            >
              <span className="code-line-no">{i + 1}</span>
              {html ? (
                // biome-ignore lint/security/noDangerouslySetInnerHtml: hljs-escaped output only
                <span dangerouslySetInnerHTML={{ __html: html[i] || " " }} />
              ) : (
                <span>{l || " "}</span>
              )}
            </div>
          );
        })}
      </div>
    </pre>
  );
});

interface FileReadResult {
  kind: "text" | "image" | "pdf" | "binary" | "missing" | "directory" | "denied";
  content?: string;
  base64?: string;
  mime?: string;
  truncated?: boolean;
}

function FilePreviewTab({
  preview,
  onClose,
}: {
  preview: FilePreview;
  onClose: () => void;
}): JSX.Element {
  const [data, setData] = useState<FileReadResult | null>(null);
  const [failed, setFailed] = useState(false);
  // Markdown renders as a preview first, Codex-style; the toggle shows source.
  const [viewSource, setViewSource] = useState(false);
  const [openMenu, setOpenMenu] = useState(false);
  // PDFs render through a blob URL (the CSP allows object/frame blob: only).
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [openError, setOpenError] = useState("");
  const openRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (data?.kind !== "pdf" || !data.base64) {
      setPdfUrl(null);
      return;
    }
    const bytes = Uint8Array.from(atob(data.base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    setPdfUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [data]);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setFailed(false);
    setViewSource(false);
    setOpenMenu(false);
    setOpenError("");

    // Agents often cite a file by bare name (`SESSION_LOG.md`) even when it
    // lives in a subfolder. If the literal path is missing, locate the file
    // by basename inside the project and reopen at the real path.
    const locateByName = async (): Promise<boolean> => {
      const pp = preview.projectPath;
      if (!pp || !preview.path.startsWith(`${pp}/`)) return false;
      const base = preview.path.split("/").pop();
      if (!base) return false;
      try {
        const res = await engine.request("project.files", { path: pp, query: base, limit: 200 });
        const matches = res.files.filter((f) => f === base || f.endsWith(`/${base}`));
        // Shortest path first: prefer docs/README.md over deep vendored copies.
        matches.sort((a, b) => a.length - b.length);
        const found = matches[0];
        if (!found || `${pp}/${found}` === preview.path) return false;
        if (!cancelled) {
          useStore.getState().openFilePreview({
            path: `${pp}/${found}`,
            projectPath: pp,
            line: preview.line,
          });
        }
        return true;
      } catch {
        return false;
      }
    };

    void engine
      .request("file.read", { path: preview.path })
      .then(async (r) => {
        if (cancelled) return;
        if (r.kind === "missing" && (await locateByName())) return;
        if (!cancelled) setData(r);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [preview]);

  const name = basename(preview.path);
  const dir = preview.path.slice(0, preview.path.lastIndexOf("/")) || "/";
  const isMarkdown = MARKDOWN_EXT_RX.test(name);
  const project = preview.projectPath;

  // Where it lives: from the project's name down when inside the project, else the path.
  const where =
    project && preview.path.startsWith(`${project}/`)
      ? `${basename(project)}${dir.slice(project.length)}`
      : dir;

  const openWith = (opts?: { app?: string; reveal?: boolean; path?: string }) => {
    setOpenMenu(false);
    setOpenError("");
    void engine
      .request("path.open", {
        path: opts?.path ?? preview.path,
        app: opts?.app,
        reveal: opts?.reveal,
      })
      .catch((e) => setOpenError(message(e)));
  };

  const note = (icon: ReactNode, title: string, text?: string, action?: ReactNode) => (
    <div className="empty insp-empty">
      {icon}
      <strong>{title}</strong>
      {text}
      {action}
    </div>
  );

  const body = () => {
    if (failed) return note(<AlertIcon size={20} />, "Could not read this file");
    if (!data) return <p className="insp-loading">Loading…</p>;
    switch (data.kind) {
      case "missing":
        return note(<FileIcon size={20} />, "File not found", "It may have been moved or deleted.");
      case "denied":
        return note(
          <FileIcon size={20} />,
          "Outside your open projects",
          "Previews stay inside project folders. Use Open to view it in another app.",
        );
      case "directory":
        return note(
          <FolderIcon size={20} />,
          "This is a folder",
          undefined,
          <button type="button" className="btn small" onClick={() => openWith({ reveal: true })}>
            Open in Finder
          </button>,
        );
      case "binary":
        return note(
          <FileIcon size={20} />,
          "No preview for this file",
          "Use Open to view it in another app.",
        );
      case "image":
        return (
          <div className="fview-image">
            <img src={`data:${data.mime};base64,${data.base64}`} alt={name} />
          </div>
        );
      case "pdf":
        return pdfUrl ? (
          <embed className="fview-pdf" src={pdfUrl} type="application/pdf" title={name} />
        ) : (
          <p className="insp-loading">Loading…</p>
        );
      default: {
        if (!data.content) return note(<FileIcon size={20} />, "This file is empty");
        return (
          <>
            {isMarkdown && !viewSource ? (
              <div className="fview-markdown">
                <Markdown text={data.content} projectPath={preview.projectPath} />
              </div>
            ) : (
              <CodeLines text={data.content} name={name} line={preview.line} />
            )}
            {data.truncated && (
              <p className="hint insp-note">Cut short: open the file to see the rest.</p>
            )}
          </>
        );
      }
    }
  };

  return (
    <div className="insp-panel">
      <div className="insp-bar">
        <div className="insp-bar-text" title={preview.path}>
          <div className="insp-bar-title">
            <span className="truncate">{name}</span>
            {preview.line && <span className="fview-line">line {fmtCount(preview.line)}</span>}
          </div>
          <div className="insp-bar-sub">
            <PathTail>{where}</PathTail>
          </div>
        </div>
        {isMarkdown && data?.kind === "text" && (
          <button
            type="button"
            className="btn small btn-ghost"
            onClick={() => setViewSource((v) => !v)}
            title={viewSource ? "Show the rendered Markdown" : "Show the raw source"}
          >
            {viewSource ? "Preview" : "Source"}
          </button>
        )}
        <div className="fview-open" ref={openRef}>
          <button
            type="button"
            className="btn small"
            title="Open in VS Code"
            onClick={() => openWith({ app: "Visual Studio Code" })}
          >
            Open
          </button>
          <button
            type="button"
            className="btn small"
            title="Open in another app"
            aria-haspopup="menu"
            aria-expanded={openMenu}
            onClick={() => setOpenMenu((v) => !v)}
          >
            <ChevronDownIcon size={13} />
          </button>
        </div>
        {openMenu && (
          <Menu anchor={openRef} align="end" label="Open in" onClose={() => setOpenMenu(false)}>
            <MenuItem
              icon={<FileIcon size={15} />}
              onSelect={() => openWith({ app: "Visual Studio Code" })}
            >
              VS Code
            </MenuItem>
            <MenuItem icon={<ExternalIcon size={15} />} onSelect={() => openWith()}>
              Default app
            </MenuItem>
            <MenuItem
              icon={<TerminalIcon size={15} />}
              onSelect={() => openWith({ app: "Terminal", path: dir })}
            >
              Terminal, in its folder
            </MenuItem>
            <MenuItem icon={<FolderIcon size={15} />} onSelect={() => openWith({ reveal: true })}>
              Show in Finder
            </MenuItem>
          </Menu>
        )}
        <button type="button" className="icon-btn small" title="Close preview" onClick={onClose}>
          <CloseIcon size={14} />
        </button>
      </div>
      {openError && (
        <div className="banner insp-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">Could not open it. {openError}</div>
        </div>
      )}
      <div className={`insp-scroll fview-body${data?.kind === "pdf" ? " fill" : ""}`}>{body()}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const TABS: { id: InspectorTab; label: string; icon: IconComponent }[] = [
  { id: "changes", label: "Changes", icon: DiffIcon },
  { id: "files", label: "Files", icon: FolderIcon },
  { id: "history", label: "History", icon: HistoryIcon },
  { id: "usage", label: "Usage", icon: ChartIcon },
];
const PREVIEW_TAB = { id: "preview" as const, label: "Preview", icon: EyeIcon };

export function Inspector({ view }: { view?: SessionView }): JSX.Element {
  const inspectorTab = useStore((s) => s.inspectorTab);
  const setInspectorTab = useStore((s) => s.setInspectorTab);
  const toggleInspector = useStore((s) => s.toggleInspector);
  const inspectorWidth = useStore((s) => s.prefs.inspectorWidth);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const filePreview = useStore((s) => s.filePreview);
  const closeFilePreview = useStore((s) => s.closeFilePreview);

  // The preview tab only exists while a clicked file is open.
  const tabs = filePreview ? [...TABS, PREVIEW_TAB] : TABS;
  const previewing = inspectorTab === "preview" && Boolean(filePreview);

  // The tab a preview was opened over. It stays mounted underneath, so closing
  // the file returns to the same filter, scroll position and commit selection.
  const [under, setUnder] = useState<InspectorTab>();
  if (inspectorTab !== "preview" && under !== inspectorTab) setUnder(inspectorTab);
  const panel =
    inspectorTab === "preview" ? (under ?? (filePreview ? undefined : "files")) : inspectorTab;

  // What had the focus when the file was opened: usually its row in Files.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (previewing) opener.current = document.activeElement;
  }, [previewing]);

  const closePreview = () => {
    closeFilePreview();
    if (under) setInspectorTab(under);
    // A frame later, because the tab underneath is still hidden now.
    requestAnimationFrame(() => {
      const el = opener.current;
      if (el instanceof HTMLElement && el.isConnected) el.focus({ preventScroll: true });
    });
  };

  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const at = tabs.findIndex((t) => t.id === inspectorTab);
    const next = (at + step + tabs.length) % tabs.length;
    setInspectorTab(tabs[next].id);
    e.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[next]?.focus();
  };

  const workspace = view?.summary.workspacePath ?? view?.summary.projectPath;

  return (
    <aside className="inspector" aria-label="Inspector">
      <ResizeHandle
        side="left"
        width={inspectorWidth}
        min={280}
        max={700}
        onResize={(w) => updatePrefs({ inspectorWidth: w })}
      />
      <header className="inspector-header" data-tauri-drag-region>
        <div className="insp-tabs" role="tablist" aria-label="Inspector" onKeyDown={onTabKey}>
          {tabs.map((t) => {
            const on = inspectorTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                className="insp-tab"
                role="tab"
                aria-selected={on}
                aria-label={t.label}
                tabIndex={on ? 0 : -1}
                title={on ? undefined : t.label}
                onClick={() => setInspectorTab(t.id)}
              >
                <t.icon size={15} />
                <span className="insp-tab-label">{t.label}</span>
              </button>
            );
          })}
        </div>
        <span className="spacer" data-tauri-drag-region />
        <button
          type="button"
          className="icon-btn"
          title="Hide inspector (⌘2)"
          onClick={toggleInspector}
        >
          <PanelRightIcon size={16} />
        </button>
      </header>

      {previewing && filePreview && (
        <div className="insp-body" role="tabpanel" aria-label="Preview">
          <FilePreviewTab preview={filePreview} onClose={closePreview} />
        </div>
      )}
      <div
        className="insp-body"
        role="tabpanel"
        aria-label={TABS.find((t) => t.id === panel)?.label}
        hidden={previewing}
      >
        {!view ? (
          <div className="empty">No session selected.</div>
        ) : panel === "usage" ? (
          <UsageTab view={view} />
        ) : panel === "changes" ? (
          <ChangesTab key={workspace} view={view} />
        ) : panel === "history" ? (
          <ProjectHistory
            key={view.summary.projectPath}
            projectPath={view.summary.projectPath}
            onOpenHit={(hit) =>
              window.dispatchEvent(new CustomEvent("orchestrator:open-history", { detail: hit }))
            }
          />
        ) : panel === "files" ? (
          <FilesTab key={workspace} view={view} />
        ) : null}
      </div>
    </aside>
  );
}
