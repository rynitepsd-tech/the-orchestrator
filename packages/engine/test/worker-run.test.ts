/**
 * HOW A REQUEST RUNS AND ENDS: through a real worker and the installed OMP.
 *
 * Each of these broke without an error on an OMP bump, or never worked and
 * looked as if it did: the worker handed OMP something it no longer reads, or
 * did not read what OMP now says.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ProductEvent,
  ResponsePayloads,
  SessionLaunchConfig,
  TaskSnapshot,
} from "@orchestrator/protocol";
import { useHarness, waitFor, writeProjectConfig } from "./harness";
import { type ScriptStep, script } from "./mock-provider";

const h = useHarness({ prefix: "orch-run", modelIds: ["mock-script", "mock-bravo", "mock-error"] });
const { eventsFor, eventsOfType, finishedFor, makeProject } = h;

async function create(project: string, extra: Partial<SessionLaunchConfig> = {}): Promise<string> {
  const { sessionId } = await h.manager.create({
    projectPath: project,
    title: "Run",
    model: "mockprov/mock-script",
    advisors: [],
    approvalMode: "yolo",
    ...extra,
  });
  return sessionId;
}

/** Send a prompt and wait until its request has ended. */
async function run(sessionId: string, text: string): Promise<void> {
  const before = finishedFor(sessionId).length;
  await h.manager.route(sessionId, "session.prompt", { sessionId, text });
  expect(await waitFor(() => finishedFor(sessionId).length > before, 45_000)).toBe(true);
}

const lastTask = (sessionId: string): TaskSnapshot | undefined =>
  eventsOfType(sessionId, "task.updated").at(-1)?.task;

const submit: ScriptStep = {
  calls: [
    {
      name: "submit_answer",
      args: { requestId: "$requestId", text: "The final answer.", dispositions: [] },
    },
  ],
};

describe("provider failures", () => {
  test("a refused request ends as an error that says why", async () => {
    const sessionId = await create(makeProject("fail"));
    await run(sessionId, script({ status: 400, message: "the mock refuses this request" }));

    expect(finishedFor(sessionId)).toHaveLength(1);
    expect(finishedFor(sessionId)[0]?.runState).toBe("error");
    const failed = eventsOfType(sessionId, "session.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error.message).toContain("the mock refuses this request");
    expect(lastTask(sessionId)?.phase).toBe("error");
    // Nothing afterwards may claim it completed.
    expect(eventsOfType(sessionId, "session.state").at(-1)?.runState).toBe("error");

    // The session itself is fine: the next request works, and the old failure
    // is not reported a second time.
    await run(sessionId, script(submit));
    expect(finishedFor(sessionId)[1]?.runState).toBe("completed");
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(1);
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
  }, 120_000);

  test("an account without credit reads as a quota problem", async () => {
    const sessionId = await create(makeProject("fail-402"));
    await run(sessionId, script({ status: 402, message: "This request requires more credits" }));
    expect(finishedFor(sessionId)[0]?.runState).toBe("error");
    expect(eventsOfType(sessionId, "session.failed")[0]?.error.kind).toBe("provider-quota");
  }, 90_000);

  test("a failure after the answer was submitted does not take the answer back", async () => {
    const sessionId = await create(makeProject("fail-late"));
    await run(sessionId, script(submit, { status: 400, message: "too late to matter" }));
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(0);
  }, 90_000);

  test("where OMP saved the refused request stays out of the sentence", async () => {
    const sessionId = await create(makeProject("fail-dump"));
    await run(sessionId, script({ status: 400, message: "the mock refuses this request" }));
    const [failed] = eventsOfType(sessionId, "session.failed");
    expect(failed?.error.message).not.toContain("raw-http-request");
    expect(failed?.error.detail).toContain("raw-http-request");
    expect(lastTask(sessionId)?.reviewDetail).not.toContain("raw-http-request");
  }, 60_000);

  test("another model takes over when the user set one, and the chip follows", async () => {
    const project = makeProject("fallback");
    writeProjectConfig(
      project,
      "retry:\n  maxRetries: 1\n  baseDelayMs: 200\n  fallbackChains:\n    mockprov/mock-error:\n      - mockprov/mock-script\n",
    );
    const sessionId = await create(project, { model: "mockprov/mock-error" });
    await run(sessionId, script(submit));
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["completed"]);
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(0);
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
    expect(eventsOfType(sessionId, "session.model").at(-1)).toMatchObject({
      model: "mockprov/mock-script",
      automatic: true,
    });
  }, 60_000);

  test("Stop between two attempts ends the request once, as stopped", async () => {
    const project = makeProject("stop-retry");
    writeProjectConfig(project, "retry:\n  maxRetries: 5\n  baseDelayMs: 1500\n");
    const sessionId = await create(project, { model: "mockprov/mock-error" });
    await h.manager.route(sessionId, "session.prompt", { sessionId, text: "hello" });
    const retrying = () =>
      eventsOfType(sessionId, "session.notice").some((e) => e.source === "retry");
    expect(await waitFor(retrying, 30_000)).toBe(true);
    await h.manager.route(sessionId, "session.abort", { sessionId });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 10_000)).toBe(true);
    // Long enough for the attempt that was due.
    await Bun.sleep(3_000);
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["interrupted"]);
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(0);
    expect(lastTask(sessionId)?.phase).toBe("interrupted");
  }, 60_000);

  test("a request queued behind one that fails runs all the same", async () => {
    const sessionId = await create(makeProject("fail-queue"));
    const slow: ScriptStep = { calls: [{ name: "bash", args: { command: "sleep 1" } }] };
    await h.manager.route(sessionId, "session.prompt", {
      sessionId,
      text: script(slow, { status: 400, message: "the mock refuses this request" }),
    });
    const queued = await h.manager.route(sessionId, "session.prompt", {
      sessionId,
      text: script(submit),
      whenBusy: "queue",
    });
    expect(queued).toEqual({ accepted: true, mode: "queued" });
    expect(await waitFor(() => finishedFor(sessionId).length > 1, 45_000)).toBe(true);
    expect(finishedFor(sessionId).map((e) => e.runState)).toEqual(["error", "completed"]);
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(1);
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
  }, 90_000);
});

