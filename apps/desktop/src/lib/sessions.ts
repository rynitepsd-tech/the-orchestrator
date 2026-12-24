/**
 * Starting, waking and talking to sessions.
 *
 * A finished session keeps its row but not its process: the engine lets it go
 * after a while, and restarting the engine ends them all. Whatever is asked of
 * such a session has to start its process again first (`wake`, `onLive`). The
 * session keeps its id through that; see `EngineClient.adopt`.
 */

import {
  type ApprovalMode,
  ASLEEP,
  CALLED_OFF,
  type DiscoveredSession,
  type ProductEvent,
  type SessionLaunchConfig,
} from "@orchestrator/protocol";
import { engine } from "../engine-client";
import {
  type ComposerDraft,
  lastIndex,
  type SessionView,
  typedText,
  useStore,
  workerGone,
} from "../store";
import type { Attachment, Upload } from "./attachments";

const report = (e: unknown) => useStore.getState().setEngineError(e as never);

let shows = 0;
/**
 * Remember what is on screen now, and open a session there later. What finishes
 * after the user has gone elsewhere, or has asked for another session, must not
 * pull them off it.
 */
function returnHere(): (id: string) => void {
  const { mainView, visibleSessionId, moves } = useStore.getState();
  const mine = ++shows;
  return (id) => {
    const now = useStore.getState();
    if (mine !== shows) return;
    // Gone and back again is elsewhere too: something new may be under way here.
    if (now.visibleSessionId !== id) {
      if (now.visibleSessionId !== visibleSessionId || now.moves !== moves) return;
    }
    if (now.mainView === mainView) now.select(id);
    // Another page is open by now. The session waits under it.
    else useStore.setState({ visibleSessionId: id });
  };
}

export async function loadDiscovered(): Promise<void> {
  try {
    const res = await engine.request("sessions.discover", {});
    const st = useStore.getState();
    st.setDiscovered(res.sessions);
    // Prune remembered-open paths whose session files no longer exist.
    // One that is open may have no file yet.
    const known = new Set([
      ...res.sessions.map((d) => d.path),
      ...Object.values(st.sessions).map((v) => v.summary.ompSessionPath),
    ]);
    const pruned = st.prefs.openSessionPaths.filter((p) => known.has(p));
    if (pruned.length !== st.prefs.openSessionPaths.length) {
      st.updatePrefs({ openSessionPaths: pruned });
    }
  } catch {
    /* discovery is progressive enhancement */
  }
}

const history = async (sessionId: string): Promise<ProductEvent[]> =>
  (await engine.request("session.transcript", { sessionId })).events;

export async function refetchTranscript(sessionId: string): Promise<void> {
  // A dead process has no transcript to give, and the view keeps what it has.
  const events = await history(sessionId).catch(() => []);
  if (events.length) useStore.getState().hydrateTranscript(sessionId, events);
}

/** Start a new session. Its page opens unless the user has gone elsewhere meanwhile. */
export async function startSession(config: SessionLaunchConfig): Promise<string> {
  const show = returnHere();
  // Open the project FIRST: if the folder is bad we fail before a worker
  // exists, so a failed create can never orphan a process.
  const proj = await engine.request("project.open", { path: config.projectPath });
  const { session } = await engine.request("sessions.create", config);
  const st = useStore.getState();
  st.addProject(proj.project);
  st.addSession(session, config.advisors ?? [], { show: false });
  show(session.sessionId);
  // The launch-time mode is already enforced worker-side; record it so
  // the composer chip shows it and it persists across restarts.
  if (config.approvalMode) st.setSessionApproval(session.sessionId, config.approvalMode);
  return session.sessionId;
}

/** What the session list on disk would say about an open session. */
export const asDiscovered = (v: SessionView): DiscoveredSession => ({
  ompSessionId: v.summary.ompSessionId ?? "",
  path: v.summary.ompSessionPath!,
  cwd: v.summary.workspacePath ?? v.summary.projectPath,
  projectPath: v.summary.projectPath,
  workspaceMode: v.summary.workspaceMode,
  title: v.summary.title,
  firstMessage: v.transcript.find((i) => i.kind === "user")?.text || undefined,
  sizeBytes: 0,
  openInThisApp: false,
});

/** One start per session file: a second request for it gets the same process. */
const opening = new Map<string, Promise<string | undefined>>();

/**
 * Open a saved session, or start the process of a sleeping one again.
 * Undefined when the user closed the session before it was up.
 */
