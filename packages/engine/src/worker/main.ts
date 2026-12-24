/**
 * Session worker — exactly ONE AgentSession per process.
 *
 * Why a process per session
 * -------------------------
 * The preferred design was many sessions in one process, isolated by a private
 * AgentRegistry. Upstream inspection of OMP (the version pinned in
 * packages/engine/package.json, enforced by test/omp-pin.test.ts) showed four hazards an
 * embedder cannot fix from outside, so that design is unsafe in the envelope
 * this product needs (subagents, async bash, MCP, extensions):
 *
 *  1. `buildSubagentSessionOptions` never threads `agentRegistry`, so every
 *     subagent registers into `AgentRegistry.global()`. Session A's subagents
 *     become visible to session B. A private registry does NOT prevent this.
 *  2. `AsyncJobManager` is a process singleton created only for the FIRST
 *     session; sessions 2..N silently lose `bash --async` and parallel `task`.
 *  3. `AgentLifecycleManager.global().dispose()` runs on ANY main-kind session
 *     dispose, releasing other sessions' parked subagents.
 *  4. `Settings.init()` is memoized and ignores the 2nd+ caller's cwd/agentDir,
 *     so per-session settings silently collapse onto the first session's.
 *
 * One session per process eliminates all four by construction: every process's
 * session is "first", every global is private, and a fatal error contains to
 * one session instead of taking down the app.
 *
 * The frontend cannot tell the difference — the supervisor speaks the same
 * protocol either way. That is what the adapter boundary bought us.
 */
