/**
 * Application state.
 *
 * The central rule: React state is a VIEW of engine state, never the runtime
 * itself. Unmounting a session's components must not stop its agent — so
 * transcripts live here, keyed by session id, and are updated by engine events
 * regardless of which session the user is looking at.
 */

import type {
  AdvisorConfig,
  AdvisorSeverity,
  AdvisorState,
  ApprovalMode,
  BackgroundJob,
  ContextUsage,
  DiscoveredSession,
  EngineErrorPayload,
  EngineStage,
  GitChanges,
  ModelInfo,
  OmpToolResult,
  ProductEvent,
  ProjectInfo,
  ProviderInfo,
  ProviderQuota,
  PublishedAnswer,
  RunState,
  SessionSummary,
  TaskPhase,
  TaskSnapshot,
  TodoTaskItem,
  ToolDetail,
  UsageBreakdown,
  UsageRecord,
} from "@orchestrator/protocol";
import { isActiveRunState, redactText } from "@orchestrator/protocol";
import { create } from "zustand";
import { basename, loadPrefs, type Prefs, type SessionPreset, savePrefs } from "./lib/prefs";

// ---------------------------------------------------------------------------
// Transcript items — the renderable form of the event stream
// ---------------------------------------------------------------------------

export type TranscriptItem = TranscriptItemBase & {
  /** Execution-run identity; not a user-request or publication boundary. */
  turnId?: string;
  /** Durable task identity across review and revision runs. */
  userTurnId?: string;
  /** Exact persisted OMP message entry, for sourced history navigation. */
  sourceEntryId?: string;
};

type TranscriptItemBase =
  | {
      kind: "user";
      id: string;
      text: string;
      attachments?: Array<{ kind: "image" | "file"; name: string; path?: string }>;
      /**
       * Pickup status for messages sent into a RUNNING turn (steer/queue):
       * "unread" until OMP actually injects the message into the conversation
       * (the worker echo), then "read". Absent on ordinary turn-starting
       * messages and on replayed history.
       */
      pickup?: "unread" | "read";
    }
  | {
      kind: "assistant";
      id: string;
      text: string;
      thinking: string;
      /** How long the model reasoned, when OMP measured it. */
      thinkingMs?: number;
      streaming: boolean;
    }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      args: Record<string, unknown>;
      output: string;
      state: "running" | "ok" | "error";
      /** The call returned but its command carries on; the result comes later. */
      background?: boolean;
      /** Held up by an approval the user has not answered yet. */
      awaiting?: boolean;
      error?: string;
      durationMs?: number;
      detail?: ToolDetail;
      /** Raw OMP result for the <omp-tool-view> renderer. */
      ompResult?: OmpToolResult;
    }
  | {
      kind: "advisor";
      id: string;
      advisorId: string;
      name: string;
      severity: AdvisorSeverity;
      text: string;
      at?: string;
    }
  | {
      kind: "subagent";
      id: string;
      subagentId: string;
      label: string;
      agent?: string;
      task?: string;
      model?: string;
      state: "running" | "done" | "error";
      toolCalls: number;
      activity?: string;
      currentTool?: string;
      tokens?: number;
      cost?: number;
      durationMs?: number;
      error?: string;
    }
  | {
      kind: "approval";
      id: string;
      approvalId: string;
      /** The tool call this holds up, when OMP says. */
      callId?: string;
      toolName: string;
      summary: string;
      detail?: string;
      options: Array<{ id: string; label: string; kind: "allow" | "allow-always" | "deny" }>;
      state: "pending" | "resolved" | "cancelled";
      resolution?: string;
    }
  | {
      kind: "interaction";
      id: string;
      requestId: string;
      extensionName: string;
      ui: Extract<ProductEvent, { type: "extension.ui.request" }>["ui"];
      state: "pending" | "resolved" | "cancelled";
    }
  | { kind: "system"; id: string; text: string; tone: "info" | "warn" | "error" }
  | {
      /** Legacy run-fate marker. Never authorizes answer publication. */
      kind: "turn-end";
      id: string;
      durationMs?: number;
      pending: boolean;
      /**
       * When the turn finished (ISO). Stamped at event receipt — live events
       * only; replayed history builds no turn-end markers, so a stale stamp
       * can't masquerade as recent.
       */
      at?: string;
    };

export interface SessionView {
  summary: SessionSummary;
  transcript: TranscriptItem[];
  tasks: Record<string, TaskSnapshot>;
  latestTaskId?: string;
  usage?: UsageBreakdown;
  context?: ContextUsage;
  advisors: AdvisorConfig[];
  advisorStates: Record<string, AdvisorState>;
  /**
   * The worker's own post-turn review window: true between the turn ending
   * and the advisors' backlog draining. Authoritative, unlike scanning
   * `advisorStates` — an advisor whose runtime has not been enumerated yet
   * emits no state at all, so an empty map is indistinguishable from "nobody
   * is reviewing" during exactly the window that matters.
   */
  advisorReviewActive: boolean;
  /** Pending interactions (approvals + extension UI) awaiting the user. */
  pendingInteractions: number;
  /** The agent's live todo list (full snapshot from the todo tool). */
  todoPhases?: Array<{ name: string; tasks: TodoTaskItem[] }>;
  /** What the agent left running, such as a dev server. */
  jobs?: BackgroundJob[];
  /** Name of the preset this session runs with (client-side bookkeeping). */
  presetName?: string;
  /** Approval mode the session runs with; undefined = always-ask. */
  approvalMode?: ApprovalMode;
  error?: EngineErrorPayload;
  /** Set when the worker died; the session can be resumed from persistence. */
  interrupted?: boolean;
  /** Local dev-server origin seen in tool output; offers the preview pane. */
  previewUrl?: string;
  /** The current model has a priority tier. Undefined until the worker says. */
  fastModeAvailable?: boolean;
  /** Fast mode may fall back to an API key here, billed per token. */
  fastMayUseApiKey?: boolean;
  /** The current model has a slow mode (flex / low-priority tier). */
  slowModeAvailable?: boolean;
  /** OMP's live Claude usage-limit status while slow mode matters. */
  slowModeLabel?: string;
  /** Last model a router reported serving in place of the requested one. */
  servedModel?: string;
  /** The live context window the worker reports for the current model. */
  liveContextWindow?: number;
}

/**
 * A half-typed prompt (and its attachments) parked while the user works in
 * another session. Keyed by session id, in-memory only — surviving a switch
 * is the point; surviving a relaunch is not (stale drafts resurrecting days
 * later would be worse than the blank composer).
 */
export interface ComposerDraft {
  text: string;
  attachments: Array<{ kind: "image" | "file"; name: string; path: string }>;
}

export type InspectorTab = "changes" | "files" | "usage" | "preview" | "history";

/** A file opened for preview in the inspector, from a clicked file link. */
export interface FilePreview {
  /** Absolute (or ~-prefixed) path of the file. */
  path: string;
  /** Project root, used for the breadcrumb display when the file is inside it. */
  projectPath?: string;
  /** 1-based line to highlight and scroll to. */
  line?: number;
}
export type MainView = "sessions" | "usage" | "settings" | "inbox";
export type SettingsSection = "general" | "presets" | "providers" | "mcp" | "engine" | "about";

export interface GlobalUsageState {
  records: UsageRecord[];
  breakdown: UsageBreakdown;
  fetchedAt: number;
}

interface AppState {
  // engine
  engineStage: EngineStage | "offline";
  engineError?: EngineErrorPayload;
  /** Live sign-in guidance from the engine (device codes, browser hand-off). */
  authNotice?: string;
  /** A question from the engine's login flow awaiting a typed answer. */
  authPrompt?: {
    promptId: string;
    provider: string;
    message: string;
    placeholder?: string;
    allowEmpty?: boolean;
    /** Mask what is typed. */
    secret?: boolean;
    /** A risk to accept: ask yes or no, not for text. */
    confirm?: boolean;
  };
  engineInfo?: {
    ompVersion: string;
    engineVersion: string;
    arch: string;
    protocolVersion: number;
    agentDir?: string;
  };

  // catalogue
  models: ModelInfo[];
  providers: ProviderInfo[];
  quotas: ProviderQuota[];

