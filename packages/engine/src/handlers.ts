/**
 * Request handlers.
 *
 * One exhaustive switch over the protocol's request union, so adding a request
 * type without handling it is a type error rather than a runtime surprise.
 */
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  canonicalPath,
  gitChanges,
  gitDiff,
  inspectProject,
  isInsideRoot,
  listProjectFiles,
  projectIdFor,
  readProjectFile,
  readSessionSource,
  realParentPath,
  searchSessions,
  shipChanges,
} from "@orchestrator/omp-adapter";
import type {
  EngineRequest,
  RequestType,
  ResponsePayloads,
  UsageRecord,
} from "@orchestrator/protocol";
import { appSupportDir, engineLogPath } from "./logging";
import { ProjectDecisionStore } from "./project-decisions";
import type { Turn } from "./request-lanes";
import type { EngineServer } from "./server";

const projectDecisions = new ProjectDecisionStore();

/**
 * Commands that never reach a model. They go through while its provider is
 * signed out: `/model` is how a session gets away from one.
 */
const ANSWERED_LOCALLY = /^\s*\/(?:models?|context|usage|rename)(?:\s|$)/;

/** Symlink-resolved project roots of live sessions — the read allowlist. */
function liveProjectRoots(m: EngineServer["manager"]): string[] {
  const roots = new Set<string>();
  for (const s of m.list()) {
    for (const path of [s.projectPath, s.workspacePath]) {
      if (!path) continue;
      try {
        roots.add(realpathSync(path));
      } catch {
        /* a vanished directory guards itself */
      }
    }
  }
  return [...roots];
}