import { realpathSync } from "node:fs";
import type { CustomToolContext, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import type {
  ExtensionActions,
  ExtensionContextActions,
  ExtensionUISelectItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import {
  advisorUsageFromStats,
  contextUsageOf,
  EventMapper,
  primaryUsageFromTurn,
  replayEventsFromEntries,
  subagentUsageFromMessage,
  toOmpAdvisor,
} from "@orchestrator/omp-adapter";
import {
  type AdvisorConfig,
  type ApprovalMode,
  ASLEEP,
  CALLED_OFF,
  encodeFrame,
  FrameDecoder,
  PROTOCOL_VERSION,
  type ProductEvent,
  type RunState,
  redactValue,
  type UsageRecord,
} from "@orchestrator/protocol";
import { UsageAccumulator, usageKey } from "@orchestrator/usage";
import {
  describeBridgeCall,
  installClientBridge,
  mayRunUnasked,
  ompApprovalCheck,
  pathsOutsideProject,
} from "./approval-bridge";
import {
  cancelRequiredJobs,
  hasPendingWork,
  holdsOwnerRun,
  requiredWorkRuns,
  runningJobs,
  stopBackgroundCommands,
} from "./background-jobs";
import {
  type BuiltinCommand,
  type CommandHost,
  type CommandResult,
  callsOwnCommand,
  parseBuiltinCommand,
  runBuiltinCommand,
} from "./builtin-commands";
import { classifyError } from "./classify-error";
import { type DialogOptions, selectRequest } from "./dialogs";
import { EvidenceTracker } from "./evidence";
import { fastModeState } from "./fast-mode";
import type { AnswerSubmission, ReviewOwner, StoredTask } from "./finalization";
import { ANSWER_ENTRY_TYPE, TASK_ENTRY_TYPE, TaskFinalizer } from "./finalization";
import { backgroundJob, backgroundJobs, cancelJob, watchJobs } from "./job-updates";
import { mcpServers, restartMcpServer } from "./mcp-servers";
import { replacedModelNotice, savedModel } from "./restored-model";
import { runFailure } from "./run-outcome";
import { saveImages } from "./saved-images";
import { loadSettingLookup, settingOverrides } from "./settings-override";
import { promptSkill, typedSkillPrompt, withTypedSkillPrompts } from "./skill-prompts";
import { listSlashCommands } from "./slash-commands";
import type { TestProvider } from "./supervisor";
import { ToolRows } from "./tool-rows";
import {
  expandedCommand,
  isExtensionCommand,
  SentTexts,
  TYPED_ENTRY_TYPE,
  type TypedNote,
  typedNotes,
  withTypedCommands,
} from "./typed-text";

// ---------------------------------------------------------------------------
// Worker boot contract
// ---------------------------------------------------------------------------

interface WorkerBoot {
  sessionId: string;
  projectId: string;
  projectPath: string;
  agentDir: string;
  title: string;
  /** True when the launch config carried an explicit user-chosen title. */
  userTitled?: boolean;
  model?: string;
  thinkingLevel?: string;
  advisors: AdvisorConfig[];
  resumeSessionPath?: string;
  /** True when a session was to be reopened that has no file to read. */
  unsaved?: boolean;
  approvalMode?: ApprovalMode;
  fastMode?: boolean;
  /** Start with slow mode (flex / low-priority tier) on. */
  slowMode?: boolean;
  /** Start with OMP's extended context windows on (session-only override). */
  extendedContext?: boolean;
  enableMCP: boolean;
  enableLsp: boolean;
  autoApprove: boolean;
  /** Provider registrations injected by tests (mock provider). */
  testProviders?: TestProvider[];
}

const out = (o: unknown) => process.stdout.write(encodeFrame(redactValue(o)));
const err = (m: string, extra?: Record<string, unknown>) =>
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), level: "error", subsystem: "worker", message: m, ...extra })}\n`,
  );

// stdout is protocol-only. Same discipline as protectStdout() in ../logging.ts;
// the worker keeps its own copy because its stderr lines are bare text, not
// structured log records — keep the two in step if either changes.
for (const k of ["log", "info", "warn", "error", "debug"] as const) {
  console[k] = (...args: unknown[]) =>
    process.stderr.write(
      `${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}\n`,
    );
}

// OMP rings the terminal when its `ask` tool wants an answer. That is a bare
// control character on stdout, which glued itself to the next frame: the one
// with the question, so the card never came up and the agent waited for good.
// OMP's own RPC mode turns it off the same way.
process.env.PI_NOTIFICATIONS = "off";

const boot: WorkerBoot = JSON.parse(process.env.ORCHESTRATOR_WORKER_BOOT ?? "{}");
if (!boot.sessionId) {
  err("missing ORCHESTRATOR_WORKER_BOOT");
  process.exit(2);
}

const startedAtMs = Date.now();

/**
 * Transcript replay buffer. Everything emitted is also kept here (bounded) so
 * the host can rebuild a session view after a webview reload or dropped frames
 * without re-reading OMP's session file. Coalesced deltas land here already
 * merged, which keeps replay compact.
 */
const HISTORY_CAP = 20_000;
const history: ProductEvent[] = [];
let historyBase = 0; // local sequence of history[0]
/** Local sequence of each running call's latest `tool.update`. */
const latestUpdate = new Map<string, number>();

/**
 * An update carries the whole output so far, and a long build sends hundreds.
 * The newest one takes the place of the one before it.
 */
function remember(event: ProductEvent): void {
  if (event.type === "tool.update") {
    const at = (latestUpdate.get(event.callId) ?? -1) - historyBase;
    if (at >= 0) {
      history[at] = event;
      return;
    }
    latestUpdate.set(event.callId, historyBase + history.length);
  } else if (event.type === "tool.end") latestUpdate.delete(event.callId);
  history.push(event);
  const excess = history.length - HISTORY_CAP;
  if (excess > 0) {
    history.splice(0, excess);
    historyBase += excess;
  }
}

/**
 * Turn identity, carried on every event.
 *
 * The client used to re-derive turn boundaries from a flat item list with a
 * heuristic — the single most rewritten piece of UI in the changelog. The
 * worker KNOWS the structure (it sees the prompt start and the turn end), so
 * it stamps a stable turnId instead and the client renders a given structure.
 */
let turnCounter = 0;
let currentTurnId: string | undefined;
let finalizer: TaskFinalizer | undefined;
let ownedRun = false;
/** Requests that wait for a stopped run to wind up. */
const onRunEnd: Array<() => void> = [];
function runEnded(): void {
  ownedRun = false;
  for (const go of onRunEnd.splice(0)) go();
}
/**
 * From the moment OMP gets a request until it has made a turn of it. A message
 * sent into that gap would overtake the request, or be dropped.
 */
let handover: Promise<void> | undefined;
let endHandover = (): void => {};
function beginHandover(): void {
  const { promise, resolve } = Promise.withResolvers<void>();
  handover = promise;
  endHandover = () => {
    handover = undefined;
    resolve();
  };
}
/** How long a message waits for either. The host gives up on it after two minutes. */
const PATIENCE_MS = 60_000;
let stopped = false;
let cancelReview: (() => void) | undefined;
const promptQueue: Array<{
  requestId: string;
  text: string;
  images: Array<{ type: "image"; data: string; mimeType: string }>;
  /** What the app calls the message. */
  id?: string;
}> = [];
const preexistingJobs = new Set<string>();
/** Agent runs started so far; unchanged after a prompt that no model saw. */
let agentRuns = 0;
const pendingSubagents = new Set<string>();
interface ReviewerIdentity extends ReviewOwner {
  advisorId: string;
  advisorName: string;
}
const reviewOwners = new Map<string, ReviewerIdentity>();
const activeReviewNames = new Set<string>();
let activeReviewOwner: ReviewOwner | undefined;
let unownedReviewNote = false;
const beginTurn = (): string => {
  currentTurnId = `t${++turnCounter}`;
  return currentTurnId;
};
// Execution IDs change for each primary run; request IDs survive revisions.

const emit = (event: ProductEvent) => {
  const reviewer =
    event.type === "advisor.message" ? reviewOwners.get(event.advisorName) : undefined;
  const stamped = {
    ...event,
    ...(event.type !== "advisor.message" && currentTurnId ? { turnId: currentTurnId } : {}),
    ...(event.type !== "advisor.message" && finalizer?.currentId
      ? { userTurnId: finalizer.currentId }
      : {}),
    ...(reviewer
      ? {
          userTurnId: reviewer.requestId,
          advisorId: reviewer.advisorId,
          advisorName: reviewer.advisorName,
        }
      : {}),
    ...(event.type === "task.updated" ? { userTurnId: event.task.requestId } : {}),
  };
  if (event.type === "session.model") announcedModel = event.model;
  remember(stamped);
  out({
    protocolVersion: PROTOCOL_VERSION,
    sequence: ++seq,
    sessionId: boot.sessionId,
    event: stamped,
  });
  if (event.type === "advisor.message") {
    if (reviewer) {
      finalizer?.finding(
        {
          id: event.messageId,
          advisorName: reviewer.advisorName,
          severity: event.severity,
          text: event.text,
        },
        reviewer,
      );
    } else {
      unownedReviewNote = true;
      emit({
        type: "session.notice",
        sessionId: boot.sessionId,
        level: "warning",
        source: "advisor",
        message: `An advisor note has no recorded review owner. It remains visible but cannot certify a task: ${event.text}`,
      });
    }
  }
  if (
    finalizer?.currentId &&
    (event.type === "tool.start" || event.type === "tool.update" || event.type === "tool.end")
  ) {
    void evidenceTracker.observe(stamped, finalizer.currentId).catch((error) => {
      err(`evidence observation failed: ${String(error)}`);
    });
  }
};
let seq = 0;

/**
 * Crash containment, registered BEFORE any top-level await so boot failures
 * are covered too. A crashed subscribe callback or timer must never leave the
 * UI with a spinner that has nothing behind it: the session is declared
 * failed and the turn settled, loudly, instead of "thinking" forever.
 */
function settleCrash(origin: string, e: unknown): void {
  err(`${origin}: ${String((e as Error)?.message ?? e)}`, {
    stack: (e as Error)?.stack,
  });
  try {
    stopped = true;
    promptQueue.length = 0;
    finalizer?.fail(`Worker failure: ${String((e as Error)?.message ?? e)}`);
    // Only a session that LOOKS busy needs settling — an idle session's
    // background hiccup is a log line, not a failure banner.
    const active = !["idle", "completed", "interrupted", "error"].includes(runState);
    if (!active) return;
    emit({ type: "session.failed", sessionId: boot.sessionId, error: classifyError(e) });
    setRunState("interrupted");
    emit({ type: "session.finished", sessionId: boot.sessionId, runState: "interrupted" });
  } catch {
    /* emitting must never crash the crash handler (incl. pre-boot TDZ) */
  }
}
process.on("uncaughtException", (e) => settleCrash("uncaught", e));
process.on("unhandledRejection", (e) => settleCrash("unhandled rejection", e));

// ---------------------------------------------------------------------------
// Build the single session
// ---------------------------------------------------------------------------

const usage = new UsageAccumulator();
const usageCtx = { sessionId: boot.sessionId, projectId: boot.projectId };
let ompSessionId = "";
let runState: RunState = "idle";
let stateBeforeWaiting: RunState = "idle";
let activityBeforeWaiting: string | undefined;
const advisors = new Map<string, AdvisorConfig>();
for (const a of boot.advisors ?? []) advisors.set(a.id, a);
let approvalMode: ApprovalMode = boot.approvalMode ?? "always-ask";

// Idle-hibernation clock (see maybeHibernate below). Declared with the rest
// of the session state so every code path may stamp it without TDZ hazards.
const IDLE_HIBERNATE_MS = (() => {
  const raw = Number(process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 30 * 60_000;
})();
let lastActivityMs = Date.now();
/** This process is about to exit, so it takes on nothing new. */
let leaving = false;

function setRunState(s: RunState, activity?: string): void {
  // Any state transition is activity — the idle-hibernation clock restarts.
  // (Called only after boot completes, so the late `let` is initialized.)
  lastActivityMs = Date.now();
  if (runState === s) return;
  // Once a turn is being aborted, ordinary activity transitions must not walk
  // it back to "completed" — the abort outcome is authoritative.
  if ((runState === "stopping" || runState === "interrupted") && s === "completed") return;
  runState = s;
  emit({ type: "session.state", sessionId: boot.sessionId, runState: s, activity });
}

/** Run `cancel` once when the signal aborts (now, if it already has). */
function onAbort(signal: AbortSignal | undefined, cancel: () => void): void {
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
}

/** The effort the user chose, "auto" included, or none while the model's default applies. */
function chosenThinkingLevel(): string | undefined {
  const level = session.configuredThinkingLevel();
  return level === "inherit" ? undefined : level;
}

/** The model the host was last told about; `emit` keeps it. */
let announcedModel: string | undefined;

/**
 * Tell the host when the session runs on another model than it last heard.
 * OMP can switch by itself: a fallback, the return from one, an agent changing
 * its own model. None of its events carry the result (`model_changed` is bare,
 * a fallback may be an advisor's), so the live session is what counts.
 */
function announceModel(reason: string): void {
  const { model } = session;
  if (!model) return;
  const key = `${model.provider}/${model.id}`;
  if (key === announcedModel) return;
  emit({
    type: "session.model",
    sessionId: boot.sessionId,
    model: key,
    thinkingLevel: chosenThinkingLevel(),
    automatic: true,
    reason,
  });
}

const OMP = await import("@oh-my-pi/pi-coding-agent");
const reviewStatusSchema = OMP.z.enum(["pending", "passed", "incomplete", "not-required"]);
const storedTaskSchema = OMP.z.object({
  task: OMP.z.object({
    requestId: OMP.z.string(),
    prompt: OMP.z.string(),
    phase: OMP.z.enum([
      "working",
      "reviewing",
      "revising",
      "finalizing",
      "complete",
      "blocked",
      "interrupted",
      "error",
    ]),
    revision: OMP.z.number().int().nonnegative(),
    reviewStatus: reviewStatusSchema,
    reviewDetail: OMP.z.string().optional(),
    findings: OMP.z.array(
      OMP.z.object({
        id: OMP.z.string(),
        advisorName: OMP.z.string(),
        severity: OMP.z.enum(["nit", "concern", "blocker", "unknown"]),
        text: OMP.z.string(),
        revision: OMP.z.number().int().nonnegative(),
        resolution: OMP.z.enum(["pending", "accepted", "rejected", "unresolved"]),
        rationale: OMP.z.string().optional(),
      }),
    ),
    evidence: OMP.z.array(
      OMP.z.object({
        id: OMP.z.string(),
        requestId: OMP.z.string(),
        callId: OMP.z.string(),
        kind: OMP.z.enum(["command", "browser"]),
        label: OMP.z.string(),
        status: OMP.z.enum(["passed", "failed", "observed", "unknown"]),
        exitCode: OMP.z.number().optional(),
        output: OMP.z.string().optional(),
        artifactPaths: OMP.z.array(OMP.z.string()).optional(),
        startedAt: OMP.z.string(),
        finishedAt: OMP.z.string(),
        revision: OMP.z.string().optional(),
        stale: OMP.z.boolean(),
        detail: OMP.z.string().optional(),
      }),
    ),
    answer: OMP.z
      .object({
        id: OMP.z.string(),
        requestId: OMP.z.string(),
        messageId: OMP.z.string(),
        text: OMP.z.string(),
        at: OMP.z.string(),
        revision: OMP.z.number().int().nonnegative(),
        reviewStatus: reviewStatusSchema,
      })
      .optional(),
    startedAt: OMP.z.string(),
    updatedAt: OMP.z.string(),
    completedAt: OMP.z.string().optional(),
  }),
  candidate: OMP.z
    .object({
      text: OMP.z.string(),
      messageId: OMP.z.string(),
      revision: OMP.z.number().int().nonnegative(),
    })
    .optional(),
});
const reviewOwnerSchema = OMP.z.object({
  sdkName: OMP.z.string(),
  requestId: OMP.z.string(),
  revision: OMP.z.number().int().nonnegative(),
  advisorId: OMP.z.string(),
  advisorName: OMP.z.string(),
});

const authStorage = await OMP.discoverAuthStorage(boot.agentDir);
const modelRegistry = new OMP.ModelRegistry(authStorage as never);

for (const p of boot.testProviders ?? []) {
  modelRegistry.registerProvider(p.name, {
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    api: "openai-completions" as never,
    models: p.modelIds.map((id) => ({
      id,
      name: id,
      api: "openai-completions",
      baseUrl: p.baseUrl,
      reasoning: false,
      input: ["text"],
      supportsTools: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8_192,
    })) as never,
  } as never);
}

function resolveModel(key?: string) {
  if (!key) return undefined;
  const i = key.indexOf("/");
  if (i < 0) return undefined;
  try {
    return modelRegistry.find(key.slice(0, i), key.slice(i + 1));
  } catch {
    return undefined;
  }
}

// An explicitly requested model that cannot be resolved must fail loudly at
// creation — silently falling back to OMP's default would violate the
// "no silent model change" product rule.
const bootModel = resolveModel(boot.model);
if (boot.model && !bootModel) {
  err(`model not available: ${boot.model}`, { kind: "model-unavailable" });
  process.exit(3);
}

const sessionManager = boot.resumeSessionPath
  ? // initialCwd anchors the fallback: if the session file's recorded cwd no
    // longer exists, tools must land in the project — not the worker's own
    // process.cwd(), which is "/" for a Finder-launched app.
    await OMP.SessionManager.open(boot.resumeSessionPath, undefined, undefined, {
      initialCwd: boot.projectPath,
    })
  : OMP.SessionManager.create(
      boot.projectPath,
      OMP.SessionManager.getDefaultSessionDir(boot.projectPath, boot.agentDir),
    );

const evidenceTracker = new EvidenceTracker(boot.projectPath);
finalizer = new TaskFinalizer({
  persist(record) {
    sessionManager.appendCustomEntry(TASK_ENTRY_TYPE, record);
    sessionManager.flushSync();
  },
  updated(task) {
    emit({ type: "task.updated", sessionId: boot.sessionId, task });
  },
  notice(message) {
    emit({ type: "session.notice", sessionId: boot.sessionId, level: "warning", message });
  },
  stage(text, requestId, revision) {
    startReviewRound(requestId, revision, text);
    return sessionManager.appendCustomMessageEntry(
      ANSWER_ENTRY_TYPE,
      text,
      false,
      { requestId, revision },
      "agent",
    );
  },
  reviewRequired() {
    return [...advisors.values()].some((advisor) => advisor.enabled);
  },
  async review(owner) {
    if (![...advisors.values()].some((advisor) => advisor.enabled)) return true;
    if (typeof session.waitForAdvisorCatchup !== "function") return false;
    if (
      activeReviewOwner?.requestId !== owner.requestId ||
      activeReviewOwner.revision !== owner.revision ||
      unownedReviewNote
    )
      return false;
    setAdvisorReview(true);
    refreshAdvisors();
    const cancelled = Promise.withResolvers<boolean>();
    cancelReview = () => cancelled.resolve(false);
    try {
      const caughtUp = await Promise.race([
        session.waitForAdvisorCatchup(ADVISOR_CATCHUP_MS),
        cancelled.promise,
      ]);
      sweepAdvisorCards();
      const stats = session.getAdvisorStats();
      const configured = [...advisors.values()].filter((advisor) => advisor.enabled).length;
      const current = stats.advisors.filter((advisor) => activeReviewNames.has(advisor.name));
      const overview = session
        .getAdvisorStatusOverview()
        .advisors.filter((advisor) => activeReviewNames.has(advisor.name));
      return (
        caughtUp === true &&
        !unownedReviewNote &&
        current.length === configured &&
        current.every(
          (advisor) => !["error", "quota_exhausted", "no_model", "paused"].includes(advisor.status),
        ) &&
        overview.length === configured &&
        overview.every((advisor) => advisor.yielded)
      );
    } finally {
      cancelReview = undefined;
      setAdvisorReview(false);
      refreshAdvisors();
    }
  },
  async settleWork() {
    let deadline = Date.now() + SETTLE_LIMIT_MS;
    while (!stopped && Date.now() < deadline) {
      // The limit is for work that got lost on the way, not for a long build or
      // for how long the user is away. Those can be stopped.
      if (waitingForUser() || session.isStreaming || requiredWorkRuns(session, preexistingJobs))
        deadline = Date.now() + SETTLE_LIMIT_MS;
      if (
        !hasPendingWork(session, preexistingJobs) &&
        stoppedJobs.size === 0 &&
        extensionSends.size === 0 &&
        pendingSubagents.size === 0 &&
        !session.isStreaming
      )
        return true;
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, 100);
      await delay.promise;
    }
    return false;
  },
  async revise(instruction) {
    if (stopped) throw new Error("Stopped work cannot restart automatically.");
    beginTurn();
    const before = session.getLastAssistantMessage();
    await session.sendCustomMessage(
      {
        customType: "orchestrator.finalize",
        content: `Active harness requestId: ${finalizer!.currentId}.\n${instruction}`,
        display: false,
        attribution: "agent",
        details: { requestId: finalizer!.currentId },
      },
      { triggerTurn: true },
    );
    await session.waitForIdle();
    const failure = runFailure(session, before);
    if (failure && !finalizer!.hasCandidate) throw new Error(failure);
  },
  evidence(requestId) {
    return evidenceTracker.refresh(requestId);
  },
});

// `Settings.init` is a memoized process singleton. One session per process
// makes that harmless, and it is the only initializer exported publicly.
const settings = await OMP.Settings.init({ cwd: boot.projectPath, agentDir: boot.agentDir });
/** Runtime-only, per-session overrides of OMP settings (never persisted). */
const settingsOverride = settingOverrides(settings, await loadSettingLookup());

/**
 * OMP has two gates. The client bridge (below) is asked for bash and for
 * destructive file operations (delete, move, an edit that deletes or moves);
 * everything else — write, plain edits, eval, browser, computer, MCP… — is
 * gated by OMP's TIER system, which prompts through the extension UI
 * (`uiContext.approve`), once `installClientBridge` has kept it from being
 * routed to the bridge as well. Both read `tools.approvalMode`, a setting that
 * defaults to yolo. Overriding it (runtime-only, never persisted; one session
 * per process makes the singleton per-session) is what makes the session's
 * approval mode actually mean something.
 *
 * `tools.approval` (the user's own per-tool allow/deny/prompt policies) is
 * deliberately left alone. Up to OMP 18.4 the worker overrode it with
 * `{ bash, delete, move: "allow" }` so the tier gate would not ask a second
 * time after the bridge. OMP 19 resolves bash's approval BEFORE consulting
 * the bridge, so that same override made every shell command run unprompted
 * in "always ask" — and OMP now skips the second prompt itself once the
 * bridge has approved the exact arguments. `approval-tier.test.ts` and
 * `interaction.test.ts` pin both halves.
 */
function applyApprovalSettings(mode: ApprovalMode): void {
  // Fail closed: if the gates cannot be told the mode, they stay at OMP's
  // default ("yolo") and every tool would run unprompted. The write is read
  // back; any failure throws to the caller.
  settingsOverride.overrideVerified("tools.approvalMode", mode);
}
try {
  applyApprovalSettings(approvalMode);
} catch (e) {
  err(`refusing to start: approval mode could not be enforced: ${String(e)}`);
  throw e;
}

// Extended context is a registry-wide OMP setting; one session per process
// makes a runtime override a per-session choice that never touches config.
// Applied before the session exists so its catalog is built with it.
if (boot.extendedContext) {
  try {
    settingsOverride.overrideVerified("extendedContext", true);
    await (modelRegistry as any).reapplyModelPolicies?.();
  } catch (e) {
    err(`extended context could not be enabled at boot: ${String(e)}`);
  }
}

// Auto-title: OMP names an unnamed session from the user's first real message
// once the reply begins (the way Codex and Claude do). It gates this itself —
// already-named sessions, greetings/low-signal input and PI_NO_TITLE all skip —
// and a later user rename overrides the result. An explicit title from the
// launch sheet is respected. Never in test mode: the title request resolves to
// a REAL provider, and its in-flight request racing shutdown flaked the
// packaged smoke test's 15s exit window.
const autoTitle = !boot.userTitled && process.env.ORCHESTRATOR_TEST_MODE !== "1";
// OMP 19 heads generated titles with a "card" — a Nerd Font glyph or emoji plus
// a short code — drawn for its terminal status line. The sidebar is plain
// text, so ask for plain titles (runtime-only, like every override here).
try {
  settingsOverride.override("title.icons", "boring");
} catch (e) {
  err(`plain session titles could not be requested: ${String(e)}`);
}

// The engine tells OMP how to start its worker threads (hostOmpWorkers in
// ../main.ts), which also lets it move subagents onto them once many run at
// once. Nothing here has been run that way, so they stay in this process.
try {
  settingsOverride.overrideVerified("task.workerThreads", 0);
} catch (e) {
  err(`subagent worker threads could not be turned off: ${String(e)}`);
}

// A resumed session asks for the model it was saved with. When that one is
// gone OMP takes another, unless the user turned `retry.modelFallback` off.
// That setting is about switching after a provider error, and here it would
// only make the conversation impossible to open. So it is on until the session
// exists. The user reads which model it is (below) before sending anything.
const resumedModel = boot.resumeSessionPath && !bootModel ? savedModel(sessionManager) : undefined;
const allowRestoreFallback =
  resumedModel !== undefined && settingsOverride.read("retry.modelFallback") === false;
if (allowRestoreFallback) settingsOverride.override("retry.modelFallback", true);

const created = await OMP.createAgentSession({
  cwd: boot.projectPath, // always explicit; never setProjectDir/process.chdir
  agentDir: boot.agentDir,
  authStorage: authStorage as never,
  modelRegistry,
  model: bootModel as never,
  thinkingLevel: boot.thinkingLevel as never,
  sessionManager,
  settings,
  customTools: [
    {
      name: "submit_answer",
      label: "Stage user answer",
      loadMode: "essential",
      // It only hands the answer to this harness. A tool that does not say so
      // counts as one that runs commands, and every request would end on a card.
      approval: "read",
      description:
        "Explicitly stage the complete user-facing answer for the active harness request. Does not publish until required work and advisor review settle. Use the requestId supplied by the harness. Supply finding IDs, their reviewed revision, and concrete disposition rationales; never replace an answer with a reply to a reviewer.",
      parameters: OMP.z.object({
        requestId: OMP.z.string(),
        text: OMP.z.string(),
        dispositions: OMP.z.array(
          OMP.z.object({
            findingId: OMP.z.string(),
            revision: OMP.z.number().int().nonnegative(),
            resolution: OMP.z.enum(["accepted", "rejected", "unresolved"]),
            rationale: OMP.z.string(),
          }),
        ),
      }),
      async execute(
        _callId: string,
        input: AnswerSubmission,
        _onUpdate: unknown,
        context: CustomToolContext,
        signal?: AbortSignal,
      ) {
        // Since 19.4.2 the calls of one message start together, so a check the
        // agent runs right before submitting would still be running here.
        const earlier = context.toolCall?.earlierSettled?.(() => true);
        if (earlier) {
          const aborted = Promise.withResolvers<void>();
          onAbort(signal, aborted.resolve);
          await Promise.race([earlier, aborted.promise]);
        }
        if (signal?.aborted || stopped) throw new Error("Stopped work cannot submit an answer.");
        if (context.sessionManager.getSessionId() !== sessionManager.getSessionId()) {
          throw new Error("Only the primary session may stage the user-facing answer.");
        }
        if (pendingSubagents.size || hasPendingWork(session, preexistingJobs)) {
          throw new Error(
            "Required finite work or its result delivery remains pending. Wait for it, inspect the results, then submit the answer.",
          );
        }
        const revision = finalizer!.submit(input);
        return {
          content: [
            {
              type: "text",
              text: `Candidate revision ${revision} staged, not published. Finish the current run without repeating the answer; the harness will review it and request any necessary revision.`,
            },
          ],
          details: { requestId: input.requestId, revision },
        };
      },
    },
  ],
  // Defence in depth even at one session per process.
  agentRegistry: new OMP.AgentRegistry(),
  enableMCP: boot.enableMCP,
  enableLsp: boot.enableLsp,
  // A missing UI must never imply consent; approvals bridge to the host.
  autoApprove: boot.autoApprove,
  hasUI: true,
  autoTitle,
  // A background command with a finite `timeout` is work the task waits for;
  // one without is a server (see background-jobs.ts).
  waitShellJobs: true,
  // Only an explicit primary-authored submission may become the canonical answer.
  appendSystemPrompt:
    "Advisor agents may interject visible review notes as <advisory> messages. " +
    "You own the user-facing answer; assess reviewer findings separately, with explicit " +
    "accepted/rejected/unresolved dispositions and concrete rationales. At completion, " +
    "call submit_answer with the current harness requestId and a complete standalone " +
    "answer addressed to the user, not the reviewer. Ordinary assistant messages are " +
    "progress, not publication. Never claim completion with required finite work pending.\n" +
    "The UI renders GitHub-flavored markdown only — no LaTeX or math delimiters. Write " +
    "status labels and emphasis as plain markdown (e.g. **P0 — ship-blocking**), never " +
    "\\textcolor or $…$.\n" +
    "Answer style — the user reads your answers in a chat transcript, so optimize for " +
    "readability over density:\n" +
    "- Lead with the conclusion in one or two plain sentences before any detail.\n" +
    "- Write complete sentences, not fragment chains or arrow notation (A → B → fails).\n" +
    "- Cite a file/line at most once per point, at the end of the sentence or in " +
    "parentheses — never weave several citations through one sentence.\n" +
    "- Use inline code only for identifiers the reader must recognize exactly, not for " +
    "every technical noun. A paragraph should never be mostly code spans.\n" +
    "- Use bold sparingly — a handful of times per answer, for the takeaways that " +
    "matter most. Bold on every other phrase highlights nothing.\n" +
    "- Prefer short paragraphs; use headers only in long answers, and lists only when " +
    "enumerating more than three parallel items.",
} as never);
const session = created.session;
if (allowRestoreFallback) settingsOverride.overrideVerified("retry.modelFallback", false);
// The host owns all revision starts. Preserve advisor cards instead of allowing
// upstream blocker notes to launch hidden primary turns after Stop/publication.
session.prepareForHeadlessAdvisorDrain();

/**
 * Probe optional upstream capabilities ONCE, loudly, at boot. These are the
 * seams that break silently on an OMP minor bump: an `(s as any).compact?.()`
 * that no longer exists would report success and write a transcript marker
 * for something that never happened. Probing here turns that into a visible
 * log line at startup and an honest error at call time.
 */
const sessionCaps = {
  compact: typeof (session as any).compact === "function",
  abort: typeof (session as any).abort === "function",
  setModel: typeof (session as any).setModel === "function",
  navigateTree: typeof (session as any).navigateTree === "function",
} as const;
for (const [name, ok] of Object.entries(sessionCaps)) {
  if (!ok) err(`upstream capability missing: session.${name}`, { kind: "configuration" });
}
function requireCap(name: keyof typeof sessionCaps, what: string): void {
  if (!sessionCaps[name]) {
    throw Object.assign(new Error(`This OMP build does not support ${what}.`), {
      kind: "configuration",
    });
  }
}

const mcpManager = created.mcpManager;
// The session's own bus — subagent lifecycle/progress/event channels are
// published here (task/types.ts upstream). Process isolation means it is
// already scoped to exactly this session.
const eventBus: any = (created as any).eventBus;
ompSessionId = String((session as any).sessionId ?? "");

// Announce the session's ACTUAL model. A resumed session boots with no model
// in its launch config (the session header decides), so without this the
// engine-side summary — and the provider auth gate that reads it at prompt
// time — would never learn which provider this session bills against.
announceModel("boot");

// ---------------------------------------------------------------------------
// Interaction bridges (approvals + extension UI)
// ---------------------------------------------------------------------------

interface PendingInteraction<T> {
  resolve: (v: T) => void;
}

const pendingApprovals = new Map<
  string,
  PendingInteraction<{ optionId: string } | { cancelled: true }>
>();
const pendingUi = new Map<string, PendingInteraction<{ value: unknown; cancelled: boolean }>>();
let interactionCounter = 0;
// Globally unique across workers — several sessions can hold prompts at once
// and the host must never confuse two pending interactions.
const interactionId = (prefix: string) =>
  `${prefix}-${boot.sessionId.slice(0, 8)}-${++interactionCounter}`;

function enterWaiting(): void {
  if (runState !== "waiting") {
    stateBeforeWaiting = runState;
    activityBeforeWaiting = undefined;
    setRunState("waiting");
  }
}

/** A card is open: the user is what the session waits for. */
const waitingForUser = () =>
  runState === "waiting" && (pendingApprovals.size > 0 || pendingUi.size > 0);

/** What the agent is doing, as the state of the request it works for. */
function reportActivity(state: RunState, activity?: string): void {
  // The agent has stopped, the request has not: a job or a subagent it left
  // running will wake it. "idle" would take the Stop button away until then.
  const paused = state === "idle" && ownedRun && !stopped;
  const now = paused ? "thinking" : state;
  const what = paused ? "Waiting for background work" : activity;
  // A shell command goes to the background as soon as something in it asks
  // (19.8), and the agent carries on beside the open card.
  if (waitingForUser()) {
    stateBeforeWaiting = now;
    activityBeforeWaiting = what;
    return;
  }
  setRunState(now, what);
}

function leaveWaiting(): void {
  if (runState === "waiting" && pendingApprovals.size === 0 && pendingUi.size === 0) {
    // The turn is still running; restore the pre-prompt activity state.
    setRunState(
      stateBeforeWaiting === "waiting" ? "tool" : stateBeforeWaiting,
      activityBeforeWaiting,
    );
  }
}

const projectRoot = {
  path: boot.projectPath,
  real: (() => {
    try {
      return realpathSync(boot.projectPath);
    } catch {
      return boot.projectPath;
    }
  })(),
};
const ompAllows = ompApprovalCheck(session, settings);
const toolRows = new ToolRows();

const clientBridge: ClientBridge = {
  capabilities: { requestPermission: true },
  // The signal aborts when the turn does, and when the user steers it while
  // the card is open: OMP has already moved on, so the card must close rather
  // than linger unanswerable.
  requestPermission: async (toolCall, options, signal) => {
    const outside = toolCall.toolName === "bash" ? [] : pathsOutsideProject(toolCall, projectRoot);
    if (mayRunUnasked(toolCall, approvalMode, outside, ompAllows)) {
      return { outcome: "selected", optionId: "allow_once", kind: "allow_once" };
    }
    const approvalId = interactionId("appr");
    emit({
      type: "approval.request",
      sessionId: boot.sessionId,
      approvalId,
      callId: toolRows.owner(toolCall.toolCallId),
      ...describeBridgeCall(toolCall, outside),
      options: options.map((o) => ({
        id: o.optionId,
        label: o.name,
        kind:
          o.kind === "allow_once" ? "allow" : o.kind === "allow_always" ? "allow-always" : "deny",
      })),
    });
    enterWaiting();

    const result = await new Promise<{ optionId: string } | { cancelled: true }>((resolve) => {
      pendingApprovals.set(approvalId, { resolve });
      onAbort(signal, () => {
        if (pendingApprovals.delete(approvalId)) resolve({ cancelled: true });
      });
    });

    emit({
      type: "approval.resolved",
      sessionId: boot.sessionId,
      approvalId,
      optionId: "cancelled" in result ? "cancelled" : result.optionId,
    });
    leaveWaiting();

    if ("cancelled" in result) return { outcome: "cancelled" };
    const kind = options.find((o) => o.optionId === result.optionId)?.kind;
    return { outcome: "selected", optionId: result.optionId, kind };
  },
};
installClientBridge(session, clientBridge);

/** What OMP's tier gate hands `ExtensionUIContext.approve()` (extensions/types.ts upstream). */
interface TierApprovalPrompt {
  /** "Allow tool: <name>", optional Origin/Reason rows, then the tool's own detail rows. */
  full: string;
  compact: string;
  /** Label of the "approve for this session" choice; absent when every call must ask. */
  session?: string;
  /** Remembered-approval choices; only offered in OMP's `always-ask-cached` mode. */
  grants?: ReadonlyArray<{ scope: "folder" | "target"; label: string; alwaysLabel: string }>;
}
type TierApprovalAnswer =
  | "once"
  | "session"
  | "deny"
  | { grant: "folder" | "target"; always: boolean };

/**
 * OMP's TIER gate (write, plain edit, eval, browser, computer, MCP…, and any
 * call into a `tools.restrictedFolders` folder) asks through the extension
 * UI's `approve()`. Route it to the same approval card, pending map and
 * resolution path the client bridge uses, so the user sees one kind of
 * approval whichever gate asked. Anything but an explicit approval is "deny",
 * which is also what a cancelled request (turn aborted) resolves to.
 */
async function requestTierApproval(
  prompt: TierApprovalPrompt,
  dialogOptions?: DialogOptions,
): Promise<TierApprovalAnswer> {
  const [head = "", ...rest] = String(prompt?.full ?? "").split("\n");
  const toolName = head.replace(/^Allow tool:\s*/, "").trim() || "tool";
  const grants = prompt?.grants ?? [];
  const approvalId = interactionId("appr");
  emit({
    type: "approval.request",
    sessionId: boot.sessionId,
    approvalId,
    // A tool run from a shell command or an eval cell has no card of its own,
    // so point at the call that started it.
    callId: dialogOptions?.parentToolCallId ?? dialogOptions?.toolCallId,
    toolName,
    summary: head,
    detail: rest.join("\n").trim() || undefined,
    options: [
      { id: "once", label: grants.length ? "Allow once" : "Allow", kind: "allow" },
      ...(prompt?.session
        ? [
            {
              id: "session",
              label: prompt.session.replace(/^Approve\b/, "Allow"),
              kind: "allow-always" as const,
            },
          ]
        : []),
      ...grants.map((g) => ({
        id: `grant:${g.scope}`,
        label: g.label.replace(/^Approve\b/, "Allow"),
        kind: "allow-always" as const,
      })),
      ...grants.map((g) => ({
        id: `grant-always:${g.scope}`,
        label: g.alwaysLabel.replace(/^Always Approve\b/, "Always allow"),
        kind: "allow-always" as const,
      })),
      { id: "deny", label: "Deny", kind: "deny" },
    ],
  });
  enterWaiting();
  const result = await new Promise<{ optionId: string } | { cancelled: true }>((resolve) => {
    pendingApprovals.set(approvalId, { resolve });
    onAbort(dialogOptions?.signal, () => {
      if (pendingApprovals.delete(approvalId)) resolve({ cancelled: true });
    });
  });
  emit({
    type: "approval.resolved",
    sessionId: boot.sessionId,
    approvalId,
    optionId: "cancelled" in result ? "cancelled" : result.optionId,
  });
  leaveWaiting();
  if ("cancelled" in result) return "deny";
  if (result.optionId === "once") return "once";
  if (result.optionId === "session" && prompt?.session) return "session";
  const grant = grants.find((g) => result.optionId.endsWith(`:${g.scope}`));
  if (grant && result.optionId.startsWith("grant-always:")) {
    return { grant: grant.scope, always: true };
  }
  if (grant && result.optionId.startsWith("grant:")) return { grant: grant.scope, always: false };
  return "deny";
}

/**
 * Extension/tool UI bridge. Implements the subset of upstream
 * ExtensionUIContext a non-terminal host can honour; everything else is a
 * deliberate no-op or an explicit "unsupported" card — never a hang, never a
 * silent auto-confirm.
 */
function requestUi<T>(
  ui: Extract<ProductEvent, { type: "extension.ui.request" }>["ui"],
  extensionName: string,
  fallback: T,
  map: (r: { value: unknown; cancelled: boolean }) => T,
  dialogOptions?: DialogOptions,
): Promise<T> {
  const requestId = interactionId("ui");
  emit({ type: "extension.ui.request", sessionId: boot.sessionId, requestId, extensionName, ui });
  enterWaiting();
  return new Promise<T>((resolve) => {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    pendingUi.set(requestId, {
      resolve: (r) => {
        clearTimeout(deadline);
        // However it ends, the card has to be settled, for whoever reads the
        // history later as well: it would look answerable with nothing waiting
        // on it. The host reuses approval.resolved for interaction cards.
        emit({
          type: "approval.resolved",
          sessionId: boot.sessionId,
          approvalId: requestId,
          optionId: r.cancelled ? "cancelled" : "ok",
        });
        leaveWaiting();
        try {
          resolve(map(r));
        } catch {
          resolve(fallback);
        }
      },
    });
    // OMP closes its dialogs through the signal: turn aborted, an `ask`
    // deadline, a steer that superseded the question.
    const close = () => {
      const pending = pendingUi.get(requestId);
      if (!pending) return;
      pendingUi.delete(requestId);
      pending.resolve({ value: undefined, cancelled: true });
    };
    onAbort(dialogOptions?.signal, close);
    // A dialog with a deadline is OMP's to answer once it passes: it takes an
    // unanswered consent as "no", and submits an `ask` form as it stands when
    // the user set `ask.timeout`. It has to be told that this was the clock.
    if (dialogOptions?.timeout && pendingUi.has(requestId)) {
      deadline = setTimeout(() => {
        dialogOptions.onTimeout?.();
        close();
      }, dialogOptions.timeout);
      dialogOptions.onTimeoutStart?.();
    }
  });
}

const uiContext: any = {
  // `requestUi` runs the countdown, from the moment the card is shown.
  timeoutStartsOnPresentation: true,

  select: (title: string, options: ExtensionUISelectItem[], dialogOptions?: DialogOptions) =>
    requestUi(
      selectRequest(title, options, dialogOptions),
      "extension",
      undefined,
      (r) => (r.cancelled ? undefined : (r.value as string)),
      dialogOptions,
    ),

  confirm: (title: string, message: string, dialogOptions?: DialogOptions) =>
    requestUi(
      { kind: "confirm", title, message },
      "extension",
      false,
      (r) => (r.cancelled ? false : Boolean(r.value)),
      dialogOptions,
    ),

  input: (title: string, placeholder?: string, dialogOptions?: DialogOptions) =>
    requestUi(
      { kind: "input", title, placeholder, secret: dialogOptions?.secret === true || undefined },
      "extension",
      undefined,
      (r) => (r.cancelled ? undefined : String(r.value ?? "")),
      dialogOptions,
    ),

  editor: (title: string, prefill?: string, dialogOptions?: DialogOptions) =>
    requestUi(
      { kind: "editor", title, initial: prefill ?? "" },
      "extension",
      undefined,
      (r) => (r.cancelled ? undefined : String(r.value ?? "")),
      dialogOptions,
    ),

  // OMP's tier gate. Defining this is what makes OMP hand over the structured
  // prompt (session choice, remembered grants) instead of a generic select.
  approve: (prompt: TierApprovalPrompt, dialogOptions?: DialogOptions) =>
    requestTierApproval(prompt, dialogOptions),

  notify: (message: string, type?: "info" | "warning" | "error") => {
    emit({
      type: "extension.ui.request",
      sessionId: boot.sessionId,
      requestId: interactionId("ui"),
      extensionName: "extension",
      ui: { kind: "notification", level: type === "warning" ? "warn" : (type ?? "info"), message },
    });
  },

  setStatus: (_key: string, text: string | undefined) => {
    if (text) emit({ type: "session.state", sessionId: boot.sessionId, runState, activity: text });
  },
  setWorkingMessage: (message?: string) => {
    if (message)
      emit({ type: "session.state", sessionId: boot.sessionId, runState, activity: message });
  },

  // Terminal-specific surface a desktop webview cannot honour. Explicit no-ops
  // (never throws) so extensions keep working minus their TUI chrome.
  onTerminalInput: () => () => {},
  setWidget: () => {},
  setFooter: () => {},
  setHeader: () => {},
  setTitle: () => {},
  setEditorText: () => {},
  pasteToEditor: () => {},
  getEditorText: () => "",
  addAutocompleteProvider: () => {},
  setEditorComponent: () => {},
  getEditorComponent: () => undefined,
  rerenderMessage: () => {},
  refreshTranscript: () => {},
  getLinkClicksAvailable: () => false,
  getToolsExpanded: () => true,
  setToolsExpanded: () => {},
  theme: undefined,
  getAllThemes: async () => [],
  getTheme: async () => undefined,
  setTheme: async () => ({ success: false, error: "Themes are managed by The Orchestrator." }),

  custom: async () => {
    // A custom TUI component cannot be rendered in the desktop host. Surface an
    // explicit unsupported card instead of hanging or auto-confirming.
    return requestUi(
      {
        kind: "unsupported",
        description:
          "This extension requested a custom terminal component that The Orchestrator cannot display.",
      },
      "extension",
      undefined,
      () => undefined,
    );
  },
};
(created as any).setToolUIContext?.(uiContext, true);

/**
 * Give OMP's extension runner the same UI context and runtime actions its own
 * print/RPC/ACP modes install (`modes/runtime-init.ts`). Without this,
 * `ExtensionRunner.hasUI()` stays false and the TIER gate refuses every
 * prompt-tier tool with "requires approval but no interactive UI available"
 * instead of asking. Command-context actions (new session, branch, switch,
 * reload) are deliberately NOT provided: this worker owns exactly one session
 * file, and an extension command must not swap it out from under the engine.
 */
const extensionSends = new Set<Promise<unknown>>();
/** Commands of extensions that the user typed and that are still running. */
let extensionCommands = 0;
/** Such a command has something for the agent, so an answer that is ready is not the last word. */
function reopenAnswer(): void {
  if (extensionCommands && finalizer?.invalidateCandidate()) session.setAdvisorEnabled(false);
}
async function initializeExtensionRunner(): Promise<void> {
  const runner = session.extensionRunner;
  if (!runner) return;
  const [
    { runExtensionCompact, runExtensionSetModel },
    { getSessionSlashCommands },
    { computeSessionContextBreakdownWithSavings },
  ] = await Promise.all([
    import("@oh-my-pi/pi-coding-agent/extensibility/extensions/compact-handler"),
    import("@oh-my-pi/pi-coding-agent/extensibility/extensions/get-commands-handler"),
    import("@oh-my-pi/pi-coding-agent/session/context-usage-runtime"),
  ]);
  const track = (what: string, task: Promise<unknown>) => {
    extensionSends.add(task);
    task
      .catch((e) => err(`extension ${what} failed: ${String((e as Error)?.message ?? e)}`))
      .finally(() => extensionSends.delete(task));
  };
  // Typed on purpose: OMP builds a command's context from these and rejects
  // the whole prompt when one it needs is missing, as `getSkills` was after
  // 19.4.3. An addition upstream should fail the type check, not a command.
  const actions: ExtensionActions = {
    sendMessage: (message, options) => {
      if (options?.triggerTurn) reopenAnswer();
      track("sendMessage", session.sendCustomMessage(message, options));
    },
    sendUserMessage: (content, options) => {
      reopenAnswer();
      const task = session.sendUserMessage(content, options);
      track("sendUserMessage", task);
      return task;
    },
    appendEntry: (customType, data) => {
      sessionManager.appendCustomEntry(customType, data);
    },
    setLabel: (targetId, label) => {
      sessionManager.appendLabelChange(targetId, label);
    },
    getActiveTools: () => session.getEnabledToolNames(),
    getAllTools: () => session.getAllToolInfos(),
    setActiveTools: (names) => session.setActiveToolsByName(names),
    getCommands: () => getSessionSlashCommands(session),
    setModel: (model) => runExtensionSetModel(session, model),
    getThinkingLevel: () => session.thinkingLevel,
    setThinkingLevel: (level) => session.setThinkingLevel(level),
    getServiceTiers: () => session.serviceTierByFamily,
    setServiceTier: (family, tier) => session.setServiceTierFamily(family, tier),
    getSessionName: () => sessionManager.getSessionName(),
    setSessionName: async (name) => {
      await sessionManager.setSessionName(name, "user");
    },
  };
  const contextActions: ExtensionContextActions = {
    getModel: () => session.model,
    isIdle: () => !session.isStreaming,
    abort: () => session.abort({ reason: OMP.USER_INTERRUPT_LABEL }),
    hasPendingMessages: () => session.queuedMessageCount > 0,
    // The engine owns this worker's lifetime; an extension cannot end it.
    shutdown: () => {},
    getContextUsage: () => session.getContextUsage(),
    getContextBreakdown: () => computeSessionContextBreakdownWithSavings(session),
    getSystemPrompt: () => session.systemPrompt,
    getSkills: () => session.skills,
    setSkillHidden: (name, hidden) => session.setSkillHidden(name, hidden),
    runEphemeralTurn: (args) => session.runEphemeralTurn(args),
    compact: (instructionsOrOptions) => runExtensionCompact(session, instructionsOrOptions),
  };
  runner.initialize(actions, contextActions, undefined, uiContext, "rpc");
  runner.onError((e) => err(`extension error: ${JSON.stringify(e)}`));
  await runner.emit({ type: "session_start" });
}
try {
  await initializeExtensionRunner();
} catch (e) {
  // Without the runner the tier gate still fails closed (refuses), so this
  // degrades to the old behaviour rather than to unprompted tools.
  err(`extension runner initialization failed: ${String(e)}`);
}

// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------

const mapper = new EventMapper({
  sessionId: boot.sessionId,
  onRunState: reportActivity,
  sourceEntryId(message) {
    const leaf = sessionManager.getLeafEntry();
    return leaf?.type === "message" && leaf.message === message ? leaf.id : undefined;
  },
});

/** Messages the user sent that OMP does not report as one: skills, own commands. */
let typedMessages = 0;
function emitTyped(text: string, sentId?: string): void {
  emit({
    type: "user.message",
    sessionId: boot.sessionId,
    messageId: `${boot.sessionId}:typed${++typedMessages}`,
    text,
    sentId,
  });
}

const sentTexts = new SentTexts();
/**
 * Give OMP a message. Of a skill or an own command it reports something other
 * than what the user typed, or nothing.
 */
async function sendToAgent(
  { text, images, id }: Omit<(typeof promptQueue)[number], "requestId">,
  options?: Parameters<typeof session.prompt>[1],
): Promise<boolean> {
  const asSkill = promptSkill(session, text, images);
  if (asSkill) {
    sentTexts.add({ text, expanded: text, id });
    return asSkill;
  }
  const own = isExtensionCommand(session, text);
  if (own) {
    emitTyped(text, id);
    // It may take its time, or ask something. Nothing said meanwhile depends on it.
    endHandover();
    extensionCommands += 1;
  }
  const sent = own
    ? undefined
    : sentTexts.add({ text, expanded: expandedCommand(session, text), id });
  const forwarded = await session
    .prompt(text, { ...options, images: images.length ? images : undefined })
    .finally(() => {
      if (own) extensionCommands -= 1;
    });
  // A command that had nothing to say to the agent.
  if (!forwarded && sent && sentTexts.drop(sent)) emitTyped(text, id);
  return forwarded;
}

/** Commands on screen whose message OMP has yet to store, by that message. */
const unnoted = new Map<unknown, string>();

/** Note in the session what was typed, for whoever opens it later. */
function noteTyped(): void {
  if (!unnoted.size) return;
  for (const entry of sessionManager.getEntries()) {
    const text = entry.type === "message" ? unnoted.get(entry.message) : undefined;
    if (text === undefined || entry.type !== "message") continue;
    unnoted.delete(entry.message);
    const note: TypedNote = { entryId: entry.id, text };
    sessionManager.appendCustomEntry(TYPED_ENTRY_TYPE, note);
  }
}

// --- streaming coalescing -------------------------------------------------
const textBuf = new Map<string, string>();
const thinkBuf = new Map<string, string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flush(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  for (const [messageId, delta] of textBuf) {
    if (delta) emit({ type: "assistant.text", sessionId: boot.sessionId, messageId, delta });
  }
  textBuf.clear();
  for (const [messageId, delta] of thinkBuf) {
    if (delta) emit({ type: "assistant.thinking", sessionId: boot.sessionId, messageId, delta });
  }
  thinkBuf.clear();
}

function scheduleFlush(): void {
  if (!flushTimer) flushTimer = setTimeout(flush, 33); // ~30fps
}

function emitUsage(): void {
  emit({
    type: "usage.update",
    sessionId: boot.sessionId,
    breakdown: usage.breakdown(boot.sessionId),
  });
}

/** Forward raw records upward so the engine-wide usage index can persist them. */
function shareRecords(records: UsageRecord[]): void {
  if (!records.length) return;
  const stamped = records.map((r) => ({ ...r, ompSessionId: ompSessionId || undefined }));
  emit({ type: "usage.records", sessionId: boot.sessionId, records: stamped });
}

function ingestAndShare(records: UsageRecord[]): void {
  const fresh = records.filter((r) => usage.ingest(r));
  if (fresh.length) {
    shareRecords(fresh);
    emitUsage();
  }
}

function emitContext(): void {
  const ctx = contextUsageOf(session);
  if (ctx) emit({ type: "context.update", sessionId: boot.sessionId, context: ctx });
}

let lastFastMode = "";
function emitFastMode(force = false): void {
  const state = fastModeState(session);
  const key = JSON.stringify(state);
  if (!force && key === lastFastMode) return;
  lastFastMode = key;
  emit({ type: "session.fastMode", sessionId: boot.sessionId, ...state });
}

/** Turn fast mode on or off for the current model. False when it has none. */
function applyFastMode(enabled: boolean): boolean {
  const ok = session.setFastMode(enabled);
  emitFastMode(true);
  return ok;
}

/**
 * Turn slow mode on or off for the current model. False when it has none.
 *
 * OpenAI/Google: upstream's `setSlowMode` selects the session's `flex` tier,
 * which OMP records in the session file only. Direct Anthropic: upstream's
 * `setSlowMode` writes `cfgProvidersAnthropicSlowMode` to the global layer, which
 * PERSISTS `providers.anthropic.slowMode` to the user's global config.yml —
 * something this app never does. That branch is reproduced here with a
 * runtime-only override plus the same lane accept/stop upstream performs.
 */
function applySlowMode(enabled: boolean): boolean {
  const s: any = session;
  const model = s.model;
  if (!session.isSlowModeSupported()) return false;
  if (model?.provider === "anthropic") {
    try {
      settingsOverride.overrideVerified("providers.anthropic.slowMode", enabled ? "auto" : "off");
    } catch (e) {
      err(`slow mode override failed: ${String(e)}`);
      return false;
    }
    // Enter an already-offered (or user-stopped) low-priority window now, or
    // stop the active one — exactly what `/slow on|off` does upstream.
    const lane = s.getAnthropicSlowModeLane?.();
    try {
      if (enabled) lane?.accept?.();
      else lane?.stop?.("user");
    } catch (e) {
      err(`slow mode lane update failed: ${String(e)}`);
    }
    return true;
  }
  return Boolean(s.setSlowMode?.(enabled));
}

/** Slow-mode state for the current model; label is OMP's live Claude-lane status. */
function slowModeState(): { enabled: boolean; available: boolean; label?: string } {
  const s: any = session;
  const available = session.isSlowModeSupported();
  let label: string | undefined;
  try {
    label = s.getAnthropicSlowModeLabel?.() || undefined;
  } catch {
    label = undefined;
  }
  return {
    enabled: available && Boolean(s.isSlowModeEnabled?.()),
    available,
    label,
  };
}

let lastSlowMode = "";
function emitSlowMode(force = false): void {
  const state = slowModeState();
  const key = JSON.stringify(state);
  if (!force && key === lastSlowMode) return;
  lastSlowMode = key;
  emit({ type: "session.slowMode", sessionId: boot.sessionId, ...state });
}

function extendedContextEnabled(): boolean {
  try {
    return settingsOverride.read("extendedContext") === true;
  } catch {
    return false;
  }
}

function emitExtendedContext(): void {
  const window = Number((session as any).model?.contextWindow ?? 0);
  emit({
    type: "session.extendedContext",
    sessionId: boot.sessionId,
    enabled: extendedContextEnabled(),
    contextWindow: window > 0 ? window : undefined,
  });
}

/**
 * Fast and slow mode both select the model family's service tier, so turning
 * one on can turn the other off, and a model switch changes what either
 * means. Every change re-announces both, plus the effective context window.
 */
function emitModelModes(): void {
  emitFastMode(true);
  emitSlowMode(true);
  emitExtendedContext();
}

/** Switch the session to a model the user chose, and say so. */
async function switchModel(
  model: NonNullable<typeof session.model>,
  thinkingLevel?: Parameters<typeof session.setThinkingLevel>[0],
): Promise<string> {
  const key = `${model.provider}/${model.id}`;
  // OMP reports the switch while it happens; this one is the user's own
  // and is announced as such below.
  const previous = announcedModel;
  announcedModel = key;
  try {
    await session.setModel(model);
  } catch (e) {
    announcedModel = previous;
    throw e;
  }
  if (thinkingLevel) session.setThinkingLevel(thinkingLevel);
  emit({
    type: "session.model",
    sessionId: boot.sessionId,
    model: key,
    thinkingLevel: chosenThinkingLevel(),
    automatic: false,
  });
  emitModelModes();
  emitContext();
  return key;
}

/** Wait for OMP's async extended-context rebind to move the live window. */
async function settleContextWindow(before: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (Number((session as any).model?.contextWindow ?? 0) !== before) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// Re-announced when the path CHANGES, not just once: OMP re-homes a session
// into a new file when it cannot keep writing the original (another omp
// process holds it, or the file changed underneath). The host resumes from
// whatever path it was last told, so a stale one would revive the old copy.
let persistedPath: string | undefined;
function checkPersisted(): void {
  const sessionFile = (session as any).sessionFile ?? (sessionManager as any).getSessionFile?.();
  if (sessionFile && String(sessionFile) !== persistedPath) {
    persistedPath = String(sessionFile);
    ompSessionId = String((session as any).sessionId ?? ompSessionId);
    emit({
      type: "session.persisted",
      sessionId: boot.sessionId,
      ompSessionPath: String(sessionFile),
      ompSessionId,
    });
  }
}

/**
 * Refresh advisor usage and state.
 *
 * `PerAdvisorStat.cost` is cumulative (restored on resume from advisor
 * transcripts), but `PerAdvisorStat.tokens` is live-context only and resets
 * when the advisor compacts. Snapshots therefore REPLACE prior records rather
 * than adding to them.
 */
const lastAdvisorState = new Map<string, string>();

let advisorReviewInFlight = false;
const ADVISOR_CATCHUP_MS = 10 * 60_000;
/** How long a request waits for background work that no longer shows as running. */
const SETTLE_LIMIT_MS = Number(process.env.ORCHESTRATOR_SETTLE_LIMIT_MS) || 10 * 60_000;

/**
 * Open/close the review window, announcing every transition.
 *
 * The host cannot derive this from `advisor.state`: those are per-advisor and
 * only emitted on change, so the window's opening is invisible until some
 * advisor's runtime status happens to flip. This flag is the truth.
 */
function setAdvisorReview(active: boolean): void {
  if (advisorReviewInFlight === active) return;
  advisorReviewInFlight = active;
  emit({ type: "advisor.review", sessionId: boot.sessionId, active });
}

function refreshAdvisors(): void {
  let stats: any;
  try {
    stats = (session as any).getAdvisorStats?.();
  } catch {
    return;
  }
  if (!stats) return;

  const records = advisorUsageFromStats(usageCtx, stats);
  for (const record of records) {
    const sdkName = record.actorName ?? "";
    const reviewer = reviewOwners.get(sdkName);
    if (!reviewer) continue;
    record.actorId = `advisor:${reviewer.advisorId}`;
    record.actorName = reviewer.advisorName;
    // Each round owns a separate cumulative stream; grouping still uses the
    // stable configured advisor, so resets neither lose tokens nor add UI rows.
    record.key = usageKey({
      sessionId: usageCtx.sessionId,
      actorId: record.actorId,
      messageId: `cumulative:${sdkName}`,
    });
  }
  ingestAndShare(records);

  for (const per of stats.advisors ?? []) {
    const sdkName = String(per?.name ?? "");
    if (!activeReviewNames.has(sdkName)) continue;
    const reviewer = reviewOwners.get(sdkName);
    if (!reviewer) continue;
    const name = reviewer.advisorName;
    const id = reviewer.advisorId;
    const cfg = advisors.get(id);
    // Fault states win outright. Otherwise the REVIEW WINDOW decides, not
    // `status === "running"`: an advisor that was just handed the turn can
    // still report its pre-review status for a beat (or not be enumerated at
    // all on cold spin-up), which used to publish a bogus "idle" mid-review.
    const state =
      cfg?.enabled === false
        ? "disabled"
        : per?.status === "paused"
          ? "paused"
          : per?.status === "quota_exhausted"
            ? "quota-exhausted"
            : per?.status === "no_model"
              ? "no-model"
              : per?.status === "error"
                ? "failed"
                : advisorReviewInFlight
                  ? "reviewing"
                  : "idle";

    // Polled on a timer while advisors review asynchronously; only state
    // CHANGES are emitted so the transcript is not spammed with idle ticks.
    if (lastAdvisorState.get(id) === state) continue;
    lastAdvisorState.set(id, state);

    emit({
      type: "advisor.state",
      sessionId: boot.sessionId,
      advisorId: id,
      advisorName: name,
      state,
      model: per?.model?.id ? String(per.model.id) : cfg?.model,
    });

    // An advisor's own quota failure must not make the session look dead.
    if (state === "quota-exhausted" || state === "failed" || state === "no-model") {
      emit({
        type: "advisor.failed",
        sessionId: boot.sessionId,
        advisorId: id,
        advisorName: name,
        error: {
          kind: state === "quota-exhausted" ? "provider-quota" : "model-unavailable",
          // The store prefixes "<name> advisor:", so no name here.
          message:
            state === "quota-exhausted"
              ? "Paused — usage limit reached for its configured model."
              : state === "no-model"
                ? "No resolvable model."
                : "Stopped after repeated failures — it will retry on your next message.",
          retryable: state === "quota-exhausted",
        },
        primaryUnaffected: true,
      });
    }
  }
}

// --- advisor cards delivered without events ----------------------------------
// OMP surfaces advisor advisories two ways. Idle ("preserved") cards arrive as
// message_start/message_end events the mapper handles. Mid-turn ("steered")
// cards — the normal path for blocker-driven revision cascades in the pinned
// OMP version — are appended straight into agent state with NO event at all. If
// they never reach the transcript, the fold that collapses superseded drafts
// has no advisor note to key on, and every revision renders as a full
// duplicate answer. Sweep agent state before mapping each event and surface
// unseen cards ourselves; a content key dedupes against the event path (and
// against compaction rewrites, which can replay old cards at new indices).
const surfacedAdvisorCards = new Set<string>();
let advisorCardsSeen = ((session as any)?.agent?.state?.messages ?? []).length;
function advisorCardKey(m: any): string {
  const c = typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "");
  return `${m?.timestamp ?? ""}:${c}`;
}
function isAdvisorCardMessage(m: any): boolean {
  return m?.role === "custom" && m?.customType === "advisor";
}
function sweepAdvisorCards(): void {
  const msgs: any[] = (session as any)?.agent?.state?.messages;
  if (!Array.isArray(msgs)) return;
  if (advisorCardsSeen > msgs.length) advisorCardsSeen = msgs.length; // compaction shrank history
  if (msgs.length === advisorCardsSeen) return;
  const fresh = msgs.slice(advisorCardsSeen);
  advisorCardsSeen = msgs.length;
  for (const m of fresh) {
    if (!isAdvisorCardMessage(m)) continue;
    const key = advisorCardKey(m);
    if (surfacedAdvisorCards.has(key)) continue;
    surfacedAdvisorCards.add(key);
    // emit() records the normalized finding with the active candidate revision.
    for (const o of mapper.mapAdvisorCard(m)) {
      flush();
      emit(o);
    }
  }
}

// --- dev-server preview ------------------------------------------------------
// Tool output announcing a local server (Vite's "Local: http://localhost:5173/",
// Next's "ready on http://localhost:3000", …) surfaces a preview pane in the
// UI. Normalized to a bare origin — path noise from curls to deep routes must
// not churn the pane — and re-emitted only on change. Requires an explicit
// port: "localhost" in prose without one is chatter, not a server.
const PREVIEW_URL_RE = /(https?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i;
let lastPreviewUrl: string | undefined;
function scanForPreviewUrl(text: string | undefined): void {
  if (!text?.includes("://")) return;
  const m = PREVIEW_URL_RE.exec(text);
  if (!m) return;
  const url = `${m[1].toLowerCase()}://localhost:${m[2]}/`;
  if (url === lastPreviewUrl) return;
  lastPreviewUrl = url;
  emit({ type: "session.preview", sessionId: boot.sessionId, url });
}