describe("submitting next to other calls", () => {
  test("the answer waits for a check made in the same message", async () => {
    const sessionId = await create(makeProject("together"));
    await run(
      sessionId,
      script({
        calls: [
          { name: "bash", args: { command: "sleep 1 && echo CHECKED" } },
          ...("calls" in submit ? submit.calls : []),
        ],
      }),
    );
    const ends = eventsOfType(sessionId, "tool.end");
    expect(ends.map((e) => [e.callId.slice(-1), e.ok])).toEqual([
      ["0", true],
      ["1", true],
    ]);
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
  }, 90_000);
});

/** Commands that need what OMP builds an extension's context from. */
const EXTENSION = `export default function (pi) {
  pi.registerCommand("count-skills", {
    description: "Say how many skills are loaded",
    handler: async (_args, ctx) => {
      ctx.ui.notify("skills: " + ctx.skills.length + ", breakdown: " + typeof (await ctx.getContextBreakdown()), "info");
    },
  });
  pi.registerCommand("ask-agent", {
    description: "Send the agent a message",
    handler: async (args) => {
      pi.sendUserMessage(args);
    },
  });
  pi.registerCommand("use-bravo", {
    description: "Switch models",
    handler: async (_args, ctx) => {
      await pi.setModel(ctx.modelRegistry.find("mockprov", "mock-bravo"));
    },
  });
}
`;

function projectWithExtension(tag: string): string {
  const project = makeProject(tag);
  mkdirSync(join(project, ".omp", "extensions"), { recursive: true });
  writeFileSync(join(project, ".omp", "extensions", "probe.ts"), EXTENSION);
  return project;
}

describe("extension commands", () => {
  test("one that needs no model ends its request without an answer or an error", async () => {
    const sessionId = await create(projectWithExtension("ext-local"));
    await run(sessionId, "/count-skills");
    const notices = eventsOfType(sessionId, "extension.ui.request").flatMap((e) =>
      e.ui.kind === "notification" ? [e.ui.message] : [],
    );
    expect(notices).toContainEqual(expect.stringMatching(/^skills: \d+, breakdown: object$/));
    expect(eventsOfType(sessionId, "session.failed")).toHaveLength(0);
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
    const task = lastTask(sessionId);
    expect(task?.phase).toBe("complete");
    expect(task?.answer).toBeUndefined();

    // A later Stop must not rewrite how that request ended.
    await h.manager.route(sessionId, "session.abort", { sessionId });
    expect(lastTask(sessionId)?.phase).toBe("complete");
  }, 90_000);

  test("one that messages the agent keeps its request open until the agent is done", async () => {
    const sessionId = await create(projectWithExtension("ext-send"));
    await run(sessionId, `/ask-agent ${script(submit)}`);
    expect(finishedFor(sessionId)).toHaveLength(1);
    expect(lastTask(sessionId)?.answer?.text).toBe("The final answer.");
  }, 90_000);

  test("a model the session changed to by itself reaches the model chip", async () => {
    const sessionId = await create(projectWithExtension("ext-model"));
    await run(sessionId, "/use-bravo");
    const models = eventsOfType(sessionId, "session.model");
    expect(models.at(-1)).toMatchObject({ model: "mockprov/mock-bravo", automatic: true });
    // Said once, and the user's own switch back is not called automatic.
    expect(models.filter((e) => e.model === "mockprov/mock-bravo")).toHaveLength(1);
    const count = models.length;
    await h.manager.route(sessionId, "session.setModel", {
      sessionId,
      model: "mockprov/mock-script",
    });
    expect(eventsOfType(sessionId, "session.model").slice(count)).toMatchObject([
      { model: "mockprov/mock-script", automatic: false },
    ]);
  }, 90_000);
});