export async function openSession(
  d: DiscoveredSession,
  opts: { show: boolean },
): Promise<string | undefined> {
  const show = opts.show ? returnHere() : () => {};
  const underWay = opening.get(d.path);
  const start =
    underWay ??
    resume(d).finally(() => {
      opening.delete(d.path);
      useStore.getState().setOpening(d.path, false);
    });
  opening.set(d.path, start);
  const id = await start;
  if (id) show(id);
  // Closed while it was starting, and opened from the list again since.
  else if (underWay && opts.show) return openSession(d, opts);
  return id;
}

async function resume(d: DiscoveredSession): Promise<string | undefined> {
  const { prefs, sessions } = useStore.getState();
  const old = Object.values(sessions).find((v) => v.summary.ompSessionPath === d.path);
  if (old && !workerGone(old) && old.summary.runState !== "error") return old.summary.sessionId;
  useStore.getState().setOpening(d.path, true);

  // Re-apply the session's remembered preset so a restart doesn't silently
  // fall back to OMP defaults until the user reselects it. Woken, a session
  // goes on with what it had, which may differ from its preset by now.
  const remembered = old?.presetName ?? prefs.sessionPresetByPath[d.path];
  const preset = old ? undefined : prefs.presets.find((p) => p.name === remembered);
  // Advisors must ride along in the boot config: a resume that launches with
  // [] runs the whole session with zero reviewers no matter what the preset says.
  const advisors = (old?.advisors ?? preset?.advisors ?? []).map((a) => ({ ...a }));
  const approvalMode =
    old?.approvalMode ?? (prefs.sessionApprovalByPath[d.path] as ApprovalMode | undefined);
  // OMP writes the file with the first reply. Without one there may be nothing
  // to read back, so the engine is told what the session was to run with.
  const unsaved = old && !old.transcript.some((i) => i.kind === "assistant" && !i.streaming);

  // Closing an idle/stopped worker does not send a prompt. Keep its UI
  // transcript until replacement succeeds, so failed recovery loses nothing.
  if (old) await engine.request("sessions.close", { sessionId: old.summary.sessionId });
  const projectPath = d.projectPath ?? d.cwd;
  const proj = await engine.request("project.open", { path: projectPath });
  const { session } = await engine.request("sessions.create", {
    projectPath,
    title: d.title,
    advisors,
    resumeSessionPath: d.path,
    model: unsaved ? old.summary.model : undefined,
    thinkingLevel: unsaved ? old.summary.thinkingLevel : undefined,
    // Slow mode on Claude and extended context are runtime-only in the
    // worker (never written to OMP's config or the session file), so a
    // woken or recovered session must be told again what it was running.
    slowMode: (old ? old.summary.slowMode : preset?.slowMode) || undefined,
    extendedContext: (old ? old.summary.extendedContext : preset?.extendedContext) || undefined,
    // Restore the session's remembered approval mode at boot, so the
    // tier gate is correct from the first tool call.
    approvalMode,
  });
  const st = useStore.getState();
  const id = old?.summary.sessionId ?? session.sessionId;
  const dismiss = () => {
    st.removeSession(session.sessionId);
    void engine.request("sessions.close", { sessionId: session.sessionId }).catch(() => {});
  };
  // Before the view changes, so the conversation does not blink out.
  const events = await history(session.sessionId).catch((e) => {
    dismiss();
    throw e;
  });
  st.addProject(proj.project);
  if (!old) {
    st.addSession(session, advisors, { resumed: true, show: false });
    st.hydrateTranscript(id, events);
  } else if (useStore.getState().sessions[id]) {
    engine.adopt(id, session.sessionId);
    st.sessionWoke(id, session, advisors, events);
    returnLost(id, old, events);
  } else {
    // Closed while it was starting. It must not come back, let alone go to work.
    dismiss();
    return undefined;
  }
  if (session.ompSessionPath !== d.path) {
    // It goes on in another file, which has nothing remembered under its name.
    if (remembered) st.setSessionPreset(id, remembered);
    if (approvalMode) st.setSessionApproval(id, approvalMode);
  }
  if (preset?.model) {
    void engine
      .request("session.setModel", {
        sessionId: id,
        model: preset.model,
        thinkingLevel: preset.thinkingLevel,
      })
      .catch(() => {});
  }
  for (const [type, enabled] of [
    ["session.setFastMode", preset?.fastMode],
    ["session.setSlowMode", preset?.slowMode],
    ["session.setExtendedContext", preset?.extendedContext],
  ] as const) {
    if (enabled) void engine.request(type, { sessionId: id, enabled }).catch(() => {});
  }
  void loadDiscovered();
  return id;
}