session.subscribe((ev: any) => {
  if (ev?.type === "agent_start") {
    endHandover();
    agentRuns += 1;
    session.prepareForHeadlessAdvisorDrain();
    if (stopped || finalizer?.current?.answer) {
      session.clearQueue({ forInterrupt: true });
      void session.abort({ reason: OMP.USER_INTERRUPT_LABEL });
      return;
    }
    if (!currentTurnId) beginTurn();
  }
  // Surface silently-steered advisor cards before this event's own items, so
  // a note lands ahead of the revision it triggered (see sweepAdvisorCards).
  sweepAdvisorCards();
  // The event path and the sweep must not both render the same card.
  if (
    (ev?.type === "message_end" || ev?.type === "message_start") &&
    isAdvisorCardMessage(ev.message)
  ) {
    const key = advisorCardKey(ev.message);
    if (ev.type === "message_start") return; // end carries the render
    if (surfacedAdvisorCards.has(key)) return;
    surfacedAdvisorCards.add(key);
  }
  if (ev?.type === "message_start") {
    const typed = typedSkillPrompt(ev.message);
    if (typed !== undefined) {
      flush();
      emitTyped(typed, sentTexts.take(typed)?.id);
      return;
    }
  }
  noteTyped();
  for (const o of mapper.map(ev)) {
    if (o.type === "session.model") continue; // announceModel reads the live session
    if (o.type === "session.state" && waitingForUser()) continue; // reportActivity keeps it
    if (o.type === "user.message") {
      const sent = sentTexts.take(o.text);
      o.sentId = sent?.id;
      if (sent && sent.text.trim() !== o.text.trim()) {
        o.text = sent.text;
        unnoted.set((ev as { message: unknown }).message, sent.text);
      }
    }
    toolRows.observe(o);
    if (
      o.type === "tool.start" &&
      o.toolName !== "submit_answer" &&
      finalizer?.invalidateCandidate()
    ) {
      session.setAdvisorEnabled(false);
    }
    if (o.type === "assistant.text") {
      textBuf.set(o.messageId, (textBuf.get(o.messageId) ?? "") + o.delta);
      scheduleFlush();
      continue;
    }
    if (o.type === "assistant.thinking") {
      thinkBuf.set(o.messageId, (thinkBuf.get(o.messageId) ?? "") + o.delta);
      scheduleFlush();
      continue;
    }
    if (o.type === "tool.update") scanForPreviewUrl(o.output);
    else if (o.type === "tool.end") scanForPreviewUrl(o.output);
    flush();
    emit(o);
  }

  if (ev?.type === "turn_end" && ev.message) {
    const rec = primaryUsageFromTurn(usageCtx, ev.message, "live-event");
    if (rec) ingestAndShare([rec]);
    refreshAdvisors();
    emitContext();
    checkPersisted();
  }
  // A model loop stopped: `agent_end` closes the run, `agent_pause` (OMP 18.21+)
  // is a loop that stopped while background work can still resume the run.
  if (ev?.type === "agent_end" || ev?.type === "agent_pause") {
    flush();
    refreshAdvisors();
    emitUsage();
    emitContext();
    // Both follow what the provider just did: a plan without the fast tier is
    // served at normal speed, a Claude limit starts its low-priority stage.
    emitFastMode();
    emitSlowMode();
    checkPersisted();
  }
  // Upstream model switches (fallbacks, rollbacks) change what fast/slow mode
  // and the context window mean for this session.
  if (
    ev?.type === "model_changed" ||
    ev?.type === "retry_fallback_applied" ||
    ev?.type === "retry_fallback_succeeded"
  ) {
    announceModel(ev.type === "retry_fallback_applied" ? "fallback" : "upstream");
    emitModelModes();
    emitContext();
  }
});