  // workspace
  projects: ProjectInfo[];
  discovered: DiscoveredSession[];
  sessions: Record<string, SessionView>;
  order: string[];
  visibleSessionId?: string;
  /**
   * Project folder of the session the user was viewing when they last left
   * for the home screen. `goHome` clears `visibleSessionId` before Home or the
   * New Session sheet mount, so this is how a new session defaults to the
   * folder the user was just working in.
   */
  lastProjectPath?: string;
  changes: Record<string, GitChanges>; // keyed by projectId
  /** The first message being written on the home screen, while another page is open. */
  homeDraft?: ComposerDraft & { approvalMode: ApprovalMode; projectPath?: string };
  /** The provider a sign-in is under way for. */
  signingIn?: string;
  /** Parked composer drafts, keyed by session id (see ComposerDraft). */
  drafts: Record<string, ComposerDraft>;
  /** Counts the times text was put back into a draft: the composer on screen reads it again. */
  draftRev: number;
  /** The same for the task on the home screen. */
  homeRev: number;
  /** Half-typed answers to questions from the agent, keyed by request id. */
  answerDrafts: Record<string, string>;
  /** Session files whose process is being started right now. */
  opening: string[];

  // global usage centre
  globalUsage?: GlobalUsageState;

  // local preferences / metadata (persisted to localStorage)
  prefs: Prefs;

  // ui
  mainView: MainView;
  /** Counts how often the user has come to a session or to the home screen. */
  moves: number;
  settingsSection: SettingsSection;
  inspectorTab: InspectorTab;
  inspectorOpen: boolean;
  /** File shown in the inspector's preview tab (set by clicking a file link). */
  filePreview?: FilePreview;
  sidebarOpen: boolean;
  paletteOpen: boolean;
  paletteMode: "commands" | "sessions";
  newSessionOpen: boolean;
  quitConfirm?: { running: number };
  /** Session id being renamed via the rename dialog (WKWebView has no prompt()). */
  renameTarget?: string;
  /** Project path being renamed (display alias only). */
  renameProjectTarget?: string;
  transcriptJump?: { sessionId: string; entryId: string };

  // updater
  updateAvailable?: { version: string; notes?: string };
  updateBusy: boolean;

  // actions
  setEngineStage(stage: EngineStage | "offline"): void;
  setEngineError(e?: EngineErrorPayload): void;
  setAuthNotice(notice?: string): void;
  setAuthPrompt(prompt?: AppState["authPrompt"]): void;
  setEngineInfo(i: AppState["engineInfo"]): void;
  setCatalogue(models: ModelInfo[], providers: ProviderInfo[]): void;
  setQuotas(q: ProviderQuota[]): void;
  addProject(p: ProjectInfo): void;
  setDiscovered(d: DiscoveredSession[]): void;
  setChanges(projectId: string, c: GitChanges): void;
  setGlobalUsage(u: GlobalUsageState): void;
  addSession(
    s: SessionSummary,
    advisors: AdvisorConfig[],
    opts?: {
      resumed?: boolean;
      /** Open its page. On unless it is false. */
      show?: boolean;
    },
  ): void;
  /** A session whose process was gone has a new one, with this account of the conversation. */
  sessionWoke(
    id: string,
    summary: SessionSummary,
    advisors: AdvisorConfig[],
    history: ProductEvent[],
  ): void;
  removeSession(id: string): void;
  /** Drag reorder: move one session next to another in the sidebar. */
  moveSession(dragId: string, targetId: string): void;
  select(id: string): void;
  /** Clear a session's unread flag without navigating to it. */
  markRead(id: string): void;
  apply(e: ProductEvent): void;
  hydrateTranscript(sessionId: string, events: ProductEvent[]): void;
  updatePrefs(patch: Partial<Prefs>): void;
  addPreset(p: SessionPreset): void;
  /** Save a preset under a new name. It keeps its place, its default mark and its sessions. */
  renamePreset(from: string, preset: SessionPreset): void;
  removePreset(name: string): void;
  setMainView(v: MainView): void;
  /** Open Settings, on a given section when something links straight to it. */
  openSettings(section?: SettingsSection): void;
  setInspectorTab(t: InspectorTab): void;
  toggleInspector(): void;
  /** Open a file in the inspector preview pane (opens the inspector if closed). */
  openFilePreview(p: FilePreview): void;
  closeFilePreview(): void;
  toggleSidebar(): void;
  setPalette(open: boolean, mode?: "commands" | "sessions"): void;
  setNewSession(open: boolean): void;
  setQuitConfirm(q?: { running: number }): void;
  setRenameTarget(id?: string): void;
  setRenameProjectTarget(path?: string): void;
  setTranscriptJump(target?: { sessionId: string; entryId: string }): void;
  /** Show the no-session home screen, remembering the departed session's folder. */
  goHome(): void;
  /** Pin the folder the next new-session surface should open on. */
  setLastProjectPath(path: string): void;
  setHomeDraft(draft?: AppState["homeDraft"]): void;
  setSigningIn(provider?: string): void;
  /** Record which preset a session runs with (persisted by session path). */
  setSessionPreset(id: string, presetName?: string): void;
  /** Replace a session's advisor roster after the worker confirmed it. */
  setSessionAdvisors(id: string, advisors: AdvisorConfig[]): void;
  /** Record a session's approval mode (persisted by session path). */
  setSessionApproval(id: string, mode: ApprovalMode): void;
  /** Seed a session's usage breakdown fetched from the engine index. */
  setSessionUsage(id: string, breakdown: UsageBreakdown): void;
  setUpdateAvailable(u?: { version: string; notes?: string }): void;
  setUpdateBusy(busy: boolean): void;
  markAllInterrupted(reason: string): void;
  /** Roll back an optimistic transcript item (e.g. a send that failed). False when it is gone. */
  removeTranscriptItem(sessionId: string, itemId: string): boolean;
  /** Park or update a session's composer draft; empty drafts are dropped. */
  setDraft(sessionId: string, draft: ComposerDraft): void;
  clearDraft(sessionId: string): void;
  /** Put text back into a session's composer, before whatever was typed there since. */
  giveBack(sessionId: string, draft: ComposerDraft, after?: ComposerDraft): void;
  /** Put a task that could not be started back on the home screen. */
  giveBackHome(draft: NonNullable<AppState["homeDraft"]>): void;
  /** The files of a message that was shown before all of them were stored. */
  setItemAttachments(sessionId: string, itemId: string, files: ComposerDraft["attachments"]): void;
  setAnswerDraft(requestId: string, text?: string): void;
  setOpening(path: string, on: boolean): void;
}

/**
 * "Visible" for unread purposes means actually watched: the right session, not
 * covered by Settings or another page, AND a focused window — a finish while
 * the app is ⌘-Tabbed away must still mark unread (and notify).
 */
export function watched(
  s: Pick<AppState, "visibleSessionId" | "mainView">,
  sessionId: string,
): boolean {
  return s.visibleSessionId === sessionId && s.mainView === "sessions" && document.hasFocus();
}

/**
 * The worker names attached files to the agent in lines at the end of the
 * message, and the message comes back with them. Here they are attachments
 * again. `typed` is what the user wrote, without any such line.
 */
const ATTACHED =
  /(?:(?:^|\n\n)(?:Attached file: [^\n]*|\[Attached image could not be loaded: [^\n]*\]))+$/;

export function splitAttachments(message: string): ComposerDraft & { typed: string } {
  const at = message.search(ATTACHED);
  if (at < 0) return { typed: message, text: message, attachments: [] };
  const typed = message.slice(0, at);
  const lines = message.slice(at).split("\n\n").filter(Boolean);
  const files = lines.filter((l) => l.startsWith("Attached file: "));
  return {
    typed,
    text: [typed, ...lines.filter((l) => !files.includes(l))].filter(Boolean).join("\n\n"),
    attachments: files.map((l) => {
      const path = l.slice("Attached file: ".length);
      return { kind: "file", name: basename(path), path };
    }),
  };
}

let itemSeq = 0;
const nextId = () => `i${++itemSeq}`;

