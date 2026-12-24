/**
 * How a run ended when it did not throw.
 *
 * `session.prompt()` resolves normally after a provider error. The failure is
 * only on the last reply (`stopReason: "error"`), and without reading it a
 * rejected request looked like a finished turn with nothing to say.
 */
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

type Reply = ReturnType<AgentSession["getLastAssistantMessage"]>;

/**
 * What the provider said when it failed the run that followed `before`, the
 * last reply seen when that run started. Undefined when the run did not fail.
 * A reply that was aborted is a stop, not a failure.
 */
export function runFailure(
  session: Pick<AgentSession, "getLastAssistantMessage">,
  before: Reply,
): string | undefined {
  // OMP keeps a failure it pruned from the conversation available here until
  // the next run starts.
  const last = session.getLastAssistantMessage();
  if (last?.stopReason !== "error") return undefined;
  if (last === before || (before && last.timestamp <= before.timestamp)) return undefined;
  return last.errorMessage?.trim() || "The provider failed the request without giving a reason.";
}
