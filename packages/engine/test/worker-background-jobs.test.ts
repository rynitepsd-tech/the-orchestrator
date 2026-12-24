/**
 * BACKGROUND COMMANDS: a dev server is not work the task waits for.
 *
 * Since 19.4.10 OMP lists a command left running with `&` among its background
 * jobs. The worker counted all of them, so one server refused every submitted
 * answer and held the task open for ten minutes, and Stop killed it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { useHarness, waitFor } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-jobs", modelIds: ["mock-script"] });
const { eventsFor, eventsOfType, finishedFor, makeProject } = h;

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

const bash = (command: string, timeout: number): ScriptStep => ({
  calls: [{ name: "bash", args: { command, timeout } }],
});

async function start(tag: string, text: string) {
  const project = makeProject(tag);
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: tag,
    model: "mockprov/mock-script",
    advisors: [],
    approvalMode: "yolo",
  });
  await h.manager.route(sessionId, "session.prompt", { sessionId, text });
  return { project, sessionId };
}

const answer = (sessionId: string) =>
  eventsOfType(sessionId, "task.updated").findLast((e) => e.task.answer)?.task.answer?.text;

describe("background commands", () => {
  test("a server neither blocks the answer nor dies with Stop", async () => {
    const { project, sessionId } = await start(
      "server",
      script(
        { calls: [{ name: "bash", args: { command: "sleep 600 & echo $! > server.pid" } }] },
        submit,
      ),
    );
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    const pid = Number(readFileSync(join(project, "server.pid"), "utf8"));
    expect(pid).toBeGreaterThan(1);
    started.push(pid);
    expect(eventsOfType(sessionId, "tool.end").every((e) => e.ok)).toBe(true);
    expect(answer(sessionId)).toBe("The final answer.");
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    expect(alive(pid)).toBe(true);

    // Now stop a request that is waiting for a command of its own.
    await h.manager.route(sessionId, "session.prompt", {
      sessionId,
      text: script({
        calls: [{ name: "bash", args: { command: "echo > running && sleep 600" } }],
      }),
    });
    expect(await waitFor(() => existsSync(join(project, "running")), 30_000)).toBe(true);
    await h.manager.route(sessionId, "session.abort", { sessionId });
    expect(await waitFor(() => finishedFor(sessionId).length > 1, 30_000)).toBe(true);
    expect(finishedFor(sessionId)[1]?.runState).toBe("interrupted");
    expect(alive(pid)).toBe(true);
  }, 150_000);

  test("a command with a time limit is work: the answer waits for its result", async () => {
    const { sessionId } = await start(
      "finite",
      script(
        { calls: [{ name: "bash", args: { command: "(sleep 2; echo LATE) &", timeout: 30 } }] },
        submit,
        { text: "Waiting for the check." },
        submit,
      ),
    );
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 60_000)).toBe(true);
    const refused = eventsOfType(sessionId, "tool.end").filter((e) => !e.ok);
    expect(refused).toHaveLength(1);
    expect(String(refused[0]?.error ?? refused[0]?.output)).toContain("remains pending");
    expect(answer(sessionId)).toBe("The final answer.");
  }, 90_000);

  // OMP moves a command to the background a second before its deadline.
  test("a check that moved to the background is judged by how it ended", async () => {
    const { sessionId } = await start(
      "moved",
      script(
        {
          calls: [{ name: "bash", args: { command: "sleep 5.5 && echo LATE-CHECK", timeout: 6 } }],
        },
        { text: "Waiting for the check." },
        submit,
      ),
    );
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 60_000)).toBe(true);
    const callId = eventsOfType(sessionId, "tool.start")[0]!.callId;
    const ends = eventsOfType(sessionId, "tool.end").filter((e) => e.callId === callId);
    expect(ends.map((e) => Boolean(e.background))).toEqual([true, false]);

    const task = eventsOfType(sessionId, "task.updated").at(-1)!.task;
    expect(task.answer?.text).toBe("The final answer.");
    const evidence = task.evidence.filter((item) => item.callId === callId);
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({ status: "passed", exitCode: 0 });
    expect(evidence[0]?.output).toContain("LATE-CHECK");
  }, 90_000);
});

describe("the list of running jobs", () => {
  const updates = (sessionId: string) => eventsOfType(sessionId, "jobs.update").map((e) => e.jobs);
  const cancel = (sessionId: string, jobId: string) =>
    h.manager.route(sessionId, "session.job.cancel", { sessionId, jobId });

  test("a server is listed until it is stopped, and stopping it starts nothing", async () => {
    const { project, sessionId } = await start(
      "list",
      script(
        {
          // It keeps printing, and OMP reports a change for each line.
          calls: [
            {
              name: "bash",
              args: {
                command: `bun -e 'setInterval(() => console.log("up"), 100)' & echo $! > server.pid`,
              },
            },
          ],
        },
        submit,
      ),
    );
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    const pid = Number(readFileSync(join(project, "server.pid"), "utf8"));
    started.push(pid);
    await Bun.sleep(1_000);
    // One snapshot for one change, whatever OMP reported in between.
    expect(updates(sessionId)).toHaveLength(1);
    expect(updates(sessionId)[0]).toEqual([
      {
        id: expect.any(String),
        kind: "command",
        label: expect.stringContaining("setInterval"),
        startedAt: expect.any(String),
        holdsRun: false,
      },
    ]);
    const job = updates(sessionId)[0]![0]!;
    expect(Math.abs(Date.now() - Date.parse(job.startedAt))).toBeLessThan(60_000);

    expect(await cancel(sessionId, "no-such-job")).toEqual({ ok: false });
    expect(alive(pid)).toBe(true);
    const before = eventsFor(sessionId).length;
    expect(await cancel(sessionId, job.id)).toEqual({ ok: true });
    expect(await waitFor(() => !alive(pid), 15_000)).toBe(true);
    // OMP keeps the news for the agent's next request instead of waking it.
    await Bun.sleep(2_000);
    expect(
      eventsFor(sessionId)
        .slice(before)
        .map((e) => e.type),
    ).toEqual(["jobs.update"]);
    expect(updates(sessionId)[1]).toEqual([]);
    expect(await cancel(sessionId, job.id)).toEqual({ ok: false });
  }, 90_000);

  // The agent hears that it is over only when it is: some take a while to end.
  // OMP reports the end of the first kind by itself, and of the others not.
  const jobs: [string, ScriptStep][] = [
    ["a command", bash("(sleep 300; echo LATE) &", 400)],
    ["a command that ignores the signal", bash("(trap '' TERM INT HUP; sleep 300) &", 400)],
    ["a command OMP moved to the background", bash("sleep 300", 6)],
    [
      "a subagent",
      {
        calls: [
          {
            name: "task",
            args: {
              agent: "task",
              name: "helper",
              task: script(bash("sleep 300", 400)),
              solutionSpace: "free",
            },
          },
        ],
      },
    ],
  ];
  test.each(jobs)(
    "stopping %s the run waits for lets the run finish",
    async (_, step) => {
      const { sessionId } = await start(
        "waits",
        script(step, { text: "Waiting for the check." }, submit),
      );
      expect(await waitFor(() => updates(sessionId).length > 0, 45_000)).toBe(true);
      const job = updates(sessionId)[0]![0]!;
      expect(job.holdsRun).toBe(true);
      // Until the agent has nothing left to say. The time limit of the moved one is near.
      await Bun.sleep(400);
      expect(finishedFor(sessionId)).toHaveLength(0);
      expect(await cancel(sessionId, job.id)).toEqual({ ok: true });
      expect(await waitFor(() => finishedFor(sessionId).length > 0, 30_000)).toBe(true);
      expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
      expect(answer(sessionId)).toBe("The final answer.");
      expect(updates(sessionId).at(-1)).toEqual([]);
    },
    90_000,
  );

  test("an idle session keeps its worker while a job runs, and lets it go after", async () => {
    const idle = process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS;
    process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS = "1500";
    try {
      const { project, sessionId } = await start(
        "hibernate",
        script(
          { calls: [{ name: "bash", args: { command: "sleep 600 & echo $! > server.pid" } }] },
          submit,
        ),
      );
      expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
      const pid = Number(readFileSync(join(project, "server.pid"), "utf8"));
      started.push(pid);
      await Bun.sleep(5_000);
      expect(eventsOfType(sessionId, "session.hibernated")).toHaveLength(0);
      expect(alive(pid)).toBe(true);

      // The server ends by itself: the list says so, and nothing holds the worker.
      process.kill(pid);
      expect(await waitFor(() => updates(sessionId).at(-1)?.length === 0, 10_000)).toBe(true);
      const hibernated = () => eventsOfType(sessionId, "session.hibernated").length > 0;
      expect(await waitFor(hibernated, 15_000)).toBe(true);
    } finally {
      if (idle === undefined) delete process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS;
      else process.env.ORCHESTRATOR_IDLE_HIBERNATE_MS = idle;
    }
  }, 90_000);
});