/**
 * Events can outrun the `sessions.create` response (the worker starts emitting
 * the moment it boots). Buffer them briefly and drain on addSession instead of
 * dropping them on the floor.
 */
const pendingEvents = new Map<string, ProductEvent[]>();
const PENDING_CAP = 500;
const takePending = (id: string): ProductEvent[] => {
  const events = pendingEvents.get(id) ?? [];
  pendingEvents.delete(id);
  return events;
};

export const useStore = create<AppState>((set, get) => ({
  engineStage: "starting",
  models: [],
  providers: [],
  quotas: [],
  projects: [],
  discovered: [],
  sessions: {},
  order: [],
  changes: {},
  drafts: {},
  draftRev: 0,
  homeRev: 0,
  answerDrafts: {},
  opening: [],
  prefs: loadPrefs(),
  mainView: "sessions",
  moves: 0,
  settingsSection: "general",
  inspectorTab: "usage",
  // Closed by default — clicking a file link or the toggle opens it.
  inspectorOpen: false,
  sidebarOpen: true,
  paletteOpen: false,
  paletteMode: "commands",
  newSessionOpen: false,
  updateBusy: false,

  setEngineStage: (engineStage) => set({ engineStage }),
  setEngineError: (engineError) => set({ engineError }),
  setAuthNotice: (authNotice) => set({ authNotice }),
  setAuthPrompt: (authPrompt) => set({ authPrompt }),
  setEngineInfo: (engineInfo) => set({ engineInfo }),
  setCatalogue: (models, providers) => {
    catalogNames.clear();
    for (const p of providers) if (p.displayName) catalogNames.set(p.name, p.displayName);
    set({ models, providers });
  },
  setQuotas: (quotas) => set({ quotas }),

  addProject: (p) =>
    set((s) => {
      const prefs = {
        ...s.prefs,
        recentProjects: [p.path, ...s.prefs.recentProjects.filter((x) => x !== p.path)].slice(
          0,
          12,
        ),
      };
      savePrefs(prefs);
      return s.projects.some((x) => x.projectId === p.projectId)
        ? { prefs }
        : { projects: [...s.projects, p], prefs };
    }),

  setDiscovered: (discovered) => set({ discovered }),
  setChanges: (projectId, c) => set((s) => ({ changes: { ...s.changes, [projectId]: c } })),
  setGlobalUsage: (globalUsage) => set({ globalUsage }),

  addSession: (summary, advisors, opts) => {
    set((s) => {
      // Brand-new sessions persist before the create response returns, so they
      // arrive here with a path too — they claim the TOP slot of their project
      // group. Only an explicit resume of a never-ordered session goes to the
      // end, so it doesn't leapfrog rows the user has placed deliberately.
      const path = summary.ompSessionPath;
      const prefs =
        path && !s.prefs.sessionOrder.includes(path)
          ? {
              ...s.prefs,
              sessionOrder: opts?.resumed
                ? [...s.prefs.sessionOrder, path].slice(-400)
                : [path, ...s.prefs.sessionOrder].slice(0, 400),
            }
          : s.prefs;
      if (prefs !== s.prefs) savePrefs(prefs);
      const id = summary.sessionId;
      const show = opts?.show !== false;
      return {
        sessions: {
          ...s.sessions,
          [id]: {
            summary,
            transcript: [],
            tasks: {},
            advisors,
            advisorStates: {},
            advisorReviewActive: false,
            pendingInteractions: 0,
            // Resumed sessions remember which preset and approval mode
            // they run with.
            presetName: path ? s.prefs.sessionPresetByPath[path] : undefined,
            approvalMode: path
              ? (s.prefs.sessionApprovalByPath[path] as ApprovalMode | undefined)
              : undefined,
          },
        },
        // Newest first: a fresh session belongs at the top of its project group.
        order: [id, ...s.order],
        visibleSessionId: show ? id : s.visibleSessionId,
        mainView: show ? "sessions" : s.mainView,
        prefs,
      };
    });
    for (const e of takePending(summary.sessionId)) get().apply(e);
  },

  sessionWoke: (id, summary, advisors, history) => {
    set((s) => {
      const v = s.sessions[id];
      if (!v) return {};
      const woken: SessionView = {
        summary: { ...summary, sessionId: id, unread: v.summary.unread },
        transcript: v.transcript,
        tasks: {},
        advisors,
        advisorStates: {},
        advisorReviewActive: false,
        pendingInteractions: 0,
        presetName: v.presetName,
        approvalMode: v.approvalMode,
      };
      return { sessions: { ...s.sessions, [id]: rebuild(woken, history) } };
    });
    // Most of what it said while it started is in the history as well.
    const told = new Set(history.map((e) => JSON.stringify(e)));
    for (const e of takePending(summary.sessionId))
      if (!told.has(JSON.stringify(e))) get().apply({ ...e, sessionId: id });
  },

  removeSession: (id) =>
    set((s) => {
      const sessions = { ...s.sessions };
      delete sessions[id];
      const order = s.order.filter((x) => x !== id);
      const drafts = { ...s.drafts };
      delete drafts[id];
      pendingEvents.delete(id);
      const answerDrafts = { ...s.answerDrafts };
      for (const i of s.sessions[id]?.transcript ?? [])
        if (i.kind === "interaction") delete answerDrafts[i.requestId];
      return {
        sessions,
        order,
        drafts,
        answerDrafts,
        // Order is newest-first, so the top row is the natural fallback.
        visibleSessionId: s.visibleSessionId === id ? order[0] : s.visibleSessionId,
      };
    }),

  moveSession: (dragId, targetId) =>
    set((s) => {
      const from = s.order.indexOf(dragId);
      const to = s.order.indexOf(targetId);
      if (from < 0 || to < 0 || from === to) return {};
      const order = [...s.order];
      order.splice(from, 1);
      // Dragging downward lands below the target, upward lands above it.
      const at = order.indexOf(targetId);
      order.splice(from < to ? at + 1 : at, 0, dragId);
      return { order };
    }),

  select: (id) =>
    set((s) => {
      const v = s.sessions[id];
      const moves = s.moves + 1;
      if (!v) return { visibleSessionId: id, mainView: "sessions", moves };
      // Selecting a session clears its unread flag. It does NOT touch the
      // engine — background runs continue untouched.
      return {
        visibleSessionId: id,
        mainView: "sessions",
        moves,
        sessions: { ...s.sessions, [id]: { ...v, summary: { ...v.summary, unread: false } } },
      };
    }),

  markRead: (id) =>
    set((s) => {
      const v = s.sessions[id];
      if (!v?.summary.unread) return {};
      return {
        sessions: { ...s.sessions, [id]: { ...v, summary: { ...v.summary, unread: false } } },
      };
    }),

  setMainView: (mainView) => {
    set((s) => {
      // Settings lies over the page. Closing it goes nowhere.
      const back =
        mainView === "sessions" && s.mainView !== "sessions" && s.mainView !== "settings";
      return { mainView, moves: s.moves + Number(back) };
    });
    // Back on the session's page, what finished behind another one is seen.
    const { visibleSessionId } = get();
    if (mainView === "sessions" && visibleSessionId) get().markRead(visibleSessionId);
  },
  openSettings: (section) =>
    set((s) => ({
      mainView: "settings",
      settingsSection: section ?? s.settingsSection,
      // The sheet can link here, and would otherwise cover the page.
      newSessionOpen: false,
    })),
  setInspectorTab: (inspectorTab) => set({ inspectorTab, inspectorOpen: true }),
  toggleInspector: () => set((s) => (inspectable(s) ? { inspectorOpen: !s.inspectorOpen } : {})),
  openFilePreview: (filePreview) =>
    set({ filePreview, inspectorTab: "preview", inspectorOpen: true }),
  closeFilePreview: () =>
    set((s) => ({
      filePreview: undefined,
      inspectorTab: s.inspectorTab === "preview" ? "changes" : s.inspectorTab,
    })),
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setPalette: (paletteOpen, paletteMode) =>
    set((s) => ({ paletteOpen, paletteMode: paletteMode ?? s.paletteMode })),
  setNewSession: (newSessionOpen) => set({ newSessionOpen }),
  setQuitConfirm: (quitConfirm) => set({ quitConfirm }),
  setRenameTarget: (renameTarget) => set({ renameTarget }),
  setRenameProjectTarget: (renameProjectTarget) => set({ renameProjectTarget }),
  setTranscriptJump: (transcriptJump) => set({ transcriptJump }),

  goHome: () =>
    set((s) => {
      const active = s.visibleSessionId ? s.sessions[s.visibleSessionId] : undefined;
      return {
        visibleSessionId: undefined,
        mainView: "sessions",
        moves: s.moves + 1,
        // A task that waits there was written for a folder of its own.
        lastProjectPath:
          s.homeDraft?.projectPath || active?.summary.projectPath || s.lastProjectPath,
      };
    }),
  setLastProjectPath: (projectPath) =>
    set((s) => ({
      lastProjectPath: projectPath,
      homeDraft: s.homeDraft && { ...s.homeDraft, projectPath },
    })),
  setHomeDraft: (homeDraft) => set({ homeDraft }),
  setSigningIn: (signingIn) => set({ signingIn }),

  setSessionPreset: (id, presetName) =>
    set((s) => {
      const v = s.sessions[id];
      if (!v) return {};
      // Persist by session path so the label survives relaunches.
      const path = v.summary.ompSessionPath;
      let prefs = s.prefs;
      if (path) {
        const map = { ...s.prefs.sessionPresetByPath };
        if (presetName) map[path] = presetName;
        else delete map[path];
        prefs = { ...s.prefs, sessionPresetByPath: map };
        savePrefs(prefs);
      }
      return { sessions: { ...s.sessions, [id]: { ...v, presetName } }, prefs };
    }),

  setSessionAdvisors: (id, advisors) =>
    set((s) => {
      const v = s.sessions[id];
      if (!v) return {};
      // Drop states for advisors no longer in the roster: a removed advisor
      // stuck at "reviewing" would keep the whole session looking busy
      // (advisorsReviewing scans values, not the current roster).
      const ids = new Set(advisors.map((a) => a.id));
      const advisorStates = Object.fromEntries(
        Object.entries(v.advisorStates).filter(([advisorId]) => ids.has(advisorId)),
      );
      return { sessions: { ...s.sessions, [id]: { ...v, advisors, advisorStates } } };
    }),

  setSessionApproval: (id, mode) =>
    set((s) => {
      const v = s.sessions[id];
      if (!v) return {};
      const path = v.summary.ompSessionPath;
      let prefs = s.prefs;
      if (path) {
        prefs = {
          ...s.prefs,
          sessionApprovalByPath: { ...s.prefs.sessionApprovalByPath, [path]: mode },
        };
        savePrefs(prefs);
      }
      return { sessions: { ...s.sessions, [id]: { ...v, approvalMode: mode } }, prefs };
    }),

  setSessionUsage: (id, breakdown) =>
    set((s) => {
      const v = s.sessions[id];
      // Live events are authoritative; this only fills an empty panel.
      if (!v || v.usage) return {};
      return { sessions: { ...s.sessions, [id]: { ...v, usage: breakdown } } };
    }),
  setUpdateAvailable: (updateAvailable) => set({ updateAvailable }),
  setUpdateBusy: (updateBusy) => set({ updateBusy }),

  updatePrefs: (patch) =>
    set((s) => {
      const prefs = { ...s.prefs, ...patch };
      savePrefs(prefs);
      return { prefs };
    }),

  addPreset: (p) =>
    set((s) => {
      // Same-name saves replace IN PLACE: the default preset falls back to
      // presets[0], so filter-then-append silently changed which preset every
      // future launch used.
      const at = s.prefs.presets.findIndex((x) => x.name === p.name);
      const presets =
        at >= 0 ? s.prefs.presets.map((x, i) => (i === at ? p : x)) : [...s.prefs.presets, p];
      const prefs = { ...s.prefs, presets };
      savePrefs(prefs);
      return { prefs };
    }),

  renamePreset: (from, preset) =>
    set((s) => {
      const moved = (name?: string) => (name === from ? preset.name : name);
      const prefs = {
        ...s.prefs,
        presets: s.prefs.presets
          .filter((x) => x.name === from || x.name !== preset.name)
          .map((x) => (x.name === from ? preset : x)),
        defaultPreset: moved(s.prefs.defaultPreset),
        sessionPresetByPath: Object.fromEntries(
          Object.entries(s.prefs.sessionPresetByPath).map(([k, v]) => [k, moved(v) ?? v]),
        ),
      };
      savePrefs(prefs);
      const sessions = Object.fromEntries(
        Object.entries(s.sessions).map(([k, v]) => [
          k,
          v.presetName === from ? { ...v, presetName: preset.name } : v,
        ]),
      );
      return { prefs, sessions };
    }),

  removePreset: (name) =>
    set((s) => {
      const presets = s.prefs.presets.filter((x) => x.name !== name);
      const prefs = {
        ...s.prefs,
        presets,
        // The home screen starts the first one when the default is gone.
        defaultPreset: s.prefs.defaultPreset === name ? presets[0]?.name : s.prefs.defaultPreset,
      };
      savePrefs(prefs);
      return { prefs };
    }),

  setDraft: (sessionId, draft) =>
    set((s) => {
      // The composer parks its text as it leaves, also for a session that was
      // just replaced or closed.
      if (!s.sessions[sessionId]) return {};
      if (!draft.text && draft.attachments.length === 0) {
        if (!s.drafts[sessionId]) return {};
        const drafts = { ...s.drafts };
        delete drafts[sessionId];
        return { drafts };
      }
      return { drafts: { ...s.drafts, [sessionId]: draft } };
    }),

  clearDraft: (sessionId) =>
    set((s) => {
      if (!s.drafts[sessionId]) return {};
      const drafts = { ...s.drafts };
      delete drafts[sessionId];
      return { drafts };
    }),

  giveBack: (sessionId, draft, after) => {
    window.dispatchEvent(new CustomEvent("orchestrator:park-draft"));
    set((s) => {
      if (!s.sessions[sessionId]) return {};
      const typed = s.drafts[sessionId];
      // Not once the user has gone on writing there.
      const follows =
        after && (typed?.text === after.text || typed?.text.startsWith(`${after.text}\n\n`));
      const before = follows ? after.text : "";
      const files = typed?.attachments ?? [];
      const at = follows ? after.attachments.length : 0;
      return {
        drafts: {
          ...s.drafts,
          [sessionId]: {
            text: [before, draft.text, typed?.text.slice(before.length).trimStart()]
              .filter((t) => t?.trim())
              .join("\n\n"),
            attachments: [...files.slice(0, at), ...draft.attachments, ...files.slice(at)],
          },
        },
        draftRev: s.draftRev + 1,
      };
    });
  },

  giveBackHome: (draft) =>
    set((s) => {
      const typed = s.homeDraft;
      return {
        homeDraft: {
          text: [draft.text, typed?.text].filter((t) => t?.trim()).join("\n\n"),
          attachments: [...draft.attachments, ...(typed?.attachments ?? [])],
          approvalMode: typed?.approvalMode ?? draft.approvalMode,
          projectPath: typed?.projectPath ?? draft.projectPath,
        },
        homeRev: s.homeRev + 1,
      };
    }),

  setItemAttachments: (sessionId, itemId, attachments) =>
    set((s) => {
      const v = s.sessions[sessionId];
      if (!v) return {};
      const transcript = v.transcript.map((i) =>
        i.kind === "user" && i.id === itemId ? { ...i, attachments } : i,
      );
      return { sessions: { ...s.sessions, [sessionId]: { ...v, transcript } } };
    }),

  setAnswerDraft: (requestId, text) =>
    set((s) => {
      if (s.answerDrafts[requestId] === text) return {};
      const answerDrafts = { ...s.answerDrafts };
      // An answer that was cleared is not the same as one that was never begun.
      if (text === undefined) delete answerDrafts[requestId];
      else answerDrafts[requestId] = text;
      return { answerDrafts };
    }),

  setOpening: (path, on) =>
    set((s) => ({
      opening: on ? [...s.opening, path] : s.opening.filter((p) => p !== path),
    })),

  removeTranscriptItem: (sessionId, itemId) => {
    const s = get();
    const v = s.sessions[sessionId];
    const transcript = v?.transcript.filter((i) => i.id !== itemId);
    if (!v || !transcript || transcript.length === v.transcript.length) return false;
    set({ sessions: { ...s.sessions, [sessionId]: { ...v, transcript } } });
    return true;
  },

  markAllInterrupted: (reason) =>
    set((s) => {
      const sessions: Record<string, SessionView> = {};
      for (const [id, v] of Object.entries(s.sessions)) {
        const task = activeTask(v);
        const unfinished =
          task &&
          !task.answer &&
          !["complete", "blocked", "interrupted", "error"].includes(task.phase);
        const active = isActiveRunState(v.summary.runState) || unfinished;
        const patched = settleDeadWorker(v);
        if (v.interrupted) {
          sessions[id] = patched;
          continue;
        }
        if (!active && v.summary.ompSessionPath) {
          // Nothing was cut short, but the process is gone all the same. Asleep
          // is exactly that state: the next message starts it again.
          sessions[id] = {
            ...patched,
            summary: { ...patched.summary, runState: "hibernated", activity: undefined },
          };
          continue;
        }
        sessions[id] = {
          ...patched,
          tasks: unfinished
            ? {
                ...patched.tasks,
                [task.requestId]: {
                  ...task,
                  phase: "interrupted",
                  reviewStatus: task.reviewStatus === "pending" ? "incomplete" : task.reviewStatus,
                  reviewDetail: reason,
                },
              }
            : patched.tasks,
          summary: {
            ...patched.summary,
            runState: "interrupted" as RunState,
            activity: undefined,
            taskPhase: unfinished ? "interrupted" : patched.summary.taskPhase,
          },
          interrupted: true,
          transcript: [
            ...patched.transcript,
            { kind: "system", id: nextId(), text: reason, tone: "error" },
          ],
        };
      }
      return { sessions };
    }),

  hydrateTranscript: (sessionId, events) => {
    const state = get();
    const view = state.sessions[sessionId];
    if (!view) return;
    set({ sessions: { ...state.sessions, [sessionId]: rebuild(view, events) } });
  },

  apply: (e) => {
    const state = get();
    const view = state.sessions[e.sessionId];
    if (!view) {
      const buf = pendingEvents.get(e.sessionId) ?? [];
      if (buf.length < PENDING_CAP) {
        buf.push(e);
        pendingEvents.set(e.sessionId, buf);
      }
      return;
    }

    const next = reduce(view, e, watched(state, e.sessionId));

    // A session persisting for the first time is a fresh creation: claim the
    // top slot in the persisted per-project ordering (resumes already have
    // their path and keep their place).
    if (e.type === "session.persisted") {
      let prefs = state.prefs;
      if (!prefs.sessionOrder.includes(e.ompSessionPath)) {
        prefs = {
          ...prefs,
          sessionOrder: [e.ompSessionPath, ...prefs.sessionOrder].slice(0, 400),
        };
      }
      // A preset chosen before the session had a path gets persisted now.
      if (view.presetName && prefs.sessionPresetByPath[e.ompSessionPath] !== view.presetName) {
        prefs = {
          ...prefs,
          sessionPresetByPath: {
            ...prefs.sessionPresetByPath,
            [e.ompSessionPath]: view.presetName,
          },
        };
      }
      // Same for an approval mode chosen pre-persistence.
      if (
        view.approvalMode &&
        prefs.sessionApprovalByPath[e.ompSessionPath] !== view.approvalMode
      ) {
        prefs = {
          ...prefs,
          sessionApprovalByPath: {
            ...prefs.sessionApprovalByPath,
            [e.ompSessionPath]: view.approvalMode,
          },
        };
      }
      // Remember which sessions are open in this app, so a relaunch keeps them
      // under their project group instead of "Closed".
      if (!prefs.openSessionPaths.includes(e.ompSessionPath)) {
        prefs = {
          ...prefs,
          openSessionPaths: [...prefs.openSessionPaths, e.ompSessionPath].slice(-100),
        };
      }
      if (prefs !== state.prefs) {
        savePrefs(prefs);
        set({ prefs });
      }
    }

    if (next === view) return;
    set({ sessions: { ...state.sessions, [e.sessionId]: next } });
    if (e.type === "approval.resolved") get().setAnswerDraft(e.approvalId, undefined);
  },
}));

