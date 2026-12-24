/**
 * Upstream OMP event -> normalized product event.
 *
 * Event shapes below were captured from a live session of the pinned OMP
 * version (packages/engine/package.json; see docs/OMP_COMPATIBILITY.md for
 * the capture method). Upstream emits:
 *
 *   agent_start          { type }
 *   turn_start           { type }
 *   message_start        { type, message }
 *   message_update       { type, assistantMessageEvent: { type, contentIndex, delta, partial }, message }
 *   message_end          { type, message }
 *   tool_execution_start { type, toolCallId, toolName, args }
 *   tool_execution_update{ type, toolCallId, toolName, args, partialResult: { content[], details } }
 *                         (partialResult is everything so far, not a delta)
 *   tool_execution_end   { type, toolCallId, toolName, result: { content[], details }, isError }
 *   turn_end             { type, message, toolResults[] }
 *   agent_pause          { type, messages[], yielded, awaiting }
 *   agent_end            { type, messages[] }
 *
 * A run opens at the first agent_start and closes at exactly one agent_end,
 * emitted once nothing can resume it. A model loop that stops while background
 * work (a job, a child agent, queued input) can still resume the run emits
 * agent_pause instead (OMP 18.21+; before that each loop ended with its own
 * agent_end carrying `isTerminal`).
 *
 * A command that outlives its call's wait (60 s, OMP 19.4+) moves to the
 * background: tool_execution_end then says `details.async.state: "running"`,
 * and tool_execution_update keeps arriving for the same call until a last one
 * says completed, failed or cancelled. That last frame is the real result, so
 * it becomes a second tool.end.
 *
 * Anything unrecognised returns [] rather than throwing, so a new upstream
 * event degrades to "not displayed" instead of breaking the session.
 */
import {
  asyncJobState,
  isSettledJobFrame,
} from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import {
  hideOpenKey,
  type OmpToolResult,
  type ProductEvent,
  type RunState,
  redactText,
  redactValue,
  sanitizeOutput,
  type TodoUpdated,
  type ToolCompleted,
} from "@orchestrator/protocol";
import { displayArgs, toolDetail } from "./tool-detail";

export { toolDetail } from "./tool-detail";

/** Byte budget for the raw pass-through result (base64 images included). */
const OMP_RESULT_MAX_BYTES = 768 * 1024;

/**
 * The raw OMP result, redacted, for the <omp-tool-view> renderer. Oversized
 * results are dropped rather than truncated — a mangled payload renders
 * worse than the text fallback the UI already has.
 */
function rawToolResult(result: any, isError: boolean): OmpToolResult | undefined {
  if (!result || typeof result !== "object") return undefined;
  const payload: OmpToolResult = {
    content: Array.isArray(result.content) ? result.content : [],
    details:
      result.details && typeof result.details === "object"
        ? (result.details as Record<string, unknown>)
        : undefined,
    isError: isError || undefined,
  };
  try {
    if (Buffer.byteLength(JSON.stringify(payload), "utf8") > OMP_RESULT_MAX_BYTES) {
      return undefined;
    }
  } catch {
    return undefined; // non-serializable (cycles) — the text fallback stands
  }
  return redactValue(payload);
}

/** Loose view of an upstream event; upstream types are not re-exported wholesale. */
type OmpEvent = Record<string, any>;

/** One tool call between its start and its real result. */
interface OpenCall {
  toolName: string;
  /**
   * Args live on tool_execution_start; end events may omit them upstream.
   * Kept so tool cards can always show what actually ran.
   */
  args: Record<string, unknown>;
  startedAt: number;
  /** The call returned while its command went on in the background. */
  background?: boolean;
  /** The background job's last frame, when it beat the call's own end event. */
  settled?: OmpEvent;
  /** Output last sent, so repeated frames (a trace tick) cost nothing. */
  shown?: string;
}

interface MapperContext {
  sessionId: string;
  /** Called when the mapper infers a run-state transition. */
  onRunState?: (state: RunState, activity?: string) => void;
  /** Persisted OMP entry identity, when the live notification is already stored. */
  sourceEntryId?: (message: unknown) => string | undefined;
}

