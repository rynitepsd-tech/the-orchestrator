/** Answering what an extension or the agent asked, from wherever it is shown. */

import { engine } from "../engine-client";

export async function answerInteraction(
  sessionId: string,
  requestId: string,
  value: unknown,
  cancelled = false,
): Promise<void> {
  await engine.request("extension.ui.respond", { sessionId, requestId, value, cancelled });
}
