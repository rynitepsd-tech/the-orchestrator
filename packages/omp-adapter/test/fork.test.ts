/**
 * SESSION OWNERSHIP: whoever forks or moves a session must let go of it.
 *
 * An OMP 19.8 SessionManager owns its session until `close()`. The claim lives
 * in OMP's per-user daemon, so it holds across processes: a manager the
 * supervisor forgets to close makes the worker that opens the same file read it
 * as "open elsewhere" and carry on in a second file. In the sidebar that is a
 * ghost duplicate of every fork.
 *
 * The claim only exists while a daemon runs and is refcounted inside one
 * process, so nothing in-process can show the bug. This starts a private
 * daemon and uses two real processes, with HOME pointed at a throwaway folder.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const ADAPTER = join(import.meta.dir, "../src");
const OMP_CLI = Bun.resolveSync("@oh-my-pi/pi-coding-agent/cli", ADAPTER);

const home = realpathSync(mkdtempSync(join(tmpdir(), "orch-fork-")));
const project = join(home, "project");

/** OMP reads its folders from HOME; anything inherited could redirect them to the real ones. */
function isolatedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    // NODE_ENV=test would keep the children off the daemon.
    if (value === undefined || /^(OMP|PI|XDG)_/.test(key) || key === "NODE_ENV") continue;
    env[key] = value;
  }
  return { ...env, HOME: home };
}

/** Run `body` in its own process, with OMP and the adapter's functions in scope. */
function script(body: string) {
  const proc = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import { SessionManager } from "@oh-my-pi/pi-coding-agent";
       import { forkSessionFile } from ${JSON.stringify(join(ADAPTER, "fork.ts"))};
       import { relocateProjectSessions } from ${JSON.stringify(join(ADAPTER, "discovery.ts"))};
       const say = (value) => console.log("RESULT " + JSON.stringify(value));
       const message = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
       ${body}`,
    ],
    {
      cwd: ADAPTER,
      env: isolatedEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  return {
    /** The next value the script reported with `say`. */
    async result<T>(): Promise<T> {
      while (true) {
        const line = seen.match(/^RESULT (.*)\n/m);
        if (line) {
          seen = seen.slice((line.index ?? 0) + line[0].length);
          return JSON.parse(line[1]) as T;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error(`the script ended without a result: ${seen}`);
        seen += decoder.decode(value, { stream: true });
      }
    },
    async end(): Promise<void> {
      proc.stdin.end();
      await proc.exited;
    },
  };
}

/** Keeps a script's process, and so its claims, alive until `end()`. */
const STAY = "await Bun.stdin.text();";

const sessionFiles = (dir: string) => readdirSync(dir).filter((name) => name.endsWith(".jsonl"));

/** Open a session the way a worker does, write to it, and say where the write landed. */
async function writeFromAnotherProcess(path: string): Promise<string> {
  const worker = script(`
    const manager = await SessionManager.open(${JSON.stringify(path)});
    manager.appendMessage(message("from the worker"));
    await manager.flush();
    say(manager.getSessionFile());
    await manager.close();
  `);
  const written = await worker.result<string>();
  await worker.end();
  return written;
}

let daemon: Bun.Subprocess | undefined;

beforeAll(async () => {
  mkdirSync(project);
  daemon = Bun.spawn([process.execPath, OMP_CLI, "__omp_worker_daemon"], {
    env: { ...isolatedEnv(), OMP_DAEMON_IDLE_GRACE_MS: "600000" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  // Asked of OMP: a socket path has a length limit, and past it (the temp
  // folder on a Mac comes close) OMP listens in /tmp instead.
  const { ipcEndpoint } = await import(Bun.resolveSync("@oh-my-pi/pi-natives", dirname(OMP_CLI)));
  const socket: string = ipcEndpoint(join(home, ".omp/run/daemon"), "daemon");
  const deadline = Date.now() + 30_000;
  while (!existsSync(socket)) {
    if (Date.now() > deadline) throw new Error(`no daemon socket at ${socket}`);
    await Bun.sleep(25);
  }
}, 40_000);

afterAll(async () => {
  daemon?.kill();
  await daemon?.exited;
  rmSync(home, { recursive: true, force: true });
});

describe("OMP session ownership", () => {
  test("a manager that stays open sends other processes to a second file", async () => {
    // The hazard itself. When this stops being true the closes below are moot.
    const owner = script(`
      const manager = SessionManager.create(${JSON.stringify(project)});
      manager.appendMessage(message("owned"));
      await manager.ensureOnDisk();
      await manager.flush();
      say(manager.getSessionFile());
      ${STAY}
    `);
    const path = await owner.result<string>();
    expect(await writeFromAnotherProcess(path)).not.toBe(path);
    await owner.end();
  }, 60_000);

  test("a fork made here is written in place by the worker that opens it", async () => {
    const supervisor = script(`
      const source = SessionManager.create(${JSON.stringify(project)});
      source.appendMessage(message("original"));
      await source.ensureOnDisk();
      await source.close();
      say(await forkSessionFile(source.getSessionFile(), ${JSON.stringify(project)}, undefined, "My fork"));
      ${STAY}
    `);
    const fork = await supervisor.result<{ path: string; ompSessionId: string }>();
    expect(fork.ompSessionId).toBeTruthy();
    const before = sessionFiles(dirname(fork.path));
    expect(before).toContain(basename(fork.path));

    expect(await writeFromAnotherProcess(fork.path)).toBe(fork.path);
    expect(sessionFiles(dirname(fork.path)).sort()).toEqual(before.sort());
    const text = await Bun.file(fork.path).text();
    expect(text).toContain("original");
    expect(text).toContain("from the worker");
    expect(text).toContain("My fork");
    await supervisor.end();
  }, 60_000);

  test("a relocated session is written in place by the worker that opens it", async () => {
    const gone = join(home, "old-place");
    const here = join(home, "new-place");
    mkdirSync(gone);
    mkdirSync(here);
    const supervisor = script(`
      import { rmSync } from "node:fs";
      const source = SessionManager.create(${JSON.stringify(gone)});
      source.appendMessage(message("moved along"));
      await source.ensureOnDisk();
      await source.close();
      rmSync(${JSON.stringify(gone)}, { recursive: true });
      say(await relocateProjectSessions(${JSON.stringify(gone)}, ${JSON.stringify(here)}));
      ${STAY}
    `);
    const result = await supervisor.result<{
      moved: Array<{ from: string; to: string }>;
      errors: string[];
    }>();
    expect(result.errors).toEqual([]);
    expect(result.moved).toHaveLength(1);
    const { to } = result.moved[0];

    expect(await writeFromAnotherProcess(to)).toBe(to);
    expect(sessionFiles(dirname(to))).toEqual([basename(to)]);
    await supervisor.end();
  }, 60_000);
});