/** Tracks per-message identity so deltas can be attributed to a message. */
export class EventMapper {
  #messageSeq = 0;
  #currentMessageId: string | null = null;
  /** The block the last reasoning delta came from, to keep blocks apart. */
  #thinkingBlock: number | undefined;
  /** Answer text sent for the current message, to keep narration apart from it. */
  #answered = false;
  /** Why the running automatic compaction started; its end event does not say. */
  #compactionReason: string | undefined;
  /** Calls without a real result yet, including those now in the background. */
  readonly #calls = new Map<string, OpenCall>();
  readonly #ctx: MapperContext;

  constructor(ctx: MapperContext) {
    this.#ctx = ctx;
  }

  /** Stable id for the assistant message currently streaming. */
  #messageId(): string {
    if (!this.#currentMessageId) {
      this.#currentMessageId = `${this.#ctx.sessionId}:m${++this.#messageSeq}`;
    }
    return this.#currentMessageId;
  }

  map(ev: OmpEvent): ProductEvent[] {
    const sessionId = this.#ctx.sessionId;
    const type = ev?.type as string | undefined;
    if (!type) return [];

    switch (type) {
      case "agent_start":
        this.#ctx.onRunState?.("starting");
        return [{ type: "session.state", sessionId, runState: "starting" }];

      case "turn_start":
        this.#ctx.onRunState?.("thinking");
        return [{ type: "session.state", sessionId, runState: "thinking" }];

      case "message_start": {
        const role = ev.message?.role;
        if (role === "user") {
          return [
            {
              type: "user.message",
              sessionId,
              messageId: `${sessionId}:u${++this.#messageSeq}`,
              sourceEntryId: this.#ctx.sourceEntryId?.(ev.message),
              text: textOf(ev.message),
              attachments: picturesOf(ev.message),
            },
          ];
        }
        if (role !== "assistant") return [];
        // A new assistant message begins; allocate a fresh id.
        this.#currentMessageId = `${sessionId}:m${++this.#messageSeq}`;
        this.#thinkingBlock = undefined;
        this.#answered = false;
        return [];
      }

      case "message_update":
        return this.#mapMessageUpdate(ev);

      case "message_end": {
        const msg = ev.message;
        // Advisor cards (see advisorEventsFromCard) are not assistant messages.
        if (msg?.role === "custom" && msg?.customType === "advisor") {
          return this.mapAdvisorCard(msg);
        }
        if (msg?.role !== "assistant") return [];
        const id = this.#messageId();
        this.#currentMessageId = null;
        return [
          {
            type: "assistant.message.end",
            sessionId,
            messageId: id,
            sourceEntryId: this.#ctx.sourceEntryId?.(msg),
            ...assistantBody(msg),
            model: msg?.model,
            servedModel: servedModelOf(msg),
          },
        ];
      }

      case "tool_execution_start": {
        const callId = String(ev.toolCallId ?? "");
        const toolName = String(ev.toolName ?? "unknown");
        const args =
          ev.args && typeof ev.args === "object" ? (ev.args as Record<string, unknown>) : {};
        this.#calls.set(callId, { toolName, args, startedAt: Date.now() });
        this.#ctx.onRunState?.("tool", toolName);
        return [
          { type: "session.state", sessionId, runState: "tool", activity: toolName },
          {
            type: "tool.start",
            sessionId,
            callId,
            toolName,
            args: redactValue(displayArgs(toolName, args)),
          },
        ];
      }

      case "tool_execution_update":
        return this.#mapToolUpdate(ev);

      case "tool_execution_end": {
        const callId = String(ev.toolCallId ?? "");
        const call = this.#calls.get(callId);
        const running = asyncJobState(ev.result?.details) === "running";
        // The job can finish before its call returns. Its last frame came
        // first then, and nothing will follow this event.
        const result = running && call?.settled ? call.settled : ev.result;
        if (running && !call?.settled) {
          this.#calls.set(callId, {
            toolName: String(ev.toolName ?? call?.toolName ?? ""),
            args: ev.args ?? call?.args ?? {},
            startedAt: call?.startedAt ?? Date.now(),
            background: true,
          });
        } else {
          this.#calls.delete(callId);
        }
        return this.#endTool(callId, String(ev.toolName ?? call?.toolName ?? ""), result, {
          isError: ev.isError === true,
          args: ev.args ?? call?.args,
          startedAt: call?.startedAt,
        });
      }

      case "turn_end": {
        // Usage lives on turn_end.message.usage; the worker extracts it
        // (usage-extract.ts) — the mapper only reports the state transition.
        this.#ctx.onRunState?.("idle");
        return [];
      }

      case "agent_pause":
        // The model loop stopped but the run is still open: something outside
        // it (a background job, a child agent, queued input) will resume it.
        this.#ctx.onRunState?.("idle");
        return [];

      case "agent_end": {
        // Deliberately does NOT emit `session.finished`. Only the caller that
        // drove the turn knows how it actually ended — an aborted run reaches
        // agent_end too, and reporting "completed" here would clobber the
        // real outcome. The mapper reports activity; the runtime reports fate.
        // (`isTerminal` is the pre-18.21 per-loop shape; absent means the run ended.)
        this.#ctx.onRunState?.(ev.isTerminal !== false ? "completed" : "idle");
        return [];
      }

      case "auto_compaction_start":
        // Compaction can take a while; without a line in the transcript the
        // app just looks frozen.
        this.#compactionReason = typeof ev.reason === "string" ? ev.reason : undefined;
        return [
          {
            type: "session.notice",
            sessionId,
            level: "info",
            message: compactionStartText(this.#compactionReason),
            source: "compaction",
          },
        ];

      case "auto_compaction_end": {
        const reason = this.#compactionReason;
        this.#compactionReason = undefined;
        const outcome = compactionEndText(ev, reason);
        if (!outcome) return [];
        return [{ type: "session.notice", sessionId, ...outcome, source: "compaction" }];
      }

      case "auto_retry_start": {
        const attempt = Number((ev as any).attempt ?? 0);
        const max = Number((ev as any).maxAttempts ?? 0);
        const why = (ev as any).errorMessage ? ` (${String((ev as any).errorMessage)})` : "";
        return [
          {
            type: "session.notice",
            sessionId,
            level: "warning",
            message: `Provider error — retrying${max ? ` (attempt ${attempt}/${max})` : ""}${why}`,
            source: "retry",
          },
        ];
      }

      case "auto_retry_end": {
        if ((ev as any).success) return []; // recovery is visible in the resumed stream
        return [
          {
            type: "session.notice",
            sessionId,
            level: "error",
            message: `Provider retries exhausted${
              (ev as any).finalError ? `: ${String((ev as any).finalError)}` : "."
            }`,
            source: "retry",
          },
        ];
      }

      case "retry_fallback_applied": {
        // OMP silently rerouted to a different model, and the user must see WHY
        // they're suddenly billed at a different rate. The header chip follows
        // the session's own model, which the worker reads after this event:
        // `to` is a selector that can carry a thinking level (`a/b:high`), and
        // an advisor's fallback arrives as this same event, told apart only by
        // its reason (session-advisors.ts, OMP 19.8).
        const to = modelIdOf((ev as any).to) ?? "unknown";
        const from = modelIdOf((ev as any).from);
        const switched = `${from ? ` from ${from}` : ""} to ${to}`;
        const advisor = String((ev as any).reason ?? "").startsWith("Advisor request failed");
        return [
          {
            type: "session.notice",
            sessionId,
            level: "warning",
            message: advisor
              ? `An advisor's provider failed. OMP switched that advisor${switched}. Your own model is unchanged.`
              : `Provider failure — OMP switched the model${switched} for this turn.`,
            source: "retry",
          },
        ];
      }

      case "thinking_level_changed": {
        // `configured` is the user's selector when it differs from the
        // effective level (i.e. "auto"); `resolved` is what auto picked for
        // this turn once classified.
        const e = ev as any;
        const configured = e.configured ?? e.thinkingLevel;
        return [
          {
            type: "session.thinkingLevel",
            sessionId,
            level: configured ? String(configured) : undefined,
            resolved: e.resolved ? String(e.resolved) : undefined,
          },
        ];
      }

      case "todo_auto_clear":
        // The runtime cleared the checklist; without this the pinned todo
        // panel shows stale tasks forever.
        return [{ type: "todo.update", sessionId, phases: [] }];

      case "todo_updated": {
        // The list changed outside the todo tool: an eval cell, a `/todo`
        // command, an extension (OMP 19.8.7). Nothing else reports it.
        const phases = todoPhases(ev.phases);
        return phases ? [{ type: "todo.update", sessionId, phases }] : [];
      }

      case "advisor_catchup_start": {
        // The run is parked until its advisors catch up, which looks like a
        // hang without a word about it. The names here are the ones the worker
        // registered, not ones a person chose, so they are not repeated.
        const several = Array.isArray(ev.advisors) && ev.advisors.length > 1;
        const activity = several ? "Waiting for the advisors" : "Waiting for the advisor";
        this.#ctx.onRunState?.("thinking", activity);
        return [{ type: "session.state", sessionId, runState: "thinking", activity }];
      }

      case "notice": {
        // Upstream routes real failure causes here (e.g. `Advisor "X"
        // unavailable for provider/model: 401 …`). Dropping them leaves the UI
        // saying "stopped after repeated failures" with no why.
        const raw = String((ev as any).level ?? "");
        if (raw !== "warning" && raw !== "error") return [];
        const message = String((ev as any).message ?? "").trim();
        if (!message) return [];
        // OMP announces the same hand-over twice, here and on the end event.
        if ((ev as any).source === "compaction" && HANDS_OVER.test(message)) return [];
        return [
          {
            type: "session.notice",
            sessionId,
            level: raw === "error" ? "error" : "warning",
            message,
            source: (ev as any).source ? String((ev as any).source) : undefined,
          },
        ];
      }

      // Known upstream kinds with nothing to show here. Listed so the
      // "unmapped" line below only ever flags a kind nobody has looked at:
      // advisor state is polled by the worker, cache warming and manual
      // compaction are reported through usage and the worker's own events,
      // `model_changed` carries no model so the worker reads the session's, and
      // the rest drive terminal-only surfaces (queue chips, goal HUD, IRC,
      // TTSR rules, todo nudges, a tool's progress while its arguments still
      // stream). The end of an advisor wait needs no event of its own: the
      // next turn, or the end of the run, sets the state right after it.
      case "model_changed":
      case "tool_stream_update":
      case "advisor_catchup_end":
      case "advisor_cost_changed":
      case "advisor_yielded":
      case "cache_warming_start":
      case "cache_warming_end":
      case "manual_compaction_start":
      case "manual_compaction_end":
      case "retry_fallback_succeeded":
      case "config_warnings_changed":
      case "queue_update":
      case "goal_updated":
      case "irc_message":
      case "ttsr_triggered":
      case "todo_reminder":
        return [];

      default:
        // Never silently: an unmapped upstream kind is exactly the thing to
        // notice on an OMP bump. Logged once per kind per session.
        if (!this.#unmappedLogged.has(type)) {
          this.#unmappedLogged.add(type);
          console.error(`event-mapper: unmapped upstream event kind "${type}"`);
        }
        return [];
    }
  }

  readonly #unmappedLogged = new Set<string>();

  /**
   * Map one advisor card (a `role: "custom", customType: "advisor"` message)
   * to advisor.message events. Public because not every card arrives as an
   * event: OMP delivers mid-turn (steered) advisories straight into agent
   * state with NO message_start/message_end — under the pinned OMP version
   * that is the normal path for blocker-driven revision cascades — so the
   * worker sweeps agent state and feeds unseen cards through here itself.
   */
  mapAdvisorCard(msg: OmpEvent): ProductEvent[] {
    const sessionId = this.#ctx.sessionId;
    return advisorEventsFromCard(
      sessionId,
      msg,
      () => `${sessionId}:advisor:${crypto.randomUUID()}`,
    );
  }

  #mapToolUpdate(ev: OmpEvent): ProductEvent[] {
    const sessionId = this.#ctx.sessionId;
    const callId = String(ev.toolCallId ?? "");
    const call = this.#calls.get(callId);
    // Finished for good. An agent woken again later still reports into the
    // call that first started it; its own card shows that.
    if (!call) return [];
    const partial = ev.partialResult;
    if (isSettledJobFrame(partial?.details)) {
      if (!call.background) {
        call.settled = partial;
        return [];
      }
      this.#calls.delete(callId);
      return this.#endTool(callId, call.toolName, partial, call);
    }
    const background = asyncJobState(partial?.details) === "running" || undefined;
    const output = liveOutput(textOf(partial));
    if (output === (call.shown ?? "") && (!background || call.background)) return [];
    call.shown = output;
    return [
      {
        type: "tool.update",
        sessionId,
        callId,
        output: output || undefined,
        background,
      },
    ];
  }

  /** The events for a call's result, whether it arrived with the call or after it. */
  #endTool(
    callId: string,
    toolName: string,
    result: any,
    opts: { isError?: boolean; args?: Record<string, unknown>; startedAt?: number },
  ): ProductEvent[] {
    const { sessionId } = this.#ctx;
    const end = toolEndEvent(sessionId, callId, toolName, { result }, opts.isError === true, {
      rememberedArgs: opts.args,
      startedAt: opts.startedAt,
      ompResult: rawToolResult(result, opts.isError === true),
    });
    const events: ProductEvent[] = [end];
    // The todo tool's result carries the full post-op list; surface it as
    // its own event so the UI can pin live progress.
    const phases = end.ok ? todoResultPhases(toolName, result) : undefined;
    if (phases) events.push({ type: "todo.update", sessionId, phases });
    return events;
  }

  #mapMessageUpdate(ev: OmpEvent): ProductEvent[] {
    const sessionId = this.#ctx.sessionId;
    const ame = ev.assistantMessageEvent;
    const sub = ame?.type as string | undefined;
    if (!sub) return [];

    switch (sub) {
      case "text_delta": {
        const delta = String(ame.delta ?? "");
        if (!delta) return [];
        this.#answered = true;
        this.#ctx.onRunState?.("streaming");
        return [{ type: "assistant.text", sessionId, messageId: this.#messageId(), delta }];
      }
      // Every provider normalizes reasoning output to thinking_delta upstream
      // (a "reasoning_delta" alias never existed — verified against 17.x).
      case "thinking_delta": {
        const delta = String(ame.delta ?? "");
        if (!delta) return [];
        // One message can hold several blocks of reasoning. Without a gap the
        // end of one runs into the start of the next while it streams.
        const next = this.#thinkingBlock !== undefined && this.#thinkingBlock !== ame.contentIndex;
        this.#thinkingBlock = ame.contentIndex;
        this.#ctx.onRunState?.("thinking");
        return [
          {
            type: "assistant.thinking",
            sessionId,
            messageId: this.#messageId(),
            delta: next ? `\n\n${delta}` : delta,
          },
        ];
      }
      case "thinking_end": {
        // Narration is prose for the user that the provider returned as a
        // thinking block. It streams as thinking and is only marked once the
        // block closes, so this is the first moment it can join the answer.
        // The message's end takes it back out of the reasoning.
        const block = ame.partial?.content?.[ame.contentIndex];
        if (!isNarration(block)) return [];
        const delta = String(ame.content ?? block.thinking);
        if (!delta) return [];
        const gap = this.#answered ? "\n\n" : "";
        this.#answered = true;
        return [
          {
            type: "assistant.text",
            sessionId,
            messageId: this.#messageId(),
            delta: `${gap}${delta}\n\n`,
          },
        ];
      }
      case "error": {
        // The stream-level failure envelope every provider can push mid-turn.
        // Dropping it left the transcript ending mid-sentence with no why.
        // `error` is the failed assistant message, so the reason is in its
        // `errorMessage`. A stream the user stopped has nothing to explain.
        if (ame.reason === "aborted") return [];
        const message = String(
          ame.error?.errorMessage ?? ame.error?.message ?? "Provider stream error.",
        );
        return [{ type: "session.notice", sessionId, level: "error", message, source: "stream" }];
      }
      default:
        return [];
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Best-effort model id from the several shapes upstream uses. */
function modelIdOf(v: any): string | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return v;
  const id = v.id ?? v.model ?? v.name;
  return typeof id === "string" && id ? id : undefined;
}

/** Concatenate text parts of an OMP message's content array. */
export function textOf(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p: any) => p?.type === "text" && typeof p.text === "string")
    .map((p: any) => p.text)
    .join("");
}

