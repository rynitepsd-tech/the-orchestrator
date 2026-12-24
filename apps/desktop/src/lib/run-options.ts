/** Switching a live session's speed and context options, with a word when it is refused. */

import { engine } from "../engine-client";
import { useStore } from "../store";
import type { SessionPreset } from "./prefs";

type OptionRequest = "session.setFastMode" | "session.setSlowMode" | "session.setExtendedContext";

const REFUSED: Record<OptionRequest, string> = {
  "session.setFastMode": "The current model has no priority tier to turn on.",
  "session.setSlowMode": "The current model has no slow mode.",
  "session.setExtendedContext": "Extended context could not be changed for this session.",
};

const report = (e: unknown) => useStore.getState().setEngineError(e as never);

async function setOption(type: OptionRequest, sessionId: string, enabled: boolean): Promise<void> {
  const r = await engine.request(type, { sessionId, enabled });
  if (!r.ok) throw { kind: "engine", message: REFUSED[type] };
}

/** Turn one option on or off; fast and slow mode cannot be on together. */
export async function toggleOption(
  type: OptionRequest,
  sessionId: string,
  enabled: boolean,
): Promise<void> {
  const summary = useStore.getState().sessions[sessionId]?.summary;
  try {
    if (enabled && type === "session.setFastMode" && summary?.slowMode)
      await setOption("session.setSlowMode", sessionId, false);
    if (enabled && type === "session.setSlowMode" && summary?.fastMode)
      await setOption("session.setFastMode", sessionId, false);
    await setOption(type, sessionId, enabled);
  } catch (e) {
    report(e);
  }
}

/** Give a live session a preset's options: what goes off first, then what comes on. */
export async function applyOptions(sessionId: string, preset: SessionPreset): Promise<void> {
  const wanted: Array<[OptionRequest, "fastMode" | "slowMode" | "extendedContext"]> = [
    ["session.setFastMode", "fastMode"],
    ["session.setSlowMode", "slowMode"],
    ["session.setExtendedContext", "extendedContext"],
  ];
  wanted.sort(([, a], [, b]) => Number(Boolean(preset[a])) - Number(Boolean(preset[b])));
  for (const [type, key] of wanted) {
    const on = Boolean(preset[key]);
    if (on === Boolean(useStore.getState().sessions[sessionId]?.summary[key])) continue;
    try {
      await setOption(type, sessionId, on);
    } catch (e) {
      // An option the new model does not have is as good as off.
      if (on) report(e);
    }
  }
}
