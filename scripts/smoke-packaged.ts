/**
 * Packaged smoke test.
 *
 * Drives the engine binary INSIDE the built .app, not a dev-server build. This
 * is the test that catches the failures that only exist once packaged: a
 * missing native addon, an architecture mismatch, a bundler-stripped dynamic
 * import, or config discovery that worked only from a source checkout.
 *
 * Verifies the packaged engine can: start, discover the user's OMP config,
 * load the model registry, create a session, run a real tool, persist, and quit.
 *
 * Usage: bun run scripts/smoke-packaged.ts [path/to/The Orchestrator.app]
 */
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { PROTOCOL_VERSION, type ProductEvent, type TaskSnapshot } from "../packages/protocol/src";
import { checker, makeProject, removeProjects, waitFor } from "./lib";

const DEFAULT_APP = resolve(
  import.meta.dir,
  "..",
  "apps/desktop/src-tauri/target/release/bundle/macos/The Orchestrator.app",
);

const appPath = process.argv[2] ?? DEFAULT_APP;
const enginePath = join(appPath, "Contents/Resources/engine/orchestrator-engine");

if (!existsSync(enginePath)) {
  console.error(`✗ engine not found inside the app bundle:\n  ${enginePath}`);
  console.error("  Run: bun run build:engine && bun run app");
  process.exit(1);
}

const { results, check } = checker();

// --- architecture ----------------------------------------------------------
const file = Bun.spawnSync(["file", "-b", enginePath]);
const arch = new TextDecoder().decode(file.stdout).trim();
const hostArch = process.arch === "arm64" ? "arm64" : "x86_64";
check("engine architecture matches host", arch.includes(hostArch), `${arch.slice(0, 60)}`);

const addon = join(appPath, "Contents/Resources/engine", `pi_natives.darwin-${process.arch}.node`);
check("native addon ships beside the engine", existsSync(addon));

// --- OMP re-entry ----------------------------------------------------------
// OMP re-launches its host executable for helper processes and for plain CLI
// commands (the bash tool rewrites `git worktree add` into `<engine> worktree
// add …`). In the packaged app that executable is the engine, so any
// invocation with arguments must run OMP's CLI — a second supervisor booting
// in its place is silent, and exactly what a source checkout cannot show.
{
  const reentry = Bun.spawnSync([enginePath, "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const printed = new TextDecoder().decode(reentry.stdout).trim();
  check(
    "an invocation with arguments runs OMP's CLI",
    reentry.exitCode === 0 && /^omp\/\d+\.\d+\.\d+$/.test(printed),
    printed.slice(0, 60) || `exit ${reentry.exitCode}`,
  );
}

// --- boot the packaged engine ---------------------------------------------
const project = makeProject("orch-smoke-", { "SMOKE.txt": "packaged smoke test\n" });

// A local mock provider so the packaged app can run a REAL session, with a
// real tool call, without spending a cent of the user's API credit.
const { startMockProvider } = await import("../packages/engine/test/mock-provider");
const mock = startMockProvider();

const proc = Bun.spawn([enginePath], {
  stdin: "pipe",
  stdout: "pipe",
  stderr: "pipe",
  env: {
    ...process.env,
    ORCHESTRATOR_LOG_LEVEL: "warn",
    ORCHESTRATOR_TEST_MODE: "1",
    ORCHESTRATOR_TEST_PROVIDERS: JSON.stringify([
      {
        name: "mockprov",
        baseUrl: mock.url,
        apiKey: "mock-key",
        modelIds: ["mock-smoke", "mock-publication", "mock-review"],
      },
    ]),
  },
});

const frames: any[] = [];
let buf = "";
const td = new TextDecoder();

const pump = (async () => {
  const reader = proc.stdout.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += td.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) {
        try {
          frames.push(JSON.parse(line));
        } catch {
          /* non-protocol line on stdout would be a bug; ignored here */
        }
      }
    }
  }
})();

const stderrText: string[] = [];
void (async () => {
  const reader = proc.stderr.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    stderrText.push(td.decode(value, { stream: true }));
  }
})();