// Advisors review ASYNCHRONOUSLY after turns settle, so their usage and
// state changes cannot be captured from turn events alone. Poll while any
// advisor is configured; refreshAdvisors only emits on change.
setInterval(() => {
  if (advisors.size > 0 || (session as any).isAdvisorActive?.()) refreshAdvisors();
}, 5_000).unref?.();

// ---------------------------------------------------------------------------
// Background jobs: dev servers and commands the agent left running
// ---------------------------------------------------------------------------

watchJobs(session, (jobs) => emit({ type: "jobs.update", sessionId: boot.sessionId, jobs }));

// ---------------------------------------------------------------------------
// Idle hibernation
//
// A parked session holds ~350MB with nothing to do, and nothing else ever
// reclaims it — fifteen open sessions is 6GB. After a long idle the worker
// parks itself: it announces session.hibernated (the UI keeps the transcript
// and resumes from the persisted file on the next prompt) and exits cleanly.
// ---------------------------------------------------------------------------

/**
 * Dispose the session, then exit. The deadline guarantees we exit even if
 * dispose hangs on a wedged MCP server — an orphaned worker at ~350MB holding
 * the session file open is worse than a bounded exit.
 */
async function disposeAndExit(): Promise<void> {
  leaving = true;
  if (ownedRun) {
    stopped = true;
    promptQueue.length = 0;
    finalizer?.stop("Worker exited before finalization. Resume explicitly.");
  }
  setTimeout(() => process.exit(0), 3_000).unref?.();
  try {
    await endSession();
  } catch {
    /* exiting anyway */
  }
  process.exit(0);
}

