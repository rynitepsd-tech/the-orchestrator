/**
 * Transcript view.
 *
 * Renders the normalized event stream as native cards. Older items collapse
 * behind "Show earlier" in windows (never destroyed), streaming pins to the
 * bottom only while the user is already there, and every interactive card
 * (approvals, extension prompts) answers through the engine — no local state
 * pretends to be the runtime.
 */

import type { TaskSnapshot } from "@orchestrator/protocol";
import { isActiveRunState } from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import type { JSX } from "react";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { engine } from "../engine-client";
import { composing } from "../lib/keys";
import { basename } from "../lib/prefs";
import { onLive } from "../lib/sessions";
import type { TranscriptItem } from "../store";
import {
  fmtCount,
  fmtDuration,
  fmtTokens,
  splitAttachments,
  taskPhaseLabel,
  useStore,
} from "../store";
import { AttachmentChips } from "./AttachmentChips";
import { EvidenceList } from "./EvidenceList";
import {
  AlertIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  DiffIcon,
  FailIcon,
  InfoIcon,
  ReviewedIcon,
  SearchIcon,
  ShieldAskIcon,
  SparklesIcon,
  StoppedIcon,
  UndoIcon,
  UsersIcon,
} from "./icons";
import { Markdown } from "./Markdown";
import {
  DiffStat,
  ToolCard,
  ToolIcon,
  type ToolItem,
  toolCategory,
  toolChanges,
  toolTitle,
} from "./ToolCard";
import { CopyButton } from "./ui/CopyButton";
import { OrbitMark } from "./ui/marks";
import { RelativeTime } from "./ui/RelativeTime";

/**
 * Rewind the conversation to before a user message (OMP tree navigation).
 * The transcript's user bubbles and OMP's branchable user entries are the
 * same list in the same order; the text check catches any drift and refuses
 * rather than rewinding to the wrong place. Conversation-only — files on
 * disk stay as the agent left them.
 */
async function rewindTo(
  sessionId: string,
  items: TranscriptItem[],
  item: Extract<TranscriptItem, { kind: "user" }>,
): Promise<void> {
  const yes = await ask(
    "Rewind the conversation to before this message? The message text returns to the composer for editing. Files on disk are not changed.",
    { title: "Rewind", kind: "warning" },
  );
  if (!yes) return;
  await onLive(sessionId, async () => {
    const { points } = await engine.request("session.rewindPoints", { sessionId });
    const userItems = items.filter((i) => i.kind === "user");
    const idx = userItems.findIndex((i) => i.id === item.id);
    // The files attached to a message are lines of its text over there.
    const norm = (t: string) => splitAttachments(t).typed.trim().slice(0, 120);
    let point = idx >= 0 && idx < points.length ? points[idx] : undefined;
    if (!point || norm(point.text) !== norm(item.text)) {
      const matches = points.filter((p) => norm(p.text) === norm(item.text));
      point = matches.length === 1 ? matches[0] : undefined;
    }
    if (!point) {
      throw new Error(
        "This message could not be matched to a rewind point. Try the one before or after it.",
      );
    }
    const res = await engine.request("session.rewind", { sessionId, entryId: point.entryId });
    if (res.cancelled) return;
    const { events } = await engine.request("session.transcript", { sessionId });
    const st = useStore.getState();
    st.hydrateTranscript(sessionId, events);
    const back = splitAttachments(res.editorText ?? item.text);
    st.giveBack(sessionId, {
      text: back.typed,
      attachments: [...back.attachments, ...(res.attachments ?? [])],
    });
  });
}

const WINDOW = 300;

