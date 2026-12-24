/** Where a session stands, read the same way by the sidebar, the palette and the Inbox. */

import { isActiveRunState } from "@orchestrator/protocol";
import type { JSX } from "react";
import {
  AlertIcon,
  CheckCircleIcon,
  FailIcon,
  ShieldAskIcon,
  StoppedIcon,
} from "../components/icons";
import { OrbitMark } from "../components/ui/marks";
import { activeTask, advisorsReviewing, publishedAnswer, type SessionView } from "../store";

export type StatusTone = "attention" | "working" | "advisor" | "done" | "failed";

/**
 * What a session wants or is doing, or nothing when it is at rest.
 *
 * Amber waits for an answer, the turning mark is work in progress, green
 * finished since you last looked (selecting clears it), red failed.
 */
export function sessionStatus(
  view: SessionView,
): { tone: StatusTone; label: string; icon: JSX.Element } | undefined {
  const { runState, unread } = view.summary;
  const task = activeTask(view);
  const phase = task?.phase;
  if (view.pendingInteractions > 0 || runState === "waiting") {
    const asks = view.transcript.some((i) => i.kind === "approval" && i.state === "pending");
    return {
      tone: "attention",
      label: asks ? "Approval" : "Needs input",
      icon: <ShieldAskIcon size={14} />,
    };
  }
  if (phase === "blocked")
    return { tone: "attention", label: "Blocked", icon: <AlertIcon size={13} /> };
  if (advisorsReviewing(view) && phase !== "revising" && phase !== "finalizing")
    return { tone: "advisor", label: "Reviewing", icon: <OrbitMark size={14} spinning /> };
  if (isActiveRunState(runState) || (phase && PHASES[phase]))
    return {
      tone: "working",
      label: (phase && PHASES[phase]) || "Working",
      icon: <OrbitMark size={14} spinning />,
    };
  if (runState === "error" || phase === "error")
    return { tone: "failed", label: "Failed", icon: <FailIcon size={14} /> };
  if (view.interrupted || runState === "interrupted" || phase === "interrupted")
    return { tone: "failed", label: "Interrupted", icon: <StoppedIcon size={14} /> };
  if (phase === "complete" && task?.answer && unread)
    return { tone: "done", label: "Done", icon: <CheckCircleIcon size={14} /> };
  return undefined;
}

const PHASES: Partial<Record<string, string>> = {
  working: "Working",
  revising: "Revising",
  finalizing: "Finalizing",
};

export type InboxTier = "waiting" | "stopped" | "finished" | "working";

/** The Inbox section a session belongs in, or none. */
export function inboxTier(view: SessionView): InboxTier | undefined {
  const task = activeTask(view);
  const state = view.summary.runState;
  if (view.pendingInteractions > 0 || state === "waiting") return "waiting";
  if (
    view.interrupted ||
    state === "error" ||
    state === "interrupted" ||
    task?.phase === "blocked" ||
    task?.phase === "error" ||
    task?.phase === "interrupted"
  )
    return "stopped";
  if ((task && task.phase !== "complete") || isActiveRunState(state) || advisorsReviewing(view))
    return "working";
  if (task?.reviewStatus === "incomplete") return "stopped";
  if (view.summary.unread && task?.phase === "complete" && publishedAnswer(view)) return "finished";
  return undefined;
}

/** Whether the Inbox badge counts it: everything listed there but live work. */
export function wantsUser(view: SessionView): boolean {
  const tier = inboxTier(view);
  return tier !== undefined && tier !== "working";
}
