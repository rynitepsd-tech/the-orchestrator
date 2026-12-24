/**
 * Normalized product events.
 *
 * The adapter maps upstream OMP events onto these. The UI subscribes only to
 * these, so an upstream event rename is a one-file change in the adapter.
 *
 * Upstream (verified against the OMP version pinned in packages/engine/package.json;
 * see packages/engine/test/omp-pin.test.ts) session.subscribe:
 *   agent_start, turn_start, message_start, message_update, message_end,
 *   tool_execution_start, tool_execution_update, tool_execution_end,
 *   turn_end, agent_end
 */
import type {
  AdvisorSeverity,
  AdvisorState,
  ContextUsage,
  EngineErrorPayload,
  RunState,
  SessionId,
  UsageBreakdown,
} from "./domain";
import type { TaskSnapshot } from "./tasks";

export interface EventBase {
  sessionId: SessionId;
  /**
   * Stable turn identity, stamped by the worker (which sees the real turn
   * boundaries). The client segments and keys the transcript by this instead
   * of re-deriving turn structure heuristically. Absent on events replayed
   * from files written before this field existed.
   */
  turnId?: string;
  /** Durable user request identity, unchanged across revision executions. */
  userTurnId?: string;
  /** OMP's persisted entry identity, used for exact source navigation. */
  sourceEntryId?: string;
}

// --- lifecycle -------------------------------------------------------------

export interface SessionStateChanged extends EventBase {
  type: "session.state";
  runState: RunState;
  /** Short activity label, e.g. "Editing session.ts". */
  activity?: string;
}

export interface SessionTitleChanged extends EventBase {
  type: "session.title";
  title: string;
}

// --- assistant output ------------------------------------------------------

export interface AssistantTextDelta extends EventBase {
  type: "assistant.text";
  messageId: string;
  /** Coalesced text chunk, not necessarily a single upstream delta. */
  delta: string;
}

export interface AssistantThinkingDelta extends EventBase {
  type: "assistant.thinking";
  messageId: string;
  delta: string;
}

export interface AssistantMessageComplete extends EventBase {
  type: "assistant.message.end";
  messageId: string;
  /** Final rendered text, authoritative over accumulated deltas. */
  text: string;
  thinking?: string;
  /** How long the model reasoned, when OMP measured it. */
  thinkingMs?: number;
  model?: string;
  /**
   * The model that actually served this message, when a router or gateway
   * reported one different from the model requested (OMP's `upstreamModel`).
   */
  servedModel?: string;
}

export interface UserMessageAdded extends EventBase {
  type: "user.message";
  messageId: string;
  text: string;
  attachments?: Array<{ kind: "image" | "file"; name: string; path?: string }>;
}

// --- todo list -------------------------------------------------------------

export interface TodoTaskItem {
  content: string;
  status: "pending" | "in_progress" | "completed" | "abandoned" | "blocked";
  blocker?: string;
}

/** Full snapshot of the agent's todo list after every `todo` tool call. */
export interface TodoUpdated extends EventBase {
  type: "todo.update";
  phases: Array<{ name: string; tasks: TodoTaskItem[] }>;
}

// --- tools -----------------------------------------------------------------

export interface ToolStarted extends EventBase {
  type: "tool.start";
  callId: string;
  toolName: string;
  /** Redacted, display-ready arguments. */
  args: Record<string, unknown>;
}

export interface ToolUpdated extends EventBase {
  type: "tool.update";
  callId: string;
  /** Everything the tool has printed so far. Replaces earlier output, never appends. */
  output?: string;
  /** The command outlived its turn's wait and carries on in the background. */
  background?: boolean;
}

/**
 * A tool returned. A command that moved to the background ends twice: first
 * with `background: true`, then again with its real result once it exits. The
 * later event replaces the earlier one.
 */
export interface ToolCompleted extends EventBase {
  type: "tool.end";
  callId: string;
  ok: boolean;
  /** Returned, but what it started is still running. `ok` is not a verdict yet. */
  background?: boolean;
  /** Truncated for transport; the UI can request the full body. */
  output?: string;
  truncated?: boolean;
  error?: string;
  durationMs?: number;
  /** Structured detail for rich rendering (diffs, match counts, etc.). */
  detail?: ToolDetail;
  /**
   * Raw OMP result, passed through (redacted, size-capped) for the
   * <omp-tool-view> renderer. Absent for oversized results and old replays —
   * `output`/`detail` remain the fallback.
   */
  ompResult?: OmpToolResult;
}

export interface OmpToolResult {
  content: unknown[];
  details?: Record<string, unknown>;
  isError?: boolean;
}

/** One file a tool touched, with the diff when OMP reported one. */
export interface ToolFileChange {
  path: string;
  op: "create" | "update" | "delete" | "move";
  /** Set for `move`. */
  movedTo?: string;
  additions: number;
  deletions: number;
  diff?: string;
}

/**
 * A tool the agent ran as a shell command. OMP 19.1+ offers MCP servers and
 * most built-in tools this way, so one bash call can hold several of them.
 */
