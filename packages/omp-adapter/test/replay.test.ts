/**
 * Transcript replay: a resumed session must read the way it did live.
 *
 * Entries mirror what the installed OMP (19.8.14) wrote to disk in a real run,
 * with ids shortened. Tool details are checked against OMP's own types with
 * `satisfies`, so a renamed field fails typecheck.
 */
import { describe, expect, test } from "bun:test";
import type { ThinkingContent } from "@oh-my-pi/pi-ai/types";
import {
  JOB_RESULT_CUSTOM_TYPE,
  type JobResultData,
} from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import type { SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import type { GrepToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/grep";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import type { ProductEvent } from "@orchestrator/protocol";
import { EventMapper } from "../src/event-mapper";
import { replayEventsFromEntries } from "../src/replay";

let id = 0;
const message = (body: Record<string, unknown>) => ({
  type: "message",
  id: `e${++id}`,
  message: { timestamp: 1798139947781, ...body },
});
const custom = (customType: string, data: unknown) => ({
  type: "custom",
  id: `e${++id}`,
  customType,
  data,
});
const calls = (...items: Array<[id: string, name: string, args: object]>) =>
  message({
    role: "assistant",
    content: items.map(([callId, name, args]) => ({
      type: "toolCall",
      id: callId,
      name,
      arguments: args,
    })),
  });
const result = (callId: string, toolName: string, text: string, details?: object) =>
  message({
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    details,
    isError: false,
  });
const jobResult = (data: JobResultData) => custom(JOB_RESULT_CUSTOM_TYPE, data);

function replay<T extends ProductEvent["type"]>(
  type: T,
  entries: object[],
): Extract<ProductEvent, { type: T }>[] {
  return replayEventsFromEntries("S1", entries).filter(
    (e): e is Extract<ProductEvent, { type: T }> => e.type === type,
  );
}

describe("commands that moved to the background", () => {
  const command = "echo go; sleep 61; echo bad; exit 4";
  const running = {
    async: { state: "running", jobId: "echo-go", type: "bash" },
    timeoutSeconds: 300,
  } satisfies BashToolDetails;
  const notice =
    "go\n\n[backgrounded as echo-go, deadline 300s total; result arrives as follow-up; never poll]";
  const outcome = {
    toolCallId: "c1",
    toolName: "bash",
    result: {
      content: [{ type: "text", text: "go\nbad\n\n\n[exit code 4]" }],
      details: {
        wallTimeMs: 71127.6,
        exitCode: 4,
        async: { state: "failed", jobId: "echo-go", type: "bash" },
      } satisfies BashToolDetails,
    },
  } satisfies JobResultData;
  const expected = {
    callId: "c1",
    ok: false,
    output: "go\nbad\n\n\n[exit code 4]",
    durationMs: 71127.6,
    detail: { kind: "bash", command, exitCode: 4 },
  };

  test("replay with the result they ended with", () => {
    const ends = replay("tool.end", [
      calls(["c1", "bash", { command }]),
      result("c1", "bash", notice, running),
      jobResult(outcome),
    ]);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject(expected);
    expect(ends[0]?.background).toBeUndefined();
  });

  test("even when that was written before the call's own entry", () => {
    const ends = replay("tool.end", [
      calls(["c1", "bash", { command }]),
      jobResult(outcome),
      result("c1", "bash", notice, running),
    ]);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject(expected);
  });

  test("without one, are not shown as still running", () => {
    // Written by OMP 19.0, or the app closed before the command finished.
    const [end] = replay("tool.end", [
      calls(["c1", "bash", { command }]),
      result("c1", "bash", notice, running),
    ]);
    expect(end).toMatchObject({
      ok: true,
      output: "go\n\nMoved to the background. No result was recorded.",
    });
    expect(end?.background).toBeUndefined();
    expect(end?.durationMs).toBeUndefined();
  });
});

describe("the checklist", () => {
  const phases = (status: string) => [{ name: "Build", tasks: [{ content: "Fix it", status }] }];

  test("changes made outside the todo tool are restored in order", () => {
    const updates = replay("todo.update", [
      calls(["t1", "todo", { op: "init" }]),
      result("t1", "todo", "ok", { op: "init", phases: phases("pending"), storage: "session" }),
      custom(USER_TODO_EDIT_CUSTOM_TYPE, { phases: phases("completed") }),
      custom(USER_TODO_EDIT_CUSTOM_TYPE, {}),
    ]);
    expect(updates.map((u) => u.phases)).toEqual([phases("pending"), phases("completed")] as never);
  });
});

describe("assistant messages", () => {
  test("reasoning, its time, narration and the serving model survive a resume", () => {
    const content = [
      { type: "thinking", thinking: "Plan.", duration: 28.4 } satisfies ThinkingContent,
      {
        type: "thinking",
        thinking: "I will check the tests.",
        narration: true,
        duration: 900,
      } satisfies ThinkingContent,
      { type: "text", text: "Done." },
    ];
    const model = "anthropic/claude-opus-5-5";
    const row = message({ role: "assistant", content, model, upstreamModel: "claude-sonnet-5" });
    const [end] = replay("assistant.message.end", [row]);
    expect(end).toMatchObject({
      text: "I will check the tests.\n\nDone.",
      thinking: "Plan.",
      thinkingMs: 28,
      model,
      servedModel: "claude-sonnet-5",
    });
    // The live mapper reads the same message the same way.
    const [live] = new EventMapper({ sessionId: "S1" }).map({
      type: "message_end",
      message: row.message,
    });
    const { messageId: _live, sourceEntryId: _none, ...liveBody } = live as typeof end & object;
    const { messageId: _id, sourceEntryId: _source, ...replayBody } = end!;
    expect(replayBody).toEqual(liveBody);
  });

  test("a message with only tool calls adds no empty bubble", () => {
    expect(replay("assistant.message.end", [calls(["c1", "bash", { command: "ls" }])])).toEqual([]);
  });
});

test("a message that is only a picture is there, live and after a resume", () => {
  const row = message({
    role: "user",
    content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
  });
  const picture = { text: "", attachments: [{ kind: "image", name: "Image" }] };
  expect(replay("user.message", [row])).toMatchObject([picture]);
  const live = new EventMapper({ sessionId: "S1" }).map({
    type: "message_start",
    message: row.message,
  });
  expect(live).toMatchObject([picture]);
});

test("a tool card is the same live and after a resume", () => {
  const rows: Array<[name: string, args: Record<string, unknown>, details: object]> = [
    [
      "bash",
      { command: "echo hi > a.txt; mcp__github_list_issues" },
      {
        exitCode: 0,
        toolCommands: [
          { tool: "mcp__github_list_issues", mode: "help", exitCode: 0 },
          { tool: "mcp__github_list_issues", mode: "execute", exitCode: 0 },
        ],
        changes: [
          {
            tool: "write",
            mode: "execute",
            exitCode: 0,
            args: { path: "/p/a.txt", content: "hi\n" },
            inner: { resolvedPath: "/p/a.txt" },
          },
        ],
        changesOmitted: 2,
      } satisfies BashToolDetails,
    ],
    [
      "edit",
      { input: "@@:open a.ts\n@@:find\na\n@@:rep\nb\n" },
      { path: "/p/a.ts", op: "update", diff: "-1|a\n+1|b" } satisfies EditToolDetails,
    ],
    ["grep", { pattern: "a" }, { matchCount: 3, fileCount: 1 } satisfies GrepToolDetails],
    ["write", { path: "xd://resolve", content: "apply" }, { xdev: { name: "resolve" } }],
  ];
  for (const [name, args, details] of rows) {
    const mapper = new EventMapper({ sessionId: "S1" });
    const start = mapper.map({
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: name,
      args,
    });
    const [liveEnd] = mapper.map({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: name,
      isError: false,
      result: { content: [{ type: "text", text: "out" }], details },
    });
    const entries = [calls(["c1", name, args]), result("c1", name, "out", details)];
    expect(replay("tool.start", entries)[0]).toEqual(
      start.find((e) => e.type === "tool.start") as never,
    );
    const [end] = replay("tool.end", entries);
    const { durationMs: _took, ompResult: _raw, ...live } = liveEnd as typeof end & object;
    const { durationMs: _none, ompResult: _absent, ...replayed } = end!;
    expect(replayed).toEqual(live);
    expect(end?.detail).toBeDefined();
  }
});

test("a call cut off with its process is interrupted, not running forever", () => {
  // OMP keeps the unanswered call on disk and only drops it from what the
  // model sees (session/session-context.ts:1008).
  const entries = [
    calls(["c1", "bash", { command: "sleep 99" }], ["c2", "task", { name: "Scout", task: "x" }]),
    message({ role: "user", content: "again" }),
  ];
  expect(replay("tool.end", entries)).toMatchObject([
    {
      callId: "c1",
      ok: false,
      error: "Interrupted.",
      detail: { kind: "bash", command: "sleep 99" },
    },
    { callId: "c2", ok: false, error: "Interrupted." },
  ]);
  expect(replay("subagent.end", entries)).toMatchObject([
    { subagentId: "replay:c2", ok: false, error: "Interrupted." },
  ]);
});

describe("subagents", () => {
  const settled = (index: number, over: Partial<SingleResult> = {}): SingleResult => ({
    index,
    id: `Agent${index}`,
    agent: "task",
    agentSource: "bundled",
    task: "t",
    exitCode: 0,
    output: "",
    stderr: "",
    truncated: false,
    durationMs: 1000 + index,
    tokens: 15,
    requests: 1,
    ...over,
  });

  test("one agent is named by its call, and by its work when it has no name", () => {
    const starts = replay("subagent.start", [
      calls(
        ["c1", "task", { name: "Scout", task: "Look around\nmore" }],
        ["c2", "task", { agent: "explore", task: "Find the parser\nand read it" }],
        // `description` is what sessions from before the bump called it.
        ["c3", "task", { description: "Old label", agent: "task" }],
      ),
    ]);
    expect(starts.map((s) => [s.subagentId, s.label, s.agent])).toEqual([
      ["replay:c1", "Scout", undefined],
      ["replay:c2", "Find the parser", "explore"],
      ["replay:c3", "Old label", "task"],
    ]);
  });

  test("a batch is as many agents as it started, each with its own ending", () => {
    const details = {
      projectAgentsDir: null,
      results: [
        settled(0),
        settled(1, { exitCode: 1, error: "It broke" }),
        settled(2, { aborted: true, abortReason: "Stopped by the user" }),
      ],
      totalDurationMs: 9000,
    } satisfies TaskToolDetails;
    const entries = [
      calls([
        "c1",
        "task",
        {
          agent: "task",
          tasks: [{ name: "A", task: "a" }, { name: "B", task: "b" }, { task: "c" }],
        },
      ]),
      result("c1", "task", "done", details),
    ];
    expect(replay("subagent.start", entries).map((s) => [s.subagentId, s.label])).toEqual([
      ["replay:c1:0", "A"],
      ["replay:c1:1", "B"],
      ["replay:c1:2", "c"],
    ]);
    expect(replay("subagent.end", entries)).toMatchObject([
      { subagentId: "replay:c1:0", ok: true, durationMs: 1000 },
      { subagentId: "replay:c1:1", ok: false, durationMs: 1001, error: "It broke" },
      { subagentId: "replay:c1:2", ok: false, durationMs: 1002, error: "Stopped by the user" },
    ]);
  });

  test("an agent left in the background ends with what it later reported", () => {
    // Captured from the installed 19.8.14: `results` stays empty for these.
    const details = (state: "running" | "completed", toolCount: number, durationMs: number) =>
      ({
        projectAgentsDir: null,
        results: [],
        totalDurationMs: 32,
        progress: [
          {
            index: 0,
            id: "Scout",
            agent: "task",
            agentSource: "bundled",
            status: state === "running" ? "pending" : state,
            task: "look",
            recentTools: [],
            recentOutput: [],
            toolCount,
            requests: 1,
            tokens: 15,
            cost: 0,
            durationMs,
          },
        ],
        async: { state, jobId: "Scout", type: "task" },
      }) satisfies TaskToolDetails;
    const ends = replay("subagent.end", [
      calls(["c1", "task", { name: "Scout", task: "look" }]),
      result("c1", "task", "Spawned agent `Scout` (job `Scout`).", details("running", 0, 0)),
      jobResult({
        toolCallId: "c1",
        toolName: "task",
        result: {
          content: [{ type: "text", text: "Background task Scout complete." }],
          details: details("completed", 4, 6572),
        },
      }),
    ]);
    expect(ends).toMatchObject([
      { subagentId: "replay:c1", ok: true, durationMs: 6572, toolCalls: 4 },
    ]);
    // Still working when the session closed: it never finished.
    expect(
      replay("subagent.end", [
        calls(["c1", "task", { name: "Scout", task: "look" }]),
        result("c1", "task", "Spawned agent `Scout` (job `Scout`).", details("running", 0, 0)),
      ]),
    ).toMatchObject([{ subagentId: "replay:c1", ok: false, error: "No result was recorded." }]);
  });
});
