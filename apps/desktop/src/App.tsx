/**
 * Application shell.
 *
 * Holds no session runtime state of its own: everything lives in the store and
 * is driven by engine events, so unmounting a view never affects a running
 * agent. Switching the visible session is a pure UI selection.
 */

import {
  type AdvisorConfig,
  type DiscoveredSession,
  isActiveRunState,
  type SessionLaunchConfig,
  type SessionSearchHit,
  type SessionSource,
} from "@orchestrator/protocol";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { JSX } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { CommandPalette } from "./components/CommandPalette";
import { Composer } from "./components/Composer";
import { EngineBanners } from "./components/EngineBanners";
import { Header } from "./components/Header";
import { Home } from "./components/Home";
import { Inbox } from "./components/Inbox";
import { Inspector } from "./components/Inspector";
import { StoppedIcon } from "./components/icons";
import { JobsDock } from "./components/JobsDock";
import { NewSession } from "./components/NewSession";
import { Onboarding } from "./components/Onboarding";
import { PendingBar } from "./components/PendingBar";
import { PreviewPanel } from "./components/PreviewPanel";
import { PromptDialog } from "./components/PromptDialog";
import { QuitDialog } from "./components/QuitDialog";
import { Settings } from "./components/Settings";
import { Sidebar } from "./components/Sidebar";
import { SourceViewer } from "./components/SourceViewer";
import { TodoStrip } from "./components/TodoStrip";
import { Transcript } from "./components/Transcript";
import { UsageCenter } from "./components/UsageCenter";
import { OrbitMark } from "./components/ui/marks";
import { TooltipLayer } from "./components/ui/TooltipLayer";
import { engine } from "./engine-client";
import { composing } from "./lib/keys";
import {
  basename,
  hasLocalPrefs,
  projectDisplayName,
  sanitizePrefs,
  setPrefsSink,
} from "./lib/prefs";
import { inSession, showInTab } from "./lib/session-events";
import { applyTheme } from "./lib/theme";
import { checkForUpdates } from "./lib/updater";
import { inspectable, type SessionView, useStore, workerGone } from "./store";

