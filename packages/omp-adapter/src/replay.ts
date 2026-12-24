/**
 * Rebuild product events from a persisted OMP session's entries.
 *
 * Used on resume/fork: the worker seeds its transcript-replay buffer from
 * `SessionManager.getBranch()` so the UI can show the conversation that
 * happened before this process existed. Synthesized events mirror what the
 * live mapper would have emitted for the same turns.
 *
 * Entry shapes (verified on-disk against the pinned OMP version):
 *   { type: "message", message: { role: "user" | "assistant", content: [...] } }
 *   { type: "message", message: { role: "toolResult", toolCallId, toolName,
 *       content, isError, details } }
 *   { type: "message", message: { role: "custom", customType: "advisor",
 *       details: { notes: [...] } } }
 *   assistant content parts: { type: "text", text } | { type: "thinking", thinking,
 *       narration?, duration? } | { type: "toolCall", id, name, arguments }
 *   { type: "custom", customType: "user_todo_edit", data: { phases } }
 *   { type: "custom", customType: "job_result", data: { toolCallId, toolName, result } }
 */

import {
  asyncJobState,
  jobResults,
} from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { TaskSnapshot } from "@orchestrator/protocol";
import { type ProductEvent, redactText, redactValue } from "@orchestrator/protocol";
import {
  advisorEventsFromCard,
  assistantBody,
  picturesOf,
  servedModelOf,
  textOf,
  todoPhases,
  todoResultPhases,
  toolEndEvent,
} from "./event-mapper";
import { displayArgs } from "./tool-detail";