// ---------------------------------------------------------------------------
// Event reducer
// ---------------------------------------------------------------------------

/** Find the LAST transcript index matching a predicate. */
export function lastIndex(t: TranscriptItem[], pred: (i: TranscriptItem) => boolean): number {
  for (let i = t.length - 1; i >= 0; i--) if (pred(t[i])) return i;
  return -1;
}

type UserItem = Extract<TranscriptItem, { kind: "user" }>;
/** A message the UI showed as it was sent, and the worker has not echoed yet. */
const unechoed = (i: TranscriptItem): i is UserItem => i.kind === "user" && /^u\d+$/.test(i.id);
/**
 * What tells two messages apart across the engine's account of them and the
 * UI's. The engine hides what looks like a credential.
 */
export const typedText = (i: { text: string }): string =>
  redactText(splitAttachments(i.text).typed).trim();

/** Rebuild a conversation from scratch by replaying the worker's authoritative history. */
function rebuild(view: SessionView, events: ProductEvent[]): SessionView {
  let next: SessionView = {
    ...view,
    summary: { ...view.summary, taskPhase: undefined, taskRequestId: undefined },
    transcript: [],
    tasks: {},
    latestTaskId: undefined,
    pendingInteractions: 0,
  };
  for (const e of events) next = reduce(next, e, true);
  // The engine knows the files of a message at best by kind.
  const files = new Map(
    view.transcript.flatMap((i) => (i.kind === "user" && i.attachments ? [[i.id, i]] : [])),
  );
  next.transcript = next.transcript.map((i) =>
    i.kind === "user" && files.has(i.id) ? { ...i, attachments: files.get(i.id)?.attachments } : i,
  );
  // A message still on its way is not in there yet, and the view has the only
  // copy. One that has arrived by now is there under the id it was sent with
  // or, once read back from the file, shows as one more of the same text.
  const taken = new Set(events.flatMap((e) => (e.type === "user.message" ? e.sentId : [])));
  const arrived = new Map<string, number>();
  const count = (i: UserItem, by: number) =>
    arrived.set(typedText(i), (arrived.get(typedText(i)) ?? 0) + by);
  for (const i of next.transcript) if (i.kind === "user") count(i, 1);
  for (const i of view.transcript) if (i.kind === "user" && !unechoed(i)) count(i, -1);
  const waiting = view.transcript.filter(unechoed).filter((i) => {
    if (!taken.has(i.id) && (arrived.get(typedText(i)) ?? 0) <= 0) return true;
    count(i, -1);
    return false;
  });
  const transcript = [...next.transcript, ...waiting];
  return {
    ...next,
    // Old answers are not news, and reading them here is not the user reading them.
    summary: { ...next.summary, unread: view.summary.unread },
    transcript,
    // Replay must not resurrect long-settled prompts as pending.
    pendingInteractions: transcript.filter(
      (i) => (i.kind === "approval" || i.kind === "interaction") && i.state === "pending",
    ).length,
  };
}

