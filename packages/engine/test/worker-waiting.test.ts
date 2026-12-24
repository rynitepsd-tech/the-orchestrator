/**
 * WAITING: the session's state while its request waits for something.
 *
 * The app shows Stop, and says that a session needs its user, by that state.
 * OMP reports what the agent does, which is less: the agent stops while a
 * command runs in the background, and since 19.8 it carries on beside a card
 * that a tool called from a shell command has opened. Both read as "idle".
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isActiveRunState } from "@orchestrator/protocol";
import { useHarness, waitFor } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-waiting", modelIds: ["mock-script"] });
const { eventsOfType, finishedFor, makeProject } = h;

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};
const bash = (args: Record<string, unknown>): ScriptStep => ({ calls: [{ name: "bash", args }] });

/** A tool that OMP offers as a shell command. It does not say what it needs, so it asks. */
const EXTENSION = `export default function (pi) {
  pi.registerTool({
    name: "poke",
    label: "Poke",
    description: "Poke it",
    parameters: pi.zod.object({}),
    execute: async () => ({ content: [{ type: "text", text: "poked" }], details: {} }),
  });
}
`;

async function start(tag: string, approvalMode: "yolo" | "always-ask", text: string) {
  const project = makeProject(tag);
  mkdirSync(join(project, ".omp", "extensions"), { recursive: true });
  writeFileSync(join(project, ".omp", "extensions", "poke.ts"), EXTENSION);
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: tag,
    model: "mockprov/mock-script",
    advisors: [],
    approvalMode,
  });
  await h.manager.route(sessionId, "session.prompt", { sessionId, text });
  return sessionId;
}
const states = (sessionId: string) => eventsOfType(sessionId, "session.state");

describe("while a request waits", () => {
  test("for the user, on a card the agent did not stop for", async () => {
    const steps = [bash({ command: "poke" }), { text: "Waiting for it." }, submit];
    const sessionId = await start("card", "always-ask", script(...steps));
    const cards = () => eventsOfType(sessionId, "approval.request");
    expect(await waitFor(() => cards().length > 0, 30_000)).toBe(true);
    // The agent has gone on, and has nothing left to do.
    expect(await waitFor(() => h.textFor(sessionId).includes("Waiting for it."), 15_000)).toBe(
      true,
    );
    await Bun.sleep(1_000);
    expect(states(sessionId).at(-1)?.runState).toBe("waiting");
    expect(finishedFor(sessionId)).toHaveLength(0);

    const { approvalId } = cards()[0] as { approvalId: string };
    await h.manager.route(sessionId, "approval.respond", {
      sessionId,
      approvalId,
      optionId: "once",
    });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 30_000)).toBe(true);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    expect(cards()).toHaveLength(1);
  }, 90_000);

  test("for a command in the background, which Stop must be able to end", async () => {
    // OMP moves a command to the background a second before its timeout.
    const steps = [bash({ command: "sleep 300", timeout: 4 }), { text: "It runs." }, submit];
    const sessionId = await start("job", "yolo", script(...steps));
    expect(await waitFor(() => h.textFor(sessionId).includes("It runs."), 30_000)).toBe(true);
    await Bun.sleep(300);
    const now = states(sessionId).at(-1);
    expect(now?.activity).toBe("Waiting for background work");
    expect(isActiveRunState(now?.runState ?? "idle")).toBe(true);

    await h.manager.route(sessionId, "session.abort", { sessionId });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 15_000)).toBe(true);
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["interrupted"]);
    expect(states(sessionId).at(-1)?.runState).toBe("interrupted");
  }, 90_000);

  test("for a command that takes longer than the limit for lost work", async () => {
    process.env.ORCHESTRATOR_SETTLE_LIMIT_MS = "3000";
    try {
      const build = bash({ command: "(sleep 7; echo built) &", timeout: 60 });
      const sessionId = await start("long", "yolo", script(build, { text: "It runs." }, submit));
      expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
      expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["completed"]);
      expect(eventsOfType(sessionId, "task.updated").at(-1)?.task.answer?.text).toBe(
        "The final answer.",
      );
    } finally {
      delete process.env.ORCHESTRATOR_SETTLE_LIMIT_MS;
    }
  }, 90_000);
});