export function Transcript({
  items,
  sessionId,
}: {
  items: TranscriptItem[];
  sessionId: string;
}): JSX.Element {
  const projectPath = useStore(
    (s) =>
      s.sessions[sessionId]?.summary.workspacePath ?? s.sessions[sessionId]?.summary.projectPath,
  );
  const tasks = useStore((s) => s.sessions[sessionId]?.tasks);
  const jump = useStore((s) => s.transcriptJump);
  const [revealedId, setRevealedId] = useState<string>();
  const runState = useStore((s) => s.sessions[sessionId]?.summary.runState);
  // Rewind is only offered at rest — mid-run history surgery is a footgun.
  const canRewind = runState !== undefined && !isActiveRunState(runState);
  const ref = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  /**
   * Scroll anchor for unpinned readers: the first visible row and its offset
   * from the viewport top, recorded on every user scroll. WKWebView has no
   * native scroll anchoring (`overflow-anchor` is unsupported in Safari), so
   * any layout change above the viewport — the render window sliding, a
   * finished turn condensing into its "Worked for…" row — silently shifts
   * whatever the reader was looking at. The layout effect below restores the
   * anchor row to its recorded offset before paint.
   */
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const [shown, setShown] = useState(WINDOW);
  const [atBottom, setAtBottom] = useState(true);

  // Window discipline (render-phase derivation): a pinned reader rides the
  // sliding window, but for an unpinned reader the window start freezes —
  // otherwise every appended item unmounts a row ABOVE the viewport, and
  // without native anchoring the page visibly lurches on every new line.
  const prevTotal = useRef(items.length);
  if (items.length !== prevTotal.current) {
    const grew = items.length - prevTotal.current;
    prevTotal.current = items.length;
    if (grew > 0 && !pinned.current && items.length > shown) setShown(shown + grew);
  }

  let hidden = Math.max(0, items.length - shown);
  // Never slice through a task's work: its canonical result belongs to the
  // whole request, including earlier executions and review notes.
  const firstRequest = items[hidden]?.userTurnId;
  if (firstRequest) {
    const start = items.findIndex((item) => item.userTurnId === firstRequest);
    if (start >= 0) hidden = start;
  }
  const visible = useMemo(() => (hidden > 0 ? items.slice(hidden) : items), [items, hidden]);

  const active = runState !== undefined && isActiveRunState(runState);
  const nodes = useMemo(
    () => toNodes(visible, tasks ?? {}, active, items),
    [visible, tasks, active, items],
  );

  const status = useMemo(() => liveStatus(items, tasks ?? {}, active), [items, tasks, active]);

  // Depends on the render input (nodes, not items): regrouping can change
  // layout without an item append — e.g. the live segment condensing when
  // runState settles — and the scroll correction must run for those too.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (pinned.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    const a = anchor.current;
    if (!a) return;
    const row = el.querySelector<HTMLElement>(`[data-tid="${CSS.escape(a.id)}"]`);
    if (!row) return;
    // .titem is display:contents — the wrapper has no box; measure its child.
    const box = (row.firstElementChild ?? row).getBoundingClientRect();
    const delta = box.top - el.getBoundingClientRect().top - a.top;
    if (delta !== 0) el.scrollTop += delta;
  }, [nodes, status]);

  // The message box grows, a strip opens: what was the end has to stay the end.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resized = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    resized.observe(el);
    return () => resized.disconnect();
  }, []);

  const captureAnchor = () => {
    const el = ref.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    for (const row of el.querySelectorAll<HTMLElement>("[data-tid]")) {
      const box = (row.firstElementChild ?? row).getBoundingClientRect();
      if (box.bottom > top) {
        anchor.current = { id: row.dataset.tid as string, top: box.top - top };
        return;
      }
    }
    anchor.current = null;
  };

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
    pinned.current = near;
    setAtBottom(near);
    if (near) {
      anchor.current = null;
      // Re-pinned: resume the normal sliding window and drop any extra rows
      // the frozen window accumulated (the pin effect keeps us at bottom).
      if (shown !== WINDOW) setShown(WINDOW);
    } else {
      captureAnchor();
    }
  };

  // ---- find in transcript (⌘F) -------------------------------------------
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findCur, setFindCur] = useState(0);
  const findRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const open = () => {
      setFindOpen(true);
      requestAnimationFrame(() => findRef.current?.select());
    };
    window.addEventListener("orchestrator:find", open);
    return () => window.removeEventListener("orchestrator:find", open);
  }, []);

  // Searches the FULL item list, not just the mounted window — that is the
  // whole point (native find can't reach unmounted history).
  const findMatches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q) return [];
    const out: string[] = [];
    for (const it of items) {
      const text =
        it.kind === "user" || it.kind === "system" || it.kind === "advisor"
          ? it.text
          : it.kind === "assistant"
            ? it.text
            : "";
      if (text?.toLowerCase().includes(q)) out.push(it.id);
    }
    for (const task of Object.values(tasks ?? {})) {
      const answer = task.answer;
      if (answer?.text.toLowerCase().includes(q) && !out.includes(answer.messageId)) {
        out.push(answer.messageId);
      }
    }
    return out;
  }, [items, tasks, findQuery]);

  // Reveal an item wherever it is: raise the render window until it is
  // mounted, then scroll its wrapper into view. Shared by find-jumps and the
  // PendingBar's "Show in transcript" (which used to silently no-op whenever
  // the approval had scrolled out of the window).
  const revealItem = (id: string) => {
    const requestId = Object.values(tasks ?? {}).find(
      (task) => task.answer?.messageId === id,
    )?.requestId;
    const itemIdx = items.findIndex(
      (item) => item.id === id || (requestId && item.userTurnId === requestId),
    );
    setRevealedId(id);
    if (itemIdx >= 0 && itemIdx < hidden) {
      setShown(items.length - itemIdx + 20);
    }
    pinned.current = false;
    setAtBottom(false);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const el = ref.current?.querySelector(`[data-tid="${CSS.escape(id)}"]`);
        (el?.firstElementChild ?? el)?.scrollIntoView({ block: "center" });
      });
    });
  };
  const revealRef = useRef(revealItem);
  revealRef.current = revealItem;

  useEffect(() => {
    const onReveal = (e: Event) => {
      const id = (e as CustomEvent).detail?.itemId;
      if (typeof id === "string") revealRef.current(id);
    };
    window.addEventListener("orchestrator:reveal", onReveal);
    return () => window.removeEventListener("orchestrator:reveal", onReveal);
  }, []);

  useEffect(() => {
    if (jump?.sessionId !== sessionId) return;
    const item = items.find(
      (entry) => entry.sourceEntryId === jump.entryId || entry.id === jump.entryId,
    );
    const answer = Object.values(tasks ?? {}).find(
      (task) => task.answer?.messageId === jump.entryId,
    )?.answer;
    if (!item && !answer) return; // Replay may still be in flight.
    revealRef.current(item?.id ?? answer!.messageId);
    useStore.getState().setTranscriptJump(undefined);
  }, [jump, items, tasks, sessionId]);

  const jumpTo = (matchIdx: number) => {
    const id = findMatches[matchIdx];
    if (id) revealItem(id);
  };

  const findStep = (dir: 1 | -1) => {
    if (!findMatches.length) return;
    const next = (findCur + dir + findMatches.length) % findMatches.length;
    setFindCur(next);
    jumpTo(next);
  };

  return (
    <div className="transcript-wrap">
      {findOpen && (
        <search className="find-bar">
          <SearchIcon size={14} />
          <input
            ref={findRef}
            className="find-input"
            placeholder="Find in transcript"
            aria-label="Find in transcript"
            value={findQuery}
            autoFocus
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindCur(0);
            }}
            onKeyDown={(e) => {
              if (composing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                if (findCur === 0 && findMatches.length) jumpTo(0);
                findStep(e.shiftKey ? -1 : 1);
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setFindOpen(false);
              }
            }}
          />
          <span className="find-count" role="status">
            {findQuery.trim()
              ? findMatches.length
                ? `${findCur + 1} of ${findMatches.length}`
                : "No matches"
              : ""}
          </span>
          <button
            type="button"
            className="icon-btn small"
            onClick={() => findStep(-1)}
            title="Previous match (⇧↩)"
          >
            <ArrowUpIcon size={14} />
          </button>
          <button
            type="button"
            className="icon-btn small"
            onClick={() => findStep(1)}
            title="Next match (↩)"
          >
            <ArrowDownIcon size={14} />
          </button>
          <button
            type="button"
            className="icon-btn small"
            onClick={() => setFindOpen(false)}
            title="Close (Esc)"
          >
            <CloseIcon size={14} />
          </button>
        </search>
      )}
      <div className="transcript" ref={ref} onScroll={onScroll}>
        {/* .stream is the measure: centred column with side padding, so text
            never runs wall to wall. */}
        <div className="stream">
          {hidden > 0 && (
            <div className="earlier">
              <button
                type="button"
                className="btn small btn-ghost"
                onClick={() => {
                  // The layout effect's anchor restore keeps the viewport on
                  // the first previously-visible row after the rows mount.
                  captureAnchor();
                  setShown((n) => n + WINDOW);
                }}
              >
                Show {fmtCount(Math.min(WINDOW, hidden))} earlier ({fmtCount(hidden)} hidden)
              </button>
            </div>
          )}
          {nodes.map((n) =>
            n.kind === "plain" ? (
              // display:contents wrapper — a find-jump scroll target with no
              // effect on the flex layout.
              <div key={n.item.id} className="titem" data-tid={n.item.id}>
                <Item
                  item={n.item}
                  projectPath={projectPath}
                  onRewind={
                    canRewind && n.item.kind === "user"
                      ? () => void rewindTo(sessionId, items, n.item as never)
                      : undefined
                  }
                />
              </div>
            ) : n.kind === "result" ? (
              <div key={n.task.answer!.id} className="titem" data-tid={n.task.answer!.messageId}>
                <PublishedResult
                  task={n.task}
                  files={n.files}
                  sessionId={sessionId}
                  projectPath={projectPath}
                />
              </div>
            ) : n.kind === "status" ? (
              <TaskStatusRow key={`status-${n.task.requestId}`} task={n.task} />
            ) : (
              <div key={n.key} className="titem" data-tid={n.key}>
                <WorkGroup
                  items={n.items}
                  live={n.live}
                  durationMs={n.durationMs}
                  projectPath={projectPath}
                  revealedId={revealedId}
                />
              </div>
            ),
          )}
          {status && (
            <div className="turn-status" role="status">
              <OrbitMark size={16} spinning />
              <span className="shimmer">{status}</span>
            </div>
          )}
        </div>
      </div>
      {!atBottom && (
        <button
          type="button"
          className="jump-latest"
          onClick={() => {
            const el = ref.current;
            if (el) {
              pinned.current = true;
              el.scrollTop = el.scrollHeight;
              setAtBottom(true);
            }
          }}
        >
          <ArrowDownIcon size={13} /> Jump to latest
        </button>
      )}
    </div>
  );
}

