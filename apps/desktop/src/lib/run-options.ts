/** Switching what a session runs with, with a word when it is refused. */

import type { AdvisorConfig, ApprovalMode } from "@orchestrator/protocol";
import { engine } from "../engine-client";
import { useStore } from "../store";
import type { SessionPreset } from "./prefs";
import { onLive } from "./sessions";

type OptionRequest = "session.setFastMode" | "session.setSlowMode" | "session.setExtendedContext";

const REFUSED: Record<OptionRequest, string> = {
  "session.setFastMode": "The current model has no priority tier to turn on.",
  "session.setSlowMode": "The current model has no slow mode.",
  "session.setExtendedContext": "Extended context could not be changed for this session.",
};

const summaryOf = (id: string) => useStore.getState().sessions[id]?.summary;

async function setOption(type: OptionRequest, sessionId: string, enabled: boolean): Promise<void> {
  const r = await engine.request(type, { sessionId, enabled });
  if (!r.ok) throw { kind: "engine", message: REFUSED[type] };
}

/** Turn one option on or off; fast and slow mode cannot be on together. */
export function toggleOption(
  type: OptionRequest,
  sessionId: string,
  enabled: boolean,
): Promise<void> {
  return onLive(sessionId, async () => {
    if (enabled && type === "session.setFastMode" && summaryOf(sessionId)?.slowMode)
      await setOption("session.setSlowMode", sessionId, false);
    if (enabled && type === "session.setSlowMode" && summaryOf(sessionId)?.fastMode)
      await setOption("session.setFastMode", sessionId, false);
    await setOption(type, sessionId, enabled);
  });
}

/** Give a live session a preset's options: what goes off first, then what comes on. */
async function applyOptions(sessionId: string, preset: SessionPreset): Promise<void> {
  const wanted: Array<[OptionRequest, "fastMode" | "slowMode" | "extendedContext"]> = [
    ["session.setFastMode", "fastMode"],
    ["session.setSlowMode", "slowMode"],
    ["session.setExtendedContext", "extendedContext"],
  ];
  wanted.sort(([, a], [, b]) => Number(Boolean(preset[a])) - Number(Boolean(preset[b])));
  for (const [type, key] of wanted) {
    const on = Boolean(preset[key]);
    if (on === Boolean(summaryOf(sessionId)?.[key])) continue;
    try {
      await setOption(type, sessionId, on);
    } catch (e) {
      // An option the new model does not have is as good as off.
      if (on) useStore.getState().setEngineError(e as never);
    }
  }
}

/** The store updates only after the worker confirms, from its echo. */
async function setReviewers(
  sessionId: string,
  now: AdvisorConfig[],
  wanted: AdvisorConfig[],
): Promise<AdvisorConfig[]> {
  if (JSON.stringify(now) === JSON.stringify(wanted)) return now;
  const { advisors } = await engine.request("session.advisors.set", {
    sessionId,
    advisors: wanted.map((a) => ({ ...a })),
  });
  useStore.getState().setSessionAdvisors(sessionId, advisors);
  return advisors;
}

async function switchModel(sessionId: string, model: string, thinkingLevel?: string) {
  const r = await engine.request("session.setModel", { sessionId, model, thinkingLevel });
  if (!r.ok) throw { kind: "model-unavailable", message: `The model ${model} is not available.` };
}

export const setModel = (sessionId: string, model: string, thinkingLevel?: string) =>
  onLive(sessionId, () => switchModel(sessionId, model, thinkingLevel));

export const setApproval = (sessionId: string, mode: ApprovalMode) =>
  onLive(sessionId, async () => {
    const r = await engine.request("session.setApprovalMode", { sessionId, mode });
    if (r.ok) useStore.getState().setSessionApproval(sessionId, mode);
  });

/** The preset last picked for each session, and the change under way there. */
const picked = new Map<string, { preset: SessionPreset; done: Promise<void> }>();

/**
 * Switch a session to a preset, one at a time: a session is never left with
 * half of one and half of another. A pick that has not begun when the next one
 * is made is skipped.
 */
export function applyPreset(sessionId: string, preset: SessionPreset): Promise<void> {
  const before = picked.get(sessionId)?.done ?? Promise.resolve();
  const pick = { preset, done: before };
  picked.set(sessionId, pick);
  pick.done = before.then(() =>
    onLive(sessionId, async () => {
      if (picked.get(sessionId) !== pick) return;
      // The preset is the whole launch contract, so its advisor roster applies
      // too — reviewers start/stop to match (an advisor-less preset stops them).
      // First, because it is refused while the agent works.
      const before = useStore.getState().sessions[sessionId]?.advisors ?? [];
      const reviewed = await setReviewers(sessionId, before, preset.advisors);
      // One after the other: which options there are depends on the model. When
      // that is refused, nothing of the preset belongs on the old one.
      try {
        if (preset.model) await switchModel(sessionId, preset.model, preset.thinkingLevel);
      } catch (e) {
        await setReviewers(sessionId, reviewed, before).catch(() => {});
        throw e;
      }
      await applyOptions(sessionId, preset);
      useStore.getState().setSessionPreset(sessionId, preset.name);
    }),
  );
  return pick.done;
}
