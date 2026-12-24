/**
 * The model a resumed session was on, and what to say when it is on another.
 *
 * OMP starts such a session on a different model, but its own message does not
 * always name that one, and is dropped when the default model is found late.
 */
import type { AgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { resolveSessionModelSelector } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";

/** `provider/id` the session file asks for, read before OMP opens the session. */
export function savedModel(
  sessionManager: Pick<SessionManager, "buildSessionContext" | "getLastModelChangeRole">,
): string | undefined {
  const { models } = sessionManager.buildSessionContext();
  return getRestorableSessionModels(models, sessionManager.getLastModelChangeRole())[0];
}

/** Undefined when the session runs on the model it was saved with. */
export function replacedModelNotice(
  saved: string | undefined,
  session: Pick<AgentSession, "model" | "modelRegistry">,
): string | undefined {
  if (!saved) return undefined;
  const { model } = session;
  // Resolved the way OMP restores it, so a renamed model counts as the same one.
  const wanted = resolveSessionModelSelector(session.modelRegistry, saved)?.model;
  if (wanted && model && wanted.provider === model.provider && wanted.id === model.id) {
    return undefined;
  }
  return model
    ? `This session was on ${saved}, which is not available now. It continues on ${model.provider}/${model.id}.`
    : `This session was on ${saved}, which is not available now, and no other model is. Sign in to a provider or choose a model to continue.`;
}