// Task snapshots alone authorize publication. Run-end markers, user steers,
// report length, and advisor placement never select or promote an answer.

type EditedFile = {
  path: string;
  additions: number;
  deletions: number;
  created?: boolean;
  deleted?: boolean;
};

type RenderNode =
  | { kind: "plain"; item: TranscriptItem }
  | { kind: "work"; key: string; items: TranscriptItem[]; live: boolean; durationMs?: number }
  | { kind: "result"; task: TaskSnapshot; files: EditedFile[] }
  | { kind: "status"; task: TaskSnapshot };

function taskStatus(task: TaskSnapshot): string {
  switch (task.phase) {
    case "complete":
      if (task.answer) return "Answer published";
      // A command such as /compact is not a question, so no answer is missing.
      return task.prompt.startsWith("/") ? "Done" : "Finished without an answer";
    case "blocked":
      return "Blocked before an answer was published";
    default:
      return taskPhaseLabel(task.phase);
  }
}

const WORKING_PHASES = new Set(["working", "reviewing", "revising", "finalizing"]);

const isWorking = (task: TaskSnapshot): boolean => !task.answer && WORKING_PHASES.has(task.phase);

/**
 * The one "still going" line, always last in the transcript, where the next
 * thing will appear. Nothing while a request is open: then the agent is
 * waiting, and the request says so itself.
 */
function liveStatus(
  items: TranscriptItem[],
  tasks: Record<string, TaskSnapshot>,
  active: boolean,
): string | undefined {
  const working = Object.values(tasks).filter(isWorking).at(-1);
  if (!active && !working) return undefined;
  if (
    items.some((i) => (i.kind === "approval" || i.kind === "interaction") && i.state === "pending")
  )
    return undefined;
  if (working && working.phase !== "working") return taskPhaseLabel(working.phase);
  return liveLabel(items);
}