describe("resuming without the session's model", () => {
  /** A session on disk whose provider has since dropped its model. */
  async function orphan(tag: string) {
    const project = makeProject(tag);
    const first = await create(project);
    await run(first, script(submit));
    const path = h.manager.list().find((item) => item.sessionId === first)!.ompSessionPath!;
    await h.manager.close(first);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll("mock-script", "mock-gone"));
    return { project, path };
  }

  async function reopen(project: string, path: string) {
    const { sessionId } = await h.manager.create({
      projectPath: project,
      resumeSessionPath: path,
      advisors: [],
    });
    const { events } = await h.manager.route<ResponsePayloads["session.transcript"]>(
      sessionId,
      "session.transcript",
      { sessionId },
    );
    const model = events.findLast((e) => e.type === "session.model");
    return {
      sessionId,
      events,
      model: model?.type === "session.model" ? model.model : undefined,
      notices: events.filter((e) => e.type === "session.notice" && e.source === "model"),
    };
  }

  test("starts on another one and names both", async () => {
    const { project, path } = await orphan("model-gone");
    const { model, notices } = await reopen(project, path);
    expect(model).toBeTruthy();
    expect(notices).toMatchObject([
      {
        level: "warning",
        message: `This session was on mockprov/mock-gone, which is not available now. It continues on ${model}.`,
      },
    ]);
  }, 90_000);

  // OMP refuses to create the session then, and the worker exited: the
  // conversation could not be opened at all.
  test("also when the user turned model fallback off", async () => {
    const { project, path } = await orphan("model-gone-strict");
    writeProjectConfig(project, "retry:\n  modelFallback: false\n");
    const { sessionId, events, notices } = await reopen(project, path);
    expect(notices).toHaveLength(1);
    expect(events.some((e) => e.type === "user.message")).toBe(true);
    // The choice was for this start only, and never written down.
    expect(readFileSync(join(project, ".omp", "config.yml"), "utf8")).toBe(
      "retry:\n  modelFallback: false\n",
    );
    await h.manager.route(sessionId, "session.setModel", {
      sessionId,
      model: "mockprov/mock-script",
    });
    await run(sessionId, script(submit));
    expect(finishedFor(sessionId)[0]?.runState).toBe("completed");
  }, 90_000);

  test("a session whose model is still there says nothing", async () => {
    const project = makeProject("model-there");
    const first = await create(project);
    await run(first, script(submit));
    const path = h.manager.list().find((item) => item.sessionId === first)!.ompSessionPath!;
    await h.manager.close(first);
    const { model, notices } = await reopen(project, path);
    expect(model).toBe("mockprov/mock-script");
    expect(notices).toHaveLength(0);
  }, 90_000);

  test("a model that was asked for and does not exist still fails", async () => {
    const { project, path } = await orphan("model-asked");
    for (const extra of [{}, { resumeSessionPath: path }]) {
      await expect(create(project, { model: "mockprov/mock-gone", ...extra })).rejects.toThrow(
        "mockprov/mock-gone",
      );
    }
  }, 90_000);
});

describe("slash commands", () => {
  test("the list has OMP's own commands, the project's prompts and its extensions", async () => {
    const project = projectWithExtension("slash");
    mkdirSync(join(project, ".omp", "commands"), { recursive: true });
    writeFileSync(
      join(project, ".omp", "commands", "ship.md"),
      "---\ndescription: Ship it\nargument-hint: <version>\n---\nShip $1.\n",
    );
    const sessionId = await create(project);
    const { commands } = await h.manager.route<ResponsePayloads["slash.list"]>(
      sessionId,
      "slash.list",
      { sessionId },
    );
    const named = (name: string) => commands.find((command) => command.name === name);
    expect(named("compact")).toMatchObject({ source: "builtin", group: "command" });
    expect(named("compact")?.description).toBeTruthy();
    expect(named("count-skills")).toMatchObject({
      group: "extension",
      description: "Say how many skills are loaded",
    });
    expect(named("ship")).toMatchObject({
      source: "file",
      group: "prompt",
      description: "Ship it",
      hint: "<version>",
    });
    expect(commands.every((command) => !command.name.startsWith("/"))).toBe(true);
  }, 60_000);
});