/** Dev servers go first: disposing makes OMP forget them, not end them. */
async function endSession(): Promise<void> {
  await stopBackgroundCommands(session);
  await session.dispose();
}

function maybeHibernate(): void {
  if (leaving || IDLE_HIBERNATE_MS === 0) return;
  if (ownedRun || promptQueue.length || pendingSubagents.size) return;
  // Exiting would end a dev server, or lose work that is still running.
  if (runningJobs(session).length) return;
  const parked =
    (runState === "idle" || runState === "completed") &&
    pendingApprovals.size === 0 &&
    pendingUi.size === 0 &&
    !advisorReviewInFlight;
  if (!parked || Date.now() - lastActivityMs < IDLE_HIBERNATE_MS) return;
  // Never hibernate a session that has nothing on disk to resume from. OMP
  // names the file at once, but writes it with the first request.
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionFile || !sessionManager.isSessionOnDisk()) return;
  emit({
    type: "session.hibernated",
    sessionId: boot.sessionId,
    ompSessionPath: sessionFile,
  });
  void disposeAndExit();
}
setInterval(maybeHibernate, Math.min(60_000, IDLE_HIBERNATE_MS || 60_000)).unref?.();

// ---------------------------------------------------------------------------
// Subagent channels (see task/types.ts upstream)
// ---------------------------------------------------------------------------