/** How a request ended when it ended without a published answer. */
function TaskStatusRow({ task }: { task: TaskSnapshot }): JSX.Element {
  const Glyph =
    task.phase === "error"
      ? FailIcon
      : task.phase === "interrupted"
        ? StoppedIcon
        : task.phase === "blocked"
          ? AlertIcon
          : InfoIcon;
  return (
    <div className={`turn-status ${task.phase}`} role="status">
      <Glyph size={15} />
      <span>{taskStatus(task)}</span>
      {task.reviewDetail && <span className="hint">{task.reviewDetail}</span>}
    </div>
  );
}

/** Files the segment's successful edit/write tool calls touched, deduped. */
function editedFiles(items: TranscriptItem[]): EditedFile[] {
  const map = new Map<string, EditedFile>();
  for (const it of items) {
    if (it.kind !== "tool" || it.state !== "ok") continue;
    for (const c of toolChanges(it.detail)) {
      if (typeof c.path !== "string" || !c.path.trim() || /\p{Cc}/u.test(c.path)) continue;
      const path = c.movedTo ?? c.path;
      const f = map.get(c.path) ?? { path, additions: 0, deletions: 0 };
      if (path !== c.path) map.delete(c.path);
      f.path = path;
      f.additions += c.additions;
      f.deletions += c.deletions;
      if (c.op === "create") f.created = true;
      f.deleted = c.op === "delete";
      map.set(path, f);
    }
  }
  // Made and removed again within the turn: nothing of it is left to show.
  return [...map.values()].filter((f) => !(f.created && f.deleted));
}

