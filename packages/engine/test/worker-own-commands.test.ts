/**
 * Commands of the user's own, through a real worker and the installed OMP.
 *
 * OMP sends the text of `.claude/commands/fix.md` in place of `/fix 12`. The
 * conversation has to show what was typed, or the message the user sees as sent
 * is never recognised as the one the agent got.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductEvent, RequestPayloads, ResponsePayloads } from "@orchestrator/protocol";
import { SentTexts } from "../src/worker/typed-text";
import { useHarness, waitFor } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-own", modelIds: ["mock-script"] });
const { eventsOfType, finishedFor, makeProject } = h;

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};
const busy: ScriptStep = { calls: [{ name: "bash", args: { command: "sleep 3" } }] };

function project(tag: string): string {
  const path = makeProject(tag);
  mkdirSync(join(path, ".claude", "commands"), { recursive: true });
  writeFileSync(
    join(path, ".claude", "commands", "fix.md"),
    "---\ndescription: Fix an issue\n---\nFix it with a test. Details: $ARGUMENTS\n",
  );
  mkdirSync(join(path, ".omp", "extensions"), { recursive: true });
  writeFileSync(
    join(path, ".omp", "extensions", "hello.ts"),
    `export default function (pi) {
  pi.registerCommand("hello", { description: "Say hello", handler: async () => {} });
}
`,
  );
  return path;
}

const create = async (config: Partial<RequestPayloads["sessions.create"]>): Promise<string> =>
  (
    await h.manager.create({
      projectPath: "",
      model: "mockprov/mock-script",
      advisors: [],
      approvalMode: "yolo",
      ...config,
    })
  ).sessionId;

const ask = <T extends "session.prompt" | "session.transcript" | "session.rewindPoints">(
  type: T,
  payload: RequestPayloads[T],
) => h.manager.route<ResponsePayloads[T]>(payload.sessionId, type, payload);

const typed = (events: ProductEvent[]) =>
  events.flatMap((e) => (e.type === "user.message" ? [e.text] : []));
const shown = (sessionId: string) => typed(eventsOfType(sessionId, "user.message"));

describe("a command from the project", () => {
  test("shows what was typed: live, to rewind to, and reopened", async () => {
    const path = project("live");
    const sessionId = await create({ projectPath: path });
    const text = `/fix ${script(submit)}`;
    await ask("session.prompt", { sessionId, text });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    expect(shown(sessionId)).toEqual([text]);

    const { points } = await ask("session.rewindPoints", { sessionId });
    expect(points.map((p) => p.text)).toEqual([text]);

    const resumeSessionPath = h.manager.list().find((s) => s.sessionId === sessionId)!
      .ompSessionPath!;
    await h.manager.close(sessionId);
    const again = await create({ projectPath: path, resumeSessionPath, model: undefined });
    const { events } = await ask("session.transcript", { sessionId: again });
    expect(typed(events)).toEqual([text]);
    expect(events.find((e) => e.type === "user.message")).toMatchObject({
      sourceEntryId: points[0]!.entryId,
    });

    const rewound = await h.manager.route<ResponsePayloads["session.rewind"]>(
      again,
      "session.rewind",
      { sessionId: again, entryId: points[0]!.entryId },
    );
    expect(rewound.editorText).toBe(text);
  }, 150_000);

  test("is told apart from what else is sent while the agent works", async () => {
    const sessionId = await create({ projectPath: project("steer") });
    const first = script(busy, submit);
    await ask("session.prompt", { sessionId, text: first });
    expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
    for (const text of ["and a plain one", "/fix 12", "and another"])
      await ask("session.prompt", { sessionId, text, whenBusy: "steer" });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(shown(sessionId)).toEqual([first, "and a plain one", "/fix 12", "and another"]);
  }, 90_000);
});

test("an extension's command is a message too, though the agent gets none", async () => {
  const sessionId = await create({ projectPath: project("extension") });
  await ask("session.prompt", { sessionId, text: "/hello there" });
  expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
  expect(shown(sessionId)).toEqual(["/hello there"]);
}, 60_000);

test("a message sent right after Stop runs when the stopped one has settled", async () => {
  const sessionId = await create({ projectPath: project("stop") });
  await ask("session.prompt", { sessionId, text: script(busy, submit) });
  expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
  const next = script(submit);
  const stop = h.manager.route(sessionId, "session.abort", { sessionId });
  await Bun.sleep(20);
  await ask("session.prompt", { sessionId, text: next, whenBusy: "steer" });
  await stop;
  expect(await waitFor(() => finishedFor(sessionId).length > 1, 45_000)).toBe(true);
  expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["interrupted", "completed"]);
  expect(shown(sessionId).at(-1)).toBe(next);
}, 90_000);

test("messages are recognised in the order they were sent", () => {
  const sent = new SentTexts();
  for (const text of ["plain", "/one", "/two", "plain"]) sent.add(text);
  expect(sent.take("plain")).toBeUndefined();
  expect(sent.take("what one stands for")).toBe("/one");
  expect(sent.take("plain")).toBeUndefined();
  expect(sent.take("what two stands for")).toBe("/two");
  // What an extension says in the user's name was not typed.
  expect(sent.take("something else")).toBeUndefined();
});