const subagentToolCalls = new Map<string, number>();
const subagentStartMs = new Map<string, number>();

if (eventBus) {
  eventBus.on("task:subagent:lifecycle", (data: any) => {
    const id = String(data?.id ?? "");
    if (!id) return;
    if (data.status === "started") {
      pendingSubagents.add(id);
      subagentStartMs.set(id, Date.now());
      subagentToolCalls.set(id, 0);
      emit({
        type: "subagent.start",
        sessionId: boot.sessionId,
        subagentId: id,
        label: String(data.description ?? data.agent ?? "Subagent"),
        agent: data.agent ? String(data.agent) : undefined,
        agentSource: data.agentSource ? String(data.agentSource) : undefined,
        parentToolCallId: data.parentToolCallId ? String(data.parentToolCallId) : undefined,
        startedAt: new Date().toISOString(),
      });
    } else {
      pendingSubagents.delete(id);
      emit({
        type: "subagent.end",
        sessionId: boot.sessionId,
        subagentId: id,
        ok: data.status === "completed",
        durationMs: Date.now() - (subagentStartMs.get(id) ?? Date.now()),
        toolCalls: subagentToolCalls.get(id) ?? 0,
        error:
          data.status === "failed"
            ? "Subagent failed."
            : data.status === "aborted"
              ? "Subagent aborted."
              : undefined,
      });
    }
  });

  eventBus.on("task:subagent:progress", (data: any) => {
    const p = data?.progress;
    if (!p?.id) return;
    subagentToolCalls.set(String(p.id), Number(p.toolCount ?? 0));
    emit({
      type: "subagent.update",
      sessionId: boot.sessionId,
      subagentId: String(p.id),
      toolCalls: Number(p.toolCount ?? 0),
      activity: p.lastIntent ? String(p.lastIntent) : undefined,
      currentTool: p.currentTool ? String(p.currentTool) : undefined,
      tokens: Number.isFinite(p.tokens) ? Number(p.tokens) : undefined,
      cost: Number.isFinite(p.cost) ? Number(p.cost) : undefined,
      contextTokens: Number.isFinite(p.contextTokens) ? Number(p.contextTokens) : undefined,
      contextWindow: Number.isFinite(p.contextWindow) ? Number(p.contextWindow) : undefined,
    });
  });

  // Raw per-subagent event stream: the authoritative source for subagent usage
  // attribution (full token splits per provider response).
  eventBus.on("task:subagent:event", (data: any) => {
    const id = String(data?.id ?? "");
    const ev = data?.event;
    if (!id || !ev) return;
    if ((ev.type === "message_end" || ev.type === "turn_end") && ev.message?.usage) {
      const rec = subagentUsageFromMessage(usageCtx, id, ev.message);
      if (rec) ingestAndShare([rec]);
    }
  });
}

// ---------------------------------------------------------------------------
// Advisors
// ---------------------------------------------------------------------------

async function applyAdvisors(list: AdvisorConfig[]): Promise<AdvisorConfig[]> {
  refreshAdvisors();
  session.setAdvisorEnabled(false);
  advisors.clear();
  for (const advisor of list) {
    advisors.set(advisor.id, advisor);
    emit({
      type: "advisor.state",
      sessionId: boot.sessionId,
      advisorId: advisor.id,
      advisorName: advisor.name,
      state: advisor.enabled ? "idle" : "disabled",
      model: advisor.model,
    });
  }
  return list;
}

/**
 * OMP notes carry their configured advisor name, but no request/revision.
 * A unique SDK roster per immutable review round turns that supported source
 * name into a durable ownership key. Old callbacks retain their OLD key even
 * when cancellation races delivery; they can never target the next request.
 */
function startReviewRound(requestId: string, revision: number, candidate?: string): void {
  refreshAdvisors();
  session.setAdvisorEnabled(false);
  activeReviewNames.clear();
  activeReviewOwner = { requestId, revision };
  unownedReviewNote = false;
  const enabled = [...advisors.values()].filter((advisor) => advisor.enabled);
  const configs = enabled.map((advisor) => {
    const sdkName = `review-${crypto.randomUUID()}`;
    const identity: ReviewerIdentity = {
      requestId,
      revision,
      advisorId: advisor.id,
      advisorName: advisor.name,
    };
    reviewOwners.set(sdkName, identity);
    activeReviewNames.add(sdkName);
    sessionManager.appendCustomEntry("orchestrator.review-owner", { sdkName, ...identity });
    return { ...toOmpAdvisor(advisor), name: sdkName };
  });
  const task = finalizer!.records.get(requestId)?.task;
  session.applyAdvisorConfigs(
    configs as never,
    [
      `Review only request ${requestId}, candidate revision ${revision}. Your findings remain owned by this snapshot even if later primary work appears.`,
      `Original request and intent updates:\n${task?.prompt ?? ""}`,
      candidate === undefined
        ? "This is the working revision; no answer has been submitted yet."
        : `The complete primary-authored candidate under review:\n${candidate}`,
      `Prior findings and primary dispositions:\n${JSON.stringify(task?.findings ?? [])}`,
    ].join("\n\n"),
  );
  session.setAdvisorEnabled(enabled.length > 0);
  session.prepareForHeadlessAdvisorDrain();
  sessionManager.flushSync();
}

if (advisors.size) await applyAdvisors([...advisors.values()]);

// OMP names sessions asynchronously — auto-title from the first prompt,
// /rename, extension renames. Forward every change as a session.title event
// so the sidebar updates live and the supervisor's summary stays current.
(sessionManager as any).onSessionNameChanged?.(() => {
  const name = (sessionManager as any).getSessionName?.();
  if (name) emit({ type: "session.title", sessionId: boot.sessionId, title: String(name) });
});