export function App(): JSX.Element {
  const s = useStore();
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [source, setSource] = useState<SessionSource>();
  const [sourceLoading, setSourceLoading] = useState(false);
  const sourceRequest = useRef(0);
  /** Per-session preview-pane visibility; the detected URL lives in the view. */
  const [previewOpen, setPreviewOpen] = useState<Record<string, boolean>>({});
  const notifyOk = useRef(false);

  const view = s.visibleSessionId ? s.sessions[s.visibleSessionId] : undefined;

  const openHistorySource = useCallback((hit: SessionSearchHit) => {
    const generation = ++sourceRequest.current;
    setSourceLoading(true);
    void engine
      .request("sessions.source", {
        sessionPath: hit.sessionPath,
        entryId: hit.entryId,
      })
      .then((result) => {
        if (generation === sourceRequest.current) setSource(result);
      })
      .catch((e) => {
        if (generation === sourceRequest.current) useStore.getState().setEngineError(e);
      })
      .finally(() => {
        if (generation === sourceRequest.current) setSourceLoading(false);
      });
  }, []);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const hit = (e as CustomEvent<SessionSearchHit>).detail;
      if (hit?.sessionPath && hit.entryId) openHistorySource(hit);
    };
    window.addEventListener("orchestrator:open-history", onOpen);
    return () => window.removeEventListener("orchestrator:open-history", onOpen);
  }, [openHistorySource]);

  // ---- notifications ------------------------------------------------------
  useEffect(() => {
    void (async () => {
      let ok = await isPermissionGranted();
      if (!ok) ok = (await requestPermission()) === "granted";
      notifyOk.current = ok;
    })();
  }, []);

  const notify = useCallback((title: string, body: string) => {
    if (notifyOk.current) sendNotification({ title, body });
  }, []);

  // ---- theme --------------------------------------------------------------
  useEffect(() => applyTheme(s.prefs.theme), [s.prefs.theme]);

  // ---- updates ------------------------------------------------------------
  // Silent checks: at startup, again shortly after (a launch can race a fresh
  // publish or an offline boot), hourly, and whenever the window regains focus
  // (throttled) — so a new release is offered in minutes, not hours. The feed
  // is one static JSON file; this cadence is negligible traffic.
  useEffect(() => {
    let last = Date.now();
    const run = () => {
      last = Date.now();
      void checkForUpdates({ silent: true });
    };
    run();
    const retry = setTimeout(() => {
      if (!useStore.getState().updateAvailable) run();
    }, 5 * 60_000);
    const t = setInterval(run, 60 * 60_000);
    const onFocus = () => {
      const st = useStore.getState();
      if (Date.now() - last > 15 * 60_000 && !st.updateAvailable && !st.updateBusy) run();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      clearTimeout(retry);
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // ---- engine wiring ------------------------------------------------------
  useEffect(() => {
    engine.onEvent = (e) => {
      const st = useStore.getState();
      const before = st.sessions[e.sessionId];
      st.apply(e);

      // A finished turn moved the provider's usage needle — refetch limits so
      // the Usage panel doesn't show launch-time numbers all day.
      if (e.type === "session.finished") void refreshQuotas();

      // Remember which sessions are open in this app, so a relaunch keeps
      // them under their project group instead of "Previous sessions".
      if (e.type === "session.persisted" && e.ompSessionPath) {
        const open = st.prefs.openSessionPaths;
        if (!open.includes(e.ompSessionPath)) {
          st.updatePrefs({ openSessionPaths: [...open, e.ompSessionPath].slice(-100) });
        }
      }

      // Publication, not the end of an agent run, is the completion boundary.
      if (e.type === "task.updated" && e.task.answer && e.task.phase === "complete") {
        const previous = before?.tasks[e.task.requestId]?.answer;
        const watching = st.visibleSessionId === e.sessionId && document.hasFocus();
        if (before && !previous && !watching && st.prefs.notifications.completion) {
          notify(`${before.summary.title} finished`, "The final answer is ready.");
        }
      }
    };

    engine.onLifecycle = (e) => {
      const st = useStore.getState();
      if (e.type === "engine.status") st.setEngineStage(e.stage);
      if (e.type === "engine.ready") {
        st.setEngineStage("ready");
        st.setEngineInfo({
          ompVersion: e.info.ompVersion,
          engineVersion: e.info.engineVersion,
          arch: e.info.arch,
          protocolVersion: e.info.protocolVersion,
          agentDir: e.info.agentDir,
        });
        void loadCatalogue();
        void loadDiscovered();
        // Durable prefs: every save also lands in a file under Application
        // Support, and a wiped localStorage restores from it on next launch.
        setPrefsSink((p) => {
          void engine.request("prefs.save", { prefs: p }).catch(() => {});
        });
        void engine
          .request("prefs.load", {})
          .then((res) => {
            const cur = useStore.getState();
            if (res.prefs && !hasLocalPrefs()) {
              cur.updatePrefs(sanitizePrefs(res.prefs));
            } else {
              // Heal a missing/stale mirror from the live prefs.
              void engine.request("prefs.save", { prefs: cur.prefs }).catch(() => {});
            }
          })
          .catch(() => {});
      }
      if (e.type === "engine.error") st.setEngineError(e.error);
      if (e.type === "engine.auth") {
        // The engine never opens a browser itself; the OAuth URL arrives here.
        // https (or OMP's localhost launch route) only, and a failure to open
        // must be SAID — this is the whole provider sign-in path.
        if (e.status === "browser" && e.url) {
          const url = e.url;
          const openable =
            /^https:\/\//i.test(url) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/i.test(url);
          if (openable) {
            void openUrl(url).catch(() => {
              st.setEngineError({
                kind: "auth",
                message: `Could not open the sign-in page. Open it manually: ${url}`,
              });
            });
          } else {
            st.setEngineError({
              kind: "auth",
              message: `Refusing to open a non-https sign-in URL. Open it manually: ${url}`,
            });
          }
          // Device-code flows put the code the user must type here.
          if (e.message) st.setAuthNotice(e.message);
        }
        if (e.status === "prompt") {
          if (e.promptId && e.message) {
            st.setAuthPrompt({
              promptId: e.promptId,
              provider: e.provider,
              message: e.message,
              placeholder: e.placeholder,
              allowEmpty: e.allowEmpty,
              secret: e.secret,
              confirm: e.confirm,
            });
          } else if (e.message) {
            st.setAuthNotice(e.message);
          }
        }
        if (e.status === "done") {
          st.setAuthNotice(undefined);
          st.setAuthPrompt(undefined);
        }
        if (e.status === "failed") {
          st.setAuthNotice(undefined);
          st.setAuthPrompt(undefined);
          if (e.message) st.setEngineError({ kind: "auth", message: e.message });
        }
      }
    };

    engine.onSupervisor = (ev) => {
      const st = useStore.getState();
      // A restart that was asked for announces only the new process, so the old
      // one's end is read from that. At launch there is no session to touch.
      if (ev.kind === "exited" || ev.kind === "spawning") {
        if (ev.kind === "exited") st.setEngineStage("offline");
        // Never pretend an in-flight request survived a dead process.
        st.markAllInterrupted(
          "The engine stopped. This session was interrupted; its transcript is preserved.",
        );
      }
      if (ev.kind === "launch-failed") {
        st.setEngineStage("offline");
        st.setEngineError({
          kind: "packaging-mismatch",
          message: ev.message ?? "The bundled OMP engine could not start.",
          detail: ev.detail,
        });
      }
      if (ev.kind === "ready") st.setEngineStage("starting");
    };

    // Dropped frames: the sequence counter is engine-global, so the loss
    // cannot be attributed to one session — refetch every live session's
    // authoritative transcript rather than leaving any of them with a hole.
    engine.onSequenceGap = () => {
      for (const id of Object.keys(useStore.getState().sessions)) {
        void refetchTranscript(id);
      }
    };

    void engine.connect();
    return () => engine.dispose();
  }, [notify]);

  /**
   * `rediscover` re-runs OMP's provider model discovery instead of serving the
   * engine's cached catalogue. Boot passes false (discovery is already settling
   * behind the first `models.list`); the periodic reload passes true.
   *
   * That request is cache-aware upstream: OMP's built-in discovery holds a
   * two-hour TTL, so this asks every ten minutes but only reaches the provider
   * once the TTL lapses. Deliberate — polling every configured provider's model
   * endpoint six times an hour would cost real requests and risk rate limits to
   * learn something that changes a few times a year.
   */
  const loadCatalogue = async (rediscover = false) => {
    try {
      const [m, p] = await Promise.all([
        engine.request("models.list", rediscover ? { refresh: true } : {}),
        engine.request("providers.list", {}),
      ]);
      useStore.getState().setCatalogue(m.models, p.providers);
    } catch {
      /* the picker degrades to "OMP default" rather than blocking startup */
    }
    await refreshQuotas();
  };

  const refreshQuotas = async () => {
    try {
      const q = await engine.request("providers.quota", {});
      useStore.getState().setQuotas(q.quotas);
    } catch {
      /* quota is optional; absence renders as "not reported", stale values stay */
    }
  };

  // Periodic quota refresh so limits stay current even without local activity
  // (other machines and the CLI consume the same windows).
  useEffect(() => {
    const t = setInterval(() => {
      // Full catalogue refresh (models + providers + quotas) so a credential
      // that dies mid-session (expired OAuth grant) surfaces as a banner
      // without an app restart, and a newly released model becomes selectable
      // without one either (within OMP's two-hour discovery TTL).
      if (useStore.getState().engineStage === "ready") void loadCatalogue(true);
    }, 600_000);
    return () => clearInterval(t);
  }, []);

  const loadDiscovered = async () => {
    try {
      const res = await engine.request("sessions.discover", {});
      const st = useStore.getState();
      st.setDiscovered(res.sessions);
      // Prune remembered-open paths whose session files no longer exist.
      const known = new Set(res.sessions.map((d) => d.path));
      const pruned = st.prefs.openSessionPaths.filter((p) => known.has(p));
      if (pruned.length !== st.prefs.openSessionPaths.length) {
        st.updatePrefs({ openSessionPaths: pruned });
      }
    } catch {
      /* discovery is progressive enhancement */
    }
  };

  const refetchTranscript = async (sessionId: string) => {
    try {
      const res = await engine.request("session.transcript", { sessionId });
      if (res.events.length) useStore.getState().hydrateTranscript(sessionId, res.events);
    } catch {
      /* a dead worker has no transcript to refetch */
    }
  };

  // ---- actions ------------------------------------------------------------
  const createSession = async (config: SessionLaunchConfig): Promise<string | undefined> => {
    setCreating(true);
    try {
      // Open the project FIRST: if the folder is bad we fail before a worker
      // exists, so a failed create can never orphan a process.
      const proj = await engine.request("project.open", { path: config.projectPath });
      const res = await engine.request("sessions.create", config);
      useStore.getState().addProject(proj.project);
      useStore.getState().addSession(res.session, config.advisors ?? []);
      // The launch-time mode is already enforced worker-side; record it so
      // the composer chip shows it and it persists across restarts.
      if (config.approvalMode) {
        useStore.getState().setSessionApproval(res.session.sessionId, config.approvalMode);
      }
      useStore.getState().setNewSession(false);
      return res.session.sessionId;
    } catch (e) {
      useStore.getState().setEngineError(e as never);
      return undefined;
    } finally {
      setCreating(false);
    }
  };

  // Home-screen launch: create the session and fire the first message in one
  // motion, so "type what you want, hit Enter" is the whole flow.
  const launchWithPrompt = async (
    config: SessionLaunchConfig,
    firstMessage: string,
    presetName?: string,
    attachments: Array<{ kind: "image" | "file"; name: string; path: string }> = [],
  ): Promise<boolean> => {
    const id = await createSession(config);
    if (!id) return false;
    if (presetName) useStore.getState().setSessionPreset(id, presetName);
    sendTo(id, firstMessage, "steer", attachments);
    return true;
  };

  // Whole-row click makes accidental double-activation easy; one resume of the
  // same session file at a time, or two workers would fight over it.
  const resuming = useRef<string | null>(null);

  const resumeSession = async (d: DiscoveredSession): Promise<string | undefined> => {
    if (resuming.current) return undefined;
    resuming.current = d.path;
    setCreating(true);
    try {
      // Re-apply the session's remembered preset so a restart doesn't silently
      // fall back to OMP defaults until the user reselects it. Advisors must
      // ride along in the boot config: a resume that launches with [] runs the
      // whole session with zero reviewers no matter what the preset says.
      const prefs = useStore.getState().prefs;
      const remembered = prefs.sessionPresetByPath[d.path];
      const preset = remembered ? prefs.presets.find((p) => p.name === remembered) : undefined;
      const oldView = Object.values(useStore.getState().sessions).find(
        (v) => v.summary.ompSessionPath === d.path,
      );
      if (oldView && !workerGone(oldView) && oldView.summary.runState !== "error") {
        useStore.getState().select(oldView.summary.sessionId);
        return oldView.summary.sessionId;
      }
      // Woken, a session goes on with what it had, which may differ from its
      // preset by now. Only one reopened from disk is told the preset again.
      const advisors = (oldView ? oldView.advisors : (preset?.advisors ?? [])).map((a) => ({
        ...a,
      }));
      // Closing an idle/stopped worker does not send a prompt. Keep its UI
      // transcript until replacement succeeds, so failed recovery loses nothing.
      if (oldView) await engine.request("sessions.close", { sessionId: oldView.summary.sessionId });
      const projectPath = d.projectPath ?? d.cwd;
      const proj = await engine.request("project.open", { path: projectPath });
      const res = await engine.request("sessions.create", {
        projectPath,
        title: d.title,
        advisors,
        resumeSessionPath: d.path,
        // Slow mode on Claude and extended context are runtime-only in the
        // worker (never written to OMP's config or the session file), so a
        // woken or recovered session must be told again what it was running.
        slowMode: (oldView ? oldView.summary.slowMode : preset?.slowMode) || undefined,
        extendedContext:
          (oldView ? oldView.summary.extendedContext : preset?.extendedContext) || undefined,
        // Restore the session's remembered approval mode at boot, so the
        // tier gate is correct from the first tool call.
        approvalMode: prefs.sessionApprovalByPath[d.path] as
          | "always-ask"
          | "write"
          | "yolo"
          | undefined,
      });
      useStore.getState().addProject(proj.project);
      // The composer holds what is typed until it leaves the session; have it
      // hand that over first, or it would be parked under an id that is gone.
      window.dispatchEvent(new CustomEvent("orchestrator:park-draft"));
      const draft = oldView && useStore.getState().drafts[oldView.summary.sessionId];
      useStore.getState().addSession(res.session, advisors, { resumed: true });
      if (draft) useStore.getState().setDraft(res.session.sessionId, draft);
      if (oldView) useStore.getState().removeSession(oldView.summary.sessionId);
      if (!oldView && preset?.model) {
        void engine
          .request("session.setModel", {
            sessionId: res.session.sessionId,
            model: preset.model,
            thinkingLevel: preset.thinkingLevel,
          })
          .catch(() => {});
      }
      if (!oldView && preset?.fastMode) {
        void engine
          .request("session.setFastMode", { sessionId: res.session.sessionId, enabled: true })
          .catch(() => {});
      }
      if (!oldView && preset?.slowMode) {
        void engine
          .request("session.setSlowMode", { sessionId: res.session.sessionId, enabled: true })
          .catch(() => {});
      }
      if (!oldView && preset?.extendedContext) {
        void engine
          .request("session.setExtendedContext", {
            sessionId: res.session.sessionId,
            enabled: true,
          })
          .catch(() => {});
      }
      // Pull the persisted conversation into the view.
      await refetchTranscript(res.session.sessionId);
      void loadDiscovered();
      return res.session.sessionId;
    } catch (e) {
      useStore.getState().setEngineError(e as never);
      return undefined;
    } finally {
      setCreating(false);
      resuming.current = null;
    }
  };

  const openSourceConversation = async (): Promise<void> => {
    if (!source) return;
    const discovered = await engine.request("sessions.discover", {});
    const d = discovered.sessions.find((entry) => entry.path === source.hit.sessionPath);
    if (!d) throw new Error("This source session is no longer available.");
    const id = await resumeSession(d);
    if (!id)
      throw new Error("Could not open this conversation. The source remains available here.");
    await refetchTranscript(id);
    const st = useStore.getState();
    const v = st.sessions[id];
    const present =
      v?.transcript.some(
        (item) => item.sourceEntryId === source.hit.entryId || item.id === source.hit.entryId,
      ) ||
      Object.values(v?.tasks ?? {}).some((task) => task.answer?.messageId === source.hit.entryId);
    if (!present) {
      throw new Error(
        "The conversation is open, but this source is outside its current rendered history. Read it here; no conversation branch has been changed.",
      );
    }
    st.setTranscriptJump({ sessionId: id, entryId: source.hit.entryId });
    setSource(undefined);
  };

  const asDiscovered = (v: SessionView): DiscoveredSession => ({
    ompSessionId: v.summary.ompSessionId ?? "",
    path: v.summary.ompSessionPath!,
    cwd: v.summary.workspacePath ?? v.summary.projectPath,
    projectPath: v.summary.projectPath,
    workspaceMode: v.summary.workspaceMode,
    title: v.summary.title,
    messageCount: v.summary.messageCount,
    sizeBytes: 0,
    openInThisApp: false,
  });

  const resumeView = async (v: SessionView): Promise<void> => {
    if (!v.summary.ompSessionPath)
      throw new Error("This session has no persisted transcript to restore.");
    if (!(await resumeSession(asDiscovered(v))))
      throw new Error("Session could not be restored. Its transcript is preserved.");
  };

  const recoverable = new Map<string, DiscoveredSession>();
  for (const d of s.discovered) {
    if (s.prefs.openSessionPaths.includes(d.path) && !d.openInThisApp && !d.cwdMissing) {
      recoverable.set(d.path, d);
    }
  }
  for (const v of Object.values(s.sessions)) {
    if (v.summary.ompSessionPath && workerGone(v))
      recoverable.set(v.summary.ompSessionPath, asDiscovered(v));
  }
  for (const v of Object.values(s.sessions)) {
    if (v.summary.ompSessionPath && !workerGone(v) && v.summary.runState !== "error") {
      recoverable.delete(v.summary.ompSessionPath);
    }
  }

  const restoreSessions = async (): Promise<void> => {
    if (restoring || resuming.current) return;
    setRestoring(true);
    const failures: string[] = [];
    const total = recoverable.size;
    try {
      // Sequential restore avoids a burst of worker/MCP startup. No prompt is replayed.
      for (const d of recoverable.values()) {
        if (!(await resumeSession(d))) failures.push(d.title);
        useStore.getState().setMainView("inbox");
      }
      if (failures.length)
        throw new Error(
          `Could not restore: ${failures.join(", ")}.${
            failures.length < total ? " The others were restored." : ""
          }`,
        );
    } finally {
      setRestoring(false);
    }
  };

  const forkSession = useCallback(async (sessionId: string) => {
    const st = useStore.getState();
    const src = st.sessions[sessionId];
    if (!src?.summary.ompSessionPath) return;
    try {
      const res = await engine.request("session.fork", {
        sessionId,
        title: `${src.summary.title} (fork)`,
      });
      st.addSession(res.session, src.advisors);
      await refetchTranscript(res.session.sessionId);
    } catch (e) {
      st.setEngineError(e as never);
    }
  }, []);

  useEffect(() => {
    const onFork = (e: Event) => {
      const id = (e as CustomEvent).detail?.sessionId;
      if (id) void forkSession(id);
    };
    window.addEventListener("orchestrator:fork", onFork);
    return () => window.removeEventListener("orchestrator:fork", onFork);
  }, [forkSession]);

  const sendTo = (
    id: string,
    text: string,
    whenBusy: "steer" | "queue",
    attachments: Array<{ kind: "image" | "file"; name: string; path: string }> = [],
  ) => {
    // Optimistically show the user's message immediately; the worker echoes it
    // once OMP picks it up, and the store reconciles that echo into this
    // bubble by id pattern + text (see reduce "user.message").
    const messageId = `u${Date.now()}`;
    useStore.getState().apply({
      type: "user.message",
      sessionId: id,
      messageId,
      text,
      attachments: attachments.map((a) => ({ kind: a.kind, name: a.name, path: a.path })),
    });
    void engine
      .request("session.prompt", {
        sessionId: id,
        text,
        whenBusy,
        attachments: attachments.length
          ? attachments.map((a) => ({ kind: a.kind, path: a.path }))
          : undefined,
      })
      .catch((e) => {
        // The send failed: the bubble must not sit there looking delivered,
        // and the text (its only surviving copy) goes back to the composer.
        const st = useStore.getState();
        st.removeTranscriptItem(id, messageId);
        st.setComposerPrefill({ sessionId: id, text, attachments });
        st.setEngineError(e);
      });
  };

  const send = (
    text: string,
    whenBusy: "steer" | "queue",
    attachments: Array<{ kind: "image" | "file"; name: string; path: string }> = [],
  ) => {
    if (!s.visibleSessionId) return;
    const id = s.visibleSessionId;
    const view = useStore.getState().sessions[id];
    // Only the message the user just submitted is sent after recovery.
    // The interrupted task's previous prompt is never automatically repeated.
    if (view?.summary.ompSessionPath && workerGone(view)) {
      void (async () => {
        const newId = await resumeSession(asDiscovered(view));
        if (newId) sendTo(newId, text, whenBusy, attachments);
        else useStore.getState().setComposerPrefill({ sessionId: id, text, attachments });
      })();
      return;
    }
    sendTo(id, text, whenBusy, attachments);
  };

  const abort = useCallback(() => {
    const id = useStore.getState().visibleSessionId;
    if (id) void engine.request("session.abort", { sessionId: id }).catch(() => {});
  }, []);

  // ---- quit flow ----------------------------------------------------------
  const quitNow = useCallback(async () => {
    try {
      // The ack is honest now — it resolves only after every worker has been
      // disposed and the usage index flushed, so the budget must cover the
      // engine's own teardown ladder (up to ~17s/worker, in parallel).
      await engine.request("engine.shutdown", { force: false }, 30_000);
    } catch {
      /* the engine may already be gone */
    }
    await invoke("app_quit").catch(() => {});
  }, []);

  useEffect(() => {
    const un = listen("app://exit-requested", () => {
      const st = useStore.getState();
      const running = Object.values(st.sessions).filter((v) =>
        isActiveRunState(v.summary.runState),
      ).length;
      if (running > 0) st.setQuitConfirm({ running });
      else void quitNow();
    });
    return () => void un.then((f) => f());
  }, [quitNow]);

  // ---- menus --------------------------------------------------------------
  useEffect(() => {
    const st = () => useStore.getState();
    const uns: Array<Promise<() => void>> = [
      listen("menu://new-session", () => st().goHome()),
      listen("menu://open-project", () => st().setNewSession(true)),
      listen("menu://command-palette", () => st().setPalette(true, "commands")),
      listen("menu://toggle-sidebar", () => st().toggleSidebar()),
      listen("menu://toggle-inspector", () => st().toggleInspector()),
      listen("menu://session-abort", () => abort()),
      listen("menu://session-compact", () => {
        const id = st().visibleSessionId;
        if (id)
          void engine
            .request("session.compact", { sessionId: id })
            .catch((e) => st().setEngineError(e));
      }),
      listen("menu://session-fork", () => {
        const id = st().visibleSessionId;
        if (id) void forkSession(id);
      }),
      listen("menu://session-model", () => inSession("change-model")),
      listen("menu://session-advisors", () => inSession("configure-advisors")),
      listen("menu://settings", () => st().setMainView("settings")),
      listen("menu://view-usage", () => st().setMainView("usage")),
      listen("menu://view-changes", () => showInTab("changes")),
    ];
    return () => {
      void Promise.all(uns).then((fns) => {
        for (const f of fns) f();
      });
    };
  }, [abort, forkSession]);

  // ---- keyboard -----------------------------------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (composing(e)) return;
      const meta = e.metaKey || e.ctrlKey;
      const st = useStore.getState();
      if (meta && !e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        st.goHome();
      } else if (meta && e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        st.setPalette(true, "commands");
      } else if (meta && e.key.toLowerCase() === "k") {
        e.preventDefault();
        st.setPalette(true, "sessions");
      } else if (meta && e.key === ",") {
        e.preventDefault();
        st.setMainView(st.mainView === "settings" ? "sessions" : "settings");
      } else if (meta && e.key.toLowerCase() === "u") {
        e.preventDefault();
        st.setMainView(st.mainView === "usage" ? "sessions" : "usage");
      } else if (meta && e.key.toLowerCase() === "f" && !e.shiftKey && !e.altKey) {
        // Native find can't reach unmounted history; the transcript has its own.
        if (st.mainView === "sessions" && st.visibleSessionId) {
          e.preventDefault();
          window.dispatchEvent(new CustomEvent("orchestrator:find"));
        }
      } else if (meta && e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        // ⌥⌘↑/↓ cycles through open sessions in sidebar order.
        e.preventDefault();
        const order = st.order;
        if (order.length > 1) {
          const cur = st.visibleSessionId ? order.indexOf(st.visibleSessionId) : -1;
          const step = e.key === "ArrowUp" ? -1 : 1;
          const next = order[(cur + step + order.length) % order.length];
          if (next) st.select(next);
        }
      } else if (e.key === "Escape") {
        // One consistent rule: Escape dismisses the topmost surface.
        if (st.paletteOpen) st.setPalette(false);
        else if (st.renameTarget) st.setRenameTarget(undefined);
        else if (st.newSessionOpen) st.setNewSession(false);
        else if (st.quitConfirm) st.setQuitConfirm(undefined);
        else if (st.mainView !== "sessions") st.setMainView("sessions");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // A menu left open would lie on top of what opens next.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("orchestrator:dismiss"));
  }, [s.paletteOpen, s.mainView, s.newSessionOpen]);

  // Back from Settings, typing goes on where it was.
  useEffect(() => {
    if (s.mainView === "sessions" && document.activeElement === document.body)
      document.querySelector<HTMLElement>(".main-page .composer-input")?.focus();
  }, [s.mainView]);

  const discoverAdvisors = useCallback(async (projectPath: string): Promise<AdvisorConfig[]> => {
    try {
      const env = await engine.request("project.environment", { path: projectPath });
      return env.advisors;
    } catch {
      return [];
    }
  }, []);

  // ---- render -------------------------------------------------------------
  // Settings and Usage are pages of their own; the inspector describes a session,
  // or shows a file that a saved conversation linked to.
  const showInspector = s.inspectorOpen && inspectable(s);
  const inSettings = s.mainView === "settings";
  const previewShown = Boolean(view?.previewUrl && previewOpen[view.summary.sessionId]);
  const togglePreview = () => {
    const id = view?.summary.sessionId;
    if (id) setPreviewOpen((p) => ({ ...p, [id]: !p[id] }));
  };

  // The side columns give way before the conversation does: their widths were
  // set in a window that may since have been made smaller.
  const gridColumns = [
    s.sidebarOpen && `minmax(220px, ${s.prefs.sidebarWidth}px)`,
    "minmax(260px, 1fr)",
    showInspector && `minmax(280px, ${s.prefs.inspectorWidth}px)`,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="app" style={{ gridTemplateColumns: gridColumns }}>
      {s.sidebarOpen && (
        <Sidebar onResume={(d) => void resumeSession(d)} onFork={(id) => void forkSession(id)} />
      )}

      <main className="main">
        <Header
          view={view}
          showInspector={showInspector}
          previewOpen={previewShown}
          onTogglePreview={togglePreview}
        />
        <EngineBanners />
        {sourceLoading && (
          <div className="source-loading" role="status">
            <OrbitMark size={15} spinning /> Opening saved conversation…
          </div>
        )}

        {s.mainView === "usage" ? (
          <UsageCenter />
        ) : s.mainView === "inbox" ? (
          <Inbox
            onResume={resumeView}
            onRestore={restoreSessions}
            restoring={restoring}
            restoreCount={recoverable.size}
          />
        ) : (
          <div className="main-stage">
            {/* Settings lies over the page instead of replacing it, so closing it
                lands on the same scroll position and the same half-typed task. */}
            <div className="main-page" inert={inSettings}>
              {view ? (
                <div className="session-split">
                  <div className="session-col">
                    {/* Keyed by session: scroll pin, render window, and find state
                  are per-conversation. Without the key one shared instance
                  carried another session's scroll offset (and unpinned
                  state) across a switch, landing mid-history. */}
                    <Transcript
                      key={view.summary.sessionId}
                      items={view.transcript}
                      sessionId={view.summary.sessionId}
                    />

                    {/* Everything waiting on the user, and the plan, dock on the
                  composer: one place to look, next to where they type. */}
                    <div className="composer-zone">
                      {view.interrupted && view.summary.ompSessionPath && (
                        <div className="dock dock-notice">
                          <StoppedIcon size={15} />
                          <span>This session was interrupted. Its transcript is safe.</span>
                          <span className="spacer" />
                          <button
                            type="button"
                            className="btn small"
                            onClick={() => void resumeView(view).catch((e) => s.setEngineError(e))}
                          >
                            Resume session
                          </button>
                        </div>
                      )}
                      {view.pendingInteractions > 0 && <PendingBar view={view} />}
                      {view.todoPhases && <TodoStrip phases={view.todoPhases} />}
                      {view.jobs && view.jobs.length > 0 && (
                        // Keyed: two sessions can each run a job of the same name.
                        <JobsDock
                          key={view.summary.sessionId}
                          jobs={view.jobs}
                          sessionId={view.summary.sessionId}
                        />
                      )}
                      <Composer
                        sessionId={view.summary.sessionId}
                        runState={view.summary.runState}
                        onSend={send}
                        onAbort={abort}
                        disabled={
                          s.engineStage !== "ready" ||
                          creating ||
                          (Boolean(view.interrupted) && !view.summary.ompSessionPath)
                        }
                      />
                    </div>
                  </div>

                  {previewShown && view.previewUrl && (
                    <PreviewPanel url={view.previewUrl} onClose={togglePreview} />
                  )}
                </div>
              ) : (
                <Home
                  busy={creating}
                  disabled={s.engineStage === "offline"}
                  onLaunch={launchWithPrompt}
                />
              )}
            </div>
            {inSettings && <Settings onClose={() => s.setMainView("sessions")} />}
          </div>
        )}
      </main>

      {showInspector && <Inspector view={view} />}
      {source && (
        <SourceViewer
          key={`${source.hit.sessionPath}:${source.hit.entryId}`}
          source={source}
          onClose={() => setSource(undefined)}
          onOpenConversation={openSourceConversation}
        />
      )}

      {s.renameTarget && (
        <PromptDialog
          title="Rename session"
          initial={s.sessions[s.renameTarget]?.summary.title}
          placeholder="Session title"
          submitLabel="Rename"
          onCancel={() => s.setRenameTarget(undefined)}
          onSubmit={(title) => {
            const sessionId = s.renameTarget;
            s.setRenameTarget(undefined);
            if (sessionId) void engine.request("session.setTitle", { sessionId, title });
          }}
        />
      )}

      {s.renameProjectTarget && (
        <PromptDialog
          title="Rename project"
          initial={projectDisplayName(s.renameProjectTarget, s.prefs.projectAliases)}
          placeholder="Project display name"
          submitLabel="Rename"
          onCancel={() => s.setRenameProjectTarget(undefined)}
          onSubmit={(name) => {
            const path = s.renameProjectTarget;
            s.setRenameProjectTarget(undefined);
            if (!path) return;
            // Display alias only — the folder on disk keeps its real name.
            const aliases = { ...s.prefs.projectAliases };
            if (name === basename(path)) delete aliases[path];
            else aliases[path] = name;
            s.updatePrefs({ projectAliases: aliases });
          }}
        />
      )}

      {s.newSessionOpen && (
        <NewSession
          models={s.models}
          discoverAdvisors={discoverAdvisors}
          busy={creating}
          onCancel={() => s.setNewSession(false)}
          onCreate={(c) => void createSession(c)}
        />
      )}

      {s.paletteOpen && <CommandPalette />}

      {s.quitConfirm && (
        <QuitDialog
          running={s.quitConfirm.running}
          onCancel={() => s.setQuitConfirm(undefined)}
          onQuit={() => void quitNow()}
        />
      )}

      {!s.prefs.setupComplete && <Onboarding />}
      <TooltipLayer />
    </div>
  );
}