/** The pictures in a message, which say nothing of the files they came from. */
export function picturesOf(message: any): Array<{ kind: "image"; name: string }> | undefined {
  const content = Array.isArray(message?.content) ? message.content : [];
  const pictures = content.filter((p: any) => p?.type === "image");
  return pictures.length ? pictures.map(() => ({ kind: "image", name: "Image" })) : undefined;
}

/**
 * The model that actually served a message, when a router or gateway reported
 * one different from the model requested. OMP recovers it from signed
 * thinking blocks or OpenRouter reasoning details as `upstreamModel`.
 */
export function servedModelOf(msg: any): string | undefined {
  const upstream = typeof msg?.upstreamModel === "string" ? msg.upstreamModel.trim() : "";
  if (!upstream) return undefined;
  const requested = typeof msg?.model === "string" ? msg.model : "";
  const bare = (id: string) => id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  return bare(upstream) === bare(requested) ? undefined : upstream;
}

/**
 * A thinking block that is really prose for the user, written between tool
 * calls (ThinkingContent.narration, OMP 19.x). It stays a thinking block in
 * OMP's own history; anything a person reads shows it as part of the answer.
 */
function isNarration(part: any): boolean {
  return part?.type === "thinking" && part.narration === true && typeof part.thinking === "string";
}

