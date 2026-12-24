/** Answering what an extension or the agent asked, from wherever it is shown. */

import { engine } from "../engine-client";
import { useStore } from "../store";

export async function answerInteraction(
  sessionId: string,
  requestId: string,
  value: unknown,
  cancelled = false,
): Promise<void> {
  const { ok } = await engine.request("extension.ui.respond", {
    sessionId,
    requestId,
    value,
    cancelled,
  });
  if (ok) return;
  // Nobody waits for the answer any more, so nobody will say that it arrived.
  useStore.getState().apply({
    type: "approval.resolved",
    sessionId,
    approvalId: requestId,
    optionId: "cancelled",
  } as never);
}