/**
 * Settle everything a session still shows as running or waiting once its
 * process is gone: no event will ever close it.
 */
function settleDeadWorker(v: SessionView): SessionView {
  let changed = false;
  const transcript = v.transcript.map((i): TranscriptItem => {
    if (i.kind === "turn-end" && i.pending) {
      changed = true;
      return { ...i, pending: false };
    }
    if ((i.kind === "tool" || i.kind === "subagent") && i.state === "running") {
      changed = true;
      return {
        ...i,
        state: "error" as const,
        error: "Interrupted.",
        ...(i.kind === "tool" ? { awaiting: false } : {}),
      } as TranscriptItem;
    }
    // The one that asked is gone, so nobody can take the answer.
    if ((i.kind === "approval" || i.kind === "interaction") && i.state === "pending") {
      changed = true;
      return { ...i, state: "cancelled" as const };
    }
    return i;
  });
  return {
    ...v,
    transcript: changed ? transcript : v.transcript,
    jobs: undefined,
    pendingInteractions: 0,
    advisorReviewActive: false,
    // Left open, a review would keep the session looking busy for good.
    advisorStates: Object.fromEntries(
      Object.entries(v.advisorStates).map(([id, state]) => [
        id,
        state === "reviewing" ? "idle" : state,
      ]),
    ) as SessionView["advisorStates"],
  };
}