function toNodes(
  items: TranscriptItem[],
  tasks: Record<string, TaskSnapshot>,
  sessionActive: boolean,
  allItems: TranscriptItem[],
): RenderNode[] {
  const nodes: RenderNode[] = [];
  const lastItem = new Map<string, number>();
  const taskItems = new Map<string, TranscriptItem[]>();
  const answerRequests = new Map<string, string>();
  for (const task of Object.values(tasks)) {
    if (task.answer) answerRequests.set(task.answer.messageId, task.requestId);
  }
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const requestId = item.userTurnId ?? answerRequests.get(item.id);
    if (!requestId) continue;
    lastItem.set(requestId, index);
    const entries = taskItems.get(requestId) ?? [];
    entries.push(item);
    taskItems.set(requestId, entries);
  }
  let bucket: TranscriptItem[] = [];
  let bucketRequest: string | undefined;
  const flush = () => {
    if (!bucket.length) return;
    const task = bucketRequest ? tasks[bucketRequest] : undefined;
    const live = task ? isWorking(task) : sessionActive;
    nodes.push({ kind: "work", key: `wg-${bucket[0].id}`, items: bucket, live });
    bucket = [];
  };
  const emitTask = (task: TaskSnapshot) => {
    if (task.answer) {
      nodes.push({ kind: "result", task, files: editedFiles(taskItems.get(task.requestId) ?? []) });
    } else if (!isWorking(task)) {
      nodes.push({ kind: "status", task });
    }
  };
  items.forEach((item, index) => {
    const requestId = item.userTurnId ?? answerRequests.get(item.id);
    const task = requestId ? tasks[requestId] : undefined;
    if (requestId !== bucketRequest) {
      flush();
      bucketRequest = requestId;
    }
    // The canonical message is rendered exactly once from the snapshot.
    const canonical = task?.answer?.messageId === item.id;
    const pending =
      (item.kind === "approval" || item.kind === "interaction") && item.state === "pending";
    if (item.kind === "turn-end") {
      // Legacy transport markers remain in state, not in answer presentation.
    } else if (canonical) {
      // Keep private reasoning reachable without duplicating the answer text.
      if (item.kind === "assistant" && item.thinking)
        bucket.push({ ...item, id: `${item.id}:thinking`, text: "" });
    } else if (item.kind === "user" || pending || (!item.userTurnId && item.kind === "assistant")) {
      flush();
      nodes.push({ kind: "plain", item });
    } else {
      bucket.push(item);
    }
    if (task && lastItem.get(task.requestId) === index) {
      flush();
      emitTask(task);
    }
  });
  flush();
  // "Worked for" is the request's wall time, which one group can only claim
  // when it holds all of the request's work; split groups sum their own tools.
  const groups = new Map<string, Array<Extract<RenderNode, { kind: "work" }>>>();
  for (const n of nodes) {
    const requestId = n.kind === "work" ? n.items[0].userTurnId : undefined;
    if (n.kind === "work" && requestId)
      groups.set(requestId, [...(groups.get(requestId) ?? []), n]);
  }
  for (const [requestId, list] of groups) {
    const task = tasks[requestId];
    const ms = task?.completedAt
      ? Date.parse(task.completedAt) - Date.parse(task.startedAt)
      : Number.NaN;
    if (list.length === 1 && ms > 0) list[0].durationMs = ms;
  }
  // A persisted task can precede its first message or have no model output.
  // Do not reintroduce tasks whose messages are outside the render window.
  const represented = new Set(
    allItems.map((item) => item.userTurnId ?? answerRequests.get(item.id)),
  );
  for (const task of Object.values(tasks)) {
    if (!represented.has(task.requestId)) emitTask(task);
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Work-group body: Fable-style timeline
//
// Inside an expanded work group, consecutive tool calls fold into one compact
// row, "Ran 6 commands, read 2 files, edited store.ts", expandable
// to the individual cards. Narration, thinking, subagents, and everything
// else render between those rows, so the timeline reads as prose punctuated
// by activity summaries instead of a wall of tool cards.
// ---------------------------------------------------------------------------

type BodyNode =
  | { kind: "item"; item: TranscriptItem }
  | { kind: "tools"; key: string; tools: ToolItem[] };

/** Chunk a group's items so consecutive tool calls share one summary row. */
function toBodyNodes(items: TranscriptItem[]): BodyNode[] {
  const nodes: BodyNode[] = [];
  let run: ToolItem[] = [];
  const flush = () => {
    if (!run.length) return;
    nodes.push({ kind: "tools", key: `tr-${run[0].id}`, tools: run });
    run = [];
  };
  for (const it of items) {
    if (it.kind === "tool") run.push(it);
    else {
      flush();
      nodes.push({ kind: "item", item: it });
    }
  }
  flush();
  return nodes;
}

/** Everyday words for the tools a run most often names. */
const TOOL_PHRASES: Record<string, string> = {
  ask: "asked a question",
  browser: "used the browser",
  eval: "ran code",
  submit_answer: "wrote the answer",
  task: "started an agent",
  todo: "updated the plan",
  web_search: "searched the web",
};

/** "Ran 6 commands, read 2 files, edited store.ts" */
function toolRunSummary(tools: ToolItem[]): string {
  type Cat = ReturnType<typeof toolCategory>;
  const order: Cat[] = [];
  const n: Record<Cat, number> = { cmd: 0, read: 0, edit: 0, search: 0, other: 0 };
  const readPaths = new Set<string>();
  const editPaths = new Set<string>();
  const otherLabels = new Set<string>();
  const otherNames = new Set<string>();
  let query: string | undefined;
  let failedEdits = 0;
  for (const t of tools) {
    const c = toolCategory(t);
    if (!order.includes(c)) order.push(c);
    n[c]++;
    const d = t.detail;
    if (c === "read" && d?.kind === "read") readPaths.add(d.path);
    if (c === "edit") {
      // A refused edit changed nothing, so it is only worth naming if none landed.
      if (t.state === "error") failedEdits++;
      else for (const f of toolChanges(d)) editPaths.add(f.movedTo ?? f.path);
    }
    if (c === "search" && d?.kind === "search") query = d.query;
    if (c === "other") {
      otherLabels.add(toolTitle(t.name).label);
      otherNames.add(t.name);
    }
  }
  const parts = order.map((c) => {
    switch (c) {
      case "cmd":
        return n.cmd === 1 ? "ran a command" : `ran ${n.cmd} commands`;
      case "read": {
        const files = readPaths.size || n.read;
        return files === 1
          ? `read ${readPaths.size === 1 ? basename([...readPaths][0]) : "a file"}`
          : `read ${files} files`;
      }
      case "edit": {
        if (failedEdits === n.edit) return n.edit === 1 ? "tried an edit" : `tried ${n.edit} edits`;
        const files = editPaths.size || n.edit - failedEdits;
        return files === 1
          ? `edited ${editPaths.size === 1 ? basename([...editPaths][0]) : "a file"}`
          : `edited ${files} files`;
      }
      case "search":
        return n.search === 1
          ? query
            ? `searched “${query.length > 30 ? `${query.slice(0, 30)}…` : query}”`
            : "ran a search"
          : `ran ${n.search} searches`;
      default: {
        const phrase = otherNames.size === 1 ? TOOL_PHRASES[[...otherNames][0]] : undefined;
        if (phrase) return n.other === 1 ? phrase : `${phrase} ×${n.other}`;
        return n.other === 1
          ? `used ${[...otherLabels][0]}`
          : otherLabels.size === 1
            ? `used ${[...otherLabels][0]} ×${n.other}`
            : `made ${n.other} tool calls`;
      }
    }
  });
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function ToolRunRow({
  tools,
  projectPath,
  revealedId,
}: {
  tools: ToolItem[];
  projectPath?: string;
  revealedId?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const revealing = tools.some((tool) => tool.id === revealedId);
  useEffect(() => {
    if (revealing) setOpen(true);
  }, [revealedId, revealing]);
  const expanded = open;
  const running = tools.find((t) => t.state === "running");
  const failed = tools.filter((t) => t.state === "error").length;
  const edits = tools
    .flatMap((t) => toolChanges(t.detail))
    .filter((c) => c.additions > 0 || c.deletions > 0);
  const background = tools.some((t) => t.background);
  return (
    <div className={`tool-run${expanded ? " open" : ""}`}>
      <button
        type="button"
        className="tool-run-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={expanded}
      >
        {running ? <OrbitMark size={14} spinning /> : <ToolIcon tool={tools[0]} />}
        <span className="tool-run-summary">{toolRunSummary(tools)}</span>
        <span className="tool-meta">
          {edits.length > 0 && (
            <DiffStat
              additions={edits.reduce((n, d) => n + d.additions, 0)}
              deletions={edits.reduce((n, d) => n + d.deletions, 0)}
            />
          )}
          {background && <span>In background</span>}
          {failed > 0 && <span className="tool-exit">{failed} failed</span>}
          <span className="disclosure">
            <ChevronRightIcon size={13} />
          </span>
        </span>
      </button>
      {expanded && (
        <div className="tool-run-body">
          {tools.map((t) => (
            <div key={t.id} className="titem" data-tid={t.id}>
              <Item item={t} projectPath={projectPath} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const LIVE_PHRASES: Record<ReturnType<typeof toolCategory>, (t: ToolItem) => string> = {
  cmd: () => "Running a command",
  read: () => "Reading",
  edit: () => "Editing",
  search: () => "Searching",
  other: (t) => `Using ${toolTitle(t.name).label}`,
};

/** What the agent is doing right now, from the newest item of a live group. */
function liveLabel(items: TranscriptItem[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "tool" && it.state === "running") return LIVE_PHRASES[toolCategory(it)](it);
    if (it.kind === "subagent" && it.state === "running") return "Waiting for an agent";
    if (it.kind === "assistant" && it.streaming) return it.text ? "Writing" : "Thinking";
    // Anything settled below this point is done work, not current activity.
    if (it.kind === "tool" || it.kind === "subagent" || it.kind === "assistant") break;
  }
  return "Working";
}

function WorkGroup({
  items,
  live,
  durationMs,
  projectPath,
  revealedId,
}: {
  items: TranscriptItem[];
  live: boolean;
  /** Wall time of the finished request, when this group is all of its work. */
  durationMs?: number;
  projectPath?: string;
  revealedId?: string;
}): JSX.Element {
  // Live groups stream expanded so the user can watch the agent work; the
  // moment the turn finishes they condense to one line. A manual toggle wins
  // either way, but resets when the group settles so finishing collapses it.
  const [toggled, setToggled] = useState<boolean | null>(null);
  useEffect(() => {
    if (!live) setToggled(null);
  }, [live]);
  const revealing = items.some((item) => item.id === revealedId);
  useEffect(() => {
    if (revealing) setToggled(true);
  }, [revealedId, revealing]);
  const open = toggled ?? live;
  const summed = items.reduce(
    (n, i) => n + ((i.kind === "tool" || i.kind === "subagent") && i.durationMs ? i.durationMs : 0),
    0,
  );
  const ms = durationMs ?? summed;
  const steps = `${fmtCount(items.length)} step${items.length === 1 ? "" : "s"}`;
  const label = live ? `${steps} so far` : ms >= 1000 ? `Worked for ${fmtDuration(ms)}` : "Worked";
  const notes = items.filter((i) => i.kind === "advisor").length;
  // A manually-collapsed live group still shows where the reasoning is going:
  // the tail of the newest thinking, clipped to its last few lines.
  let preview: string | undefined;
  if (live && !open) {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "assistant" && it.thinking) {
        preview = it.thinking;
        break;
      }
    }
  }
  return (
    <div className={`work-group${open ? " open" : ""}${live ? " live" : ""}`}>
      <button
        type="button"
        className="work-head"
        onClick={() => setToggled(!open)}
        aria-expanded={open}
      >
        <span>{label}</span>
        {!live && <span className="work-steps">{steps}</span>}
        {notes > 0 && (
          <span className="work-notes">
            <UsersIcon size={13} />
            {notes} advisor note{notes === 1 ? "" : "s"}
          </span>
        )}
        <span className="disclosure">
          <ChevronRightIcon size={13} />
        </span>
      </button>
      {preview && (
        <div className="work-live-preview">
          <div className="thinking-live-clip">
            <div className="thinking-body">{preview}</div>
          </div>
        </div>
      )}
      {open && (
        <div className="work-body">
          {toBodyNodes(items).map((n) =>
            n.kind === "item" ? (
              <div key={n.item.id} className="titem" data-tid={n.item.id}>
                <Item item={n.item} projectPath={projectPath} />
              </div>
            ) : (
              <ToolRunRow
                key={n.key}
                tools={n.tools}
                projectPath={projectPath}
                revealedId={revealedId}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Streaming assistant text with progressive markdown. The stable prefix ends
 * at the last blank line outside an open code fence; everything before it is
 * final and renders through the memoized <Markdown> (re-parsed only when the
 * prefix string changes — once per settled paragraph), while the tail streams
 * as plain text.
 */
function stableCut(text: string): number {
  let inFence = false;
  let cut = 0;
  let i = 0;
  while (i <= text.length) {
    const nl = text.indexOf("\n", i);
    const line = (nl < 0 ? text.slice(i) : text.slice(i, nl)).trim();
    if (line.startsWith("```") || line.startsWith("~~~")) inFence = !inFence;
    else if (!inFence && line === "" && nl >= 0) cut = nl + 1;
    if (nl < 0) break;
    i = nl + 1;
  }
  return cut;
}

function StreamingMarkdown({
  text,
  projectPath,
}: {
  text: string;
  projectPath?: string;
}): JSX.Element {
  const cut = stableCut(text);
  const head = text.slice(0, cut);
  const tail = text.slice(cut);
  return (
    <>
      {head && <Markdown text={head} projectPath={projectPath} />}
      {tail && <div className="streaming-text">{tail}</div>}
    </>
  );
}

const REVIEW_LABEL = {
  passed: "Reviewed",
  "not-required": "No review needed",
  pending: "Review pending",
} as const;

function PublishedResult({
  task,
  files,
  sessionId,
  projectPath,
}: {
  task: TaskSnapshot;
  files: EditedFile[];
  sessionId: string;
  projectPath?: string;
}): JSX.Element | null {
  const answer = task.answer;
  if (!answer) return null;
  const review = answer.reviewStatus as keyof typeof REVIEW_LABEL;
  return (
    <div className="answer" data-answer-id={answer.id}>
      <Markdown text={answer.text} projectPath={projectPath} />
      <div className="outcome">
        {files.length > 0 && <FilesCard files={files} projectPath={projectPath} />}
        {task.evidence.some((record) => record.requestId === task.requestId) && (
          <EvidenceList sessionId={sessionId} requestId={task.requestId} evidence={task.evidence} />
        )}
      </div>
      <div className="answer-footer">
        <span className={`review-state ${answer.reviewStatus}`} title={task.reviewDetail}>
          {review === "passed" && <ReviewedIcon size={14} />}
          {REVIEW_LABEL[review] ?? "Review incomplete"}
        </span>
        <RelativeTime iso={answer.at} suffix />
        <CopyButton text={answer.text} label="Copy answer as Markdown" />
      </div>
    </div>
  );
}

const FILES_SHOWN = 5;

/** What the finished turn changed on disk. A row opens the file. */
function FilesCard({
  files,
  projectPath,
}: {
  files: EditedFile[];
  projectPath?: string;
}): JSX.Element {
  const [all, setAll] = useState(false);
  const shown = all ? files : files.slice(0, FILES_SHOWN);
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  return (
    <section className="outcome-card" aria-label="Files changed">
      <div className="outcome-head">
        <DiffIcon size={15} />
        <span className="outcome-title">
          {files.length} file{files.length === 1 ? "" : "s"} changed
        </span>
        {(additions > 0 || deletions > 0) && (
          <DiffStat additions={additions} deletions={deletions} />
        )}
        <span className="spacer" />
        <button
          type="button"
          className="btn small btn-ghost"
          title="Open the project's uncommitted changes"
          onClick={() => useStore.getState().setInspectorTab("changes")}
        >
          View changes
        </button>
      </div>
      <div className="files-list">
        {shown.map((f) => {
          const rel =
            projectPath && f.path.startsWith(`${projectPath}/`)
              ? f.path.slice(projectPath.length + 1)
              : f.path;
          const abs = f.path.startsWith("/")
            ? f.path
            : projectPath
              ? `${projectPath}/${f.path}`
              : "";
          const name = basename(rel);
          return (
            <button
              key={f.path}
              type="button"
              className="file-row"
              title={`${rel}\nClick to preview`}
              disabled={!abs || f.deleted}
              onClick={() => abs && useStore.getState().openFilePreview({ path: abs, projectPath })}
            >
              <span className="file-name">{name}</span>
              <span className="file-dir truncate">{rel.slice(0, -name.length - 1)}</span>
              <span className="spacer" />
              {f.created && <span className="chip ok">New</span>}
              {f.deleted && <span className="chip danger">Deleted</span>}
              {(f.additions > 0 || f.deletions > 0) && (
                <DiffStat additions={f.additions} deletions={f.deletions} />
              )}
            </button>
          );
        })}
      </div>
      {files.length > FILES_SHOWN && (
        <button type="button" className="outcome-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show ${files.length - FILES_SHOWN} more`}
        </button>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

const Item = memo(function Item({
  item,
  projectPath,
  onRewind,
}: {
  item: TranscriptItem;
  projectPath?: string;
  onRewind?: () => void;
}): JSX.Element | null {
  switch (item.kind) {
    case "user":
      return (
        <div className="msg-user-row">
          {item.attachments && item.attachments.length > 0 && (
            <AttachmentChips attachments={item.attachments} />
          )}
          {item.text && <div className="msg-user">{item.text}</div>}
          <div className={`msg-user-meta${item.pickup === "unread" ? " waiting" : ""}`}>
            {item.pickup && (
              <span
                className="msg-pickup"
                title={
                  item.pickup === "read"
                    ? "The agent has picked this message up."
                    : "Sent mid-turn. The agent picks this up at its next stopping point."
                }
              >
                {item.pickup === "read" ? <CheckIcon size={12} /> : <span className="dot" />}
                {item.pickup === "read" ? "Seen" : "Waiting to be seen"}
              </span>
            )}
            {onRewind && (
              <button
                type="button"
                className="icon-btn small"
                title="Rewind to before this message. Files are not changed."
                onClick={onRewind}
              >
                <UndoIcon size={14} />
              </button>
            )}
            {item.text && <CopyButton text={item.text} label="Copy message" />}
          </div>
        </div>
      );
    case "assistant": {
      // Thinking is visible live while the model reasons, then tucks behind a
      // dropdown the moment answer text arrives — the transcript shows answers,
      // not scratch work.
      const thinkingLive = item.streaming && !item.text;
      return (
        <div className="msg-assistant">
          {item.thinking &&
            (thinkingLive ? (
              <div className="thinking-live">
                <div className="thinking-live-clip">
                  <div className="thinking-body">{item.thinking}</div>
                </div>
              </div>
            ) : (
              // The summary previews the thought's first line so a scrolling
              // timeline shows where the reasoning went, not a wall of
              // identical "Thought process" rows.
              <details className="thinking">
                <summary title="Thought process">
                  <SparklesIcon size={14} className="tool-icon" />
                  <span className="truncate">{thinkingPreview(item.thinking)}</span>
                  {item.thinkingMs !== undefined && item.thinkingMs >= 1000 && (
                    <span className="thinking-time">{fmtDuration(item.thinkingMs)}</span>
                  )}
                  <span className="disclosure">
                    <ChevronRightIcon size={13} />
                  </span>
                </summary>
                <div className="thinking-body">{item.thinking}</div>
              </details>
            ))}
          {item.text &&
            (item.streaming ? (
              // Progressive markdown: settled paragraphs render styled (the
              // memoized <Markdown> re-parses only when the stable prefix
              // grows — once per paragraph); only the in-flight tail stays
              // plain. No more raw ## and pipe tables during the most-watched
              // part of every turn, and no full-height snap at the end.
              <StreamingMarkdown text={item.text} projectPath={projectPath} />
            ) : (
              <Markdown text={item.text} projectPath={projectPath} />
            ))}
        </div>
      );
    }
    case "tool":
      return <ToolCard item={item} projectPath={projectPath} />;
    case "advisor":
      return <AdvisorCard item={item} projectPath={projectPath} />;
    case "subagent":
      return <SubagentCard item={item} />;
    case "approval":
      return <ApprovalRow item={item} />;
    case "interaction":
      return <InteractionRow item={item} />;
    case "system":
      return item.tone === "info" ? (
        <div className="system-note">{item.text}</div>
      ) : (
        <div className={`banner${item.tone === "warn" ? " warn" : ""}`}>
          <AlertIcon size={15} />
          <div className="banner-body">{item.text}</div>
        </div>
      );
    case "turn-end":
      return null;
    default:
      return null;
  }
});

/** First meaningful line of a thought, clipped for use as a summary label. */
function thinkingPreview(thinking: string): string {
  const line =
    thinking
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? "Thought process";
  return line.length > 110 ? `${line.slice(0, 110)}…` : line;
}

// ---- advisors -------------------------------------------------------------

const AdvisorCard = memo(function AdvisorCard({
  item,
  projectPath,
}: {
  item: Extract<TranscriptItem, { kind: "advisor" }>;
  projectPath?: string;
}): JSX.Element {
  // Blockers open by default — they're the ones that change what happens
  // next. Everything else collapses to its header with a one-line preview.
  const [open, setOpen] = useState(item.severity === "blocker");
  const preview = item.text.replace(/\s+/g, " ").trim();
  return (
    <div className={`advisor-card ${item.severity}${open ? " open" : ""}`}>
      <button
        type="button"
        className="advisor-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <UsersIcon size={14} />
        <span className="advisor-name">{item.name}</span>
        <span className={`severity ${item.severity}`}>
          {item.severity === "unknown" ? "note" : item.severity}
        </span>
        <span className="advisor-preview">{open ? "" : preview}</span>
        {item.at && (
          <time className="advisor-time" dateTime={item.at}>
            {new Date(item.at).toLocaleTimeString(undefined, {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
        )}
        <span className="disclosure">
          <ChevronRightIcon size={13} />
        </span>
      </button>
      {open && (
        <div className="advisor-body">
          <Markdown text={item.text} projectPath={projectPath} />
        </div>
      )}
    </div>
  );
});

// ---- subagents ------------------------------------------------------------

const SubagentCard = memo(function SubagentCard({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "subagent" }>;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const running = item.state === "running";
  const status = running
    ? item.currentTool
      ? `Running ${item.currentTool}`
      : (item.activity ?? "Running")
    : item.state === "error"
      ? (item.error ?? "Failed")
      : undefined;
  return (
    <div className={`subagent-card ${item.state}${open ? " open" : ""}`}>
      <button
        type="button"
        className="subagent-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {running ? <OrbitMark size={14} spinning /> : <BotIcon size={14} className="tool-icon" />}
        <span className="subagent-kind">
          {item.agent && item.agent !== "task" ? item.agent : "Subagent"}
        </span>
        <span className="subagent-label truncate">{item.label}</span>
        <span className="tool-meta">
          {status && <span className={item.state === "error" ? "tool-exit" : ""}>{status}</span>}
          <span>
            {fmtCount(item.toolCalls)} call{item.toolCalls === 1 ? "" : "s"}
          </span>
          {typeof item.durationMs === "number" && <span>{fmtDuration(item.durationMs)}</span>}
          <span className="disclosure">
            <ChevronRightIcon size={13} />
          </span>
        </span>
      </button>
      {open && (
        <div className="subagent-body">
          <div className="hint">
            {[
              item.model,
              typeof item.tokens === "number" ? `${fmtTokens(item.tokens)} tokens` : undefined,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {item.task && <div className="subagent-task">{item.task}</div>}
        </div>
      )}
    </div>
  );
});

// ---- requests ---------------------------------------------------------------
//
// The dock above the composer is where a request is answered. The transcript
// keeps the record: that something was asked here, and what the answer was.

const ApprovalRow = memo(function ApprovalRow({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "approval" }>;
}): JSX.Element {
  const pending = item.state === "pending";
  const option = item.options.find((o) => o.id === item.resolution);
  const refused = item.state === "cancelled" || option?.kind === "deny";
  return (
    <div className={`request-row${pending ? " pending" : refused ? " refused" : ""}`}>
      {pending ? (
        <ShieldAskIcon size={14} />
      ) : refused ? (
        <CloseIcon size={14} />
      ) : (
        <CheckIcon size={14} />
      )}
      <span className="request-state">
        {pending
          ? "Waiting for you"
          : item.state === "cancelled"
            ? "Cancelled"
            : (option?.label ?? item.resolution)}
      </span>
      <span className="chip">{item.toolName}</span>
      <span className="tool-arg mono" title={item.detail ?? item.summary}>
        {item.detail ?? item.summary}
      </span>
    </div>
  );
});

const InteractionRow = memo(function InteractionRow({
  item,
}: {
  item: Extract<TranscriptItem, { kind: "interaction" }>;
}): JSX.Element {
  const pending = item.state === "pending";
  return (
    <div className={`request-row${pending ? " pending" : ""}`}>
      {pending ? (
        <ShieldAskIcon size={14} />
      ) : item.state === "cancelled" ? (
        <CloseIcon size={14} />
      ) : (
        <CheckIcon size={14} />
      )}
      <span className="request-state">
        {pending ? "Waiting for you" : item.state === "cancelled" ? "Dismissed" : "Answered"}
      </span>
      <span className="truncate">
        {"title" in item.ui
          ? item.ui.title
          : item.ui.kind === "unsupported"
            ? item.ui.description
            : item.ui.message}
      </span>
    </div>
  );
});
