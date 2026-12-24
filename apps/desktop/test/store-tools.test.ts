import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { ProductEvent } from "@orchestrator/protocol";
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

const SID = "tools";
beforeEach(() => {
  const st = store.useStore.getState();
  if (st.sessions[SID]) st.removeSession(SID);
  st.addSession(
    {
      sessionId: SID,
      projectId: "p",
      projectPath: "/tmp/p",
      title: "Tools",
      runState: "tool",
      advisorCount: 0,
      messageCount: 0,
      unread: false,
    },
    [],
  );
});
function emit(event: Record<string, unknown>) {
  store.useStore.getState().apply({ sessionId: SID, ...event } as ProductEvent);
}
const view = () => store.useStore.getState().sessions[SID]!;
const tool = (callId: string) => {
  const item = view().transcript.find((t) => t.kind === "tool" && t.callId === callId);
  if (item?.kind !== "tool") throw new Error(`no tool ${callId}`);
  return item;
};
const start = (callId = "c1") =>
  emit({ type: "tool.start", callId, toolName: "bash", args: { command: "bun test" } });

describe("tool output", () => {
  test("an update replaces the output, it does not append to it", () => {
    start();
    emit({ type: "tool.update", callId: "c1", output: "one" });
    emit({ type: "tool.update", callId: "c1", output: "one\ntwo" });
    expect(tool("c1").output).toBe("one\ntwo");
  });

  test("a backgrounded command stays marked until its real result arrives", () => {
    start();
    emit({ type: "tool.end", callId: "c1", ok: true, background: true, output: "started" });
    expect(tool("c1")).toMatchObject({ state: "ok", background: true });
    emit({ type: "tool.update", callId: "c1", output: "started\nhalfway" });
    expect(tool("c1")).toMatchObject({ background: true, output: "started\nhalfway" });
    emit({ type: "tool.end", callId: "c1", ok: false, output: "1 fail", error: "exit 1" });
    expect(tool("c1")).toMatchObject({ state: "error", output: "1 fail" });
    expect(tool("c1").background).toBeUndefined();
  });
});

describe("approvals", () => {
  const ask = (callId?: string) =>
    emit({
      type: "approval.request",
      approvalId: "a1",
      callId,
      toolName: "bash",
      summary: "Run a command",
      options: [{ id: "allow", label: "Allow once", kind: "allow" }],
    });

  test("mark the tool call they hold up, and clear it once answered", () => {
    start();
    ask("c1");
    expect(tool("c1").awaiting).toBe(true);
    expect(view().pendingInteractions).toBe(1);
    emit({ type: "approval.resolved", approvalId: "a1", optionId: "allow" });
    expect(tool("c1").awaiting).toBeUndefined();
    expect(view().pendingInteractions).toBe(0);
  });

  test("without a known call still ask, and mark nothing", () => {
    start();
    ask();
    ask("not-in-the-transcript");
    expect(tool("c1").awaiting).toBeUndefined();
    expect(view().transcript.filter((t) => t.kind === "approval")).toHaveLength(2);
  });
});

describe("background jobs", () => {
  const job = { id: "j1", kind: "command", label: "bun run dev", startedAt: "", holdsRun: false };

  test("each snapshot replaces the last", () => {
    emit({ type: "jobs.update", jobs: [job, { ...job, id: "j2" }] });
    expect(view().jobs).toHaveLength(2);
    emit({ type: "jobs.update", jobs: [] });
    expect(view().jobs).toEqual([]);
  });

  test("do not outlive the worker that ran them", () => {
    emit({ type: "jobs.update", jobs: [job] });
    emit({ type: "session.hibernated", ompSessionPath: "/tmp/s.jsonl" });
    expect(view().jobs).toBeUndefined();
    emit({ type: "jobs.update", jobs: [job] });
    emit({ type: "session.failed", error: { kind: "engine", message: "Worker exited" } });
    expect(view().jobs).toBeUndefined();
    // A failed model request leaves the worker, and so its dev server, running.
    emit({ type: "jobs.update", jobs: [job] });
    emit({ type: "session.failed", error: { kind: "auth", message: "Sign in again" } });
    expect(view().jobs).toHaveLength(1);
  });
});

test("fast mode carries whether the model has it and what it may bill", () => {
  emit({
    type: "session.fastMode",
    enabled: true,
    active: true,
    available: true,
    mayUseApiKey: true,
  });
  expect(view()).toMatchObject({ fastModeAvailable: true, fastMayUseApiKey: true });
  expect(view().summary.fastMode).toBe(true);
});

test("provider names come from OMP's catalogue once it has loaded", () => {
  const st = store.useStore.getState();
  st.setCatalogue([], []);
  expect(store.providerLabel("openai-codex")).toBe("OpenAI (ChatGPT)");
  st.setCatalogue(
    [],
    [
      {
        name: "google-ai-ultra",
        displayName: "Google AI Ultra",
        authenticated: false,
        modelCount: 0,
      },
    ],
  );
  expect(store.providerLabel("google-ai-ultra")).toBe("Google AI Ultra");
  st.setCatalogue([], []);
});
