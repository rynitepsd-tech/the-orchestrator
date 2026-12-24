/**
 * OMP'S OWN SLASH COMMANDS, typed as a prompt: through a real worker and the
 * installed OMP.
 *
 * `session.prompt` leaves OMP's built-in commands to the host. Until the
 * worker ran them, `/compact` reached the model as the word "/compact".
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ProductEvent, ResponsePayloads } from "@orchestrator/protocol";
import { parseBuiltinCommand } from "../src/worker/builtin-commands";
import { useHarness, waitFor, writeProjectConfig } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-cmd", modelIds: ["mock-script", "mock-bravo", "mock-slow"] });
const { eventsFor, eventsOfType, finishedFor, makeProject, textFor } = h;

async function create(tag: string, project = makeProject(tag), model = "mock-script") {
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: tag,
    model: `mockprov/${model}`,
    advisors: [],
    approvalMode: "yolo",
  });
  return sessionId;
}

const prompt = (sessionId: string, text: string) =>
  h.manager.route<ResponsePayloads["session.prompt"]>(sessionId, "session.prompt", {
    sessionId,
    text,
  });

const notices = (sessionId: string) =>
  eventsOfType(sessionId, "session.notice").filter((e) => e.source === "command");

/** Type a command and return the notice it answers with. */
async function command(sessionId: string, text: string) {
  const before = notices(sessionId).length;
  expect(await prompt(sessionId, text)).toEqual({ accepted: true, mode: "started" });
  expect(await waitFor(() => notices(sessionId).length > before, 30_000)).toBe(true);
  return notices(sessionId)[before]!;
}

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};

async function run(sessionId: string, text: string): Promise<void> {
  const before = finishedFor(sessionId).length;
  await prompt(sessionId, text);
  expect(await waitFor(() => finishedFor(sessionId).length > before, 45_000)).toBe(true);
}

const list = async (sessionId: string) =>
  (await h.manager.route<ResponsePayloads["slash.list"]>(sessionId, "slash.list", { sessionId }))
    .commands;

describe("which commands are the app's to run", () => {
  test("only the ones it offers, by name or alias", () => {
    expect(parseBuiltinCommand("/compact keep the plan")).toMatchObject({
      name: "compact",
      args: "keep the plan",
      exclusive: true,
    });
    expect(parseBuiltinCommand(" /models ")).toMatchObject({ name: "model", exclusive: false });
    expect(parseBuiltinCommand("/refresh")?.name).toBe("reload");
    for (const text of [
      "/exit",
      "/new",
      "/resume",
      "/logout",
      "/plan",
      "/goal",
      "/share",
      "compact",
      "/etc/hosts is wrong",
      "please /compact",
      "",
    ]) {
      expect(parseBuiltinCommand(text)).toBeUndefined();
    }
  });

  test("the list offers exactly those, and a project's command with a hidden one's name", async () => {
    const project = makeProject("list");
    mkdirSync(join(project, ".omp", "commands"), { recursive: true });
    writeFileSync(
      join(project, ".omp", "commands", "share.md"),
      `---\ndescription: Our own\n---\n${script({ text: "PROJECT-SHARE" }, submit)}\n`,
    );
    const sessionId = await create("list", project);
    const commands = await list(sessionId);
    const builtin = commands.filter((item) => item.source === "builtin");
    expect(builtin.map((item) => item.name).sort()).toEqual([
      "compact",
      "context",
      "fast",
      "model",
      "reload",
      "rename",
      "slow",
      "todo",
      "usage",
    ]);
    for (const item of builtin) expect(item.description).toBeTruthy();
    expect(builtin.find((item) => item.name === "fast")?.hint).toBe("[on|off]");

    // It is offered because it is what runs.
    expect(commands.filter((item) => item.name === "share")).toEqual([
      { name: "share", description: "Our own", source: "file", group: "prompt" },
    ]);
    await run(sessionId, "/share");
    expect(textFor(sessionId)).toContain("PROJECT-SHARE");
  }, 90_000);
});

