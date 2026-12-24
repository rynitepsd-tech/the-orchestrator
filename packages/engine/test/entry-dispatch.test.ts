/**
 * ENTRY DISPATCH — the engine entrypoint must hand OMP's re-entries to OMP.
 *
 * OMP re-launches `process.execPath` for its helper processes (the per-user
 * daemon, shell services, eval kernels…) and for plain CLI commands: since
 * OMP 19 the bash tool rewrites an agent's `git worktree add` into
 * `<execPath> worktree add …`. In the packaged app execPath is the engine, so
 * `packages/engine/src/main.ts` routes every invocation that carries arguments
 * to OMP's CLI. The old dispatch matched a list of known selectors; anything
 * it had not heard of booted a second supervisor instead, which hangs on stdin
 * or exits 0 having done nothing.
 *
 * This drives the source entrypoint; `scripts/smoke-packaged.ts` asserts the
 * same thing against the compiled binary, and `host-compiled.test.ts` covers
 * the worker threads there.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const ENTRY = join(ROOT, "packages/engine/src/main.ts");
const PIN = JSON.parse(readFileSync(join(ROOT, "packages/engine/package.json"), "utf8"))
  .dependencies["@oh-my-pi/pi-coding-agent"] as string;

test("an invocation with arguments runs OMP's CLI, not a second supervisor", async () => {
  const proc = Bun.spawn([process.execPath, ENTRY, "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  // OMP's own stdout, verbatim — not a protocol frame, not a log record.
  expect(out.trim()).toBe(`omp/${PIN}`);
}, 60_000);

test("a worker thread started on the entry gets the message posted before it loaded", async () => {
  // How OMP starts its threads once the engine has declared itself as their
  // host. Bun delivers what the parent already posted exactly once, so a
  // dispatch that yields before OMP listens loses it, and the parent (a session
  // that wants to claim its file, for one) waits for an answer that never comes.
  const home = mkdtempSync(join(tmpdir(), "orch-entry-"));
  const proc = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `const thread = new Worker(${JSON.stringify(ENTRY)}, {
         type: "module",
         argv: ["__omp_worker_transcript_index"],
       });
       const done = (line, code) => { console.log(line); process.exit(code); };
       thread.onmessage = (event) => done(event.data.type, 0);
       thread.onerror = (event) => done(event.message, 1);
       thread.postMessage({ type: "ping" });
       setTimeout(() => done("no answer", 1), 30_000);`,
    ],
    { env: { ...process.env, HOME: home }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  rmSync(home, { recursive: true, force: true });
  expect(out.trim()).toBe("pong");
}, 60_000);
