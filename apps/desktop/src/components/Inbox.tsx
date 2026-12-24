/**
 * Inbox: everything across sessions that wants the user, most urgent first.
 *
 * Requests are answered here, in place. What failed or stopped comes next, then
 * answers nobody has read yet. Live work needs nothing, so it goes last.
 */

import type { TaskSnapshot } from "@orchestrator/protocol";
import { isActiveRunState } from "@orchestrator/protocol";
import type { JSX, ReactNode } from "react";
import { Fragment, useEffect, useRef, useState } from "react";
import { engine, errorMessage } from "../engine-client";
import { composing } from "../lib/keys";
import { projectDisplayName } from "../lib/prefs";
import { answerInteraction } from "../lib/respond";
import { type InboxTier, inboxTier } from "../lib/sessionStatus";
import { wake } from "../lib/sessions";
import type { SessionView, TranscriptItem } from "../store";
import {
  activeTask,
  advisorsReviewing,
  fmtCount,
  publishedAnswer,
  runStateLabel,
  taskPhaseLabel,
  useStore,
} from "../store";
import {
  AlertIcon,
  CheckIcon,
  FailIcon,
  HistoryIcon,
  ReviewedIcon,
  ShieldAskIcon,
  StoppedIcon,
} from "./icons";
import { OrbitMark, ProjectTile } from "./ui/marks";
import { RelativeTime } from "./ui/RelativeTime";

type PendingItem = Extract<TranscriptItem, { kind: "approval" | "interaction" }>;
type ActionState = { busy?: string; error?: string };

const SECTIONS: ReadonlyArray<{ tier: InboxTier; label: string }> = [
  { tier: "waiting", label: "Waiting for you" },
  { tier: "stopped", label: "Needs a look" },
  { tier: "finished", label: "Ready to read" },
  { tier: "working", label: "Still working" },
];

interface InboxProps {
  onResume: (view: SessionView) => Promise<void>;
  onRestore: () => Promise<void>;
  restoring: boolean;
  restoreCount: number;
}

/** Where a session stands, in the sidebar's words and colours. */
function stateOf(view: SessionView): { tone: string; label: string; icon: JSX.Element } {
  const task = activeTask(view);
  const state = view.summary.runState;
  if (view.interrupted || state === "interrupted" || task?.phase === "interrupted")
    return { tone: "failed", label: "Interrupted", icon: <StoppedIcon size={14} /> };
  if (state === "error" || task?.phase === "error")
    return { tone: "failed", label: "Failed", icon: <FailIcon size={14} /> };
  const incomplete = task?.reviewStatus === "incomplete";
  if (task?.phase === "blocked")
    return {
      tone: "attention",
      label: incomplete ? "Blocked, review incomplete" : "Blocked",
      icon: <AlertIcon size={14} />,
    };
  if (task?.phase === "complete" && incomplete)
    return { tone: "attention", label: "Review incomplete", icon: <AlertIcon size={14} /> };
  const reviewing = advisorsReviewing(view);
  return {
    tone: reviewing ? "advisor" : "working",
    label:
      // A session can be busy again after its task completed.
      task && task.phase !== "complete"
        ? taskPhaseLabel(task.phase)
        : reviewing
          ? "Advisors reviewing"
          : (view.summary.activity ?? runStateLabel(state)),
    icon: <OrbitMark size={14} spinning />,
  };
}

function snippet(text: string, limit = 220): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}