describe("running one", () => {
  test("it answers with a notice, and no request is opened", async () => {
    const sessionId = await create("notice");
    const said = await command(sessionId, "/context");
    expect(said.level).toBe("info");
    expect(said.message).toMatch(/token/i);
    // A terminal's colours have no place in a notice.
    expect(said.message).toBe(Bun.stripANSI(said.message));

    expect((await command(sessionId, "/usage")).message.length).toBeGreaterThan(0);

    await command(sessionId, "/rename Tidy the parser");
    expect(eventsOfType(sessionId, "session.title").at(-1)?.title).toBe("Tidy the parser");

    await command(sessionId, "/todo append Fixes The test");
    expect(JSON.stringify(eventsOfType(sessionId, "todo.update").at(-1)?.phases)).toContain(
      "The test",
    );

    expect(eventsOfType(sessionId, "task.updated")).toHaveLength(0);
    expect(finishedFor(sessionId)).toHaveLength(0);
    expect(eventsOfType(sessionId, "tool.start")).toHaveLength(0);
    // What was typed is in the conversation.
    expect(eventsOfType(sessionId, "user.message").map((e) => e.text)).toEqual([
      "/context",
      "/usage",
      "/rename Tidy the parser",
      "/todo append Fixes The test",
    ]);
  }, 90_000);

  test("a wrong argument is a warning that says how it goes", async () => {
    const sessionId = await create("wrong");
    expect(await command(sessionId, "/fast maybe")).toMatchObject({
      level: "warning",
      message: "Type /fast, /fast on or /fast off.",
    });
  }, 60_000);

  test("/reload picks up a command that was added since", async () => {
    const project = makeProject("reload");
    const sessionId = await create("reload", project);
    mkdirSync(join(project, ".omp", "skills", "late"), { recursive: true });
    writeFileSync(
      join(project, ".omp", "skills", "late", "SKILL.md"),
      "---\nname: late\ndescription: Added later\n---\nBe late.\n",
    );
    expect((await list(sessionId)).map((item) => item.name)).not.toContain("skill:late");
    const said = await command(sessionId, "/reload");
    expect(said.level).toBe("info");
    expect(said.message).toContain("close and reopen the session");
    expect(said.message).not.toContain("restart omp");
    expect((await list(sessionId)).map((item) => item.name)).toContain("skill:late");
    expect(eventsOfType(sessionId, "session.state").at(-1)?.runState).toBe("idle");
  }, 60_000);

  test("/compact shows that it is working, and a request sent meanwhile comes after it", async () => {
    const project = makeProject("compact");
    writeProjectConfig(project, "compaction:\n  keepRecentTokens: 1000\n");
    const sessionId = await create("compact", project);
    await run(sessionId, script({ text: `Notes: ${"a long story. ".repeat(4_000)}` }, submit));
    await run(sessionId, script(submit));
    const from = eventsFor(sessionId).length;
    // Sent together, so that the others arrive while the first runs.
    const first = prompt(sessionId, "/compact");
    const second = prompt(sessionId, "/compact");
    const third = prompt(sessionId, script({ text: "AFTER-COMPACT" }, submit));
    // The third has not begun, so there is nothing to steer: this one comes next.
    const fourth = prompt(sessionId, script({ text: "AND-THEN" }, submit));
    await expect(second).rejects.toThrow("Wait for the current work");
    expect(await first).toEqual({ accepted: true, mode: "started" });
    expect(await third).toEqual({ accepted: true, mode: "started" });
    expect(await fourth).toEqual({ accepted: true, mode: "queued" });
    expect(await waitFor(() => finishedFor(sessionId).length > 3, 60_000)).toBe(true);

    const events = eventsFor(sessionId).slice(from);
    const at = (match: (e: ProductEvent) => boolean) => events.findIndex(match);
    const said = at((e) => e.type === "session.notice" && e.source === "command");
    expect(events[said]).toMatchObject({ level: "info" });
    expect((events[said] as { message: string }).message).toMatch(/Tokens: .+ -> /);
    expect(events.find((e) => e.type === "session.state")).toMatchObject({
      runState: "thinking",
      activity: "Compacting the conversation",
    });
    const after = at((e) => e.type === "assistant.text" && e.delta.includes("AFTER-COMPACT"));
    expect(after).toBeGreaterThan(said);
    const last = at((e) => e.type === "assistant.text" && e.delta.includes("AND-THEN"));
    expect(last).toBeGreaterThan(after);
    expect(finishedFor(sessionId).every((e) => e.runState === "completed")).toBe(true);

    // Stop ends it like any other work, and the next request starts normally.
    // With nothing new to compact it would be over before Stop arrives.
    await run(sessionId, script({ text: `More: ${"a longer story. ".repeat(4_000)}` }, submit));
    await run(sessionId, script(submit));
    const count = notices(sessionId).length;
    const again = prompt(sessionId, "/compact");
    await h.manager.route(sessionId, "session.abort", { sessionId });
    await again;
    await Bun.sleep(1_000);
    expect(eventsOfType(sessionId, "session.state").at(-1)?.runState).toBe("interrupted");
    expect(notices(sessionId).slice(count)).toEqual([]);
    await run(sessionId, script(submit));
    expect(finishedFor(sessionId).at(-1)?.runState).toBe("completed");
  }, 150_000);
});

