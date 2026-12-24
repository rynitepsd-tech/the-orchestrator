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
import { searchSessions } from "@orchestrator/omp-adapter";
import {
  CALLED_OFF,
  type ProductEvent,
  type RequestPayloads,
  type ResponsePayloads,
} from "@orchestrator/protocol";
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
  // Names OMP has too: a command, another name for one, and one that is code.
  for (const name of ["todo", "refresh", "slow"])
    writeFileSync(
      join(path, ".claude", "commands", `${name}.md`),
      `---\ndescription: My own ${name}\n---\nMy own ${name}: $ARGUMENTS\n`,
    );
  mkdirSync(join(path, ".omp", "extensions"), { recursive: true });
  writeFileSync(
    join(path, ".omp", "extensions", "hello.ts"),
    `export default function (pi) {
  pi.registerCommand("hello", { description: "Say hello", handler: async () => {} });
  pi.registerCommand("usage", { description: "", handler: async () => pi.sendUserMessage("no") });
  pi.registerCommand("tell", {
    description: "",
    handler: async (args) => pi.sendUserMessage(args, { deliverAs: "steer" }),
  });
}
`,
  );
  for (const [name, body] of Object.entries({
    quiet: "return undefined;",
    slow: `await Bun.sleep(1500); return ${JSON.stringify(`Slowly: ${script(busy, submit)}`)};`,
  })) {
    mkdirSync(join(path, ".omp", "commands", name), { recursive: true });
    writeFileSync(
      join(path, ".omp", "commands", name, "index.ts"),
      `export default () => ({ name: "${name}", description: "", async execute() { ${body} } });\n`,
    );
  }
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

const ask = <
  T extends "session.prompt" | "session.transcript" | "session.rewindPoints" | "slash.list",
>(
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
    await ask("session.prompt", { sessionId, text, messageId: "u7" });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    expect(shown(sessionId)).toEqual([text]);
    expect(eventsOfType(sessionId, "user.message")[0]?.sentId).toBe("u7");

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

    // What was rewound is still in the file, and no longer on offer.
    expect((await ask("session.rewindPoints", { sessionId: again })).points).toEqual([]);

    // Search finds what the conversation shows, not the file behind it.
    const saved = (await h.manager.discoverSessions()).filter((s) => s.path === resumeSessionPath);
    expect((await searchSessions(saved, "/fix MOCK")).hits.map((hit) => hit.role)).toEqual([
      "user",
    ]);
    expect((await searchSessions(saved, "Fix it with a test")).hits).toEqual([]);
    expect(saved[0]?.firstMessage).toStartWith("Fix it");
  }, 150_000);

  test("runs in place of OMP's own of that name, or that goes by it", async () => {
    const sessionId = await create({ projectPath: project("names") });
    const { commands } = await ask("slash.list", { sessionId });
    for (const name of ["todo", "refresh"]) {
      const listed = commands.filter((command) => command.name === name);
      expect(listed).toMatchObject([{ description: `My own ${name}`, group: "prompt" }]);
      const before = finishedFor(sessionId).length;
      await ask("session.prompt", { sessionId, text: `/${name} ${script(submit)}` });
      expect(await waitFor(() => finishedFor(sessionId).length > before, 45_000)).toBe(true);
    }
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["completed", "completed"]);
    expect(eventsOfType(sessionId, "session.notice")).toEqual([]);
  }, 90_000);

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

test("a command that says nothing to the agent does not lend its name to the next", async () => {
  const sessionId = await create({ projectPath: project("quiet") });
  await ask("session.prompt", { sessionId, text: script(busy, submit) });
  expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
  for (const text of ["/quiet", "/fix 12"])
    await ask("session.prompt", { sessionId, text, whenBusy: "steer" });
  expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
  expect(shown(sessionId).slice(1)).toEqual(["/quiet", "/fix 12"]);
  const { points } = await ask("session.rewindPoints", { sessionId });
  expect(points.at(-1)?.text).toBe("/fix 12");
}, 60_000);

test("a message sent before the first has reached the agent comes after it", async () => {
  // A new session is saved first, and a command can take its time.
  for (const first of [script(busy, submit), "/slow down"]) {
    const sessionId = await create({ projectPath: project("early") });
    await ask("session.prompt", { sessionId, text: first });
    await ask("session.prompt", { sessionId, text: "and this", whenBusy: "steer" });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(shown(sessionId)).toEqual([first, "and this"]);
    expect(finishedFor(sessionId)).toHaveLength(1);
  }
}, 120_000);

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

test("an extension does not take the name of a built-in, and can reopen a finished answer", async () => {
  const sessionId = await create({ projectPath: project("extension") });
  await ask("session.prompt", { sessionId, text: "/usage" });
  const said = () => eventsOfType(sessionId, "session.notice").map((e) => e.source);
  expect(await waitFor(() => said().length > 0, 30_000)).toBe(true);
  expect(said()).toEqual(["command"]);

  const answer = (text: string) => ({
    name: "submit_answer",
    args: { requestId: "$requestId", text, dispositions: [] },
  });
  const first = script(
    { calls: [answer("The old answer.")] },
    { text: "One more remark.", slowMs: 4_000 },
  );
  await ask("session.prompt", { sessionId, text: first });
  const tasks = () => eventsOfType(sessionId, "task.updated").map((e) => e.task);
  expect(await waitFor(() => tasks().some((t) => t.phase === "finalizing"), 30_000)).toBe(true);
  await ask("session.prompt", {
    sessionId,
    text: `/tell ${script({ calls: [answer("The new answer.")] })}`,
  });
  expect(finishedFor(sessionId)).toHaveLength(0);
  expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
  expect(tasks().at(-1)?.answer?.text).toBe("The new answer.");
}, 120_000);

test("the first message of a session, stopped at once, is given back or in the session", async () => {
  const sessionId = await create({ projectPath: project("first") });
  const text = script(submit);
  const sent = ask("session.prompt", { sessionId, text }).then(
    () => true,
    (e) => {
      expect(e.message).toBe(CALLED_OFF.prompt);
      return false;
    },
  );
  await h.manager.route(sessionId, "session.abort", { sessionId });
  if (await sent) {
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    expect(shown(sessionId)).toEqual([text]);
  } else {
    // Nothing was said in it, so it is not one to go back to.
    const path = h.manager.list().find((s) => s.sessionId === sessionId)!.ompSessionPath;
    await h.manager.close(sessionId);
    expect((await h.manager.discoverSessions()).filter((s) => s.path === path)).toEqual([]);
  }
}, 60_000);

test("messages are recognised in the order they were sent", () => {
  const sent = new SentTexts();
  sent.add({ text: "plain", id: "u1" });
  sent.add({ text: "/code", id: "u2" });
  sent.add({ text: "/one", expanded: "what one stands for", id: "u3" });
  const two = sent.add({ text: "/two" });
  sent.add({ text: "plain", id: "u5" });
  expect(sent.take("plain")?.id).toBe("u1");
  expect(sent.take("what one stands for")).toMatchObject({ text: "/one", id: "u3" });
  expect(sent.take("plain")?.id).toBe("u5");
  expect(sent.take("what the code said")).toMatchObject({ text: "/code", id: "u2" });
  expect(sent.drop(two)).toBe(true);
  expect(sent.drop(two)).toBe(false);
  // What an extension says in the user's name was not typed.
  expect(sent.take("something else")).toBeUndefined();
});
