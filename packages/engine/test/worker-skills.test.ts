/**
 * `/skill:<name>`: through a real worker and the installed OMP.
 *
 * OMP's `session.prompt` does not load a skill named in a prompt, its hosts do.
 * What OMP then stores holds the whole skill file, and the conversation has to
 * show what the user typed: live, after a rewind and when the session is
 * opened again.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductEvent, ResponsePayloads } from "@orchestrator/protocol";
import { useHarness, waitFor } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-skill", modelIds: ["mock-script"] });
const { eventsOfType, finishedFor, makeProject } = h;

const BODY = "Read the changelog before you tag anything.";

function projectWithSkill(tag: string): string {
  const project = makeProject(tag);
  mkdirSync(join(project, ".omp", "skills", "ship"), { recursive: true });
  writeFileSync(
    join(project, ".omp", "skills", "ship", "SKILL.md"),
    `---\nname: ship\ndescription: Ship a release\n---\n${BODY}\n`,
  );
  return project;
}

async function create(project: string): Promise<string> {
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: "Skill",
    model: "mockprov/mock-script",
    advisors: [],
    approvalMode: "yolo",
  });
  return sessionId;
}

const prompt = (sessionId: string, text: string, whenBusy?: "steer") =>
  h.manager.route<ResponsePayloads["session.prompt"]>(sessionId, "session.prompt", {
    sessionId,
    text,
    whenBusy,
  });

async function run(sessionId: string, text: string): Promise<void> {
  const before = finishedFor(sessionId).length;
  await prompt(sessionId, text);
  expect(await waitFor(() => finishedFor(sessionId).length > before, 45_000)).toBe(true);
}

const transcript = async (sessionId: string): Promise<ProductEvent[]> =>
  (
    await h.manager.route<ResponsePayloads["session.transcript"]>(sessionId, "session.transcript", {
      sessionId,
    })
  ).events;

const typed = (events: ProductEvent[]) =>
  events.flatMap((e) => (e.type === "user.message" ? [e.text] : []));

const sessionPath = (sessionId: string) =>
  h.manager.list().find((item) => item.sessionId === sessionId)!.ompSessionPath!;

/** The skill prompts OMP stored in the session file. */
const stored = (sessionId: string) =>
  readFileSync(sessionPath(sessionId), "utf8")
    .split("\n")
    .filter((line) => line.includes('"custom_message"') && line.includes("skill-prompt"));

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};

describe("naming a skill", () => {
  test("loads it, and shows what was typed: live, reopened and rewound", async () => {
    const project = projectWithSkill("load");
    const sessionId = await create(project);
    const text = `/skill:ship ${script(submit)}`;
    await run(sessionId, text);
    expect(eventsOfType(sessionId, "task.updated").at(-1)?.task.answer?.text).toBe(
      "The final answer.",
    );
    // The model got the skill itself, once.
    expect(stored(sessionId)).toHaveLength(1);
    expect(stored(sessionId)[0]).toContain(BODY);

    expect(typed(eventsOfType(sessionId, "user.message"))).toEqual([text]);
    const { points } = await h.manager.route<ResponsePayloads["session.rewindPoints"]>(
      sessionId,
      "session.rewindPoints",
      { sessionId },
    );
    expect(points).toEqual([{ entryId: expect.any(String), text }]);

    const path = sessionPath(sessionId);
    await h.manager.close(sessionId);
    const again = await h.manager.create({
      projectPath: project,
      resumeSessionPath: path,
      advisors: [],
    });
    const events = await transcript(again.sessionId);
    expect(typed(events)).toEqual([text]);
    expect(events.find((e) => e.type === "user.message")).toMatchObject({
      sourceEntryId: points[0]!.entryId,
    });
    expect(JSON.stringify(events)).not.toContain(BODY);

    await run(again.sessionId, script(submit));
    const later = (
      await h.manager.route<ResponsePayloads["session.rewindPoints"]>(
        again.sessionId,
        "session.rewindPoints",
        { sessionId: again.sessionId },
      )
    ).points.at(-1)!;
    const rewound = await h.manager.route<ResponsePayloads["session.rewind"]>(
      again.sessionId,
      "session.rewind",
      { sessionId: again.sessionId, entryId: later.entryId },
    );
    expect(rewound.cancelled).toBe(false);
    expect(typed(await transcript(again.sessionId))).toEqual([text]);
  }, 150_000);

  test("works inside a sentence and while the agent is busy", async () => {
    const sessionId = await create(projectWithSkill("steer"));
    const first = script({ calls: [{ name: "bash", args: { command: "sleep 3" } }] }, submit);
    await prompt(sessionId, first);
    expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
    const text = `Then follow /skill:ship and ${script(submit)}`;
    expect(await prompt(sessionId, text, "steer")).toEqual({ accepted: true, mode: "steered" });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(eventsOfType(sessionId, "user.message").map((e) => e.text)).toEqual([first, text]);
    expect(stored(sessionId)).toHaveLength(1);
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["completed"]);
  }, 90_000);

  test("a name no skill has goes to the agent as it was typed", async () => {
    const sessionId = await create(projectWithSkill("unknown"));
    const text = `/skill:nope ${script(submit)}`;
    await run(sessionId, text);
    expect(eventsOfType(sessionId, "user.message").map((e) => e.text)).toEqual([text]);
    expect(stored(sessionId)).toHaveLength(0);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
  }, 90_000);
});