export function replayEventsFromEntries(sessionId: string, entries: any[]): ProductEvent[] {
  const out: ProductEvent[] = [];
  let seq = 0;
  const toolNames = new Map<string, string>();
  const toolArgs = new Map<string, Record<string, unknown>>();
  const reviewers = new Map<
    string,
    { requestId: string; advisorId: string; advisorName: string }
  >();
  let userTurnId: string | undefined;
  // Results of commands that finished after their call had returned. Read up
  // front: one that finished right away is written before the call's own entry.
  const finished = jobResults((entries ?? []).filter(Boolean));
  const push = (event: ProductEvent) => {
    const reviewer =
      event.type === "advisor.message" ? reviewers.get(event.advisorName) : undefined;
    out.push({
      ...event,
      ...(userTurnId ? { userTurnId } : {}),
      ...(reviewer
        ? {
            userTurnId: reviewer.requestId,
            advisorId: reviewer.advisorId,
            advisorName: reviewer.advisorName,
          }
        : {}),
    });
  };

  for (const entry of entries ?? []) {
    if (entry?.type === "custom" && entry.customType === "orchestrator.review-owner") {
      const data = entry.data;
      if (
        typeof data?.sdkName === "string" &&
        typeof data.requestId === "string" &&
        typeof data.advisorId === "string" &&
        typeof data.advisorName === "string"
      ) {
        reviewers.set(data.sdkName, {
          requestId: data.requestId,
          advisorId: data.advisorId,
          advisorName: data.advisorName,
        });
      }
      continue;
    }
    if (
      entry?.type === "custom" &&
      entry.customType === "orchestrator.task" &&
      entry.data?.task?.requestId
    ) {
      const task = entry.data.task as TaskSnapshot;
      out.push({ type: "task.updated", sessionId, userTurnId: task.requestId, task });
      continue;
    }
    // The checklist was changed outside the todo tool (OMP 19.8.7).
    if (entry?.type === "custom" && entry.customType === USER_TODO_EDIT_CUSTOM_TYPE) {
      const phases = todoPhases(entry.data?.phases);
      if (phases) push({ type: "todo.update", sessionId, phases });
      continue;
    }
    if (entry?.type === "custom_message") {
      if (
        (entry.customType === "orchestrator.request" ||
          entry.customType === "orchestrator.finalize") &&
        typeof entry.details?.requestId === "string"
      ) {
        userTurnId = entry.details.requestId;
      }
      if (entry.customType === "advisor") {
        let note = 0;
        for (const event of advisorEventsFromCard(
          sessionId,
          entry,
          () => `${entry.id}:advisor:${++note}`,
        ))
          push(event);
      }
      // Staged answer entries are not publication. Only task.answer selects
      // the committed candidate; uncommitted revisions remain non-canonical.
      continue;
    }
    if (entry?.type !== "message") continue;
    const msg = entry.message;
    if (!msg) continue;

    if (msg.role === "user") {
      const text = textOf(msg);
      const attachments = picturesOf(msg);
      if (text || attachments) {
        push({
          type: "user.message",
          sessionId,
          messageId: String(entry.id ?? `${sessionId}:ru${++seq}`),
          sourceEntryId: entry.id,
          text,
          attachments,
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const messageId = String(entry.id ?? `${sessionId}:rm${++seq}`);
      const body = assistantBody(msg);
      if (body.text || body.thinking) {
        push({
          type: "assistant.message.end",
          sessionId,
          messageId,
          sourceEntryId: entry.id,
          ...body,
          // Nothing streamed before this event, so there is nothing to clear.
          thinking: body.thinking || undefined,
          model: msg.model ? String(msg.model) : undefined,
          servedModel: servedModelOf(msg),
        });
      }
      // Tool calls are content parts of the assistant message; results follow
      // as separate toolResult messages keyed by call id.
      for (const part of Array.isArray(msg.content) ? msg.content : []) {
        if (part?.type !== "toolCall") continue;
        const callId = String(part.id ?? `${sessionId}:rc${++seq}`);
        const toolName = String(part.name ?? "unknown");
        const args =
          part.arguments && typeof part.arguments === "object"
            ? (part.arguments as Record<string, unknown>)
            : {};
        toolNames.set(callId, toolName);
        toolArgs.set(callId, args);
        push({
          type: "tool.start",
          sessionId,
          callId,
          toolName,
          args: redactValue(displayArgs(toolName, args)),
        });
        // Subagent runs live in their own session files, but the parent's
        // task call is enough to restore the card the user saw — a resumed
        // session must not pretend its fan-out never happened.
        if (toolName === "task") {
          for (const spawn of spawnedAgents(callId, args)) {
            push({
              type: "subagent.start",
              sessionId,
              ...spawn,
              parentToolCallId: callId,
              startedAt:
                typeof msg.timestamp === "number"
                  ? new Date(msg.timestamp).toISOString()
                  : new Date(0).toISOString(),
            });
          }
        }
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const callId = String(msg.toolCallId ?? "");
      const isError = msg.isError === true;
      const toolName = toolNames.get(callId) ?? String(msg.toolName ?? "unknown");
      const args = toolArgs.get(callId);
      // A command that moved to the background left only "running" here. What
      // became of it is in its own entry, if it finished before the session
      // closed.
      const left = asyncJobState(msg.details) === "running";
      const result = (left && finished.get(callId)?.result) || msg;
      // Same output and structured detail as the live mapper — the diff, exit
      // code, and match count are sitting right there in the persisted row.
      const end = toolEndEvent(sessionId, callId, toolName, { result }, isError, {
        rememberedArgs: args,
      });
      const unrecorded = end.background === true;
      if (unrecorded) {
        // Its process is gone, so it is not running and never will report back.
        // The call itself did succeed, so this is a note and not an error.
        end.background = undefined;
        end.output = `${end.output ? `${end.output}\n\n` : ""}Moved to the background. No result was recorded.`;
      }
      push(end);
      if (toolName === "task") {
        for (const [index, spawn] of spawnedAgents(callId, args).entries()) {
          push({
            type: "subagent.end",
            sessionId,
            subagentId: spawn.subagentId,
            ...agentOutcome(
              result.details,
              index,
              // An agent that was still working when the session closed did not finish.
              unrecorded ? { ok: false, error: "No result was recorded." } : end,
            ),
          });
        }
      }
      // Mirror the live mapper: replayed todo results restore the checklist.
      const phases = end.ok ? todoResultPhases(toolName, msg) : undefined;
      if (phases) push({ type: "todo.update", sessionId, phases });
      toolNames.delete(callId);
      toolArgs.delete(callId);
      continue;
    }

    if (msg.role === "custom" && msg.customType === "advisor") {
      let note = 0;
      for (const event of advisorEventsFromCard(
        sessionId,
        msg,
        () => `${entry.id ?? sessionId}:advisor:${++note}`,
      ))
        push(event);
    }
  }
  // A call without a result was cut off with its process. Nothing will ever
  // end it, so it must not come back as a card that is still running.
  for (const [callId, toolName] of toolNames) {
    const args = toolArgs.get(callId);
    const end = {
      ...toolEndEvent(sessionId, callId, toolName, {}, true, { rememberedArgs: args }),
      error: "Interrupted.",
    };
    push(end);
    if (toolName !== "task") continue;
    for (const [index, { subagentId }] of spawnedAgents(callId, args).entries()) {
      push({
        type: "subagent.end",
        sessionId,
        subagentId,
        ...agentOutcome(undefined, index, end),
      });
    }
  }
  return out;
}

/**
 * The agents one `task` call started, from its arguments (TaskParams in
 * task/task-details.ts): one flat task, or a batch in `tasks`.
 */
function spawnedAgents(
  callId: string,
  args: Record<string, unknown> | undefined,
): Array<{ subagentId: string; label: string; agent?: string }> {
  const batch = Array.isArray(args?.tasks) && args.tasks.length > 0 ? args.tasks : undefined;
  return (batch ?? [args]).map((item: any, index) => {
    const work = Array.isArray(item?.steps) ? item.steps[0] : item?.task;
    // An agent is named by its call, or known by the first line of its work.
    // `description` is what older sessions called it.
    const label = [item?.name, item?.description, work].find(
      (v) => typeof v === "string" && v.trim(),
    );
    const agent = item?.agent ?? args?.agent;
    return {
      subagentId: batch ? `replay:${callId}:${index}` : `replay:${callId}`,
      label: redactText(String(label ?? "Subagent"))
        .trim()
        .split("\n", 1)[0]
        .slice(0, 200),
      agent: typeof agent === "string" && agent ? agent : undefined,
    };
  });
}

/**
 * How one of a call's agents ended (TaskToolDetails). Agents the call waited
 * for are in `results`, ones left in the background only in `progress`.
 */
function agentOutcome(
  details: any,
  index: number,
  call: { ok: boolean; error?: string },
): { ok: boolean; durationMs: number; toolCalls: number; error?: string } {
  const find = (rows: unknown): any =>
    Array.isArray(rows) ? rows.find((row) => row?.index === index) : undefined;
  const result = find(details?.results);
  const progress = find(details?.progress);
  const settled = ["completed", "failed", "aborted"].includes(progress?.status);
  const ok = result
    ? result.exitCode === 0 && !result.aborted && !result.error
    : settled
      ? progress.status === "completed"
      : call.ok;
  const reason = result?.error ?? result?.abortReason ?? call.error;
  return {
    ok,
    durationMs: result?.durationMs ?? progress?.durationMs ?? details?.totalDurationMs ?? 0,
    toolCalls: progress?.toolCount ?? 0,
    error: ok || typeof reason !== "string" ? undefined : redactText(reason).slice(0, 500),
  };
}