// Fast mode (provider priority tier): apply the launch preference, then report
// the actual state — resumed sessions restore their persisted tier, so the UI
// chip must reflect the session, not assume "off".
for (const [wanted, turnOn, name] of [
  [boot.fastMode, () => session.setFastMode(true), "Fast mode"],
  [boot.slowMode, () => applySlowMode(true), "Slow mode"],
] as const) {
  if (!wanted || turnOn()) continue;
  emit({
    type: "session.notice",
    sessionId: boot.sessionId,
    level: "warning",
    message: `${name} is not available for ${announcedModel ?? "this session's model"}, so it stays off.`,
    source: "model",
  });
}
emitModelModes();

// Resume/fork: seed the replay buffer with the persisted conversation so the
// host can render the history that predates this process. Seeded directly
// (not emitted) — the UI pulls it with session.transcript after creation.
if (boot.resumeSessionPath) {
  try {
    const entries = (sessionManager as any).getBranch?.() ?? [];
    for (const ev of replayEventsFromEntries(
      boot.sessionId,
      withTypedSkillPrompts(withTypedCommands(entries)),
    ))
      history.push(ev);
    restoreTasks(entries);
  } catch (e) {
    err(`resume replay failed: ${String(e)}`);
  }
  // The resumed session already holds the whole conversation, so its context
  // consumption is known NOW — surface it with the replayed transcript instead
  // of leaving the meter blank until the next turn runs.
  const ctx = contextUsageOf(session);
  if (ctx) history.push({ type: "context.update", sessionId: boot.sessionId, context: ctx });
}

// OMP starts on another model when the session's own cannot be used. That is
// worth saying even though the chip already shows the model in use.
const modelNotice = replacedModelNotice(resumedModel, session) ?? created.modelFallbackMessage;
if (modelNotice) {
  emit({
    type: "session.notice",
    sessionId: boot.sessionId,
    level: "warning",
    message: modelNotice,
    source: "model",
  });
}

if (boot.unsaved) {
  emit({
    type: "session.notice",
    sessionId: boot.sessionId,
    level: "info",
    message: "There is no saved conversation for this session, so it starts empty.",
    source: "session",
  });
}

checkPersisted();

// Ready handshake for the supervisor.
out({
  protocolVersion: PROTOCOL_VERSION,
  workerReady: true,
  sessionId: boot.sessionId,
  pid: process.pid,
});

// ---------------------------------------------------------------------------
// Command loop
// ---------------------------------------------------------------------------
function restoreTasks(entries: SessionEntry[]): void {
  reviewOwners.clear();
  const records: StoredTask[] = [];
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === TASK_ENTRY_TYPE) {
      records.push(storedTaskSchema.parse(entry.data));
    } else if (entry.type === "custom" && entry.customType === "orchestrator.review-owner") {
      const { sdkName, ...identity } = reviewOwnerSchema.parse(entry.data);
      reviewOwners.set(sdkName, identity);
    }
  }
  finalizer!.restore(records);
  for (const record of finalizer!.records.values()) evidenceTracker.restore(record.task.evidence);
}

/**
 * Finalize a request whose run is over and say how it ended. A provider
 * failure ends it too, unless the answer was already staged (the failure then
 * only cost the closing remark) or background work can still wake the agent.
 */
async function settleRequest(
  before: ReturnType<typeof session.getLastAssistantMessage>,
  finalize: () => Promise<void>,
): Promise<Extract<RunState, "completed" | "interrupted" | "error">> {
  const over =
    runFailure(session, before) !== undefined &&
    !finalizer!.hasCandidate &&
    pendingSubagents.size === 0 &&
    stoppedJobs.size === 0 &&
    !hasPendingWork(session, preexistingJobs);
  if (!stopped && !over) await finalize();
  if (stopped || finalizer!.current?.phase === "interrupted") return "interrupted";
  const failure = runFailure(session, before);
  if (failure === undefined || finalizer!.current?.answer) return "completed";
  failRequest(new Error(failure));
  return "error";
}

/**
 * Jobs the user stopped that the agent has not heard about. OMP does not count
 * a job as running from the moment it is told to stop, which can be a while
 * before it ends and the agent wakes. The request must not close in between.
 */
const stoppedJobs = new Set<string>();

function stopJob(jobId: string): boolean {
  const job = cancelJob(session, jobId);
  if (!job) return false;
  if (!ownedRun || stopped || !holdsOwnerRun(job) || preexistingJobs.has(jobId)) return true;
  const requestId = finalizer!.currentId;
  const tell = async () => {
    await job.promise;
    // OMP reports the end of a command that was left running with `&`. For all
    // others it takes it that whoever stopped them knows.
    if (job.origin === "shellChild" || stopped || finalizer!.currentId !== requestId) return;
    await session.sendCustomMessage(
      {
        customType: "orchestrator.job-stopped",
        content: `The user stopped background job ${jobId} (${backgroundJob(job).label}). It gave no result. Do not start it again unless the user asks. Finish the request without it.`,
        display: false,
        attribution: "agent",
        details: { requestId, jobId },
      },
      { triggerTurn: true, deliverAs: "aside" },
    );
  };
  stoppedJobs.add(jobId);
  tell()
    .catch((e) => err(`the agent was not told that ${jobId} stopped: ${e?.message ?? e}`))
    .finally(() => stoppedJobs.delete(jobId));
  return true;
}

function failRequest(error: unknown): void {
  // Said already, when a steering message could not be sent and the run it was
  // meant for now ends as well.
  if (finalizer!.current?.phase === "error") return;
  const failure = classifyError(error);
  finalizer!.fail(failure.message);
  emit({ type: "session.failed", sessionId: boot.sessionId, error: failure });
}

/** How often Stop was pressed, for a request that is still being prepared. */
let stops = 0;

/** `/compact` or `/reload` at work. Requests sent meanwhile start after it. */
let exclusiveCommand: Promise<void> | undefined;
let commandAbort: AbortController | undefined;

/**
 * Run one of OMP's own commands for the user. It is not a request: nothing is
 * asked of the agent, so there is no task and no answer to wait for. What it
 * has to say comes as a notice.
 */
async function runCommand(command: BuiltinCommand): Promise<{ ok: boolean }> {
  const abort = new AbortController();
  const host: CommandHost = {
    session,
    signal: abort.signal,
    setModel: async (model, thinkingLevel) => {
      await switchModel(model, thinkingLevel);
    },
    setFastMode: applyFastMode,
    setSlowMode: applySlowMode,
    fastMayUseApiKey: () => fastModeState(session).mayUseApiKey,
  };
  const before = runState;
  if (command.exclusive) {
    commandAbort = abort;
    // It can take a minute and involve a model. Being busy also offers Stop.
    setRunState(
      "thinking",
      command.name === "compact" ? "Compacting the conversation" : "Reloading",
    );
  }
  let result: CommandResult;
  try {
    result = await runBuiltinCommand(command, host);
  } catch (e) {
    result = { message: `/${command.name} failed: ${classifyError(e).message}`, failed: true };
  }
  if (command.exclusive) {
    commandAbort = undefined;
    // Stop has already said how it ended.
    if (runState === "thinking") setRunState(before);
  }
  if (result.message && !abort.signal.aborted) {
    emit({
      type: "session.notice",
      sessionId: boot.sessionId,
      level: result.failed ? "warning" : "info",
      message: result.message,
      source: "command",
    });
  }
  // `/model x:fast` sets the tier after the switch was announced.
  emitFastMode();
  emitSlowMode();
  emitContext();
  checkPersisted();
  if (result.prompt) startRequest({ text: result.prompt, images: [] });
  return { ok: !result.failed && !abort.signal.aborted };
}

/** `/compact` and `/reload` run alone: throws while something else is going on. */
function assertMayRun(command: BuiltinCommand): void {
  if (command.exclusive && (ownedRun || exclusiveCommand || session.isStreaming)) {
    throw new Error(`Wait for the current work to finish, then use /${command.name}.`);
  }
}

function startCommand(command: BuiltinCommand): ReturnType<typeof runCommand> {
  const run = runCommand(command).catch((error) => {
    settleCrash("slash command", error);
    return { ok: false };
  });
  if (command.exclusive) {
    exclusiveCommand = run.then(() => {
      exclusiveCommand = undefined;
    });
  }
  return run;
}

/**
 * OMP writes a new session's file with the first reply. Asked to, it does so
 * now, and an app that ends during that reply does not lose the request.
 */
async function saveSession(): Promise<void> {
  try {
    await sessionManager.ensureOnDisk();
  } catch (e) {
    // OMP tries again with the reply, and says so if that fails as well.
    err(`session could not be saved before the request: ${String(e)}`);
  }
}

/** Queue a user request and start on it unless one is running. */
function startRequest(message: Omit<(typeof promptQueue)[number], "requestId">): boolean {
  const busy = ownedRun || session.isStreaming;
  const requestId = finalizer!.create(message.text);
  promptQueue.push({ requestId, ...message });
  if (!busy) stopped = false;
  void runQueuedPrompts().catch((error) => settleCrash("request queue", error));
  return !busy;
}

/** The queue belongs to user requests, not OMP's same-request follow-up queue. */
async function runQueuedPrompts(): Promise<void> {
  if (ownedRun || stopped) return;
  ownedRun = true;
  try {
    await exclusiveCommand;
    while (promptQueue.length && !stopped) {
      const prompt = promptQueue.shift()!;
      finalizer!.activate(prompt.requestId);
      preexistingJobs.clear();
      for (const job of runningJobs(session)) preexistingJobs.add(job.id);
      beginTurn();
      setRunState("queued");
      const startedAt = Date.now();
      beginHandover();
      let outcome: Extract<RunState, "completed" | "interrupted" | "error"> = "completed";
      try {
        startReviewRound(prompt.requestId, 0);
        await session.sendCustomMessage(
          {
            customType: "orchestrator.request",
            content: `Active harness requestId: ${prompt.requestId}. Preserve this ID across revisions. At completion call submit_answer with a complete user-facing answer and explicit review dispositions.`,
            display: false,
            attribution: "agent",
            details: { requestId: prompt.requestId },
          },
          { triggerTurn: false },
        );
        if (stopped) break;
        const before = session.getLastAssistantMessage();
        const runs = agentRuns;
        // Otherwise a prompt OMP refuses to send, e.g. over a spending cap,
        // counts as sent.
        const forwarded = await sendToAgent(prompt, { throwOnDrop: true });
        endHandover();
        // A command may have asked the agent something without waiting for it.
        while (extensionSends.size) await Promise.allSettled(extensionSends);
        await session.waitForIdle();
        if (!stopped && !forwarded && agentRuns === runs) finalizer!.completeWithoutAnswer();
        else outcome = await settleRequest(before, () => finalizer!.finalize());
      } catch (error) {
        outcome = stopped || /abort/i.test(String(error)) ? "interrupted" : "error";
        if (outcome === "error") failRequest(error);
        else finalizer!.stop();
      } finally {
        flush();
        if (stopped) outcome = "interrupted";
        setRunState(outcome);
        emit({
          type: "session.finished",
          sessionId: boot.sessionId,
          runState: outcome,
          durationMs: Date.now() - startedAt,
        });
        currentTurnId = undefined;
        endHandover();
        sentTexts.clear();
        noteTyped();
        unnoted.clear();
        checkPersisted();
      }
    }
  } finally {
    runEnded();
  }
}