/** An answer's opening words without its Markdown: code, tables and headings do not preview. */
function plainText(markdown: string): string {
  const text = markdown
    .replace(/```[\s\S]*?(```|$)/g, " ")
    .replace(/^\s*(\||#{1,6}\s).*$/gm, " ")
    .replace(/^\s*([-*+>]|\d+[.)])\s+/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|~~|`/g, "");
  return text.trim() ? text : markdown;
}

/** What was run to back the work up, counted. Never a claim that everything passed. */
function evidenceFacts(task: TaskSnapshot): string[] {
  if (task.evidence.length === 0) return ["No recorded runs"];
  let stale = 0;
  let passed = 0;
  let failed = 0;
  let observed = 0;
  for (const evidence of task.evidence) {
    if (evidence.stale) stale++;
    else if (evidence.status === "passed") passed++;
    else if (evidence.status === "failed") failed++;
    else observed++;
  }
  const runs = (n: number) => `${fmtCount(n)} ${n === 1 ? "run" : "runs"}`;
  return [
    passed > 0 ? `${runs(passed)} passed` : undefined,
    failed > 0 ? `${runs(failed)} failed` : undefined,
    observed > 0 ? `${runs(observed)} observed, not verified` : undefined,
    stale > 0 ? `${runs(stale)} out of date, recheck needed` : undefined,
  ].filter((fact) => fact !== undefined);
}

export function Inbox({ onResume, onRestore, restoring, restoreCount }: InboxProps): JSX.Element {
  const sessions = useStore((s) => s.sessions);
  const select = useStore((s) => s.select);
  const markRead = useStore((s) => s.markRead);
  const online = useStore((s) => s.engineStage === "ready");
  const [actions, setActions] = useState<Record<string, ActionState>>({});
  const running = useRef(new Set<string>());
  const [restoreState, setRestoreState] = useState<ActionState>({});
  const restoringRef = useRef(false);
  const groups: Record<InboxTier, SessionView[]> = {
    waiting: [],
    stopped: [],
    finished: [],
    working: [],
  };
  const views = Object.values(sessions).sort((a, b) =>
    (b.summary.lastActivityAt ?? "").localeCompare(a.summary.lastActivityAt ?? ""),
  );
  for (const view of views) {
    const group = inboxTier(view);
    if (group) groups[group].push(view);
  }
  // Requests: longest wait first, as in the session's dock. After that, rows in
  // these two groups only ever join at the end. A busy session reports activity
  // every few seconds, and a card that slides away as you reach for "Allow"
  // puts another one under the pointer.
  const places = useRef<Partial<Record<InboxTier, string[]>>>({});
  groups.waiting.reverse();
  for (const group of ["waiting", "working"] as const) {
    const before = places.current[group] ?? [];
    const place = (view: SessionView) => {
      const at = before.indexOf(view.summary.sessionId);
      return at < 0 ? before.length : at;
    };
    groups[group].sort((a, b) => place(a) - place(b));
    places.current[group] = groups[group].map((view) => view.summary.sessionId);
  }

  // Answering or clearing a row removes the button that had focus. Carry on
  // from whatever took its place, so a queue can be worked through by keyboard.
  // Focus goes to the row, not to a button in it: the same Return may still be down.
  const page = useRef<HTMLDivElement>(null);
  const focused = useRef<{ element: Element; row: number }>(undefined);
  useEffect(() => {
    const last = focused.current;
    if (!last || last.element.isConnected || document.activeElement !== document.body) return;
    focused.current = undefined;
    const rows = page.current?.querySelectorAll<HTMLElement>(".inbox-item") ?? [];
    rows[Math.min(last.row, rows.length - 1)]?.focus();
  });

  const clear = groups.waiting.length + groups.stopped.length + groups.finished.length === 0;

  /** Runs one action per session at a time. Resolves to whether it went through. */
  const act = async (
    id: string,
    label: string,
    failure: string,
    operation: () => Promise<unknown>,
  ): Promise<boolean> => {
    if (running.current.has(id)) return false;
    running.current.add(id);
    setActions((previous) => ({ ...previous, [id]: { busy: label } }));
    try {
      await operation();
      setActions((previous) => ({ ...previous, [id]: {} }));
      return true;
    } catch (error) {
      setActions((previous) => ({
        ...previous,
        [id]: { error: `${failure}: ${errorMessage(error)}` },
      }));
      return false;
    } finally {
      running.current.delete(id);
    }
  };

  const restore = async () => {
    if (restoring || restoringRef.current) return;
    restoringRef.current = true;
    setRestoreState({ busy: "Restoring…" });
    try {
      await onRestore();
      setRestoreState({});
    } catch (error) {
      const message = errorMessage(error);
      // The usual failure already says what could not be restored.
      setRestoreState({
        error: message.startsWith("Could not restore") ? message : `Restore failed: ${message}`,
      });
    } finally {
      restoringRef.current = false;
    }
  };

  const restoreBusy = restoring || Boolean(restoreState.busy);

  return (
    <div className="inbox">
      <div
        ref={page}
        className="inbox-inner"
        onFocus={(e) => {
          const rows = [...e.currentTarget.querySelectorAll(".inbox-item")];
          const row = rows.findIndex((el) => el.contains(e.target));
          focused.current = row < 0 ? undefined : { element: e.target, row };
        }}
        // An answered request goes and the next one moves up. The second half
        // of a double click must not answer that one too.
        onClickCapture={(e) => {
          if (e.detail > 1) e.stopPropagation();
        }}
      >
        {clear && (
          <div className="inbox-clear">
            <span className="inbox-clear-mark">
              <CheckIcon size={20} strokeWidth={2} />
            </span>
            <h2>You're all caught up</h2>
            <p>
              {groups.working.length > 0
                ? "Nothing needs you right now. Requests and finished work will show up here."
                : "Requests, failures and finished work from every session show up here."}
            </p>
          </div>
        )}

        {SECTIONS.map(
          ({ tier: group, label }) =>
            groups[group].length > 0 && (
              <section className="inbox-section" key={group} aria-label={label}>
                <h2 className="inbox-section-head">
                  {label}
                  <span className="inbox-count">{fmtCount(groups[group].length)}</span>
                </h2>
                {groups[group].map((view) => {
                  const id = view.summary.sessionId;
                  return (
                    <InboxItem
                      key={id}
                      view={view}
                      group={group}
                      action={actions[id]}
                      onOpen={() => select(id)}
                      onMarkRead={() => markRead(id)}
                      onResume={() => act(id, "Resuming…", "Resume failed", () => onResume(view))}
                      onRetryReview={() =>
                        act(id, "Retrying review…", "Retry failed", async () => {
                          const task = activeTask(view);
                          if (!task) throw new Error("No task is available for review.");
                          if (!(await wake(id))) return;
                          const result = await engine.request("session.task.retryReview", {
                            sessionId: id,
                            requestId: task.requestId,
                          });
                          if (!result.accepted)
                            throw new Error(
                              "Review was not started. Open the session to check its current state.",
                            );
                        })
                      }
                      onRespond={(request) =>
                        act(id, "Sending answer…", "Could not send your answer", request)
                      }
                    />
                  );
                })}
              </section>
            ),
        )}

        {(restoreCount > 0 || restoreBusy) && (
          <section className="inbox-section" aria-label="Saved sessions">
            <h2 className="inbox-section-head">Saved sessions</h2>
            <article className="inbox-item" aria-label="Saved sessions" tabIndex={-1}>
              <div className="inbox-row inert">
                <span className="inbox-glyph">
                  <HistoryIcon size={16} />
                </span>
                <div className="inbox-main">
                  <div className="inbox-line">
                    <span className="inbox-title">
                      {restoreCount === 1
                        ? "1 session can be restored"
                        : `${fmtCount(restoreCount)} sessions can be restored`}
                    </span>
                  </div>
                  <p className="inbox-note">
                    They open where you left off. Their prompts are not sent again.
                  </p>
                  {restoreState.error && <InboxError>{restoreState.error}</InboxError>}
                </div>
                <div className="inbox-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={!online || restoreBusy || restoreCount === 0}
                    title="Restore saved sessions without resending their prompts"
                    onClick={() => void restore()}
                  >
                    {restoreBusy
                      ? "Restoring…"
                      : `Restore ${restoreCount === 1 ? "session" : "all"}`}
                  </button>
                </div>
              </div>
            </article>
          </section>
        )}
        {/* The section above goes once nothing is left to restore; the failure must not. */}
        {restoreState.error && restoreCount === 0 && !restoreBusy && (
          <InboxError>{restoreState.error}</InboxError>
        )}
      </div>
    </div>
  );
}

function InboxError({ children }: { children: ReactNode }): JSX.Element {
  return (
    <p className="inbox-error" role="alert">
      <AlertIcon size={14} />
      <span>{children}</span>
    </p>
  );
}

function InboxItem({
  view,
  group,
  action,
  onOpen,
  onMarkRead,
  onResume,
  onRetryReview,
  onRespond,
}: {
  view: SessionView;
  group: InboxTier;
  action?: ActionState;
  onOpen: () => void;
  onMarkRead: () => void;
  onResume: () => Promise<boolean>;
  onRetryReview: () => Promise<boolean>;
  onRespond: (request: () => Promise<unknown>) => Promise<boolean>;
}): JSX.Element {
  const task = activeTask(view);
  const online = useStore((s) => s.engineStage === "ready");
  const aliases = useStore((s) => s.prefs.projectAliases);
  const { sessionId, projectPath, runState } = view.summary;
  const project = projectDisplayName(projectPath, aliases);
  const answer = group === "finished" ? publishedAnswer(view) : undefined;
  const pending = view.transcript.filter(
    (item): item is PendingItem =>
      (item.kind === "approval" || item.kind === "interaction") && item.state === "pending",
  );
  const findings =
    task?.findings.filter(
      (finding) =>
        finding.revision === task.revision &&
        (finding.resolution === "pending" || finding.resolution === "unresolved"),
    ) ?? [];
  const interrupted =
    view.interrupted || runState === "interrupted" || task?.phase === "interrupted";
  const retryReview = task?.phase === "blocked" && task.reviewStatus === "incomplete";
  const resumeDisabled = !online || !!action?.busy || isActiveRunState(runState);
  const recoveryDisabled = resumeDisabled || !!view.interrupted || view.pendingInteractions > 0;
  const state = group === "stopped" || group === "working" ? stateOf(view) : undefined;

  // Why it is here, most specific first. The same reason often arrives twice,
  // as the session's error and as the task's review detail.
  const live = group === "finished" ? undefined : view.summary.activity;
  const reasons = [
    group === "waiting" || group === "stopped"
      ? (view.error?.message ?? view.summary.error?.message)
      : undefined,
    group === "finished" ? undefined : task?.reviewDetail,
    // A waiting session's activity only says that it waits.
    live !== state?.label && pending.length === 0 ? live : undefined,
  ].filter((text, i, all): text is string => Boolean(text) && all.indexOf(text) === i);
  const [lead, ...rest] = reasons;

  // Nothing recorded yet says nothing about work that has not finished.
  const settled = group === "finished" || group === "stopped";
  const evidence = task && (settled || task.evidence.length > 0) ? evidenceFacts(task) : [];
  const facts: Array<{ key: string; fact: ReactNode }> = [
    ...(interrupted ? ["Resuming does not resend your request"] : []),
    ...evidence,
  ].map((fact) => ({ key: fact, fact }));
  if (answer?.reviewStatus === "passed") {
    facts.unshift({
      key: "reviewed",
      fact: (
        <span className="inbox-reviewed">
          <ReviewedIcon size={13} />
          Reviewed
        </span>
      ),
    });
  }

  return (
    <article
      className={`inbox-item ${group}`}
      aria-label={view.summary.title}
      aria-busy={!!action?.busy}
      tabIndex={-1}
    >
      {/* The whole row opens the session; the title is its keyboard handle. */}
      <div className="inbox-row" onClick={onOpen}>
        <ProjectTile path={projectPath} name={project} size={28} />
        <div className="inbox-main">
          <div className="inbox-line">
            <button type="button" className="inbox-title">
              {view.summary.title}
            </button>
            <span className="inbox-meta">
              <span className="truncate" title={projectPath}>
                {project}
              </span>
              {view.summary.lastActivityAt && (
                <span className="inbox-age">
                  <RelativeTime iso={view.summary.lastActivityAt} />
                </span>
              )}
            </span>
          </div>
          {(state || lead) && (
            <p className="inbox-note clamp">
              {state && (
                <span className={`row-status ${state.tone}`}>
                  {state.icon}
                  {state.label}
                </span>
              )}
              {lead && snippet(lead)}
            </p>
          )}
          {rest.map((text) => (
            <p key={text} className="inbox-note clamp">
              {snippet(text)}
            </p>
          ))}
          {answer && <p className="inbox-note clamp">{snippet(plainText(answer.text))}</p>}
          {group !== "finished" && findings.length > 0 && (
            <p className="inbox-note clamp">
              {fmtCount(findings.length)} open review{" "}
              {findings.length === 1 ? "finding" : "findings"}. {capitalise(findings[0].severity)}:{" "}
              {snippet(plainText(findings[0].text), 160)}
            </p>
          )}
          {pending.length === 0 && group === "waiting" && (
            <p className="inbox-note">It is waiting for input. Open the session to respond.</p>
          )}
          {facts.length > 0 && (
            <p className="inbox-facts">
              {facts.map(({ key, fact }, i) => (
                <Fragment key={key}>
                  {i > 0 && " · "}
                  {fact}
                </Fragment>
              ))}
            </p>
          )}
          {action?.error && <InboxError>{action.error}</InboxError>}
        </div>
        {/* Buttons act on the session without opening it. */}
        <div className="inbox-actions" onClick={(e) => e.stopPropagation()}>
          {group === "finished" && (
            <button type="button" className="icon-btn" title="Mark as read" onClick={onMarkRead}>
              <CheckIcon size={15} />
            </button>
          )}
          {interrupted && (
            <button
              type="button"
              className="btn small"
              disabled={resumeDisabled}
              title="Restore this session without resending its prompt"
              onClick={() => void onResume()}
            >
              {action?.busy === "Resuming…" ? action.busy : "Resume"}
            </button>
          )}
          {retryReview && (
            <button
              type="button"
              className="btn small"
              disabled={recoveryDisabled}
              title={
                recoveryDisabled
                  ? "Resume interrupted sessions, finish current activity, and resolve pending input before retrying review"
                  : "Retry the incomplete review, not the original prompt"
              }
              onClick={() => void onRetryReview()}
            >
              {action?.busy === "Retrying review…" ? action.busy : "Retry review"}
            </button>
          )}
          {!interrupted && !retryReview && (
            <button
              type="button"
              className={`btn small${group === "waiting" || group === "working" ? " btn-ghost" : ""}`}
              onClick={onOpen}
            >
              {answer ? "Read answer" : "Open"}
            </button>
          )}
        </div>
      </div>
      {pending.map((item) => (
        <Request
          key={item.id}
          item={item}
          sessionId={sessionId}
          busy={!!action?.busy}
          onOpen={onOpen}
          onRespond={onRespond}
        />
      ))}
      {action?.busy && (
        <span className="visually-hidden" role="status">
          {action.busy}
        </span>
      )}
    </article>
  );
}

function capitalise(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** One pending request, answered here. Only a text to edit needs the room of its session. */
function Request({
  item,
  sessionId,
  busy,
  onOpen,
  onRespond,
}: {
  item: PendingItem;
  sessionId: string;
  busy: boolean;
  onOpen: () => void;
  onRespond: (request: () => Promise<unknown>) => Promise<boolean>;
}): JSX.Element {
  // Stays answered until the engine's event removes the request, so a second
  // click in between cannot send a second answer.
  const [answered, setAnswered] = useState(false);
  const [text, setText] = useState("");
  const disabled = busy || answered;
  const respond = async (request: () => Promise<unknown>) => {
    setAnswered(true);
    if (!(await onRespond(request))) setAnswered(false);
  };

  if (item.kind === "approval") {
    // Refusing sits apart from allowing, as in the session's own dock. Standing
    // permissions can be many and name whole folders; then they get a list.
    const standing = item.options.filter((option) => option.kind === "allow-always");
    const listed = standing.length > 1 || standing.some((option) => option.label.length > 36);
    const pick = (option: (typeof item.options)[number], className: string) => (
      <button
        key={option.id}
        type="button"
        className={className}
        disabled={disabled}
        onClick={() =>
          void respond(() =>
            engine.request("approval.respond", {
              sessionId,
              approvalId: item.approvalId,
              optionId: option.id,
            }),
          )
        }
      >
        {option.label}
      </button>
    );
    const only = (kind: "allow" | "deny", className: string) =>
      item.options
        .filter((option) => option.kind === kind)
        .map((option) => pick(option, `btn small ${className}`));
    return (
      <Ask
        title={item.summary || "Approval needed"}
        // Some requests are titled "Allow tool: name"; once is enough.
        source={item.summary?.includes(item.toolName) ? undefined : item.toolName}
        answers={
          <>
            {only("deny", "btn-danger deny")}
            {!listed && standing.map((option) => pick(option, "btn small"))}
            {only("allow", "btn-primary")}
          </>
        }
      >
        {item.detail && item.detail !== item.summary && (
          <pre className="inbox-detail selectable">{item.detail}</pre>
        )}
        {listed && (
          <div className="inbox-options">
            {standing.map((option) => pick(option, "dock-option"))}
          </div>
        )}
      </Ask>
    );
  }

  const { ui } = item;
  const source = item.extensionName !== "extension" ? item.extensionName : undefined;
  const answer = (value: unknown, cancelled = false) =>
    void respond(() => answerInteraction(sessionId, item.requestId, value, cancelled));
  const button = (label: string, onClick: () => void, primary = false) => (
    <button
      type="button"
      className={`btn small${primary ? " btn-primary" : ""}`}
      disabled={disabled}
      onClick={onClick}
    >
      {label}
    </button>
  );
  const cancel = (label: string) => button(label, () => answer(undefined, true));

  switch (ui.kind) {
    case "confirm":
      return (
        <Ask
          title={ui.title}
          source={source}
          message={ui.message}
          answers={
            <>
              {button("Cancel", () => answer(false))}
              {button("Confirm", () => answer(true), true)}
            </>
          }
        />
      );
    case "select":
      return (
        <Ask
          title={ui.title}
          source={source}
          message={ui.message}
          warn={ui.options.some((option) => option.danger)}
          answers={cancel("Dismiss")}
        >
          <div className="inbox-options">
            {ui.options.map((option) => (
              <button
                key={option.id}
                type="button"
                className={`dock-option${option.danger ? " danger" : ""}`}
                disabled={disabled}
                onClick={() => answer(option.id)}
              >
                {option.label}
                {option.description && (
                  <span className="menu-description">{option.description}</span>
                )}
              </button>
            ))}
          </div>
        </Ask>
      );
    case "input":
      return (
        <Ask
          title={ui.title}
          source={source}
          answers={
            <>
              {cancel("Cancel")}
              {button("Submit", () => answer(text), true)}
            </>
          }
        >
          <input
            className="input inbox-reply"
            type={ui.secret ? "password" : "text"}
            placeholder={ui.placeholder}
            aria-label={ui.title}
            disabled={disabled}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || composing(e)) return;
              e.preventDefault();
              answer(text);
            }}
          />
        </Ask>
      );
    case "editor":
      return (
        <Ask
          title={ui.title}
          source={source}
          answers={
            <button type="button" className="btn small btn-primary" onClick={onOpen}>
              Open to respond
            </button>
          }
        />
      );
    default:
      return (
        <Ask
          title="This extension asked for something the app cannot show"
          source={source}
          message={ui.kind === "unsupported" ? ui.description : undefined}
          warn
          answers={cancel("Dismiss")}
        />
      );
  }
}

function Ask({
  title,
  source,
  message,
  warn,
  answers,
  children,
}: {
  title: string;
  source?: string;
  message?: string;
  warn?: boolean;
  answers: ReactNode;
  children?: ReactNode;
}): JSX.Element {
  return (
    <div className="inbox-request">
      <div className="inbox-ask">
        {warn ? <AlertIcon size={15} /> : <ShieldAskIcon size={15} />}
        <span className="inbox-ask-title">{title}</span>
        {source && <span className="chip">{source}</span>}
      </div>
      {message && <p className="inbox-ask-text selectable">{message}</p>}
      {children}
      <div className="inbox-answers">{answers}</div>
    </div>
  );
}