/**
 * What was asked just before a process died may not have reached the session's
 * file. The conversation goes on without it, so give it back instead of
 * leaving the user to notice.
 */
function returnLost(id: string, old: SessionView, events: ProductEvent[]): void {
  if (!old.interrupted) return;
  // A reply, or the result of a command, says that what came before it is settled.
  const answered = lastIndex(
    old.transcript,
    (i) => (i.kind === "assistant" && !i.streaming) || (i.kind === "system" && i.tone === "info"),
  );
  const last = old.transcript
    .slice(answered + 1)
    .filter((i): i is typeof i & UserItem => i.kind === "user" && !onItsWay.has(i.id));
  const saved = events.filter((e) => e.type === "user.message").map(typedText);
  const recent = last.length ? saved.slice(-last.length) : [];
  const lost = last.filter((i) => {
    const at = recent.indexOf(typedText(i));
    if (at >= 0) recent.splice(at, 1);
    return at < 0;
  });
  if (!lost.length) return;
  const st = useStore.getState();
  for (const i of lost) st.removeTranscriptItem(id, i.id);
  handBack(id, lost);
  const what = lost.length === 1 ? "your last message was" : "your last messages were";
  report({
    kind: "engine",
    message: `This session stopped before ${what} saved${saved.length ? "" : ", so the agent starts over"}. You find ${lost.length === 1 ? "it" : "them"} in the message box.`,
  });
}

/** Let a session go. Its conversation stays on disk, listed as closed or as archived. */
export async function closeSession(sessionId: string, archive = false): Promise<void> {
  const st = useStore.getState();
  const path = st.sessions[sessionId]?.summary.ompSessionPath;
  if (path) {
    const { openSessionPaths, archivedSessions } = st.prefs;
    st.updatePrefs({
      openSessionPaths: openSessionPaths.filter((p) => p !== path),
      archivedSessions: archive ? [...new Set([...archivedSessions, path])] : archivedSessions,
    });
  }
  st.removeSession(sessionId);
  await engine.request("sessions.close", { sessionId }).catch(() => {});
  await loadDiscovered();
}

const asked = (v: SessionView): boolean => v.transcript.some((i) => i.kind === "user");

/** Make sure a session has a process to talk to. False when the user has closed it. */
export async function wake(sessionId: string): Promise<boolean> {
  const v = useStore.getState().sessions[sessionId];
  if (!v) return false;
  if (!workerGone(v)) return true;
  if (!v.summary.ompSessionPath)
    throw { kind: "engine", message: "This session ended before it was saved. Start a new one." };
  return Boolean(await openSession(asDiscovered(v), { show: false }));
}

const failedWith = (e: unknown, message: string) =>
  (e as { message?: string } | undefined)?.message === message;

/** Run a request, once more if the session went to sleep just as it was sent. */
async function wakingAgain(sessionId: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (e) {
    if (!failedWith(e, ASLEEP) || !(await wake(sessionId))) throw e;
    await run();
  }
}

/** Ask something of a session, asleep or not, and show the error when it fails. */
export async function onLive(sessionId: string, run: () => Promise<unknown>): Promise<void> {
  try {
    if (await wake(sessionId)) await wakingAgain(sessionId, run);
  } catch (e) {
    if (useStore.getState().sessions[sessionId]) report(e);
  }
}

type UserItem = Extract<SessionView["transcript"][number], { kind: "user" }>;

const joined = (first: ComposerDraft | undefined, then: ComposerDraft | undefined) => ({
  text: [first?.text, then?.text].filter((t) => t?.trim()).join("\n\n"),
  attachments: [...(first?.attachments ?? []), ...(then?.attachments ?? [])],
});

/** Put messages the agent will not get to back where they can be sent again. */
function handBack(sessionId: string, items: UserItem[]): void {
  if (!items.length) return;
  const draft = {
    text: items.map((i) => i.text).join("\n\n"),
    attachments: items.flatMap((i) => i.attachments ?? []).filter((a) => a.path) as Attachment[],
  };
  useStore.getState().giveBack(sessionId, draft);
  // Messages that are still on their way were sent after these.
  if (leaving.has(sessionId)) returned.set(sessionId, joined(draft, returned.get(sessionId)));
}