/** Preserve request and source identity on both appends and authoritative replacements. */
function stampTurn(prev: SessionView, next: SessionView, e: ProductEvent): SessionView {
  if (next === prev || next.transcript === prev.transcript) return next;
  const transcript = next.transcript.map((item, index) => {
    if (item === prev.transcript[index]) return item;
    // A command that outlives its request still belongs to it, whatever is
    // running when its last output arrives.
    const keeps = item.kind === "tool" || item.kind === "subagent";
    return {
      ...item,
      turnId: keeps ? (item.turnId ?? e.turnId) : (e.turnId ?? item.turnId),
      userTurnId: keeps ? (item.userTurnId ?? e.userTurnId) : (e.userTurnId ?? item.userTurnId),
      sourceEntryId: e.sourceEntryId ?? item.sourceEntryId,
    };
  });
  return { ...next, transcript };
}

function reduce(v: SessionView, e: ProductEvent, visible: boolean): SessionView {
  return stampTurn(v, reduceInner(v, e, visible), e);
}

/** Settle an assistant message: the final text is authoritative over deltas. */
function applyAssistantEnd(
  v: SessionView,
  e: Extract<ProductEvent, { type: "assistant.message.end" }>,
): SessionView {
  const t = v.transcript;
  const idx = lastIndex(t, (x) => x.kind === "assistant" && x.id === e.messageId);
  if (idx < 0) {
    if (!e.text && !e.thinking) return v;
    return {
      ...v,
      transcript: [
        ...t,
        {
          kind: "assistant",
          id: e.messageId,
          text: e.text,
          thinking: e.thinking ?? "",
          thinkingMs: e.thinkingMs,
          streaming: false,
        },
      ],
    };
  }
  const copy = [...t];
  copy[idx] = {
    ...t[idx],
    kind: "assistant",
    id: e.messageId,
    text: e.text,
    thinking:
      e.thinking ?? (t[idx] as Extract<TranscriptItem, { kind: "assistant" }>).thinking ?? "",
    thinkingMs: e.thinkingMs,
    streaming: false,
  };
  return { ...v, transcript: copy };
}

/** Flag the tool call an approval is about, so its own row says it is waiting. */
function markAwaiting(
  t: TranscriptItem[],
  callId: string | undefined,
  awaiting: boolean,
): TranscriptItem[] {
  if (!callId) return t;
  const idx = lastIndex(t, (x) => x.kind === "tool" && x.callId === callId);
  const cur = t[idx];
  if (cur?.kind !== "tool") return t;
  const copy = [...t];
  copy[idx] = { ...cur, awaiting: awaiting || undefined };
  return copy;
}