/** What the model said to the user in one assistant message. */
export function answerOf(message: any): string {
  const content = message?.content;
  if (!Array.isArray(content) || !content.some(isNarration)) return textOf(message);
  let out = "";
  let separate = false;
  for (const part of content) {
    const narration = isNarration(part);
    const text = narration ? part.thinking : part?.type === "text" ? part.text : undefined;
    if (typeof text !== "string" || !text) continue;
    // Text blocks are pieces of one text. Narration stands on its own.
    if (out && (narration || separate)) out = `${out.trimEnd()}\n\n`;
    out += text;
    separate = narration;
  }
  return out;
}

/** The model's reasoning in one assistant message, without narration. */
export function thinkingOf(message: any): string {
  return reasoningBlocks(message)
    .map((p) => p.thinking)
    .filter((text) => typeof text === "string" && text)
    .join("\n\n");
}

function reasoningBlocks(message: any): any[] {
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((p: any) => p?.type === "thinking" && !isNarration(p));
}

/**
 * Text, reasoning and reasoning time of a finished assistant message. Shared
 * with replay, so a resumed session reads the way it did live.
 */
export function assistantBody(message: any): {
  text: string;
  thinking?: string;
  thinkingMs?: number;
} {
  const thinking = thinkingOf(message);
  // OMP times each block; one cut off before it ended has no time.
  const timed = reasoningBlocks(message)
    .map((p) => p.duration)
    .filter((ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);
  // Narration streamed as reasoning. An empty string, unlike a missing field,
  // tells the UI to clear what it collected.
  const narrated = Array.isArray(message?.content) && message.content.some(isNarration);
  return {
    text: answerOf(message),
    thinking: thinking || (narrated ? "" : undefined),
    thinkingMs: timed.length ? Math.round(timed.reduce((sum, ms) => sum + ms, 0)) : undefined,
  };
}

/** Output a running tool has printed so far, cut to the newest part of it. */
const LIVE_OUTPUT_CHARS = 32 * 1024;

function liveOutput(text: string): string {
  // Before the cut, which could take the first line of a private key and leave
  // the rest unrecognised. One whose last line is still to come is hidden too.
  const safe = hideOpenKey(redactText(text));
  if (safe.length <= LIVE_OUTPUT_CHARS) return safe;
  const tail = safe.slice(-LIVE_OUTPUT_CHARS);
  const line = tail.indexOf("\n");
  return `… earlier output hidden …\n${line >= 0 ? tail.slice(line + 1) : tail}`;
}

/**
 * Drop the line OMP adds for the model when a command moves to the background
 * (`formatBackgroundNotice` in tools/details/bash.ts, OMP 19.4+). It is an
 * instruction, not output, and the card says the same thing itself.
 */
function withoutBackgroundNotice(text: string): string {
  const at = text.lastIndexOf("[backgrounded as ");
  if (at < 0 || (at > 0 && text[at - 1] !== "\n")) return text;
  const lineEnd = text.indexOf("\n", at);
  const end = lineEnd < 0 ? text.length : lineEnd;
  if (!text.slice(at, end).endsWith("never poll]")) return text;
  return text.slice(0, at).trimEnd() + text.slice(end);
}

/**
 * The `tool.end` event for one finished call. Shared with replay so a resumed
 * session's tool cards carry the same output, duration and structured detail
 * as live ones — the data is in the file. `ev` is `{ args?, result }` for a
 * live `tool_execution_end`, or the persisted `toolResult` message wrapped as
 * `{ result }`. A background job's last frame is a result like any other.
 */
export function toolEndEvent(
  sessionId: string,
  callId: string,
  toolName: string,
  ev: OmpEvent,
  isError: boolean,
  opts: {
    rememberedArgs?: Record<string, unknown>;
    /** Live only: fallback when upstream reports no wall time. */
    startedAt?: number;
    ompResult?: OmpToolResult;
  },
): ToolCompleted {
  const job = asyncJobState(ev.result?.details);
  const background = job === "running";
  const cancelled = job === "cancelled";
  const failed = isError || job === "failed" || cancelled;
  const printed = textOf(ev.result);
  const { output, truncated } = sanitizeOutput(
    background ? withoutBackgroundNotice(printed) : printed,
  );
  return {
    type: "tool.end",
    sessionId,
    callId,
    ok: !failed,
    background: background || undefined,
    output,
    truncated,
    error: failed
      ? output.slice(0, 2000) || (cancelled ? "Stopped before it finished." : undefined)
      : undefined,
    // While it is still running there is no duration to report.
    durationMs: background
      ? undefined
      : typeof ev.result?.details?.wallTimeMs === "number"
        ? ev.result.details.wallTimeMs
        : opts.startedAt
          ? Date.now() - opts.startedAt
          : undefined,
    detail: toolDetail(toolName, ev, opts.rememberedArgs),
    ompResult: opts.ompResult && { ...opts.ompResult, isError: failed || undefined },
  };
}

type TodoPhases = TodoUpdated["phases"];

/** OMP's TodoPhase[] as the checklist shows it; undefined when it is not one. */
export function todoPhases(phases: unknown): TodoPhases | undefined {
  if (!Array.isArray(phases)) return undefined;
  return phases.map((phase: any) => ({
    name: String(phase?.name ?? ""),
    tasks: (Array.isArray(phase?.tasks) ? phase.tasks : []).map((task: any) => ({
      content: String(task?.content ?? ""),
      status: task?.status ?? "pending",
      ...(typeof task?.blocker === "string" ? { blocker: task.blocker } : {}),
    })),
  }));
}

/** The checklist after a `todo` call. Viewing it changes nothing. */
export function todoResultPhases(toolName: string, result: any): TodoPhases | undefined {
  if (toolName !== "todo" || result?.details?.op === "view") return undefined;
  return todoPhases(result?.details?.phases);
}

/**
 * Automatic compaction in plain words, by what set it off
 * (`auto_compaction_start.reason`). OMP has seven ways of doing it, from
 * summarizing to trimming old tool output, so the text does not name one.
 */
function compactionStartText(reason: string | undefined): string {
  switch (reason) {
    case "idle": // on by default since OMP 19.5
      return "Tidying the context while nothing is running.";
    case "threshold":
      return "The context is nearly full. Condensing earlier messages.";
    case "overflow":
      return "The context is full. Condensing earlier messages.";
    case "incomplete":
      return "The reply ran out of room. Condensing earlier messages.";
    default:
      return "Making room in the context.";
  }
}

/**
 * One method did not work out and OMP moves on to the next, which announces
 * itself with a start event of its own (session-maintenance.ts, OMP 19.8).
 */
const HANDS_OVER = /trying the next\b/i;

/** What to say when automatic compaction ends, if anything. */
function compactionEndText(
  ev: OmpEvent,
  reason: string | undefined,
): { level: "info" | "warning"; message: string } | undefined {
  if (ev.aborted) return { level: "info", message: "Stopped making room in the context." };
  const problem = typeof ev.errorMessage === "string" ? ev.errorMessage.trim() : "";
  if (HANDS_OVER.test(problem)) return undefined;
  if (ev.skipped) {
    // Skipped for a stated reason: OMP has just sent that reason as a notice.
    return problem ? undefined : { level: "info", message: "The context was left as it is." };
  }
  if (problem) {
    return { level: "warning", message: `Could not make room in the context: ${problem}` };
  }
  // These work on the context in place and return no summary.
  const inPlace = ev.action === "handoff" || ev.action === "shake" || ev.action === "spotlight";
  if (!ev.result && !inPlace) {
    return { level: "warning", message: "Could not make room in the context. Carrying on." };
  }
  return {
    level: "info",
    message:
      reason === "idle"
        ? "Tidied the context while idle."
        : "Condensed earlier messages to make room in the context.",
  };
}

/**
 * Advisor notes arrive as batched custom messages injected by the watchdog
 * runtime (session-advisors.ts upstream):
 *   { role: "custom", customType: "advisor",
 *     details: { notes: [{ note, severity, advisor? }] } }
 * One advisor.message per note; `nextMessageId` lets live and replay keep
 * their own id sequences.
 */
export function advisorEventsFromCard(
  sessionId: string,
  msg: OmpEvent,
  nextMessageId: () => string,
): ProductEvent[] {
  const notes: any[] = Array.isArray(msg?.details?.notes) ? msg.details.notes : [];
  const at =
    typeof msg?.timestamp === "number"
      ? new Date(msg.timestamp).toISOString()
      : typeof msg?.timestamp === "string"
        ? msg.timestamp
        : new Date().toISOString();
  const out: ProductEvent[] = [];
  for (const n of notes) {
    const text = typeof n?.note === "string" ? n.note : "";
    if (!text) continue;
    const name = typeof n?.advisor === "string" && n.advisor ? n.advisor : "Advisor";
    const sev = n?.severity;
    out.push({
      type: "advisor.message",
      sessionId,
      advisorId: `advisor:${name}`,
      advisorName: name,
      // Unknown future severities degrade to "unknown" instead of vanishing.
      severity: sev === "nit" || sev === "concern" || sev === "blocker" ? sev : "unknown",
      text,
      messageId: nextMessageId(),
      at,
    });
  }
  // The batched note body is also rendered to the model as an <advisory>
  // block; the per-note cards above are the product-facing form. If upstream
  // ships a shape without `details.notes`, fall back to the raw text so the
  // advisory is never silently dropped.
  if (out.length === 0) {
    const raw = textOf(msg);
    if (raw) {
      out.push({
        type: "advisor.message",
        sessionId,
        advisorId: "advisor:unknown",
        advisorName: "Advisor",
        severity: "unknown",
        text: raw,
        messageId: nextMessageId(),
        at,
      });
    }
  }
  return out;
}