/**
 * Messages the engine has not answered for yet, by the id of their bubble. It
 * either takes such a message or refuses it, and a refusal gives it back.
 */
const onItsWay = new Set<string>();

/** Stop and a dead process drop what was still waiting to be seen. */
export function takeBackUnseen(sessionId: string): void {
  const st = useStore.getState();
  const items = (st.sessions[sessionId]?.transcript ?? []).filter(
    (i): i is typeof i & UserItem =>
      i.kind === "user" && i.pickup === "unread" && !onItsWay.has(i.id),
  );
  for (const i of items) st.removeTranscriptItem(sessionId, i.id);
  handBack(sessionId, items);
}

/** A message can wait for a push or a merge in its folder, so it is given more time than most. */
const PROMPT_TIMEOUT_MS = 10 * 60_000;
/** Per session, the last message to leave: they leave in the order they were sent. */
const leaving = new Map<string, Promise<unknown>>();
/** What has come back while they were on their way: the next one goes behind it. */
const returned = new Map<string, ComposerDraft>();
let sent = 0;

/** `uploads` are files that are still being stored. The message goes when they are. */
export async function sendPrompt(
  sessionId: string,
  text: string,
  whenBusy: "steer" | "queue",
  attachments: Attachment[] = [],
  uploads: Upload[] = [],
): Promise<void> {
  const st = useStore.getState();
  // Optimistically show the user's message immediately; the worker echoes it
  // once OMP picks it up, and the store reconciles that echo into this
  // bubble by id pattern + text (see reduce "user.message").
  const messageId = `u${Date.now()}${++sent}`;
  onItsWay.add(messageId);
  // Only this message is sent after a recovery. The prompt of an interrupted
  // task is never repeated by itself.
  const ready = Promise.all([
    Promise.allSettled([wake(sessionId)]).then(([r]) => r),
    Promise.allSettled(uploads.map((u) => u.stored)),
  ]);
  st.apply({
    type: "user.message",
    sessionId,
    messageId,
    text,
    attachments: [...attachments, ...uploads.map(({ kind, name }) => ({ kind, name }))],
  });
  const before = leaving.get(sessionId);
  const turn = (async () => {
    await before;
    return ready;
  })();
  leaving.set(sessionId, turn);
  let files = attachments;
  try {
    const [awake, stored] = await turn;
    files = [...attachments, ...stored.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []))];
    for (const r of [awake, ...stored]) if (r.status === "rejected") throw r.reason;
    // Closed by the user meanwhile.
    if (!useStore.getState().sessions[sessionId]) return;
    if (uploads.length) st.setItemAttachments(sessionId, messageId, files);
    const sentFiles = files.length ? files.map(({ kind, path }) => ({ kind, path })) : undefined;
    await wakingAgain(sessionId, () =>
      engine.request(
        "session.prompt",
        { sessionId, text, whenBusy, attachments: sentFiles, messageId },
        PROMPT_TIMEOUT_MS,
      ),
    );
  } catch (e) {
    // The send failed: the bubble must not sit there looking delivered, and its
    // text goes back to the composer. One that is no longer there under this id
    // was seen by the agent after all.
    if (st.removeTranscriptItem(sessionId, messageId)) {
      const before = returned.get(sessionId);
      const draft = { text, attachments: files };
      st.giveBack(sessionId, draft, before);
      returned.set(sessionId, joined(before, draft));
    }
    // Closing a session calls off what was on its way there.
    if (!useStore.getState().sessions[sessionId]) return;
    if (!failedWith(e, CALLED_OFF.prompt)) report(e);
  } finally {
    onItsWay.delete(messageId);
    if (leaving.get(sessionId) === turn) {
      leaving.delete(sessionId);
      returned.delete(sessionId);
    }
  }
}

export async function forkSession(sessionId: string): Promise<void> {
  const st = useStore.getState();
  const src = st.sessions[sessionId];
  if (!src) return;
  if (!src.summary.ompSessionPath || !asked(src))
    return report({ kind: "configuration", message: "There is nothing to fork yet." });
  const show = returnHere();
  try {
    // By its file, not its id: that also works while the session is asleep.
    const { session } = await engine.request("session.fork", {
      sourcePath: src.summary.ompSessionPath,
      projectPath: src.summary.projectPath,
      title: `${src.summary.title} (fork)`,
      advisors: src.advisors,
    });
    st.addSession(session, src.advisors, { show: false });
    show(session.sessionId);
    await refetchTranscript(session.sessionId);
  } catch (e) {
    report(e);
  }
}