describe("rewinding", () => {
  test("a rewound message comes back with its images", async () => {
    const project = makeProject("rewind");
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const path = join(project, "shot.png");
    writeFileSync(path, Buffer.from(png, "base64"));
    const sessionId = await create(project);
    await h.manager.route(sessionId, "session.prompt", {
      sessionId,
      text: script(submit),
      attachments: [{ kind: "image", path }],
    });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 45_000)).toBe(true);
    const { points } = await h.manager.route<ResponsePayloads["session.rewindPoints"]>(
      sessionId,
      "session.rewindPoints",
      { sessionId },
    );
    const res = await h.manager.route<ResponsePayloads["session.rewind"]>(
      sessionId,
      "session.rewind",
      { sessionId, entryId: points[0]!.entryId },
    );
    expect(res.cancelled).toBe(false);
    expect(res.editorText).toContain("MOCK-SCRIPT");
    expect(res.attachments).toHaveLength(1);
    const image = res.attachments![0]!;
    h.roots.push(image.path);
    // OMP may store a re-encoded copy.
    expect(image.kind).toBe("image");
    expect(image.name).toMatch(/^image-1\.(png|webp)$/);
    expect(image.path).toEndWith(image.name);
    expect(readFileSync(image.path).length).toBeGreaterThan(0);
  }, 90_000);
});

describe("questions from the agent", () => {
  const form = (event: ProductEvent | undefined) =>
    event?.type === "extension.ui.request" && event.ui.kind === "select" ? event.ui : undefined;

  /** One question with "SQLite" preselected. */
  const question = script({
    calls: [
      {
        name: "ask",
        args: {
          html: '<form><p>Both databases fit the data.</p><fieldset><legend>Which one?</legend><label><input type="radio" name="db" value="sqlite" checked>SQLite</label><label><input type="radio" name="db" value="postgres">Postgres</label></fieldset></form>',
        },
      },
    ],
  });

  test("the card asks the question and keeps the form's text apart", async () => {
    const sessionId = await create(makeProject("ask"));
    await h.manager.route(sessionId, "session.prompt", { sessionId, text: question });
    const requests = () => eventsOfType(sessionId, "extension.ui.request");
    expect(await waitFor(() => requests().length > 0, 30_000)).toBe(true);
    const request = requests()[0]!;
    const ui = form(request);
    expect(ui?.title).toBe("Which one?");
    expect(ui?.message).toContain("Both databases fit the data.");
    expect(ui?.options.slice(0, 2).map((option) => option.label)).toEqual(["SQLite", "Postgres"]);
    await h.manager.route(sessionId, "extension.ui.respond", {
      sessionId,
      requestId: request.requestId,
      cancelled: false,
      value: ui!.options[1]!.id,
    });
    expect(await waitFor(() => finishedFor(sessionId).length > 0, 30_000)).toBe(true);
    const end = eventsFor(sessionId).find((e) => e.type === "tool.end");
    expect(end?.type === "tool.end" && end.output).toContain("postgres");
    // It is answered for whoever reads the history again, too.
    const { events } = await h.manager.route<ResponsePayloads["session.transcript"]>(
      sessionId,
      "session.transcript",
      { sessionId },
    );
    const settled = events.flatMap((e) => (e.type === "approval.resolved" ? [e.approvalId] : []));
    expect(settled).toEqual([request.requestId]);
  }, 90_000);

  test("a question that is open when the user presses Stop is settled", async () => {
    const sessionId = await create(makeProject("ask-stop"));
    await h.manager.route(sessionId, "session.prompt", { sessionId, text: question });
    const requests = () => eventsOfType(sessionId, "extension.ui.request");
    expect(await waitFor(() => requests().length > 0, 30_000)).toBe(true);
    await h.manager.route(sessionId, "session.abort", { sessionId });
    expect(
      eventsOfType(sessionId, "approval.resolved").map((e) => [e.approvalId, e.optionId]),
    ).toEqual([[requests()[0]!.requestId, "cancelled"]]);
  }, 60_000);

  test("a question the user set a time limit for closes and takes the recommendation", async () => {
    const project = makeProject("ask-timeout");
    writeProjectConfig(project, "ask:\n  timeout: 2\n");
    const sessionId = await create(project);
    await run(sessionId, question);
    const requests = eventsOfType(sessionId, "extension.ui.request");
    expect(requests).toHaveLength(1);
    // The host settles the card by the same event as an approval.
    expect(
      eventsOfType(sessionId, "approval.resolved").map((e) => [e.approvalId, e.optionId]),
    ).toEqual([[requests[0]!.requestId, "cancelled"]]);
    const end = eventsOfType(sessionId, "tool.end")[0];
    expect(end?.ok).toBe(true);
    expect(end?.output).toContain("sqlite");
  }, 90_000);
});
