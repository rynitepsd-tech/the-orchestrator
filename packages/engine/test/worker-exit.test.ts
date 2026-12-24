/**
 * LEAVING: what a worker owes the user when its process ends.
 *
 * Since 19.4.10 OMP leaves the commands of a session running when it closes,
 * unless it is the terminal itself. Nothing in the app could list or stop a dev
 * server after that. And a request that reached a worker on its way out was
 * accepted, then lost.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { useHarness, waitFor } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

let onHibernated: ((sessionId: string) => void) | undefined;
const h = useHarness({
  prefix: "orch-exit",
  modelIds: ["mock-script"],
  onEvent: (e) => {
    if (e.type === "session.hibernated") onHibernated?.(e.sessionId);
  },
});
const { eventsOfType, finishedFor, makeProject } = h;

const started: number[] = [];
afterAll(() => {
  for (const pid of started) if (alive(pid)) process.kill(pid);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};
const bash = (command: string): ScriptStep => ({ calls: [{ name: "bash", args: { command } }] });

async function start(tag: string, text: string, approvalMode: "yolo" | "always-ask" = "yolo") {
  const project = makeProject(tag);
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: tag,
    model: "mockprov/mock-script",
    advisors: [],
    approvalMode,
  });
  await h.manager.route(sessionId, "session.prompt", { sessionId, text });
  return { project, sessionId };
}

/** The process id a command wrote to `file`, once it has. */
async function pidIn(project: string, file: string): Promise<number> {
  const path = join(project, file);
  const written = () => existsSync(path) && readFileSync(path, "utf8").trim() !== "";
  expect(await waitFor(written, 30_000)).toBe(true);
  const pid = Number(readFileSync(path, "utf8"));
  started.push(pid);
  return pid;
}

describe("closing a session", () => {
  test("ends its dev servers, also one a subagent started", async () => {
    const task = script(bash("sleep 600 & echo $! > sub.pid"));
    const { project, sessionId } = await start(
      "servers",
      script(
        bash("sleep 600 & echo $! > main.pid"),
        {
          calls: [
            {
              name: "task",
              args: { agent: "task", name: "helper", task, solutionSpace: "free" },
            },
          ],
        },
        { text: "Waiting." },
        submit,
      ),
    );
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    const pids = [await pidIn(project, "main.pid"), await pidIn(project, "sub.pid")];
    expect(pids.map(alive)).toEqual([true, true]);
    await h.manager.close(sessionId);
    expect(await waitFor(() => !pids.some(alive), 3_000)).toBe(true);
  }, 90_000);

  test("does not wait for a card nobody answers", async () => {
    const { project, sessionId } = await start(
      "card",
      script({ calls: [{ name: "write", args: { path: "a.txt", content: "a" } }] }),
      "always-ask",
    );
    const cards = () => eventsOfType(sessionId, "approval.request").length;
    expect(await waitFor(() => cards() > 0, 30_000)).toBe(true);
    const from = Date.now();
    await h.manager.close(sessionId);
    expect(Date.now() - from).toBeLessThan(5_000);
    expect(existsSync(join(project, "a.txt"))).toBe(false);
  }, 60_000);
});

describe("hibernation", () => {
  test("a request that crosses it is refused, not accepted and lost", async () => {
    const idle = process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS;
    process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS = "1500";
    try {
      const late = Promise.withResolvers<unknown>();
      onHibernated = (sessionId) => {
        // The moment the app hears of it, the earliest it could know.
        h.manager
          .route(sessionId, "session.prompt", { sessionId, text: script(submit) })
          .then(late.resolve, (error) => late.resolve(error));
      };
      const { sessionId } = await start("asleep", script(submit));
      const outcome = await late.promise;
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain("put to sleep");

      // Its answer is kept, and the session goes on where it was.
      const [slept] = eventsOfType(sessionId, "session.hibernated");
      await h.manager.close(sessionId);
      const again = await h.manager.create({
        projectPath: h.roots.at(-1) as string,
        title: "awake",
        advisors: [],
        approvalMode: "yolo",
        resumeSessionPath: slept?.ompSessionPath,
      });
      const id = again.sessionId;
      onHibernated = undefined;
      await h.manager.route(id, "session.prompt", { sessionId: id, text: script(submit) });
      expect(await waitFor(() => finishedFor(id).length > 0, 30_000)).toBe(true);
      expect(finishedFor(id)[0]?.runState).toBe("completed");
    } finally {
      onHibernated = undefined;
      if (idle === undefined) delete process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS;
      else process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS = idle;
    }
  }, 90_000);
});