/**
 * The slowest answer to a cheap request, asked over and over for `durationMs`.
 * The worker answers these from memory, so a slow one means its event loop was
 * blocked, which in the app is a session that ignores every click.
 */
async function slowestReply(sessionId: string, durationMs: number): Promise<number> {
  let slowest = 0;
  const end = Date.now() + durationMs;
  for (let i = 0; Date.now() < end; i++) {
    const asked = performance.now();
    send("session.advisors.get", { sessionId }, `ping${i}`);
    await waitFor(() => !!findResp(`ping${i}`), 60_000);
    slowest = Math.max(slowest, performance.now() - asked);
    await Bun.sleep(200);
  }
  return slowest;
}

const send = (type: string, payload: unknown, requestId: string) =>
  proc.stdin.write(
    `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId, type, payload })}\n`,
  );

const findResp = (id: string) => frames.find((f) => f.requestId === id);
const findEvent = (t: string) => frames.find((f) => f.event?.type === t);

try {
  // 1. starts and reports ready
  const ready = await waitFor(() => !!findEvent("engine.ready"), 90_000);
  check("packaged engine starts and reaches ready", ready);
  if (!ready) throw new Error("engine never became ready");

  const info = findEvent("engine.ready").event.info;
  check("reports the pinned OMP version", info.ompVersion === "19.8.14", `OMP ${info.ompVersion}`);
  check("engine architecture reported", info.arch === process.arch, info.arch);

  // 2. discovers the user's real OMP config
  check(
    "discovers the OMP agent directory",
    typeof info.agentDir === "string" && info.agentDir.includes(".omp"),
    info.agentDir,
  );

  // 3. model registry loads
  send("models.list", {}, "m1");
  await waitFor(() => !!findResp("m1"), 120_000);
  const models = findResp("m1");
  const count = models?.result?.models?.length ?? 0;
  check("model registry loads", models?.ok === true && count > 0, `${count} models`);

  // 4. providers resolve from existing credentials
  send("providers.list", {}, "p1");
  await waitFor(() => !!findResp("p1"), 90_000);
  const provs = findResp("p1");
  const authed = (provs?.result?.providers ?? []).filter((p: any) => p.authenticated);
  check("reuses existing OMP credentials", provs?.ok === true, `${authed.length} authenticated`);

  // 5. project opens
  send("project.open", { path: project }, "o1");
  await waitFor(() => !!findResp("o1"), 90_000);
  check("opens a project", findResp("o1")?.ok === true);

  // 6. session discovery works against real session storage
  send("sessions.discover", {}, "d1");
  await waitFor(() => !!findResp("d1"), 60_000);
  const disc = findResp("d1");
  check(
    "discovers persisted OMP sessions",
    disc?.ok === true,
    `${disc?.result?.sessions?.length ?? 0} found`,
  );

  // 7. THE REAL TEST: create a session in the packaged app and run a tool.
  send(
    "sessions.create",
    { projectPath: project, title: "Smoke", model: "mockprov/mock-smoke", advisors: [] },
    "c1",
  );
  await waitFor(() => !!findResp("c1"), 90_000);
  const created = findResp("c1");
  check("creates a session in a worker process", created?.ok === true, created?.error?.message);

  if (created?.ok) {
    const sid = created.result.session.sessionId;

    send("session.prompt", { sessionId: sid, text: "smoke", whenBusy: "steer" }, "pr1");
    await waitFor(() => !!findResp("pr1"), 30_000);
    check("accepts a prompt", findResp("pr1")?.ok === true);

    const finished = await waitFor(
      () => frames.some((f) => f.event?.type === "session.finished"),
      120_000,
    );
    check("streams a turn to completion", finished);

    // The turn's bash command started OMP's per-user daemon, and from then on
    // the worker asks it, synchronously, for ownership of the session file.
    // That goes through a thread started from the engine binary: when the
    // thread cannot load, every claim blocks the worker for 10 seconds, with
    // retries for as long as the session lives. A source checkout loads the
    // thread from its own file and never shows this. Starting the thread
    // blocks too, once per session: 2.6 seconds on a busy machine. The limit
    // sits well above that and clearly below 10.
    const slowest = await slowestReply(sid, 25_000);
    check(
      "keeps answering after a shell command",
      slowest < 8_000,
      `slowest reply ${Math.round(slowest)} ms`,
    );

    const toolEnd = frames.find((f) => f.event?.type === "tool.end");
    check(
      "executes a real tool inside the packaged app",
      !!toolEnd && toolEnd.event.ok === true,
      toolEnd ? `${toolEnd.event.callId}` : "no tool.end event",
    );
    check(
      "tool ran in the session's own project directory",
      !!toolEnd && String(toolEnd.event.output ?? "").includes("SMOKE-FROM-TOOL"),
    );

    const preview = frames.find((f) => f.event?.type === "session.preview");
    check(
      "detects the dev-server preview URL from tool output",
      preview?.event?.url === "http://localhost:5199/",
      preview ? preview.event.url : "no session.preview event",
    );

    const persisted = frames.find((f) => f.event?.type === "session.persisted");
    check(
      "persists the session where OMP can find it",
      !!persisted && String(persisted.event.ompSessionPath).includes(".omp/agent/sessions"),
    );

    send("usage.session", { sessionId: sid }, "u1");
    await waitFor(() => !!findResp("u1"), 20_000);
    const usage = findResp("u1");
    const tot = usage?.result?.breakdown?.total;
    check(
      "attributes usage for the session",
      usage?.ok === true && (tot?.inputTokens ?? 0) > 0,
      tot ? `${tot.inputTokens} in / ${tot.outputTokens} out` : undefined,
    );

    // 7b. transcript replay from the worker's history buffer
    send("session.transcript", { sessionId: sid }, "t1");
    await waitFor(() => !!findResp("t1"), 20_000);
    const replay = findResp("t1");
    const replayTypes = new Set((replay?.result?.events ?? []).map((e: any) => e.type));
    check(
      "serves transcript replay",
      replay?.ok === true && replayTypes.has("user.message") && replayTypes.has("tool.end"),
      `${replay?.result?.events?.length ?? 0} events`,
    );

    // 7c. fork with upstream semantics, packaged
    const projectSessions = async (id: string): Promise<number> => {
      send("sessions.discover", {}, id);
      await waitFor(() => !!findResp(id), 60_000);
      // By folder name: macOS reports /var/… and /private/var/… for one folder.
      return (findResp(id)?.result?.sessions ?? []).filter((s: any) =>
        String(s.cwd).endsWith(basename(project)),
      ).length;
    };
    const beforeFork = await projectSessions("d2");
    send("session.fork", { sessionId: sid, title: "Smoke fork" }, "f1");
    await waitFor(() => !!findResp("f1"), 90_000);
    const forked = findResp("f1");
    check(
      "forks the session into a new live worker",
      forked?.ok === true && forked.result.session.sessionId !== sid,
      forked?.error?.message,
    );
    if (forked?.ok) {
      // A turn in the fork, because the worker only finds out on its first
      // write whether the file is its own to write.
      const forkId = forked.result.session.sessionId;
      send("session.prompt", { sessionId: forkId, text: "smoke" }, "pr-fork");
      await waitFor(
        () =>
          frames.some((f) => f.event?.type === "session.finished" && f.event.sessionId === forkId),
        120_000,
      );
      const added = (await projectSessions("d3")) - beforeFork;
      check("a fork adds exactly one session", added === 1, `${added} added`);
    }

    // 7d. the approval bridge, end to end in the packaged binary
    send(
      "sessions.create",
      {
        projectPath: project,
        title: "Smoke approval",
        model: "mockprov/mock-smoke",
        advisors: [],
        approvalMode: "always-ask",
      },
      "c2",
    );
    await waitFor(() => !!findResp("c2"), 90_000);
    const created2 = findResp("c2");
    check("creates a gated session", created2?.ok === true, created2?.error?.message);
    if (created2?.ok) {
      const sid2 = created2.result.session.sessionId;
      send("session.prompt", { sessionId: sid2, text: "smoke", whenBusy: "steer" }, "pr2");
      const gotApproval = await waitFor(
        () =>
          frames.some((f) => f.event?.type === "approval.request" && f.event.sessionId === sid2),
        60_000,
      );
      check("gated tool blocks on approval", gotApproval);
      if (gotApproval) {
        const req = frames.find(
          (f) => f.event?.type === "approval.request" && f.event.sessionId === sid2,
        ).event;
        send(
          "approval.respond",
          { sessionId: sid2, approvalId: req.approvalId, optionId: "allow_once" },
          "a1",
        );
        const done2 = await waitFor(
          () =>
            frames.some((f) => f.event?.type === "session.finished" && f.event.sessionId === sid2),
          120_000,
        );
        const tool2 = frames.find(
          (f) => f.event?.type === "tool.end" && f.event.sessionId === sid2,
        );
        check("approval releases the tool", done2 && tool2?.event?.ok === true);
      }
    }

    // 7e. Publication is a durable task commit, not the last model message.
    send(
      "sessions.create",
      {
        projectPath: project,
        title: "Smoke publication",
        model: "mockprov/mock-publication",
        advisors: [
          {
            id: "reviewer",
            name: "Reviewer",
            enabled: true,
            model: "mockprov/mock-review",
            origin: "session",
            tools: [],
          },
        ],
      },
      "c3",
    );
    await waitFor(() => !!findResp("c3"), 90_000);
    const publicationSession = findResp("c3")?.result?.session;
    check("creates a reviewed publication session", Boolean(publicationSession));
    if (publicationSession) {
      const publicationId = publicationSession.sessionId;
      send(
        "session.prompt",
        { sessionId: publicationId, text: "Run the smoke check and submit the reviewed answer." },
        "pr3",
      );
      const answerFrame = () =>
        frames.find(
          (f) =>
            f.event?.type === "task.updated" &&
            f.event.sessionId === publicationId &&
            f.event.task?.answer,
        );
      check(
        "publishes an explicit answer from the packaged SDK",
        await waitFor(() => Boolean(answerFrame()), 120_000),
      );
      const task: TaskSnapshot | undefined = answerFrame()?.event.task;
      check(
        "publication waits for successful advisor review",
        task?.phase === "complete" && task?.answer?.reviewStatus === "passed",
      );
      check(
        "publication retains command evidence",
        task?.evidence.some((item) => item.output?.includes("PUBLICATION-CHECK")) === true,
      );
      check(
        "recognizes completed SDK bash exit zero",
        task?.evidence.some(
          (item) =>
            item.output?.includes("PUBLICATION-CHECK") &&
            item.status === "passed" &&
            item.exitCode === 0,
        ) === true,
      );
      send("session.transcript", { sessionId: publicationId }, "t3");
      await waitFor(() => !!findResp("t3"), 20_000);
      const committed: ProductEvent | undefined = findResp("t3")?.result?.events.find(
        (event: ProductEvent) =>
          event.type === "task.updated" && event.task.answer?.id === task?.answer?.id,
      );
      check(
        "transcript replay retains the canonical answer",
        Boolean(
          task?.answer &&
            committed?.type === "task.updated" &&
            committed.task.answer?.text === task.answer.text,
        ),
      );
    }
  }

  // 8. clean shutdown
  send("engine.shutdown", {}, "s1");
  await waitFor(() => !!findResp("s1"), 20_000);
  check("acknowledges shutdown", findResp("s1")?.ok === true);

  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), 15_000)),
  ]);
  check("exits cleanly without orphaning", exited);
} catch (e) {
  check("smoke run completed", false, String((e as Error)?.message ?? e));
} finally {
  try {
    proc.kill();
  } catch {
    /* already gone */
  }
  await pump.catch(() => {});
  mock.stop();
  removeProjects();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

if (failed.length) {
  const err = stderrText.join("").slice(-3000);
  if (err.trim()) console.error(`\n--- engine stderr (tail) ---\n${err}`);
  process.exit(1);
}
