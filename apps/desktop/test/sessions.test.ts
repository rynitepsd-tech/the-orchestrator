/** Waking, sending and taking back, against an engine that only records what it is asked. */

import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ASLEEP, type ProductEvent, type RunState } from "@orchestrator/protocol";
import type * as ClientModule from "../src/engine-client";
import type * as RewindModule from "../src/lib/rewind";
import type * as OptionsModule from "../src/lib/run-options";
import type * as SessionsModule from "../src/lib/sessions";
import type * as StoreModule from "../src/store";

const define = (name: string, value: unknown) => {
  if (!(globalThis as any)[name])
    Object.defineProperty(globalThis, name, { value, configurable: true });
};
define("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
define("window", { addEventListener: () => {} });
define("document", { hasFocus: () => true, addEventListener: () => {} });

let store: typeof StoreModule;
let sessions: typeof SessionsModule;
let options: typeof OptionsModule;
let rewind: typeof RewindModule;
let engine: ClientModule.EngineClient;

/** Requests in order, and what to answer them with. A function may throw or wait. */
let asked: Array<[string, any]> = [];
let answers: Record<string, (payload: any) => unknown> = {};
let started = 0;
/** Which new process took over which session. */
let adopted: Array<[string, string]> = [];

beforeAll(async () => {
  (globalThis.window as any).dispatchEvent ??= () => true;
  store = await import("../src/store");
  sessions = await import("../src/lib/sessions");
  options = await import("../src/lib/run-options");
  rewind = await import("../src/lib/rewind");
  engine = (await import("../src/engine-client")).engine;
  engine.adopt = (id, engineId) => {
    adopted.push([id, engineId]);
  };
  engine.request = (async (type: string, payload: any) => {
    asked.push([type, payload]);
    return answers[type]?.(payload);
  }) as typeof engine.request;
});

const state = () => store.useStore.getState();
const requests = (type: string) => asked.filter(([t]) => t === type).map(([, p]) => p);
const summary = (sessionId: string, runState: RunState, ompSessionPath?: string) => ({
  sessionId,
  projectId: "p",
  projectPath: "/tmp/p",
  title: sessionId,
  model: "anthropic/opus",
  runState,
  ompSessionPath,
  advisorCount: 0,
  messageCount: 0,
  unread: false,
});
const history = (sessionId: string): ProductEvent[] => [
  { type: "user.message", sessionId, messageId: `${sessionId}:ru1`, text: "Before" },
  { type: "assistant.message.end", sessionId, messageId: `${sessionId}:ra1`, text: "Done." },
];
const texts = (id: string) =>
  state()
    .sessions[id]!.transcript.filter((i) => i.kind === "user")
    .map((i) => (i as { text: string }).text);

function add(id: string, runState: RunState, opts: { saved?: boolean } = {}) {
  state().addSession(summary(id, runState, `/s/${id}.jsonl`), []);
  if (opts.saved !== false) state().hydrateTranscript(id, history(id));
}
const sleep = (id: string) =>
  state().apply({ type: "session.hibernated", sessionId: id, ompSessionPath: `/s/${id}.jsonl` });

beforeEach(() => {
  for (const id of [...state().order]) state().removeSession(id);
  state().setEngineError(undefined);
  asked = [];
  adopted = [];
  answers = {
    "project.open": () => ({ project: { projectId: "p", path: "/tmp/p", name: "p" } }),
    "sessions.create": (p) => ({
      session: summary(`new${++started}`, "idle", p.resumeSessionPath ?? `/s/new${started}.jsonl`),
    }),
    "session.transcript": (p) => ({ events: history(p.sessionId) }),
    "sessions.discover": () => ({ sessions: [] }),
    "session.setModel": () => ({ ok: true }),
    "session.setFastMode": () => ({ ok: true }),
    "session.advisors.set": (p) => ({ advisors: p.advisors }),
  };
  add("a", "completed");
  add("b", "completed");
});

describe("a sleeping session", () => {
  test("starts once for two messages, in place, and gets both in order", async () => {
    sleep("a");
    const order = state().order;
    await Promise.all([
      sessions.sendPrompt("a", "one", "steer"),
      sessions.sendPrompt("a", "two", "steer"),
    ]);
    expect(requests("sessions.create")).toHaveLength(1);
    expect(adopted).toEqual([["a", `new${started}`]]);
    expect(requests("session.prompt").map((p) => [p.sessionId, p.text])).toEqual([
      ["a", "one"],
      ["a", "two"],
    ]);
    expect(texts("a")).toEqual(["Before", "one", "two"]);
    expect(state().sessions.a!.summary).toMatchObject({ sessionId: "a", runState: "idle" });
    expect(state().order).toEqual(order);
    // The user was looking at b all along.
    expect(state().visibleSessionId).toBe("b");
    expect(state().opening).toEqual([]);
  });

  test("closed while it wakes, it stays closed and nothing is sent", async () => {
    sleep("a");
    const create = answers["sessions.create"]!;
    answers["sessions.create"] = (p) => {
      state().removeSession("a");
      return create(p);
    };
    await sessions.sendPrompt("a", "one", "steer");
    expect(state().order).toEqual(["b"]);
    expect(requests("session.prompt")).toEqual([]);
    expect(requests("sessions.close").map((p) => p.sessionId)).toEqual(["a", `new${started}`]);
  });

  test("a wake that fails gives the message back and leaves the session as it was", async () => {
    sleep("a");
    answers["sessions.create"] = () => {
      throw { kind: "engine", message: "nope" };
    };
    await sessions.sendPrompt("a", "one", "steer", [{ kind: "file", name: "n", path: "/n" }]);
    expect(texts("a")).toEqual(["Before"]);
    expect(state().drafts.a).toEqual({
      text: "one",
      attachments: [{ kind: "file", name: "n", path: "/n" }],
    });
    expect(state().engineError?.message).toBe("nope");
  });

  test("can be opened from the list again when it was closed while it woke", async () => {
    sleep("a");
    const create = answers["sessions.create"]!;
    let again: Promise<string | undefined> | undefined;
    answers["sessions.create"] = (p) => {
      if (!again) {
        const row = sessions.asDiscovered(state().sessions.a!);
        state().removeSession("a");
        again = sessions.openSession(row, { show: true });
      }
      return create(p);
    };
    await sessions.sendPrompt("a", "one", "steer");
    const id = await again;
    expect(id).toBe(`new${started}`);
    expect(state().visibleSessionId).toBe(id);
    expect(requests("session.prompt")).toEqual([]);
  });

  test("stays asleep, and can be woken again, when the engine goes before it is up", async () => {
    sleep("a");
    const transcript = answers["session.transcript"]!;
    answers["session.transcript"] = () => {
      throw { kind: "engine", message: "The engine was restarted." };
    };
    await sessions.sendPrompt("a", "one", "steer");
    expect(texts("a")).toEqual(["Before"]);
    expect(state().drafts.a?.text).toBe("one");
    expect(state().sessions.a!.summary.runState).toBe("hibernated");
    answers["session.transcript"] = transcript;
    expect(await sessions.wake("a")).toBe(true);
    expect(state().sessions.a!.summary.runState).toBe("idle");
  });

  test("keeps its unread mark, its message box and its place", async () => {
    state().select("b");
    state().apply({ type: "session.finished", sessionId: "a", runState: "error" });
    sleep("a");
    state().setDraft("a", { text: "half a thought", attachments: [] });
    await sessions.wake("a");
    expect(state().sessions.a!.summary.unread).toBe(true);
    expect(state().drafts).toEqual({ a: { text: "half a thought", attachments: [] } });
  });

  test("what the new process says before the session has it is not lost", async () => {
    sleep("a");
    const create = answers["sessions.create"]!;
    answers["sessions.create"] = (p) => {
      const made = create(p) as { session: { sessionId: string } };
      const sessionId = made.session.sessionId;
      state().apply({ type: "session.title", sessionId, title: "Early" });
      return made;
    };
    await sessions.wake("a");
    expect(state().sessions.a!.summary.title).toBe("Early");
    expect(Object.keys(state().sessions).sort()).toEqual(["a", "b"]);
  });

  test("one that goes to sleep just as something is asked of it wakes for it", async () => {
    let refused = false;
    answers["session.prompt"] = () => {
      if (refused) return { accepted: true, mode: "started" };
      refused = true;
      sleep("a");
      throw { kind: "engine", message: ASLEEP };
    };
    await sessions.sendPrompt("a", "still there?", "steer");
    expect(requests("sessions.create")).toHaveLength(1);
    expect(requests("session.prompt")).toHaveLength(2);
    expect(texts("a")).toEqual(["Before", "still there?"]);
    expect(state().drafts.a).toBeUndefined();
    expect(state().engineError).toBeUndefined();
  });

  test("nothing is sent to one the user has closed", async () => {
    state().removeSession("a");
    let ran = false;
    await sessions.onLive("a", async () => {
      ran = true;
    });
    expect(ran).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("a process that died", () => {
  const die = (id: string) =>
    state().apply({
      type: "session.failed",
      sessionId: id,
      error: { kind: "engine", message: "The worker stopped." },
    });
  const say = (id: string, messageId: string, text: string) =>
    state().apply({ type: "user.message", sessionId: id, messageId, text });

  test("before anything was saved: the message comes back, with the same model", async () => {
    add("c", "thinking", { saved: false });
    say("c", "c:u1", "First");
    die("c");
    // A new process has something to say even without a file.
    answers["session.transcript"] = () => ({
      events: [{ type: "session.model", sessionId: "x", model: "anthropic/opus" }],
    });
    await sessions.wake("c");
    expect(requests("sessions.create")[0].model).toBe("anthropic/opus");
    expect(texts("c")).toEqual([]);
    expect(state().drafts.c?.text).toBe("First");
    expect(state().engineError?.message).toContain("the agent starts over");
  });

  test("before the last message was saved: that one comes back", async () => {
    add("c", "thinking");
    say("c", "u1", "And this");
    die("c");
    await sessions.wake("c");
    expect(texts("c")).toEqual(["Before"]);
    expect(state().drafts.c?.text).toBe("And this");
    expect(state().engineError?.message).toContain("your last message was saved");
  });

  test("after the message was saved: it is in the conversation and not in the box", async () => {
    add("c", "thinking");
    say("c", "c:u1", "And this");
    die("c");
    answers["session.transcript"] = (p) => ({
      events: [
        ...history(p.sessionId),
        { type: "user.message", sessionId: p.sessionId, messageId: "ru2", text: "And this" },
      ],
    });
    await sessions.wake("c");
    expect(texts("c")).toEqual(["Before", "And this"]);
    expect(state().drafts.c).toBeUndefined();
    expect(state().engineError).toBeUndefined();
  });
});

describe("opening saved sessions", () => {
  const row = (path: string) => ({
    ...sessions.asDiscovered(state().sessions.b!),
    path,
    title: path,
  });

  test("the one asked for last is the one on screen", async () => {
    const slow = Promise.withResolvers<void>();
    const create = answers["sessions.create"]!;
    answers["sessions.create"] = async (p) => {
      if (p.title === "/s/y.jsonl") await slow.promise;
      return create(p);
    };
    const x = sessions.openSession(row("/s/x.jsonl"), { show: true });
    const y = sessions.openSession(row("/s/y.jsonl"), { show: true });
    await x;
    expect(state().visibleSessionId).toBe("b");
    slow.resolve();
    const id = await y;
    expect(state().visibleSessionId).toBe(id);
  });

  test("a restore in the background leaves the page alone", async () => {
    const id = await sessions.openSession(row("/s/x.jsonl"), { show: false });
    expect(state().sessions[id!]).toBeDefined();
    expect(state().visibleSessionId).toBe("b");
  });
});

describe("messages the agent did not get", () => {
  test("Stop puts them back before what was typed since", () => {
    add("c", "thinking");
    const say = (messageId: string, text: string) =>
      state().apply({ type: "user.message", sessionId: "c", messageId, text });
    say("u1", "seen");
    say("c:u1", "seen");
    say("u2", "waiting");
    say("u3", "waiting too");
    state().setDraft("c", { text: "typed since", attachments: [] });
    sessions.takeBackUnseen("c");
    expect(texts("c")).toEqual(["Before", "seen"]);
    expect(state().drafts.c?.text).toBe("waiting\n\nwaiting too\n\ntyped since");
  });

  test("Stop leaves one alone that the engine has not answered for", async () => {
    add("c", "thinking");
    answers["session.prompt"] = () => {
      sessions.takeBackUnseen("c");
      expect(state().drafts.c).toBeUndefined();
      throw { kind: "engine", message: "The stopped run is still settling." };
    };
    await sessions.sendPrompt("c", "too late", "steer");
    expect(state().drafts.c?.text).toBe("too late");
    expect(texts("c")).toEqual(["Before"]);
  });

  test("a waiting message survives reading the conversation again", async () => {
    add("c", "thinking");
    await sessions.sendPrompt("c", "then the docs", "queue");
    await sessions.refetchTranscript("c");
    expect(texts("c")).toEqual(["Before", "then the docs"]);
    sessions.takeBackUnseen("c");
    expect(state().drafts.c?.text).toBe("then the docs");
    // Once it is in there, it is one message.
    await sessions.sendPrompt("c", "then the docs", "queue");
    answers["session.transcript"] = (p) => ({
      events: [
        ...history(p.sessionId),
        { type: "user.message", sessionId: "c", messageId: "ru2", text: "then the docs" },
      ],
    });
    await sessions.refetchTranscript("c");
    expect(texts("c")).toEqual(["Before", "then the docs"]);
  });
});

describe("attached files", () => {
  const echo = (messageId: string, text: string) =>
    state().apply({ type: "user.message", sessionId: "a", messageId, text });
  const last = () => state().sessions.a!.transcript.at(-1) as any;

  test("the echo of a message with files is the same message", async () => {
    const attachments = [{ kind: "file" as const, name: "notes.txt", path: "/t/notes.txt" }];
    await sessions.sendPrompt("a", "Summarise this", "steer", attachments);
    echo("a:u1", "Summarise this\n\nAttached file: /t/notes.txt");
    expect(texts("a")).toEqual(["Before", "Summarise this"]);
    expect(last()).toMatchObject({ id: "a:u1", attachments });
  });

  test("a message waits for a file that is still being stored, and the next one for it", async () => {
    const stored = Promise.withResolvers<{ kind: "image"; name: string; path: string }>();
    const first = sessions.sendPrompt(
      "a",
      "What is wrong?",
      "steer",
      [],
      [{ kind: "image", name: "shot.png", stored: stored.promise }],
    );
    const second = sessions.sendPrompt("a", "Quickly please", "steer");
    await new Promise((r) => setTimeout(r, 5));
    expect(texts("a")).toEqual(["Before", "What is wrong?", "Quickly please"]);
    expect(requests("session.prompt")).toEqual([]);
    stored.resolve({ kind: "image", name: "shot.png", path: "/t/shot.png" });
    await Promise.all([first, second]);
    expect(requests("session.prompt").map((p) => [p.text, p.attachments])).toEqual([
      ["What is wrong?", [{ kind: "image", path: "/t/shot.png" }]],
      ["Quickly please", undefined],
    ]);
  });

  test("one that cannot be stored brings the message back with the others", async () => {
    const good = { kind: "file" as const, name: "a", path: "/t/a" };
    await sessions.sendPrompt(
      "a",
      "Look",
      "steer",
      [good],
      [
        {
          kind: "file",
          name: "b",
          stored: Promise.reject({ kind: "engine", message: "disk full" }),
        },
        { kind: "file", name: "c", stored: Promise.resolve({ ...good, name: "c", path: "/t/c" }) },
      ],
    );
    expect(requests("session.prompt")).toEqual([]);
    expect(state().drafts.a).toEqual({
      text: "Look",
      attachments: [good, { kind: "file", name: "c", path: "/t/c" }],
    });
    expect(state().engineError?.message).toBe("disk full");
  });

  test("files alone make a message too", async () => {
    await sessions.sendPrompt("a", "", "steer", [{ kind: "file", name: "x", path: "/t/x" }]);
    echo("a:u1", "Attached file: /t/x");
    expect(texts("a")).toEqual(["Before", ""]);
  });

  test("history shows files as files, and says which picture was not loaded", () => {
    echo(
      "a:ru9",
      "Look\n\nAttached file: /t/a b.pdf\n\n[Attached image could not be loaded: /t/i.png]",
    );
    expect(last().text).toBe("Look\n\n[Attached image could not be loaded: /t/i.png]");
    expect(last().attachments).toEqual([{ kind: "file", name: "a b.pdf", path: "/t/a b.pdf" }]);
  });

  test("a message that only mentions a file is left alone", () => {
    echo("a:ru9", "Attached file: /t/x is wrong\n\nPlease fix");
    expect(last().text).toBe("Attached file: /t/x is wrong\n\nPlease fix");
  });
});

describe("a preset", () => {
  const quick = { name: "Quick", model: "anthropic/haiku", fastMode: true, advisors: [] };
  const deep = { name: "Deep", model: "anthropic/opus", advisors: [] };

  test("changes nothing when its model is refused", async () => {
    answers["session.setModel"] = () => ({ ok: false });
    await options.applyPreset("a", quick);
    expect(asked.map(([t]) => t)).toEqual(["session.setModel"]);
    expect(state().sessions.a!.presetName).toBeUndefined();
    expect(state().engineError?.message).toContain("not available");
  });

  test("the last of quick picks is the one that holds, and one skipped is never begun", async () => {
    await Promise.all([
      options.applyPreset("a", quick),
      options.applyPreset("a", quick),
      options.applyPreset("a", deep),
    ]);
    expect(state().sessions.a!.presetName).toBe("Deep");
    expect(requests("session.setModel").map((p) => p.model)).toEqual(["anthropic/opus"]);
    expect(requests("session.setFastMode")).toEqual([]);
  });

  test("one under way is finished when the next is refused", async () => {
    let next: Promise<void> | undefined;
    answers["session.setModel"] = (p) => {
      next ??= options.applyPreset("a", { ...deep, model: "gone/model" });
      return { ok: p.model !== "gone/model" };
    };
    await options.applyPreset("a", quick);
    await next;
    expect(state().sessions.a!.presetName).toBe("Quick");
    expect(requests("session.setFastMode")).toHaveLength(1);
  });

  const careful = { ...deep, name: "Careful", advisors: [{ id: "r", name: "Reviewer" }] } as never;

  test("changes nothing when its reviewers are refused, as they are during a run", async () => {
    answers["session.advisors.set"] = () => {
      throw { kind: "engine", message: "Wait for the task to settle" };
    };
    await options.applyPreset("a", careful);
    expect(requests("session.setModel")).toEqual([]);
    expect(state().sessions.a!.presetName).not.toBe("Careful");
    expect(state().engineError?.message).toContain("Wait for the task");
  });

  test("puts the reviewers back when its model is refused", async () => {
    answers["session.setModel"] = () => ({ ok: false });
    await options.applyPreset("a", careful);
    expect(requests("session.advisors.set").map((p) => p.advisors.length)).toEqual([1, 0]);
    expect(state().sessions.a!.advisors).toEqual([]);
  });
});

describe("messages of the same text", () => {
  const work = () =>
    state().apply({ type: "session.state", sessionId: "a", runState: "streaming" });
  const picture = (name: string) => ({ kind: "image" as const, name, path: `/t/${name}` });
  const bubbles = () =>
    state()
      .sessions.a!.transcript.filter((i) => i.kind === "user")
      .slice(1)
      .map((i) => [i.text, i.pickup, i.attachments?.map((a) => a.name)]);
  const idOf = (at: number) => requests("session.prompt")[at].messageId as string;
  const report = (seq: number, sentId?: string, text = "") =>
    state().apply({ type: "user.message", sessionId: "a", messageId: `a:u${seq}`, text, sentId });

  test("are each on screen, and each comes back on Stop", async () => {
    work();
    await sessions.sendPrompt("a", "", "steer", [picture("red.png")]);
    await sessions.sendPrompt("a", "", "steer", [picture("blue.png")]);
    expect(bubbles()).toEqual([
      ["", "unread", ["red.png"]],
      ["", "unread", ["blue.png"]],
    ]);
    report(1, idOf(0));
    expect(bubbles().map(([, pickup]) => pickup)).toEqual(["read", "unread"]);
    sessions.takeBackUnseen("a");
    expect(bubbles()).toEqual([["", "read", ["red.png"]]]);
    expect(state().drafts.a!.attachments.map((f) => f.name)).toEqual(["blue.png"]);
  });

  test("a reported message keeps its files when the history is read again", async () => {
    await sessions.sendPrompt("a", "", "steer", [picture("red.png")]);
    const told = {
      type: "user.message" as const,
      sessionId: "a",
      messageId: "a:u1",
      text: "",
      sentId: idOf(0),
      attachments: [{ kind: "image" as const, name: "Image" }],
    };
    state().apply(told);
    state().hydrateTranscript("a", [...history("a"), told]);
    expect(bubbles()).toEqual([["", undefined, ["red.png"]]]);
  });

  test("what looks like a credential is hidden by the engine, and is still the same message", async () => {
    const text = "Add a field password: string to the User type";
    const hidden = "Add a field password: [redacted] to the User type";
    await sessions.sendPrompt("a", text, "steer");
    report(1, idOf(0), hidden);
    expect(texts("a")).toEqual(["Before", text]);
    // Read back from the file, there is only the text to go by.
    await sessions.sendPrompt("a", text, "steer");
    state().hydrateTranscript("a", [
      ...history("a"),
      { type: "user.message", sessionId: "a", messageId: "e1", text: hidden },
      { type: "user.message", sessionId: "a", messageId: "e2", text: hidden },
    ]);
    expect(texts("a")).toEqual(["Before", hidden, hidden]);
  });

  test("two that cannot be sent come back in the order they were written", async () => {
    sleep("a");
    answers["sessions.create"] = () => {
      throw { kind: "engine", message: "no such folder" };
    };
    await Promise.all([
      sessions.sendPrompt("a", "one", "steer", [picture("1.png")]),
      sessions.sendPrompt("a", "two", "steer", [picture("2.png")]),
    ]);
    expect(state().drafts.a).toEqual({
      text: "one\n\ntwo",
      attachments: [picture("1.png"), picture("2.png")],
    });
  });

  test("the rewind goes to the right one, or nowhere", () => {
    const user = (id: string, text: string) => ({ kind: "user" as const, id, text });
    const items = [
      user("a:u1", "hello"),
      user("a:typed1", "/context"),
      user("a:u2", "continue"),
      user("e4", "continue"),
    ];
    const points = [
      { entryId: "e1", text: "hello" },
      { entryId: "e2", text: "continue" },
      { entryId: "e4", text: "continue" },
    ];
    const to = (at: number, offered = points) =>
      rewind.rewindPoint(offered, items, items[at]!)?.entryId;
    expect([to(0), to(1), to(2), to(3)]).toEqual(["e1", undefined, "e2", "e4"]);
    expect(to(2, points.slice(0, 2))).toBeUndefined();
  });

  test("one that comes back late does not split what is being written", async () => {
    let refuse = (_: unknown) => {};
    let at = 0;
    answers["session.prompt"] = () => {
      if (++at === 1) throw { kind: "engine", message: "no" };
      return new Promise((_, reject) => {
        refuse = reject;
      });
    };
    const first = sessions.sendPrompt("a", "Fix the page", "steer");
    const second = sessions.sendPrompt("a", "Then the docs", "steer");
    await first;
    while (at < 2) await Bun.sleep(1);
    state().setDraft("a", { text: "Fix the page and its tests", attachments: [] });
    refuse({ kind: "engine", message: "no" });
    await second;
    expect(state().drafts.a!.text).toBe("Then the docs\n\nFix the page and its tests");
  });
});

describe("going elsewhere and back", () => {
  test("a look at Settings is not going elsewhere", async () => {
    state().goHome();
    const create = answers["sessions.create"]!;
    answers["sessions.create"] = (p) => {
      state().openSettings();
      state().setMainView("sessions");
      return create(p);
    };
    const id = await sessions.startSession({ projectPath: "/tmp/p" } as never);
    expect(state().visibleSessionId).toBe(id);
  });

  test("a task that is up by then does not take over the page", async () => {
    state().goHome();
    const create = answers["sessions.create"]!;
    answers["sessions.create"] = (p) => {
      state().select("b");
      state().goHome();
      return create(p);
    };
    const id = await sessions.startSession({ projectPath: "/tmp/p" } as never);
    expect(state().sessions[id]).toBeDefined();
    expect(state().visibleSessionId).toBeUndefined();
  });

  test("a task written for one folder is still for that folder", () => {
    state().setHomeDraft({
      text: "Drop the schema",
      attachments: [],
      approvalMode: "yolo",
      projectPath: "/code/atlas",
    });
    state().select("a");
    state().goHome();
    expect(state().homeDraft?.projectPath).toBe("/code/atlas");
    expect(state().lastProjectPath).toBe("/code/atlas");
    // "New session in …" says otherwise.
    state().setLastProjectPath("/code/other");
    expect(state().homeDraft?.projectPath).toBe("/code/other");
    state().setHomeDraft(undefined);
  });
});

test("a closed session is asked for again, and one without a file yet stays remembered", async () => {
  state().updatePrefs({ openSessionPaths: ["/s/a.jsonl", "/s/b.jsonl", "/s/gone.jsonl"] });
  await sessions.closeSession("a", true);
  expect(asked.map(([type]) => type)).toEqual(["sessions.close", "sessions.discover"]);
  expect(state().prefs.archivedSessions).toContain("/s/a.jsonl");
  expect(state().prefs.openSessionPaths).toEqual(["/s/b.jsonl"]);
});