export interface ToolCommand {
  tool: string;
  /** The MCP server, when the tool belongs to one. */
  server?: string;
  ok: boolean;
}

export type ToolDetail =
  | {
      kind: "edit";
      /** The first (usually only) file. */
      path: string;
      additions: number;
      deletions: number;
      diff?: string;
      /** Every file, when the edit touched more than one. */
      files?: ToolFileChange[];
      /** Files changed beyond those listed in `files`. */
      filesOmitted?: number;
    }
  | { kind: "write"; path: string; bytes: number; created?: boolean }
  | { kind: "read"; path: string; lines?: number }
  | { kind: "search"; query: string; matches?: number; files?: number }
  | {
      kind: "bash";
      command: string;
      exitCode?: number;
      toolCommands?: ToolCommand[];
      changes?: ToolFileChange[];
      /** Files changed beyond those listed in `changes`. */
      changesOmitted?: number;
    }
  | { kind: "other" };

// --- background work -------------------------------------------------------

/** A command or task the agent left running, such as a dev server. */
export interface BackgroundJob {
  id: string;
  kind: "command" | "task" | "other";
  /** One line naming the job: the command itself, or the task's label. */
  label: string;
  startedAt: string;
  /** The run waits for this job before it can finish. False for dev servers. */
  holdsRun: boolean;
}

/** Full snapshot of what is still running. Sent whenever the set changes. */
export interface JobsUpdated extends EventBase {
  type: "jobs.update";
  jobs: BackgroundJob[];
}

// --- approvals -------------------------------------------------------------

export interface ApprovalRequested extends EventBase {
  type: "approval.request";
  approvalId: string;
  /** The tool call this is about, when OMP says. */
  callId?: string;
  toolName: string;
  /** Human-readable summary of what is about to happen. */
  summary: string;
  /** e.g. the exact shell command. */
  detail?: string;
  /** Upstream risk classification when available. */
  risk?: "low" | "medium" | "high" | "critical";
  options: Array<{ id: string; label: string; kind: "allow" | "allow-always" | "deny" }>;
}

export interface ApprovalResolved extends EventBase {
  type: "approval.resolved";
  approvalId: string;
  optionId: string;
}

// --- advisors --------------------------------------------------------------

export interface AdvisorStateChanged extends EventBase {
  type: "advisor.state";
  advisorId: string;
  advisorName: string;
  state: AdvisorState;
  model?: string;
}

export interface AdvisorMessage extends EventBase {
  type: "advisor.message";
  advisorId: string;
  advisorName: string;
  severity: AdvisorSeverity;
  text: string;
  messageId: string;
  at: string;
}

export interface AdvisorFailed extends EventBase {
  type: "advisor.failed";
  advisorId: string;
  advisorName: string;
  error: EngineErrorPayload;
  /** True when the primary agent is unaffected and still running. */
  primaryUnaffected: boolean;
}

/**
 * The post-turn advisor review window opened or closed.
 *
 * This is the worker's own authoritative flag, not an inference. Per-advisor
 * `advisor.state` events cannot answer "is a review outstanding?": an advisor
 * the runtime has not enumerated yet, or whose status has not flipped to
 * `running`, emits nothing — so an empty state map reads identically to
 * "nobody is reviewing". The window opens before `session.finished` goes out
 * and closes when the advisors' backlog has drained.
 */
export interface AdvisorReviewWindow extends EventBase {
  type: "advisor.review";
  active: boolean;
}

// --- subagents -------------------------------------------------------------

export interface SubagentStarted extends EventBase {
  type: "subagent.start";
  subagentId: string;
  label: string;
  /** The agent definition used, e.g. "task" or a named custom agent. */
  agent?: string;
  agentSource?: string;
  /** Task text given to the subagent. */
  task?: string;
  model?: string;
  parentToolCallId?: string;
  startedAt: string;
}

export interface SubagentUpdated extends EventBase {
  type: "subagent.update";
  subagentId: string;
  toolCalls: number;
  activity?: string;
  currentTool?: string;
  /** Cumulative billed tokens across the subagent's turns (upstream figure). */
  tokens?: number;
  cost?: number;
  contextTokens?: number;
  contextWindow?: number;
}

export interface SubagentCompleted extends EventBase {
  type: "subagent.end";
  subagentId: string;
  ok: boolean;
  durationMs: number;
  toolCalls: number;
  error?: string;
}

// --- usage / context -------------------------------------------------------

export interface UsageUpdated extends EventBase {
  type: "usage.update";
  breakdown: UsageBreakdown;
}

/**
 * Raw usage records for the engine-wide index. Workers emit these alongside
 * `usage.update` so the supervisor can persist and aggregate across sessions
 * without re-deriving from breakdowns.
 */
export interface UsageRecordsAdded extends EventBase {
  type: "usage.records";
  records: import("./domain").UsageRecord[];
}

export interface ContextChanged extends EventBase {
  type: "context.update";
  context: ContextUsage;
}

// --- session meta ----------------------------------------------------------