describe("while the agent works", () => {
  test("/compact waits its turn, the others do not", async () => {
    const sessionId = await create("busy");
    await prompt(
      sessionId,
      script({ calls: [{ name: "bash", args: { command: "sleep 4" } }] }, submit),
    );
    expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
    // OMP would abort the turn and resume it.
    await expect(prompt(sessionId, "/compact")).rejects.toThrow(
      "Wait for the current work to finish, then use /compact.",
    );
    expect(eventsOfType(sessionId, "user.message").map((e) => e.text)).not.toContain("/compact");
    await command(sessionId, "/context");
    expect(finishedFor(sessionId)).toHaveLength(0);
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 30_000)).toBe(true);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
  }, 90_000);

  test("the menu's Compact leaves the running command alone, and says why nothing happened", async () => {
    const project = makeProject("busy-menu");
    const sessionId = await create("busy-menu", project);
    const compact = () =>
      h.manager.route<{ ok: boolean }>(sessionId, "session.compact", { sessionId });
    await prompt(
      sessionId,
      script({ calls: [{ name: "bash", args: { command: "sleep 3; echo x > ran.txt" } }] }, submit),
    );
    expect(await waitFor(() => eventsOfType(sessionId, "tool.start").length > 0)).toBe(true);
    // OMP would end the command first, and only then find nothing to compact.
    expect(await compact()).toEqual({ ok: false });
    expect(notices(sessionId).at(-1)?.message).toStartWith("Wait for the current work");
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 30_000)).toBe(true);
    expect(existsSync(join(project, "ran.txt"))).toBe(true);

    await compact();
    expect(notices(sessionId).at(-1)?.message).toContain("Nothing to compact");
    expect(eventsOfType(sessionId, "session.state").at(-1)?.runState).toBe("completed");
  }, 90_000);
});

describe("/model", () => {
  test("says the model, switches it, and refuses an unknown one", async () => {
    const sessionId = await create("model");
    expect((await command(sessionId, "/model")).message).toContain("mockprov/mock-script");
    const count = eventsOfType(sessionId, "session.model").length;
    await prompt(sessionId, "/model mockprov/mock-bravo");
    expect(
      await waitFor(() => eventsOfType(sessionId, "session.model").length > count, 10_000),
    ).toBe(true);
    expect(eventsOfType(sessionId, "session.model").slice(count)).toMatchObject([
      { model: "mockprov/mock-bravo", automatic: false },
    ]);
    expect((await command(sessionId, "/model")).message).toContain("mockprov/mock-bravo");

    const refused = await command(sessionId, "/model mockprov/no-such-model-here");
    expect(refused.level).toBe("warning");
    expect((await command(sessionId, "/model")).message).toContain("mockprov/mock-bravo");
  }, 90_000);
});

describe("/fast and /slow", () => {
  test("say so when the model has no such mode", async () => {
    const sessionId = await create("modes");
    for (const [text, label] of [
      ["/fast", "Fast mode"],
      ["/slow on", "Slow mode"],
    ] as const) {
      expect(await command(sessionId, text)).toMatchObject({
        level: "warning",
        message: `${label} is not available for mockprov/mock-script.`,
      });
    }
    expect(eventsOfType(sessionId, "session.fastMode").at(-1)).toMatchObject({
      enabled: false,
      active: false,
      available: false,
      mayUseApiKey: false,
    });
  }, 60_000);
});