function reduceInner(v: SessionView, e: ProductEvent, visible: boolean): SessionView {
  const t = v.transcript;

  switch (e.type) {
    case "task.updated": {
      let task = e.task;
      const previous = v.tasks[task.requestId];
      if (
        previous &&
        (task.revision < previous.revision ||
          (task.revision === previous.revision && task.updatedAt < previous.updatedAt) ||
          JSON.stringify(task) === JSON.stringify(previous))
      )
        return v;
      // A committed answer cannot be silently replaced or unpublished by
      // a later snapshot. Evidence may refresh; corrections are separate work.
      if (previous?.answer) task = { ...task, phase: "complete", answer: previous.answer };
      const latest = activeTask(v);
      const isLatest =
        !latest ||
        task.requestId === latest.requestId ||
        task.startedAt > latest.startedAt ||
        (!previous && task.startedAt === latest.startedAt);
      const newlyPublished = task.answer && !previous?.answer;
      return {
        ...v,
        tasks: { ...v.tasks, [task.requestId]: task },
        latestTaskId: isLatest ? task.requestId : v.latestTaskId,
        summary: {
          ...v.summary,
          taskPhase: isLatest ? task.phase : v.summary.taskPhase,
          taskRequestId: isLatest ? task.requestId : v.summary.taskRequestId,
          unread: newlyPublished ? !visible : v.summary.unread,
        },
      };
    }

    case "session.state":
      // Asleep, the session has no worker: this is an old frame.
      if (v.summary.runState === "hibernated") return v;
      return {
        ...v,
        summary: {
          ...v.summary,
          runState: e.runState,
          activity: e.activity,
          lastActivityAt: new Date().toISOString(),
        },
      };

    case "session.title":
      return { ...v, summary: { ...v.summary, title: e.title } };

    case "user.message": {
      // Hydration and the live stream can race — the same event may be
      // applied twice (rebuild included it, then the in-flight copy lands).
      // Events carry ids; applying one twice must be a no-op.
      if (t.some((x) => x.id === e.messageId)) return v;
      const { text, attachments: listed } = splitAttachments(e.text);
      // The UI adds an optimistic bubble at send time (id `u<timestamp>`), and
      // the worker echoes the same message when OMP picks it up
      // (id `<session>:u<seq>`). Reconcile the echo into the optimistic bubble
      // instead of rendering the message twice.
      const echoOf = /^u\d+$/.test(e.messageId)
        ? -1
        : t.findIndex(
            (x) => unechoed(x) && (e.sentId ? x.id === e.sentId : typedText(x) === typedText(e)),
          );
      if (echoOf >= 0) {
        const copy = [...t];
        const cur = copy[echoOf] as Extract<TranscriptItem, { kind: "user" }>;
        // The echo IS the pickup: OMP injected the message into the
        // conversation, so an "unread" mid-turn send flips to "read".
        copy[echoOf] = { ...cur, id: e.messageId, pickup: cur.pickup ? "read" : undefined };
        return { ...v, transcript: copy };
      }
      return {
        ...v,
        summary: { ...v.summary, messageCount: v.summary.messageCount + 1 },
        transcript: [
          ...t,
          {
            kind: "user",
            id: e.messageId,
            text,
            attachments: listed.length ? [...(e.attachments ?? []), ...listed] : e.attachments,
            // An optimistic bubble (id `u<timestamp>`) sent while a turn is
            // running has no guaranteed pickup moment — show "unread" until
            // the worker echo proves the agent saw it. "starting" is excluded:
            // that's a fresh session's first message, not a mid-turn send.
            pickup:
              /^u\d+$/.test(e.messageId) &&
              isActiveRunState(v.summary.runState) &&
              v.summary.runState !== "starting"
                ? "unread"
                : undefined,
          },
        ],
      };
    }

    case "assistant.text":
    case "assistant.thinking": {
      const isText = e.type === "assistant.text";
      // A tool call can interleave mid-message; append into the LAST bubble
      // with this message id wherever it sits, not only at the tail —
      // otherwise one upstream message splits into duplicate bubbles.
      const idx = lastIndex(t, (x) => x.kind === "assistant" && x.id === e.messageId);
      if (idx >= 0) {
        const cur = t[idx] as Extract<TranscriptItem, { kind: "assistant" }>;
        const updated: TranscriptItem = {
          ...cur,
          text: isText ? cur.text + e.delta : cur.text,
          thinking: isText ? cur.thinking : cur.thinking + e.delta,
          streaming: true,
        };
        const copy = [...t];
        copy[idx] = updated;
        return { ...v, transcript: copy };
      }
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "assistant",
            id: e.messageId,
            text: isText ? e.delta : "",
            thinking: isText ? "" : e.delta,
            streaming: true,
          },
        ],
      };
    }

    case "assistant.message.end": {
      // A router or gateway may answer with a different model than requested.
      // Say so once per change, not on every message; a reply from the
      // requested model clears the memory so a later swap is announced again.
      const answered = Boolean(e.text || e.thinking);
      const tracked = e.servedModel ?? (answered ? undefined : v.servedModel);
      const announce = Boolean(e.servedModel && e.servedModel !== v.servedModel);
      const next = applyAssistantEnd(
        tracked === v.servedModel ? v : { ...v, servedModel: tracked },
        e,
      );
      if (!announce) return next;
      return {
        ...next,
        transcript: [
          ...next.transcript,
          {
            kind: "system",
            id: nextId(),
            text: `Served by ${e.servedModel}${e.model ? `, not the requested ${e.model}` : ""}`,
            tone: "warn",
          },
        ],
      };
    }

    case "tool.start": {
      // Idempotent by callId: hydrate/live races re-apply the same start,
      // which used to leave a phantom twin card stuck "running" forever.
      if (t.some((x) => x.kind === "tool" && x.callId === e.callId)) return v;
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "tool",
            id: `${e.callId}:${t.length}`,
            callId: e.callId,
            name: e.toolName,
            args: e.args,
            output: "",
            state: "running",
          },
        ],
      };
    }

    case "tool.update": {
      const idx = lastIndex(t, (x) => x.kind === "tool" && x.callId === e.callId);
      if (idx < 0) return v;
      const copy = [...t];
      const cur = copy[idx] as Extract<TranscriptItem, { kind: "tool" }>;
      copy[idx] = {
        ...cur,
        output: e.output ?? cur.output,
        background: e.background ?? cur.background,
      };
      return { ...v, transcript: copy };
    }

    case "tool.end": {
      const idx = lastIndex(t, (x) => x.kind === "tool" && x.callId === e.callId);
      if (idx < 0) return v;
      const copy = [...t];
      const cur = copy[idx] as Extract<TranscriptItem, { kind: "tool" }>;
      copy[idx] = {
        ...cur,
        state: e.ok ? "ok" : "error",
        // A second end replaces the first once a backgrounded command exits.
        background: e.background,
        awaiting: undefined,
        output: e.output ?? cur.output,
        error: e.error,
        durationMs: e.durationMs,
        detail: e.detail,
        ompResult: e.ompResult,
      };
      return { ...v, transcript: copy };
    }

    case "approval.request":
      return {
        ...v,
        pendingInteractions: v.pendingInteractions + 1,
        transcript: [
          ...markAwaiting(t, e.callId, true),
          {
            kind: "approval",
            id: e.approvalId,
            approvalId: e.approvalId,
            callId: e.callId,
            toolName: e.toolName,
            summary: e.summary,
            detail: e.detail,
            options: e.options,
            state: "pending",
          },
        ],
      };

    case "approval.resolved": {
      // Resolves an approval card OR an extension-interaction card (the UI
      // reuses this event shape to settle interactions it just answered).
      const idx = lastIndex(
        t,
        (x) =>
          (x.kind === "approval" && x.approvalId === e.approvalId) ||
          (x.kind === "interaction" && x.requestId === e.approvalId),
      );
      if (idx < 0) return v;
      const copy = [...t];
      const cur = copy[idx] as Extract<TranscriptItem, { kind: "approval" | "interaction" }>;
      if (cur.state !== "pending") return v;
      const state = e.optionId === "cancelled" ? ("cancelled" as const) : ("resolved" as const);
      copy[idx] =
        cur.kind === "approval" ? { ...cur, state, resolution: e.optionId } : { ...cur, state };
      return {
        ...v,
        pendingInteractions: Math.max(0, v.pendingInteractions - 1),
        transcript: cur.kind === "approval" ? markAwaiting(copy, cur.callId, false) : copy,
      };
    }

    case "extension.ui.request": {
      // Notifications are informational — no response expected, not pending.
      if (e.ui.kind === "notification") {
        return {
          ...v,
          transcript: [
            ...t,
            {
              kind: "system",
              id: e.requestId,
              text: `${e.extensionName === "extension" ? "" : `${e.extensionName}: `}${e.ui.message}`,
              tone: e.ui.level === "error" ? "error" : e.ui.level === "warn" ? "warn" : "info",
            },
          ],
        };
      }
      return {
        ...v,
        pendingInteractions: v.pendingInteractions + 1,
        transcript: [
          ...t,
          {
            kind: "interaction",
            id: e.requestId,
            requestId: e.requestId,
            extensionName: e.extensionName,
            ui: e.ui,
            state: "pending",
          },
        ],
      };
    }

    case "advisor.message":
      if (t.some((item) => item.id === e.messageId)) return v;
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "advisor",
            id: e.messageId,
            advisorId: e.advisorId,
            name: e.advisorName,
            severity: e.severity,
            text: e.text,
            at: e.at,
          },
        ],
      };

    case "advisor.state":
      return { ...v, advisorStates: { ...v.advisorStates, [e.advisorId]: e.state } };

    case "advisor.review":
      return { ...v, advisorReviewActive: e.active };

    case "advisor.failed":
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "system",
            id: nextId(),
            text: `${e.advisorName} advisor: ${e.error.message}${
              e.primaryUnaffected ? " The primary agent is still running." : ""
            }`,
            tone: "warn",
          },
        ],
      };

    case "subagent.start":
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "subagent",
            id: e.subagentId,
            subagentId: e.subagentId,
            label: e.label,
            agent: e.agent,
            task: e.task,
            model: e.model,
            state: "running",
            toolCalls: 0,
          },
        ],
      };

    case "subagent.update":
    case "subagent.end": {
      const idx = lastIndex(t, (x) => x.kind === "subagent" && x.subagentId === e.subagentId);
      if (idx < 0) return v;
      const copy = [...t];
      const cur = copy[idx] as Extract<TranscriptItem, { kind: "subagent" }>;
      copy[idx] =
        e.type === "subagent.end"
          ? {
              ...cur,
              state: e.ok ? "done" : "error",
              toolCalls: e.toolCalls,
              durationMs: e.durationMs,
              error: e.error,
              activity: undefined,
              currentTool: undefined,
            }
          : {
              ...cur,
              toolCalls: e.toolCalls,
              activity: e.activity,
              currentTool: e.currentTool,
              tokens: e.tokens ?? cur.tokens,
              cost: e.cost ?? cur.cost,
            };
      return { ...v, transcript: copy };
    }

    case "todo.update":
      return { ...v, todoPhases: e.phases };

    case "jobs.update":
      return { ...v, jobs: e.jobs };

    case "usage.update":
      return { ...v, usage: e.breakdown };

    case "context.update":
      return { ...v, context: e.context };

    case "session.model":
      return {
        ...v,
        // No level in the event means that the session kept the one it had.
        summary: {
          ...v.summary,
          model: e.model,
          thinkingLevel: e.thinkingLevel ?? v.summary.thinkingLevel,
        },
        // What a session starts with is no change.
        transcript:
          e.reason === "boot"
            ? t
            : [
                ...t,
                {
                  kind: "system",
                  id: nextId(),
                  text: e.automatic
                    ? `Model changed to ${e.model}${e.reason ? `: ${e.reason}` : ""}`
                    : `Model changed to ${e.model}`,
                  tone: e.automatic ? "warn" : "info",
                },
              ],
      };

    case "session.fastMode":
      return {
        ...v,
        summary: { ...v.summary, fastMode: e.enabled },
        fastModeAvailable: e.available,
        fastMayUseApiKey: e.mayUseApiKey,
      };

    case "session.slowMode":
      return {
        ...v,
        summary: { ...v.summary, slowMode: e.enabled },
        slowModeAvailable: e.available,
        slowModeLabel: e.label,
      };

    case "session.extendedContext":
      return {
        ...v,
        summary: { ...v.summary, extendedContext: e.enabled },
        liveContextWindow: e.contextWindow,
      };

    case "session.thinkingLevel":
      return {
        ...v,
        summary: { ...v.summary, thinkingLevel: e.level, thinkingResolved: e.resolved },
      };

    case "session.persisted":
      return {
        ...v,
        summary: {
          ...v.summary,
          ompSessionPath: e.ompSessionPath,
          ompSessionId: e.ompSessionId,
        },
      };

    case "session.hibernated":
      // The worker parked itself to reclaim memory. Transcript stays; the
      // next prompt resumes from the persisted file transparently (App).
      return {
        ...v,
        jobs: undefined,
        summary: {
          ...v.summary,
          runState: "hibernated",
          activity: undefined,
          ompSessionPath: e.ompSessionPath || v.summary.ompSessionPath,
        },
        transcript: [
          ...t,
          {
            kind: "system",
            id: nextId(),
            text: "Asleep to free memory. It wakes on your next message.",
            tone: "info",
          },
        ],
      };

    case "session.failed": {
      const task = activeTask(v);
      const died = e.error.kind === "engine";
      const phase = died ? "interrupted" : "error";
      const settled = died ? settleDeadWorker(v) : v;
      return {
        ...settled,
        error: e.error,
        interrupted: died ? true : v.interrupted,
        tasks:
          task && !task.answer
            ? {
                ...v.tasks,
                [task.requestId]: {
                  ...task,
                  phase,
                  reviewStatus: task.reviewStatus === "pending" ? "incomplete" : task.reviewStatus,
                  reviewDetail: e.error.message,
                },
              }
            : v.tasks,
        summary: { ...v.summary, taskPhase: task && !task.answer ? phase : v.summary.taskPhase },
        transcript: [
          ...settled.transcript,
          { kind: "system", id: nextId(), text: e.error.message, tone: "error" },
        ],
      };
    }

    case "session.preview":
      return v.previewUrl === e.url ? v : { ...v, previewUrl: e.url };

    case "session.notice": {
      // Runtime notices carry the REAL cause behind terse state flips (which
      // model, which error) — e.g. `Advisor "Architect" unavailable for …: 401`.
      // A tail-identical notice is a double-applied event, not news.
      const prev = t[t.length - 1];
      // A command's output is what was asked for, so it shows each time.
      if (e.source !== "command" && prev?.kind === "system" && prev.text === e.message) return v;
      return {
        ...v,
        transcript: [
          ...t,
          {
            kind: "system",
            id: nextId(),
            text: e.message,
            tone: e.level === "error" ? "error" : e.level === "warning" ? "warn" : "info",
          },
        ],
      };
    }

    case "session.finished": {
      // A worker that is gone has nothing more to say: this is an old frame.
      if (v.summary.runState === "hibernated") return v;
      // Run fate may interrupt work, but never authorizes publication.
      const task = activeTask(v);
      const failurePhase =
        e.runState === "error" ? "error" : e.runState === "interrupted" ? "interrupted" : undefined;
      const interruptedTask: TaskSnapshot | undefined =
        failurePhase && task && !task.answer
          ? {
              ...task,
              phase: failurePhase,
              reviewStatus: task.reviewStatus === "pending" ? "incomplete" : task.reviewStatus,
            }
          : undefined;
      return {
        ...v,
        tasks: interruptedTask
          ? { ...v.tasks, [interruptedTask.requestId]: interruptedTask }
          : v.tasks,
        summary: {
          ...v.summary,
          runState: e.runState,
          taskPhase: interruptedTask?.phase ?? v.summary.taskPhase,
          activity: undefined,
          unread: failurePhase ? !visible : v.summary.unread,
        },
      };
    }

    default:
      return v;
  }
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/** Format a token count compactly: 84_213 -> "84.2k". */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Plain count formatting (events, files) — never the token formatter. */
export function fmtCount(n: number): string {
  return n.toLocaleString("en-US");
}

