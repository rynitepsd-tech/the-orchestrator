/**
 * Engine entrypoint.
 *
 * Runs as a sidecar under the Tauri app, speaking NDJSON on stdin/stdout.
 * Also runnable directly for diagnostics:  bun packages/engine/src/main.ts
 *
 * This one binary has two roles:
 *   - default: the SUPERVISOR (catalogue + routing, one per app)
 *   - `--orchestrator-worker`: a SESSION WORKER (exactly one AgentSession)
 *
 * The dual role exists because `bun --compile` produces a single file, so the
 * supervisor re-execs itself to spawn workers. Without the dispatch below, a
 * packaged build would boot a second supervisor instead of a worker and no
 * session would ever start.
 */
import { materializeDatalessFiles } from "@oh-my-pi/pi-utils/dataless-files";
import { declareWorkerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { logger, protectStdout } from "./logging";

// Long prompt-cache retention: providers that support it (Anthropic's 1-hour
// TTL) keep the conversation-prefix cache warm across the pauses typical of
// interactive desktop use, where the default 5-minute window routinely
// expires between messages and the next prompt re-reads the whole history at
// full price. OMP gates this per provider/model and adds any required beta
// header itself; providers without long retention are unaffected. `??=` so an
// explicit user override (including "short"/"none") always wins. Workers
// inherit it via spawn env and also run this line themselves.
process.env.PI_CACHE_RETENTION ??= "long";

// --- role dispatch ---------------------------------------------------------
// Checked first, and before any supervisor state is constructed.
//
// This binary is launched by the app in exactly two shapes: with no arguments
// (the supervisor) and with `--orchestrator-worker` (a session worker). Every
// OTHER invocation is OMP re-entering `process.execPath`, which in a compiled
// build is THIS binary:
//
//   - hidden `__omp_worker_*` selectors — the per-user daemon, shell services
//     and PTY commands, the JS eval kernel, tiny/speech model workers, and the
//     worker threads that both those processes and ours start (see
//     `hostOmpWorkers` below);
//   - plain CLI commands — `browser-relay` (daemonized for authenticated
//     browser tooling) and, since OMP 19, `worktree add`: the bash tool
//     rewrites an agent's `git worktree add` into `<execPath> worktree add …`.
//
// All of them belong to OMP's CLI. Routing by "anything with arguments" rather
// than by a list of known selectors is deliberate: a selector this file has
// never heard of would otherwise boot a second supervisor in its place, which
// dies on its closed stdin (OMP then respawns it every ~10s, forever) or, for
// a one-shot command, exits 0 having done nothing.
const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--orchestrator-worker")) {
  // stdout is protocol-only: must happen before anything else can log.
  protectStdout();
  hostOmpWorkers();
  // The worker module takes over the process and exits on its own.
  await import("./worker/main");
} else if (cliArgs.length > 0) {
  // stdout stays untouched here — it is OMP's (a shell service's output, a
  // command's result), not this engine's protocol channel.
  if (Bun.isMainThread) {
    // The compiled build defines PI_COMPILED, so the import itself
    // self-dispatches `runCli(process.argv.slice(2))`; dev builds need the
    // explicit call (the define also compiles this branch away there).
    const cli = await import("@oh-my-pi/pi-coding-agent/cli");
    if (process.env.PI_COMPILED !== "true") {
      await cli.runCli(cliArgs);
    }
  } else {
    // A worker thread always self-dispatches. `require`, because the parent
    // has already posted the thread's first message: Bun delivers it once, at
    // the first turn of the event loop, and an awaited import can yield before
    // OMP is listening. The message is then gone and the parent waits for an
    // answer that never comes.
    require("@oh-my-pi/pi-coding-agent/cli.js");
  }
} else {
  protectStdout();
  hostOmpWorkers();
  await runSupervisor();
}

/**
 * The two things OMP's CLI does when it is the process entry and that OMP
 * leaves undone in a process like ours, which only imports the SDK. The CLI
 * branch above does them itself.
 *
 * Declaring the worker host tells OMP to start its worker threads by running
 * this file with a selector. Without it OMP looks for `./lease-worker.ts` and
 * friends next to its own source, which does not exist inside a compiled
 * binary. OMP 19.8 blocks on its session-lease thread, so a thread that cannot
 * load froze the whole session for 10 seconds at a time, from the first bash
 * command on.
 *
 * It also makes OMP's subagent worker threads available. The session worker
 * turns those off (`task.workerThreads`), so subagents run as they always did.
 */
function hostOmpWorkers(): void {
  declareWorkerHostEntry();
  // macOS: let reads of files that iCloud moved off this disk download them
  // instead of failing. Children inherit it. A no-op elsewhere; never throws.
  materializeDatalessFiles();
}

// --- supervisor role -------------------------------------------------------

async function runSupervisor(): Promise<void> {
  // Loaded here, not at the top: OMP's helper processes re-enter this file
  // (see above) and should not pay for the supervisor's module graph.
  const { EngineServer } = await import("./server");
  const server = new EngineServer({
    agentDir: process.env.ORCHESTRATOR_AGENT_DIR || undefined,
    // Test mode disables every approval gate. The GUI can never reach it: the
    // Tauri shell scrubs this var (and ORCHESTRATOR_TEST_PROVIDERS) from the
    // engine's environment at spawn, so a persistent `launchctl setenv` cannot
    // arm it. Direct spawns — bun test, the packaged smoke test — still can.
    testMode: process.env.ORCHESTRATOR_TEST_MODE === "1",
  });

  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      logger.info("engine", `received ${sig}`);
      // Told to stop before and still here: a worker hangs. Whoever sent the
      // signal ends this process next, and then nobody would end the worker.
      if (server.shuttingDown) server.manager?.killWorkers();
      void server.shutdown().finally(() => process.exit(0));
    });
  }

  process.on("uncaughtException", (e) => {
    logger.error("engine", `uncaught: ${e?.message}`, { stack: e?.stack });
  });
  process.on("unhandledRejection", (e) => {
    logger.error("engine", `unhandled rejection: ${String(e)}`);
  });

  try {
    await server.start();
  } catch (e) {
    logger.error("engine", `startup failed: ${String((e as Error)?.message ?? e)}`);
    server.emitLifecycle({
      type: "engine.error",
      error: {
        kind: "engine",
        message: "The OMP engine failed to start.",
        detail: String((e as Error)?.stack ?? e).slice(0, 4000),
      },
    });
    process.exitCode = 1;
    return;
  }

  const decoder = new TextDecoder();
  const reader = Bun.stdin.stream().getReader();
  const stopped = new Promise<void>((resolve) => {
    server.onStopped = resolve;
  });

  while (!server.shuttingDown) {
    const { done, value } = await reader.read();
    if (done) {
      // stdin closed: the host went away. Tear down rather than orphaning agents.
      logger.info("engine", "stdin closed; shutting down");
      void server.shutdown().finally(() => server.onStopped?.());
      break;
    }
    // Not awaited: Stop, an approval or the answer to a sign-in question has to
    // be read while something slow is still running.
    void server.ingest(decoder.decode(value, { stream: true }));
  }

  // A shutdown request ends the loop at once and is answered when the workers
  // are gone. Then the process must really end: a request to a provider that is
  // still open would keep it alive for as long as that takes.
  await stopped;
  const flushed = new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  await Promise.race([flushed, Bun.sleep(1_000)]);
  process.exit(0);
}
