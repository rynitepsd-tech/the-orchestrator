/** Answering what an extension or the agent asked, from wherever it is shown. */

import { engine } from "../engine-client";
import { useStore } from "../store";

export async function answerInteraction(
  sessionId: string,
  requestId: string,
  value: unknown,
  cancelled = false,
): Promise<void> {
  await engine.request("extension.ui.respond", { sessionId, requestId, value, cancelled });
  // The worker resolves its own promise and sends nothing back, so settle the
  // card here.
  useStore.getState().apply({
    type: "approval.resolved",
    sessionId,
    approvalId: requestId,
    optionId: cancelled ? "cancelled" : "ok",
  } as never);
}