async function handle(req: any): Promise<unknown> {
  const s: any = session;
  // A request that crossed `session.hibernated` on its way here would be
  // accepted by a process that is about to exit, and lost with it.
  if (leaving && !req.type.startsWith("worker.")) {
    throw new Error(ASLEEP);
  }
  // Any host request is activity — the hibernation clock restarts.
  lastActivityMs = Date.now();
  switch (req.type) {
    case "session.prompt": {
      const busy = ownedRun || Boolean(s.isStreaming);
      if (busy && req.payload.whenBusy === "reject") throw new Error("Session is busy");

      const atts = Array.isArray(req.payload.attachments) ? req.payload.attachments : [];
      const typed = String(req.payload.text);
      const command =
        atts.length || callsOwnCommand(session, typed) ? undefined : parseBuiltinCommand(typed);
      if (command) {
        assertMayRun(command);
        emitTyped(typed, req.payload.messageId);
        void startCommand(command);
        return { accepted: true, mode: "started" };
      }

      // Attachments: images become real ImageContent the model can see
      // (loadImageInput handles resize/size caps/format quirks); other files
      // are referenced by path so the agent reads them with its own tools.
      const stopsBefore = stops;
      let promptText = typed;
      const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
      for (const a of atts) {
        if (a?.kind === "image" && a.path) {
          try {
            const { loadImageInput } = await import(
              "@oh-my-pi/pi-coding-agent/utils/image-loading"
            );
            const loaded = await loadImageInput({
              path: String(a.path),
              cwd: boot.projectPath,
              autoResize: true,
            });
            if (loaded) {
              images.push({ type: "image", data: loaded.data, mimeType: loaded.mimeType });
              continue;
            }
          } catch (e) {
            err("image attachment failed to load", { path: a.path, error: String(e) });
          }
          promptText += `\n\n[Attached image could not be loaded: ${a.path}]`;
        } else if (a?.path) {
          promptText += `\n\nAttached file: ${a.path}`;
        }
      }

      const deadline = Date.now() + PATIENCE_MS;
      const orDeadline = (settled: Promise<void>) =>
        Promise.race([settled, Bun.sleep(deadline - Date.now())]);
      // Stop answers before the run it ended has wound up. This one starts after it.
      if (stopped && ownedRun) {
        await orDeadline(new Promise((done) => onRunEnd.push(done)));
        if (stopped && ownedRun && stops === stopsBefore)
          throw new Error("What you stopped has not ended yet. Send this again in a moment.");
      }
      if (req.payload.whenBusy !== "queue")
        while (handover && Date.now() < deadline) await orDeadline(handover);
      if (!ownedRun) await saveSession();
      if (stops !== stopsBefore) throw new Error(CALLED_OFF.prompt);
      const message = { text: promptText, images, id: req.payload.messageId };
      const nowBusy = ownedRun || Boolean(s.isStreaming);
      if (nowBusy && req.payload.whenBusy === "reject") throw new Error("Session is busy");
      // During /compact the request that waits for it has not begun, so there
      // is nothing to steer yet.
      if (nowBusy && req.payload.whenBusy !== "queue" && !exclusiveCommand) {
        // An extension's command is code. Should it have something for the agent,
        // that reopens the answer: see `reopenAnswer`.
        if (!isExtensionCommand(session, promptText)) {
          finalizer!.steer(promptText);
          session.setAdvisorEnabled(false);
        }
        void sendToAgent(message, { streamingBehavior: "steer" }).catch(failRequest);
        return { accepted: true, mode: "steered" };
      }
      return { accepted: true, mode: startRequest(message) ? "started" : "queued" };
    }

    case "session.abort": {
      requireCap("abort", "aborting a running turn");
      stops += 1;
      stopped = true;
      promptQueue.length = 0;
      finalizer!.stop();
      cancelReview?.();
      commandAbort?.abort(OMP.USER_INTERRUPT_LABEL);
      session.clearQueue({ forInterrupt: true });
      session.setAdvisorEnabled(false);
      cancelRequiredJobs(session);
      session.prepareForHeadlessAdvisorDrain();
      setRunState("stopping");
      // Cancel any prompts blocked on user input, or the abort would hang
      // behind a dialog nobody can answer any more.
      for (const [id, p] of pendingApprovals) {
        pendingApprovals.delete(id);
        p.resolve({ cancelled: true });
      }
      for (const [id, p] of pendingUi) {
        pendingUi.delete(id);
        p.resolve({ value: undefined, cancelled: true });
      }
      await session.abort({ reason: OMP.USER_INTERRUPT_LABEL });
      setRunState("interrupted");
      return { aborted: true };
    }

    case "session.task.retryReview": {
      if (ownedRun || exclusiveCommand || session.isStreaming)
        throw new Error("Wait for the current run to settle before retrying review.");
      ownedRun = true;
      stopped = false;
      const requestId = String(req.payload.requestId);
      try {
        const before = session.getLastAssistantMessage();
        const retry = finalizer!.retry(requestId);
        void settleRequest(before, () => retry)
          .catch((error) => {
            failRequest(error);
            return "error" as const;
          })
          .then((settled) => {
            const outcome = stopped ? "interrupted" : settled;
            runEnded();
            currentTurnId = undefined;
            setRunState(outcome);
            emit({ type: "session.finished", sessionId: boot.sessionId, runState: outcome });
            if (!stopped)
              void runQueuedPrompts().catch((error) => settleCrash("request queue", error));
          });
      } catch (error) {
        runEnded();
        throw error;
      }
      return { accepted: true };
    }

    case "session.evidence.refresh":
      return { evidence: await finalizer!.refreshEvidence(String(req.payload.requestId)) };

    case "session.job.cancel":
      return { ok: stopJob(String(req.payload.jobId)) };

    case "session.compact": {
      requireCap("compact", "compaction");
      // The menu's way to type /compact. OMP would abort a running turn, and
      // the command it waits for, even when there is nothing to compact.
      const command = parseBuiltinCommand("/compact");
      if (!command) throw new Error("This version of OMP has no /compact.");
      try {
        assertMayRun(command);
      } catch (e) {
        emit({
          type: "session.notice",
          sessionId: boot.sessionId,
          level: "warning",
          message: String((e as Error)?.message ?? e),
          source: "command",
        });
        return { ok: false };
      }
      return startCommand(command);
    }

    case "session.rewindPoints": {
      const notes = typedNotes(sessionManager.getEntries());
      // OMP lists what an earlier rewind left behind as well.
      const current = new Set(sessionManager.getBranch().map((entry) => entry.id));
      const points = session.getUserMessagesForBranching().filter((p) => current.has(p.entryId));
      return {
        points: points.map((p) => ({ ...p, text: notes.get(p.entryId) ?? p.text })),
      };
    }

    case "session.rewind": {
      requireCap("navigateTree", "rewinding the conversation");
      if (ownedRun || exclusiveCommand || s.isStreaming)
        throw new Error("Stop the run before rewinding.");
      // navigateTree stays in the SAME session file and hands the target
      // message's text back for editing. Conversation-only: files on disk
      // keep whatever state the agent left them in.
      const entryId = String(req.payload.entryId);
      const typedText = typedNotes(sessionManager.getEntries()).get(entryId);
      const res = await session.navigateTree(entryId, { summarize: false });
      if (res.cancelled) return { cancelled: true };
      // The replay buffer describes a conversation that no longer exists —
      // rebuild it from the now-current branch so the host can rehydrate.
      history.length = 0;
      historyBase = 0;
      latestUpdate.clear();
      try {
        const entries = (sessionManager as any).getBranch?.() ?? [];
        for (const ev of replayEventsFromEntries(
          boot.sessionId,
          withTypedSkillPrompts(withTypedCommands(entries)),
        ))
          history.push(ev);
        restoreTasks(entries);
      } catch (e) {
        err(`post-rewind replay failed: ${String(e)}`);
      }
      const ctx = contextUsageOf(session);
      if (ctx) history.push({ type: "context.update", sessionId: boot.sessionId, context: ctx });
      // What is running was not rewound.
      const jobs = backgroundJobs(session);
      if (jobs.length) history.push({ type: "jobs.update", sessionId: boot.sessionId, jobs });
      let attachments: ReturnType<typeof saveImages> = [];
      try {
        attachments = saveImages(res.editorImages ?? []);
      } catch (e) {
        err(`rewound images could not be saved: ${String(e)}`);
      }
      return {
        cancelled: false,
        editorText: typedText ?? (res.editorText || undefined),
        attachments: attachments.length ? attachments : undefined,
      };
    }

    case "session.setFastMode": {
      // False when the model has no fast tier to turn on.
      const ok = applyFastMode(Boolean(req.payload.enabled));
      return { ok, enabled: session.isFastModeEnabled(), active: session.isFastModeActive() };
    }

    case "session.setModel": {
      requireCap("setModel", "changing the model on a live session");
      const m = resolveModel(String(req.payload.model));
      if (!m) return { ok: false, model: String(req.payload.model) };
      return { ok: true, model: await switchModel(m, req.payload.thinkingLevel || undefined) };
    }

    case "session.setSlowMode": {
      const ok = applySlowMode(Boolean(req.payload.enabled));
      emitModelModes();
      const state = slowModeState();
      return { ok, enabled: state.enabled, label: state.label };
    }

    case "session.setExtendedContext": {
      const enabled = Boolean(req.payload.enabled);
      const before = Number(s.model?.contextWindow ?? 0);
      try {
        settingsOverride.overrideVerified("extendedContext", enabled);
      } catch (e) {
        err(`extended context toggle failed: ${String(e)}`);
        emitExtendedContext();
        return { ok: false, enabled: extendedContextEnabled() };
      }
      // OMP rebinds the live model asynchronously after the setting flips.
      await settleContextWindow(before);
      emitExtendedContext();
      emitContext();
      const window = Number(s.model?.contextWindow ?? 0);
      return { ok: true, enabled, contextWindow: window > 0 ? window : undefined };
    }

    case "session.setTitle":
      try {
        // "user", not the default "auto": OMP re-titles auto-named sessions
        // (title.refreshOnReplan) and would overwrite a rename marked auto.
        s.setSessionName?.(String(req.payload.title), "user");
      } catch {
        /* cosmetic */
      }
      emit({ type: "session.title", sessionId: boot.sessionId, title: String(req.payload.title) });
      return { ok: true };

    case "session.setApprovalMode": {
      const mode = String(req.payload.mode) as ApprovalMode;
      if (!["always-ask", "write", "yolo"].includes(mode)) return { ok: false };
      try {
        applyApprovalSettings(mode);
      } catch (e) {
        // The tier gate did not accept the change. Keep the previous mode in
        // force everywhere (bridge and tier) rather than split them.
        err(`approval mode change failed: ${String(e)}`);
        try {
          applyApprovalSettings(approvalMode);
        } catch (restoreError) {
          err(`approval mode restore failed: ${String(restoreError)}`);
        }
        emit({
          type: "session.notice",
          sessionId: boot.sessionId,
          level: "error",
          message: `The approval mode could not be changed, so it stays at ${approvalMode}.`,
        });
        return { ok: false };
      }
      approvalMode = mode;
      // OMP decides which tools consult the bridge when it binds them, and
      // that depends on the mode; re-installing the bridge rebinds them.
      installClientBridge(session, clientBridge);
      // A mode change is a real security state change — it goes in the
      // transcript, loudest for the mode that stops asking.
      emit({
        type: "session.notice",
        sessionId: boot.sessionId,
        level: mode === "yolo" ? "warning" : "info",
        message:
          mode === "yolo"
            ? "Approval mode set to Full access — tools run without prompts, also on files outside the project. Your own OMP approval rules still ask."
            : mode === "write"
              ? "Approval mode set to Auto-accept edits — content edits run without prompts; commands, deletes and renames still ask."
              : "Approval mode set to Manual — every gated tool asks first.",
        source: "approval",
      });
      return { ok: true };
    }

    case "session.transcript": {
      const since = Number(req.payload?.sinceSequence ?? 0);
      const start = Math.max(0, since - historyBase);
      return { events: history.slice(start), sequence: historyBase + history.length };
    }

    case "session.advisors.set":
      if (ownedRun) throw new Error("Wait for the task to settle before changing its reviewers.");
      return { advisors: await applyAdvisors(req.payload.advisors ?? []) };

    case "session.advisors.get":
      return { advisors: [...advisors.values()] };

    case "approval.respond": {
      const p = pendingApprovals.get(String(req.payload.approvalId));
      if (!p) return { ok: false };
      pendingApprovals.delete(String(req.payload.approvalId));
      p.resolve({ optionId: String(req.payload.optionId) });
      return { ok: true };
    }

    case "extension.ui.respond": {
      const p = pendingUi.get(String(req.payload.requestId));
      if (!p) return { ok: false };
      pendingUi.delete(String(req.payload.requestId));
      p.resolve({ value: req.payload.value, cancelled: Boolean(req.payload.cancelled) });
      return { ok: true };
    }

    case "slash.list":
      return { commands: await listSlashCommands(session) };

    case "mcp.status":
      return { servers: mcpManager ? mcpServers(mcpManager) : [] };

    case "mcp.reconnect":
      return restartMcpServer(mcpManager, String(req.payload.server));

    case "usage.session":
      return { breakdown: usage.breakdown(boot.sessionId) };

    case "worker.ping":
      return {
        pid: process.pid,
        rssBytes: process.memoryUsage().rss,
        uptimeMs: Date.now() - startedAtMs,
        runState,
        pendingInteractions: pendingApprovals.size + pendingUi.size,
      };

    case "worker.shutdown":
      leaving = true;
      queueMicrotask(async () => {
        try {
          await endSession();
        } finally {
          process.exit(0);
        }
      });
      return { stopping: true };

    default:
      throw new Error(`worker cannot handle ${req.type}`);
  }
}

const decoder = new FrameDecoder();
const td = new TextDecoder();
const reader = Bun.stdin.stream().getReader();

// Crash handlers are registered at the top of this file, before boot awaits.

// A supervisor kill() lands here as SIGTERM. Dispose the session so MCP/LSP
// child processes are torn down with us instead of being orphaned.
process.on("SIGTERM", () => {
  void disposeAndExit();
});

// Requests run CONCURRENTLY: responses correlate by requestId, and awaiting
// each handler serially meant a stalled MCP reconnect queued session.abort
// and approval answers behind it — Stop did nothing exactly when needed.
function dispatch(req: any): void {
  void (async () => {
    try {
      const result = await handle(req);
      out({ protocolVersion: PROTOCOL_VERSION, requestId: req.requestId, ok: true, result });
    } catch (e) {
      const classified = classifyError(e);
      out({
        protocolVersion: PROTOCOL_VERSION,
        requestId: req.requestId,
        ok: false,
        error: (e as { kind?: string })?.kind
          ? { ...classified, kind: (e as any).kind }
          : classified,
      });
    }
  })();
}

while (true) {
  const { done, value } = await reader.read();
  if (done) break;
  const { frames, errors } = decoder.push(td.decode(value, { stream: true }));
  for (const msg of errors) err(`frame decode: ${msg}`);
  for (const f of frames) dispatch(f);
}

// stdin EOF: the supervisor went away.
await disposeAndExit();