export function fmtCost(n?: number): string | null {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  if (n < 0.01 && n > 0) return "<$0.01";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

/** Human label for a sidebar/session run state. */
export function runStateLabel(s: RunState, activity?: string): string {
  switch (s) {
    case "idle":
      return "Idle";
    case "queued":
      return "Queued";
    case "starting":
      return "Starting";
    case "thinking":
      return "Thinking";
    case "streaming":
      return "Responding";
    case "tool":
      return activity || "Running a tool";
    case "waiting":
      return "Needs input";
    case "stopping":
      return "Stopping";
    case "completed":
      return "Finished";
    case "interrupted":
      return "Interrupted";
    case "error":
      return "Failed";
    case "hibernated":
      return "Asleep";
  }
}

/** Snapshot review phase is authoritative; legacy sessions retain runtime flags. */
export function advisorsReviewing(v: SessionView): boolean {
  const task = activeTask(v);
  if (task) return !task.answer && ["reviewing", "revising", "finalizing"].includes(task.phase);
  return v.advisorReviewActive || Object.values(v.advisorStates).some((st) => st === "reviewing");
}

/**
 * No process is left behind this session, so it has to be started again before
 * it can take a message. One that was only stopped still has its worker, along
 * with whatever that keeps running.
 */
export function workerGone(v: SessionView): boolean {
  return Boolean(v.interrupted) || v.summary.runState === "hibernated";
}

/** Whether the inspector has something to show: a session, or a linked file. */
export function inspectable(s: {
  mainView: MainView;
  visibleSessionId?: string;
  sessions: Record<string, SessionView>;
  filePreview?: FilePreview;
  inspectorTab: InspectorTab;
}): boolean {
  if (s.mainView !== "sessions" && s.mainView !== "inbox") return false;
  if (s.visibleSessionId && s.sessions[s.visibleSessionId]) return true;
  return Boolean(s.filePreview) && s.inspectorTab === "preview";
}

/** The newest user request, regardless of its execution/review fate. */
export function activeTask(view: SessionView): TaskSnapshot | undefined {
  return view.latestTaskId ? view.tasks[view.latestTaskId] : undefined;
}

/** Only the backend's explicit publication is an answer. */
export function publishedAnswer(view: SessionView): PublishedAnswer | undefined {
  return activeTask(view)?.answer;
}

/** Shared user-facing task status, independent of transport run state. */
export function taskPhaseLabel(phase: TaskPhase): string {
  switch (phase) {
    case "working":
      return "Working";
    case "reviewing":
      return "Advisors reviewing";
    case "revising":
      return "Revising after review";
    case "finalizing":
      return "Finalizing answer";
    case "complete":
      return "Complete";
    case "blocked":
      return "Blocked";
    case "interrupted":
      return "Interrupted";
    case "error":
      return "Task failed";
  }
}

/** Short display name for a provider-qualified model key. */
export function modelBasename(model?: string): string {
  if (!model) return "OMP default";
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

/**
 * Folder a new-session surface should open on: the session being viewed,
 * else the one the user just left for the home screen, else the most
 * recently opened project.
 */
export function defaultProjectPath(s: AppState): string {
  const active = s.visibleSessionId ? s.sessions[s.visibleSessionId] : undefined;
  return active?.summary.projectPath || s.lastProjectPath || s.prefs.recentProjects[0] || "";
}

const VENDOR_NAMES: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  openrouter: "OpenRouter",
  xai: "xAI",
};
const TRANSPORT_NAMES: Record<string, string> = {
  codex: "ChatGPT",
  responses: "Responses",
  completions: "Completions",
};

/** Names OMP's own catalogue gives its providers, once it has loaded. */
const catalogNames = new Map<string, string>();

/** Vendor half of an OMP provider id: `openai-codex` -> `openai`. */
export function providerVendor(p: string): string {
  const dash = p.indexOf("-");
  return dash > 0 ? p.slice(0, dash) : p;
}

/**
 * Whether a provider's sign-in ran out. OMP reports that as a code; any other
 * cause is a sentence of its own, such as a login only the CLI can open.
 */
export function signInExpired(cause?: string): boolean {
  return Boolean(cause && /expired|refresh|revoked|invalid/i.test(cause));
}

/**
 * Display name for an OMP provider id.
 *
 * The ids name the TRANSPORT as much as the vendor — a ChatGPT subscription
 * bills through `openai-codex` — so naive capitalization produced
 * "Openai-codex" and made a user's main provider look like something foreign.
 */
export function providerLabel(p: string): string {
  const known = catalogNames.get(p);
  if (known) return known;
  const vendor = providerVendor(p);
  const name = VENDOR_NAMES[vendor] ?? vendor.charAt(0).toUpperCase() + vendor.slice(1);
  if (vendor === p) return name;
  const transport = p.slice(vendor.length + 1);
  return `${name} (${TRANSPORT_NAMES[transport] ?? transport})`;
}