export async function handleRequest(
  server: EngineServer,
  req: EngineRequest,
): Promise<ResponsePayloads[RequestType]> {
  const m = server.manager;
  const p = req.payload as any;

  // Project-scoped reads must target an OPEN project. The path arrives from
  // the webview, which is not trusted to define its own containment root.
  const requireOpenProject = (path: string): string => {
    let real: string;
    try {
      real = realpathSync(String(path));
    } catch {
      real = "";
    }
    if (!real || !liveProjectRoots(m).includes(real)) {
      throw Object.assign(new Error("Not an open project folder."), { kind: "configuration" });
    }
    return real;
  };

  // What changes a session keeps its order (see request-lanes.ts). Reads, answers
  // to a question and stopping a job never wait for it.
  const sessionId = String(p?.sessionId);
  const route = (): Promise<never> => m.route(sessionId, req.type, p);
  const inOrder = (task: (turn: Turn) => Promise<unknown> = route): Promise<never> =>
    m.lanes.run(sessionId, task) as Promise<never>;

  switch (req.type as RequestType) {
    // --- engine ------------------------------------------------------------
    case "engine.hello":
      return server.info();

    case "engine.shutdown": {
      // The ack must be honest: the host quits the moment this resolves, so
      // responding before teardown made its 20s budget illusory — the OS then
      // SIGKILLed workers mid-dispose. Teardown completes first; the response
      // is written after, and the read loop ends via onStopped.
      await server.shutdown();
      return { stopping: true };
    }

    case "engine.diagnostics": {
      const warnings: string[] = [];
      if (server.testMode) {
        warnings.push(
          "TEST MODE is active: tool approvals are disabled. This must never appear in normal use.",
        );
      }
      return {
        info: server.info(),
        sessions: m.list().length,
        activeSessions: m.activeCount(),
        logPath: engineLogPath(),
        warnings,
        workers: await m.workerStats(),
      };
    }

    // --- catalogue ---------------------------------------------------------
    case "models.list":
      return { models: await m.models(p?.refresh === true) };

    case "providers.list":
      return { providers: await m.providers() };

    case "providers.quota":
      return { quotas: await m.quotas() };

    case "providers.login":
      return m.login(
        String(p.provider),
        (e) => server.emitLifecycle(e),
        p.apiKey !== undefined ? String(p.apiKey) : undefined,
      );

    case "providers.loginAnswer":
      return {
        ok: m.answerLoginPrompt(
          String(p.promptId),
          p.answer !== undefined ? String(p.answer) : undefined,
          p.cancel === true,
        ),
      };

    case "providers.loginCancel":
      return { ok: m.cancelLogin(String(p.provider)) };

    case "providers.logout":
      return m.logout(String(p.provider));

    // --- projects ----------------------------------------------------------
    case "project.open":
      return { project: await inspectProject(String(p.path)) };

    case "project.environment":
      return { advisors: await m.projectAdvisors(String(p.path)) };

    case "project.changes":
      return gitChanges(requireOpenProject(p.path));

    case "project.diff": {
      // The untracked-file fallback in gitDiff reads the file from disk, so
      // `file` must be contained the same way readProjectFile contains its
      // target — the boundary is engine-enforced, not a UI courtesy.
      const root = requireOpenProject(p.path);
      const real = realParentPath(resolve(root, String(p.file)));
      if (!isInsideRoot(real, root)) {
        throw Object.assign(new Error("File is outside the project folder."), {
          kind: "filesystem-permission",
        });
      }
      return gitDiff(root, String(p.file));
    }

    case "project.files":
      return listProjectFiles(
        requireOpenProject(p.path),
        p.query ? String(p.query) : undefined,
        p.limit,
      );

    case "project.readFile":
      return readProjectFile(requireOpenProject(p.path), String(p.file));

    case "project.ship": {
      const root = requireOpenProject(p.path);
      if (!Array.isArray(p.files) || p.files.some((file: unknown) => typeof file !== "string")) {
        throw new Error("Select the files to include in this commit.");
      }
      return m.withWorkspaceStopped([root], () =>
        shipChanges(root, {
          title: String(p.title),
          body: p.body ? String(p.body) : undefined,
          files: p.files,
        }),
      );
    }

    case "project.integrate":
      return m.integrateWorkspace(requireOpenProject(p.path));

    case "attachments.store": {
      const b64 = String(p.base64 ?? "");
      // ~32MB of base64 ≈ 24MB of bytes — above every provider's image cap.
      if (b64.length > 32 * 1024 * 1024) {
        throw Object.assign(new Error("Attachment is too large (24MB max)."), {
          kind: "configuration",
        });
      }
      const safe = String(p.name ?? "attachment")
        .replace(/[^\w.-]+/g, "_")
        .slice(-80);
      const dir = join(tmpdir(), "orchestrator-attachments");
      mkdirSync(dir, { recursive: true });
      // Not the time: two files dropped together are stored in the same millisecond.
      const path = join(dir, `${randomUUID().slice(0, 8)}-${safe}`);
      writeFileSync(path, Buffer.from(b64, "base64"));
      return { path };
    }

    case "file.read": {
      // Preview of a clicked file link — confined to the open projects'
      // real (symlink-resolved) roots. "Click-gated" is a UI property, not a
      // protocol one; the engine enforces the boundary itself.
      let target = String(p.path);
      if (target.startsWith("~")) target = target.replace(/^~(?=$|\/)/, homedir());
      const roots = liveProjectRoots(m);
      if (!existsSync(target)) {
        // Missing files report as missing ONLY when they'd be in bounds —
        // the UI's locate-by-name fallback depends on that signal. The parent
        // is realpath'd so /var vs /private/var style aliases still match.
        const probe = realParentPath(resolve(target));
        const inBounds = roots.some((r) => isInsideRoot(probe, r));
        return inBounds ? { kind: "missing" } : { kind: "denied" };
      }
      try {
        target = realpathSync(target);
      } catch {
        return { kind: "missing" };
      }
      if (!roots.some((r) => isInsideRoot(target, r))) return { kind: "denied" };
      const stat = statSync(target);
      if (stat.isDirectory()) return { kind: "directory" };
      const ext = target.split(".").pop()?.toLowerCase() ?? "";
      const IMAGE_MIME: Record<string, string> = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        svg: "image/svg+xml",
        bmp: "image/bmp",
        ico: "image/x-icon",
      };
      if (IMAGE_MIME[ext]) {
        // The webview renders these from a data: URI; cap what we inline.
        if (stat.size > 20 * 1024 * 1024) return { kind: "binary" };
        const bytes = await Bun.file(target).arrayBuffer();
        return {
          kind: "image",
          mime: IMAGE_MIME[ext],
          base64: Buffer.from(bytes).toString("base64"),
        };
      }
      if (ext === "pdf") {
        // Rendered by WKWebView in an <embed> fed from a blob URL.
        if (stat.size > 20 * 1024 * 1024) return { kind: "binary" };
        const bytes = await Bun.file(target).arrayBuffer();
        return {
          kind: "pdf",
          mime: "application/pdf",
          base64: Buffer.from(bytes).toString("base64"),
        };
      }
      if (stat.size > 4 * 1024 * 1024) return { kind: "binary" };
      const text = await Bun.file(target).text();
      if (text.includes("\0")) return { kind: "binary" };
      const LIMIT = 512 * 1024;
      const truncated = text.length > LIMIT;
      return { kind: "text", content: truncated ? text.slice(0, LIMIT) : text, truncated };
    }

    case "path.open": {
      // Only user clicks reach here; the engine still refuses paths that don't
      // exist so a hallucinated path can't launch apps with garbage input.
      const target = String(p.path);
      if (!existsSync(target)) {
        throw Object.assign(new Error(`No such file: ${target}`), { kind: "configuration" });
      }
      const args = p.reveal
        ? ["open", "-R", target]
        : p.app
          ? ["open", "-a", String(p.app), target]
          : ["open", target];
      Bun.spawn(args, { stdout: "ignore", stderr: "ignore" });
      return { opened: true };
    }

    // --- sessions ----------------------------------------------------------
    case "sessions.discover":
      return { sessions: await m.discoverSessions(p?.projectPath) };

    case "sessions.search":
      return searchSessions(await m.discoverSessions(), p.query, {
        projectPath: p.projectPath,
        limit: p.limit,
      });

    case "sessions.source":
      return readSessionSource(await m.discoverSessions(), p.sessionPath, p.entryId);

    case "project.decisions.list":
    case "project.decisions.save":
    case "project.decisions.delete":
      return m.lanes.run("project.decisions", async () => {
        // These operations touch app-owned metadata, never the project files.
        // Historical projects remain accessible without spawning a worker.
        const sessions = await m.discoverSessions();
        if (typeof p.path !== "string" || !isAbsolute(p.path))
          throw new Error("Choose an absolute project folder.");
        const path = canonicalPath(String(p.path));
        const known =
          sessions.some((s) => canonicalPath(s.projectPath ?? s.cwd) === path) ||
          m.list().some((s) => canonicalPath(s.projectPath) === path);
        if (!known) throw new Error("Choose a project with an existing session.");
        if (req.type === "project.decisions.list")
          return { decisions: projectDecisions.list(path) };
        if (req.type === "project.decisions.delete")
          return { deleted: projectDecisions.delete(path, p.id) };
        return { decision: await projectDecisions.save(path, p.decision, sessions) };
      });

    case "sessions.relocate": {
      // Re-home sessions whose project folder moved. The destination must be a
      // real directory; the source must actually be gone — when the recorded
      // folder still exists the sessions are resumable and "relocation" would
      // be a rename feature this request deliberately does not implement.
      const fromCwd = String(p.fromCwd);
      const toCwd = String(p.toCwd);
      if (!existsSync(toCwd) || !statSync(toCwd).isDirectory()) {
        throw Object.assign(new Error(`Folder not found: ${toCwd}`), {
          kind: "filesystem-permission",
        });
      }
      if (existsSync(fromCwd)) {
        throw Object.assign(
          new Error("The original folder still exists; sessions can be opened from it directly."),
          { kind: "configuration" },
        );
      }
      return m.relocateSessions(fromCwd, toCwd);
    }

    case "sessions.create": {
      // A saved conversation goes on with its own model. The one the caller
      // knows is for a session that was never saved.
      const saved = p.resumeSessionPath && existsSync(String(p.resumeSessionPath));
      const config = saved ? { ...p, model: undefined, thinkingLevel: undefined } : p;
      return { session: await m.create(config) };
    }

    case "sessions.close":
      await m.close(String(p.sessionId));
      return { closed: true };

    case "sessions.list":
      return { sessions: m.list() };

    // --- one session -------------------------------------------------------
    case "session.prompt":
      return inOrder(async (turn) => {
        if (!ANSWERED_LOCALLY.test(String(p.text ?? "")) || p.attachments)
          await m.assertSessionProvidersUsable(sessionId);
        await m.workspaceFree(sessionId);
        turn.assertWanted();
        return route();
      });

    case "session.task.retryReview":
      return inOrder(async (turn) => {
        await m.workspaceFree(sessionId);
        turn.assertWanted();
        return route();
      });

    case "session.abort":
      return m.lanes.interrupt(sessionId, route);

    case "session.compact": {
      // It takes as long as the model needs. What is asked meanwhile already
      // waits in the worker, so the lane is only held until this is sent.
      const sent = await m.lanes.run(sessionId, async (turn) => {
        turn.assertWanted();
        return { done: route() };
      });
      return sent.done;
    }

    case "session.rewind":
    case "session.setModel":
    case "session.setFastMode":
    case "session.setSlowMode":
    case "session.setExtendedContext":
    case "session.setTitle":
    case "session.setApprovalMode":
    case "session.advisors.set":
      return inOrder(async () => {
        if (req.type === "session.setModel")
          await m.assertProvidersUsable([String(p.model)], "Switching to this model");
        if (req.type === "session.advisors.set") {
          const advisors = Array.isArray(p.advisors) ? p.advisors : [];
          await m.assertProvidersUsable(
            advisors.filter((a: any) => a?.enabled).map((a: any) => a?.model),
            "Enabling these advisors",
          );
        }
        return route();
      });

    case "session.job.cancel":
    case "session.evidence.refresh":
    case "session.rewindPoints":
    case "session.transcript":
    case "session.advisors.get":
    case "approval.respond":
    case "extension.ui.respond":
    case "slash.list":
    case "mcp.status":
    case "mcp.reconnect":
      return route();

    case "session.fork": {
      // Fork a session (by id, also while its worker is not running) or a
      // persisted file (by path).
      let sourcePath = p.sourcePath ? String(p.sourcePath) : undefined;
      let projectPath = p.projectPath ? String(p.projectPath) : undefined;
      if (!sourcePath && p.sessionId) {
        const source = m.summary(sessionId);
        if (!source) {
          throw Object.assign(
            new Error("This session is not open any more. Open it again to fork it."),
            { kind: "configuration" },
          );
        }
        sourcePath = source.ompSessionPath;
        projectPath = projectPath ?? source.projectPath;
      }
      if (sourcePath && !existsSync(sourcePath)) {
        throw Object.assign(
          new Error("There is no saved conversation for this session, so it cannot be forked."),
          { kind: "configuration" },
        );
      }
      if (!sourcePath || !projectPath) {
        throw Object.assign(new Error("Fork needs a source session and a project folder."), {
          kind: "configuration",
        });
      }
      const session = await m.fork({
        sourcePath,
        projectPath,
        title: p.title ? String(p.title) : undefined,
        model: p.model ? String(p.model) : undefined,
        thinkingLevel: p.thinkingLevel ? String(p.thinkingLevel) : undefined,
        advisors: Array.isArray(p.advisors) ? p.advisors : undefined,
      });
      return { session };
    }

    // --- usage -------------------------------------------------------------
    case "usage.session":
      return { breakdown: await m.sessionUsage(String(p.sessionId)) };

    case "usage.query": {
      const pid = p?.projectPath ? projectIdFor(String(p.projectPath)) : undefined;
      const since = p?.since ? String(p.since) : undefined;
      const until = p?.until ? String(p.until) : undefined;
      const matches = (r: UsageRecord): boolean =>
        (pid === undefined || r.projectId === pid) &&
        (!p?.provider || r.provider === p.provider) &&
        (!p?.model || r.model === p.model) &&
        (!p?.actorType || r.actorType === p.actorType) &&
        (since === undefined || (r.completedAt ?? "") >= since) &&
        (until === undefined || (r.completedAt ?? "") <= until);
      const index = m.usageIndex();
      return { records: index.records().filter(matches), breakdown: index.breakdown(matches) };
    }

    case "usage.reindex":
      return m.reindexUsage();

    // --- UI preference storage --------------------------------------------
    // Prefs hold presets, aliases and session ordering — real data, so they
    // live in a file under Application Support instead of only WKWebView
    // localStorage, which the OS can wipe without warning.
    case "prefs.load": {
      const path = join(appSupportDir(), "prefs.json");
      if (!existsSync(path)) return {};
      try {
        return { prefs: JSON.parse(readFileSync(path, "utf8")) };
      } catch {
        return {}; // corrupt file: the UI falls back to its defaults
      }
    }

    case "prefs.save": {
      const dir = appSupportDir();
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "prefs.json");
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(p.prefs ?? {}, null, 2));
      renameSync(tmp, path);
      return { ok: true };
    }

    default: {
      const never: never = req.type as never;
      throw new Error(`Unhandled request type: ${String(never)}`);
    }
  }
}