export interface ModelChanged extends EventBase {
  type: "session.model";
  model: string;
  thinkingLevel?: string;
  /** True when OMP chose this itself (e.g. fallback), not the user. */
  automatic: boolean;
  reason?: string;
}

export interface FastModeChanged extends EventBase {
  type: "session.fastMode";
  /** The provider family's priority tier is selected. */
  enabled: boolean;
  /** The tier is actually realized on the wire for the current model. */
  active: boolean;
  /** The current model has a priority tier at all. */
  available?: boolean;
  /**
   * The provider has both a subscription login and an API key. OMP falls back
   * to the key when the plan does not include the tier, which bills per token.
   */
  mayUseApiKey?: boolean;
}

export interface SlowModeChanged extends EventBase {
  type: "session.slowMode";
  /** Slow mode is on for the current model. */
  enabled: boolean;
  /** The current model has a slow mode at all. */
  available: boolean;
  /**
   * OMP's live status for a Claude subscription's usage-limit stage, e.g.
   * "low priority until 14:30 · 62% left". Absent outside those stages.
   */
  label?: string;
}

export interface ExtendedContextChanged extends EventBase {
  type: "session.extendedContext";
  enabled: boolean;
  /** The current model's effective window after the change. */
  contextWindow?: number;
}

export interface ThinkingLevelChanged extends EventBase {
  type: "session.thinkingLevel";
  /** Configured selector: an effort name, "auto", or undefined for default. */
  level?: string;
  /** The effort "auto" picked for this turn, once classified. */
  resolved?: string;
}

export interface SessionCompacted extends EventBase {
  type: "session.compacted";
  freedTokens?: number;
  at: string;
}

export interface SessionFailed extends EventBase {
  type: "session.failed";
  error: EngineErrorPayload;
}

export interface SessionFinished extends EventBase {
  type: "session.finished";
  runState: Extract<RunState, "completed" | "interrupted" | "error">;
  /** Wall-clock length of the turn, when the runtime measured it. */
  durationMs?: number;
}

/**
 * An OMP runtime notice worth showing (advisor model failures, degraded
 * capabilities). Carries the REAL underlying error text — the advisor state
 * machine alone only knows "error".
 */
export interface SessionNotice extends EventBase {
  type: "session.notice";
  level: "info" | "warning" | "error";
  message: string;
  source?: string;
}

/**
 * Emitted when tool output announces a local dev server (e.g. Vite's
 * "Local: http://localhost:5173/"), so the UI can offer a live preview
 * pane. Normalized to a bare origin; re-emitted only when the URL changes.
 */
export interface PreviewDetected extends EventBase {
  type: "session.preview";
  url: string;
}

/** Emitted when the engine persists the session, so the UI can link to it. */
export interface SessionPersisted extends EventBase {
  type: "session.persisted";
  ompSessionPath: string;
  ompSessionId: string;
}

/**
 * The worker parked itself after a long idle to reclaim its memory. The UI
 * keeps the transcript and resumes from `ompSessionPath` on the next prompt.
 */
export interface SessionHibernated extends EventBase {
  type: "session.hibernated";
  ompSessionPath: string;
}

// --- extension UI bridge ---------------------------------------------------

export interface ExtensionUIRequested extends EventBase {
  type: "extension.ui.request";
  requestId: string;
  extensionName: string;
  ui:
    | { kind: "confirm"; title: string; message?: string }
    | {
        kind: "select";
        title: string;
        /** Paragraphs under the title, plain text. */
        message?: string;
        options: Array<{ id: string; label: string; description?: string; danger?: boolean }>;
        multi: boolean;
      }
    | { kind: "input"; title: string; placeholder?: string; secret?: boolean }
    | { kind: "editor"; title: string; initial: string; language?: string }
    | { kind: "notification"; level: "info" | "warn" | "error"; message: string }
    | { kind: "unsupported"; description: string };
}

export interface TaskUpdated extends EventBase {
  type: "task.updated";
  task: TaskSnapshot;
}

// --- union -----------------------------------------------------------------

export type ProductEvent =
  | SessionStateChanged
  | TaskUpdated
  | SessionTitleChanged
  | AssistantTextDelta
  | AssistantThinkingDelta
  | AssistantMessageComplete
  | UserMessageAdded
  | ToolStarted
  | ToolUpdated
  | ToolCompleted
  | JobsUpdated
  | ApprovalRequested
  | ApprovalResolved
  | AdvisorStateChanged
  | AdvisorMessage
  | AdvisorFailed
  | AdvisorReviewWindow
  | SubagentStarted
  | SubagentUpdated
  | SubagentCompleted
  | UsageUpdated
  | UsageRecordsAdded
  | ContextChanged
  | ModelChanged
  | FastModeChanged
  | SlowModeChanged
  | ExtendedContextChanged
  | ThinkingLevelChanged
  | SessionCompacted
  | SessionFailed
  | SessionFinished
  | SessionNotice
  | PreviewDetected
  | SessionPersisted
  | SessionHibernated
  | ExtensionUIRequested
  | TodoUpdated;
