import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ProductEvent, RunState } from "@orchestrator/protocol";
import type * as StoreModule from "../src/store";

if (!globalThis.localStorage)
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    configurable: true,
  });
if (!globalThis.window)
  Object.defineProperty(globalThis, "window", {
    value: { addEventListener: () => {} },
    configurable: true,
  });
if (!globalThis.document)
  Object.defineProperty(globalThis, "document", {
    value: { hasFocus: () => true, addEventListener: () => {} },
    configurable: true,
  });

let store: typeof StoreModule;
beforeAll(async () => {
  store = await import("../src/store");
});

const state = () => store.useStore.getState();
const view = (id = "a") => state().sessions[id]!;
const emit = (event: Record<string, unknown>, sessionId = "a") =>
  state().apply({ sessionId, ...event } as ProductEvent);
function add(sessionId: string, runState: RunState, ompSessionPath?: string) {
  if (state().sessions[sessionId]) state().removeSession(sessionId);
  state().addSession(
    {
      sessionId,
      projectId: "p",
      projectPath: "/tmp/p",
      title: sessionId,
      runState,
      ompSessionPath,
      advisorCount: 0,
      messageCount: 0,
      unread: false,
    },
    [],
  );
}
const card = () =>
  emit({
    type: "approval.request",
    approvalId: "ap1",
    toolName: "bash",
    summary: "Run a command",
    options: [{ id: "allow", label: "Allow", kind: "allow" }],
  });

describe("when the engine is gone", () => {
  beforeEach(() => {
    add("a", "completed", "/s/a.jsonl");
    add("b", "tool", "/s/b.jsonl");
    state().markAllInterrupted("The engine stopped.");
  });

  test("a finished session is asleep, not interrupted, so its next message wakes it", () => {
    expect(view("a").summary.runState).toBe("hibernated");
    expect(view("a").interrupted).toBeFalsy();
    expect(store.workerGone(view("a"))).toBe(true);
    expect(view("a").transcript).toHaveLength(0);
  });

  test("a working one is interrupted, and says so once", () => {
    state().markAllInterrupted("The engine stopped.");
    expect(view("b").interrupted).toBe(true);
    expect(view("b").transcript.filter((i) => i.kind === "system")).toHaveLength(1);
  });

  test("a frame the old worker left behind does not wake it", () => {
    emit({ type: "session.state", runState: "idle" });
    emit({ type: "session.finished", runState: "interrupted" });
    expect(view("a").summary.runState).toBe("hibernated");
  });
});

test("a session that was only stopped still has its worker", () => {
  add("a", "tool", "/s/a.jsonl");
  emit({ type: "session.finished", runState: "interrupted" });
  expect(store.workerGone(view())).toBe(false);
});

test("a worker that dies takes its open question and its jobs along", () => {
  add("a", "tool", "/s/a.jsonl");
  card();
  emit({
    type: "jobs.update",
    jobs: [{ id: "j", kind: "command", label: "vite", startedAt: "", holdsRun: false }],
  });
  expect(view().pendingInteractions).toBe(1);
  emit({ type: "session.failed", error: { kind: "engine", message: "It stopped." } });
  expect(view().pendingInteractions).toBe(0);
  expect(view().transcript.find((i) => i.kind === "approval")).toMatchObject({
    state: "cancelled",
  });
  expect(view().jobs).toBeUndefined();
  expect(store.workerGone(view())).toBe(true);
});

test("a provider's failure leaves the worker and its question alone", () => {
  add("a", "tool", "/s/a.jsonl");
  card();
  emit({ type: "session.failed", error: { kind: "provider", message: "Overloaded." } });
  expect(view().pendingInteractions).toBe(1);
  expect(store.workerGone(view())).toBe(false);
});

test("a step keeps the request that started it when a later one is running", () => {
  add("a", "tool");
  emit({
    type: "tool.start",
    callId: "c",
    toolName: "bash",
    args: {},
    turnId: "t1",
    userTurnId: "u1",
  });
  emit({ type: "tool.end", callId: "c", ok: true, output: "", turnId: "t2", userTurnId: "u2" });
  expect(view().transcript.find((i) => i.kind === "tool")).toMatchObject({
    turnId: "t1",
    userTurnId: "u1",
    state: "ok",
  });
});

test("a model change that names no effort keeps the one in use", () => {
  add("a", "idle");
  emit({ type: "session.thinkingLevel", level: "high" });
  emit({ type: "session.model", model: "p/m", automatic: false });
  expect(view().summary.thinkingLevel).toBe("high");
});

test("a command may print the same twice; a runtime notice is said once", () => {
  add("a", "idle");
  for (const source of ["command", "command", "runtime", "runtime"])
    emit({ type: "session.notice", level: "info", message: `from ${source}`, source });
  expect(view().transcript.map((i) => (i.kind === "system" ? i.text : ""))).toEqual([
    "from command",
    "from command",
    "from runtime",
  ]);
});

test("no draft is kept for a session that is gone", () => {
  add("a", "idle");
  state().removeSession("a");
  state().setDraft("a", { text: "half a thought", attachments: [] });
  expect(state().drafts.a).toBeUndefined();
});
