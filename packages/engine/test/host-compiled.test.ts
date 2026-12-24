/**
 * THE COMPILED ENGINE HOSTS OMP'S WORKER THREADS.
 *
 * OMP starts some of its work in threads: from its own source file in a source
 * checkout, and by running the program's entry with a selector everywhere else.
 * `packages/engine/src/main.ts` has to declare itself as that entry, and
 * nothing but a compiled binary shows when it does not, because the source
 * files OMP falls back to only exist in a checkout.
 *
 * The thread that matters most is the session lease. The worker asks it for
 * ownership of the session file and blocks until it answers, for up to 10
 * seconds. On OMP 19.8.14 without the declaration, one bash command (which
 * starts OMP's per-user daemon) was enough to freeze a session for 10 seconds
 * at a time.
 *
 * So this compiles the engine for the machine it runs on, starts a private
 * daemon, runs one turn and times every answer. HOME is a throwaway folder.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROTOCOL_VERSION } from "@orchestrator/protocol";
import { ENGINE_BUILD_FLAGS, waitFor } from "../../../scripts/lib";
import { type MockServer, startMockProvider } from "./mock-provider";

const ROOT = join(import.meta.dir, "../../..");
const ENTRY = join(ROOT, "packages/engine/src/main.ts");
/** Far above a slow thread start, clearly below OMP's 10 second wait. */
const STALL_MS = 8_000;

const home = realpathSync(mkdtempSync(join(tmpdir(), "orch-compiled-")));
const engine = join(home, "bin", "orchestrator-engine");
const project = join(home, "project");
const running: Bun.Subprocess[] = [];
let mock: MockServer;

/**
 * Nothing is inherited but the paths. Other variables could point OMP at the
 * real folders, or be a key it would list a real provider's models with, and
 * NODE_ENV=test would keep it off the daemon. The proxy leads nowhere.
 */
function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    HOME: home,
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
    ...extra,
  };
}

/** The installed native addon for this machine, found the way OMP finds it. */
function nativeAddon(): string {
  const tag = `${process.platform}-${process.arch}`;
  const omp = dirname(Bun.resolveSync("@oh-my-pi/pi-coding-agent/package.json", import.meta.dir));
  const natives = dirname(Bun.resolveSync("@oh-my-pi/pi-natives/package.json", omp));
  const leaf = dirname(Bun.resolveSync(`@oh-my-pi/pi-natives-${tag}/package.json`, natives));
  return join(leaf, `pi_natives.${tag}.node`);
}

/**
 * Where that daemon listens, asked of OMP: a socket path has a length limit,
 * and past it (the temp folder on a Mac gets there) OMP uses /tmp instead.
 */
async function daemonSocket(): Promise<string> {
  const omp = dirname(Bun.resolveSync("@oh-my-pi/pi-coding-agent/package.json", import.meta.dir));
  const { ipcEndpoint } = await import(Bun.resolveSync("@oh-my-pi/pi-natives", omp));
  return ipcEndpoint(join(home, ".omp/run/daemon"), "daemon");
}

beforeAll(async () => {
  mkdirSync(dirname(engine));
  mkdirSync(project);
  const build = Bun.spawnSync(
    [process.execPath, "build", "--compile", ...ENGINE_BUILD_FLAGS, "--outfile", engine, ENTRY],
    { cwd: ROOT, env: { ...process.env, BUN_NO_CODESIGN_MACHO_BINARY: "1" }, stderr: "pipe" },
  );
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  if (process.platform === "darwin") Bun.spawnSync(["codesign", "--force", "--sign", "-", engine]);
  symlinkSync(
    nativeAddon(),
    join(dirname(engine), `pi_natives.${process.platform}-${process.arch}.node`),
  );

  mock = startMockProvider();
  running.push(
    Bun.spawn([engine, "__omp_worker_daemon"], {
      env: env({ OMP_DAEMON_IDLE_GRACE_MS: "600000" }),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
  const socket = await daemonSocket();
  if (!(await waitFor(() => existsSync(socket), 60_000)))
    throw new Error("the daemon never started");
}, 180_000);

afterAll(async () => {
  for (const proc of running) proc.kill();
  await Promise.all(running.map((proc) => proc.exited));
  mock?.stop();
  rmSync(home, { recursive: true, force: true });
}, 30_000);

test("the compiled engine never waits on a thread that cannot load", async () => {
  const proc = Bun.spawn([engine], {
    env: env({
      ORCHESTRATOR_TEST_MODE: "1",
      ORCHESTRATOR_TEST_PROVIDERS: JSON.stringify([
        { name: "mockprov", baseUrl: mock.url, apiKey: "mock-key", modelIds: ["mock-smoke"] },
      ]),
    }),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  running.push(proc);

  const frames: any[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    const reader = proc.stdout.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) frames.push(JSON.parse(line));
    }
  })();
  const event = (type: string) => frames.find((f) => f.event?.type === type)?.event;

  let requests = 0;
  let slowest = { type: "", ms: 0 };
  const ask = async (type: string, payload: unknown): Promise<any> => {
    const requestId = `r${++requests}`;
    const asked = performance.now();
    proc.stdin.write(
      `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId, type, payload })}\n`,
    );
    await waitFor(() => frames.some((f) => f.requestId === requestId), 60_000);
    const ms = performance.now() - asked;
    if (ms > slowest.ms) slowest = { type, ms };
    const reply = frames.find((f) => f.requestId === requestId);
    expect(reply?.error).toBeUndefined();
    return reply.result;
  };

  expect(await waitFor(() => Boolean(event("engine.ready")), 60_000)).toBe(true);
  const created = await ask("sessions.create", {
    projectPath: project,
    model: "mockprov/mock-smoke",
    advisors: [],
  });
  const { sessionId } = created.session;
  const started = performance.now();
  await ask("session.prompt", { sessionId, text: "go" });
  // The turn's writes happen inside the worker, where no request sees the wait.
  while (!event("session.finished") && performance.now() - started < 60_000) {
    await ask("session.advisors.get", { sessionId });
    await Bun.sleep(100);
  }
  expect(event("tool.end")?.ok).toBe(true);
  expect(event("session.finished")?.runState).toBe("completed");
  expect(`${slowest.type} took ${slowest.ms > STALL_MS ? "too long" : "fine"}`).toBe(
    `${slowest.type} took fine`,
  );

  // Fast is not enough: a thread that failed quickly would be fast too. The
  // daemon must know that this worker owns the session.
  const { ompSessionId } = event("session.persisted");
  const probe = Bun.spawnSync(
    [
      process.execPath,
      "--eval",
      `import { probeSessionLeases } from "@oh-my-pi/pi-coding-agent/session/lease-client";
       console.log(JSON.stringify(probeSessionLeases([${JSON.stringify(ompSessionId)}])));
       process.exit(0);`,
    ],
    { cwd: import.meta.dir, env: env() },
  );
  expect(JSON.parse(probe.stdout.toString())).toEqual({ held: [ompSessionId], unknown: [] });

  // OMP logs every wait it gave up on.
  const logs = join(home, ".omp/logs");
  const gaveUp = readdirSync(logs)
    .map((name) => readFileSync(join(logs, name), "utf8"))
    .join("")
    .match(/Session lease request timed out/g);
  expect(gaveUp).toBeNull();
}, 180_000);
