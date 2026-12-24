/**
 * EventMapper unit tests.
 *
 * The mapper is the single most upstream-fragile file in the adapter. The
 * fixtures were captured from live sessions of the pinned OMP version. The
 * ones checked with `satisfies` against OMP's own types also fail typecheck
 * when a field is renamed upstream, instead of leaving a blank UI.
 *
 * What a tool card shows is covered in tool-detail.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { AssistantMessageEvent, ThinkingContent } from "@oh-my-pi/pi-ai/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
  type BashToolDetails,
  formatBackgroundNotice,
} from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type { ProductEvent } from "@orchestrator/protocol";
import { EventMapper } from "../src/event-mapper";

function mapAll(events: any[]): ProductEvent[] {
  const mapper = new EventMapper({ sessionId: "S1" });
  return events.flatMap((e) => mapper.map(e));
}

/** Only the events of one type, typed. */
function only<T extends ProductEvent["type"]>(
  events: ProductEvent[],
  type: T,
): Extract<ProductEvent, { type: T }>[] {
  return events.filter((e): e is Extract<ProductEvent, { type: T }> => e.type === type);
}

describe("assistant turn mapping", () => {
  test("full turn produces user message, deltas, completion, and tool events", () => {
    const out = mapAll([
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_start", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Hello" },
      },
      {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: " world" },
      },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello world" }],
          model: "m1",
        },
      },
      { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } },
      {
        type: "tool_execution_end",
        toolCallId: "c1",
        toolName: "bash",
        isError: false,
        result: { content: [{ type: "text", text: "file.txt" }], details: { exitCode: 0 } },
      },
      { type: "turn_end", message: {} },
      { type: "agent_end", isTerminal: true },
    ]);

    const types = out.map((e) => e.type);
    expect(types).toContain("user.message");
    expect(types).toContain("assistant.text");
    expect(types).toContain("assistant.message.end");
    expect(types).toContain("tool.start");
    expect(types).toContain("tool.end");

    const end = out.find((e) => e.type === "assistant.message.end") as any;
    expect(end.text).toBe("Hello world");
    expect(end.model).toBe("m1");

    const toolEnd = out.find((e) => e.type === "tool.end") as any;
    expect(toolEnd.ok).toBe(true);
    expect(toolEnd.output).toContain("file.txt");
    expect(toolEnd.detail).toEqual({ kind: "bash", command: "ls", exitCode: 0 });

    // Deltas share the message id with the completion event.
    const deltas = out.filter((e) => e.type === "assistant.text") as any[];
    expect(new Set(deltas.map((d) => d.messageId)).size).toBe(1);
    expect(deltas[0].messageId).toBe(end.messageId);
  });

  test("thinking deltas map to assistant.thinking", () => {
    // Upstream normalizes every provider's reasoning to thinking_delta; a
    // "reasoning_delta" alias never existed and is deliberately not handled.
    const out = mapAll([
      { type: "message_start", message: { role: "assistant" } },
      { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } },
      {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: " more" },
      },
    ]);
    const thinks = out.filter((e) => e.type === "assistant.thinking") as any[];
    expect(thinks.map((t) => t.delta).join("")).toBe("hmm more");
  });

  test("mid-stream provider error surfaces as a session notice", () => {
    const out = mapAll([
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_update",
        // `error` is the failed assistant message (pi-ai types.ts:2446-2451).
        assistantMessageEvent: {
          type: "error",
          reason: "error",
          error: { role: "assistant", stopReason: "error", errorMessage: "stream died" },
        },
      },
    ]);
    const notices = out.filter((e) => e.type === "session.notice") as any[];
    expect(notices).toHaveLength(1);
    expect(notices[0].level).toBe("error");
    expect(notices[0].message).toBe("stream died");
  });

  test("stopping a reply is not reported as an error", () => {
    const out = mapAll([
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_update",
        assistantMessageEvent: {
          type: "error",
          reason: "aborted",
          error: { role: "assistant", stopReason: "aborted", errorMessage: "Request was aborted" },
        },
      },
    ]);
    expect(out).toEqual([]);
  });

  test("a model fallback says what switched, and an advisor's is not the session's", () => {
    // `role` names a fallback chain, which advisors share with the main agent,
    // so the reason is the only thing that tells the two apart
    // (turn-recovery.ts:2868-2874, session-advisors.ts:2513-2519). Neither is
    // reported as the session's model here: the worker reads the real one.
    const applied = (reason: string) =>
      mapAll([
        {
          type: "retry_fallback_applied",
          from: "a/big",
          to: "a/small:high",
          role: "default",
          reason,
        } satisfies AgentSessionEvent,
      ]);
    expect(applied("Request failed: 529 overloaded")).toMatchObject([
      {
        type: "session.notice",
        level: "warning",
        message:
          "Provider failure — OMP switched the model from a/big to a/small:high for this turn.",
      },
    ]);
    expect(applied("Advisor request failed: 529 overloaded")).toMatchObject([
      {
        type: "session.notice",
        message:
          "An advisor's provider failed. OMP switched that advisor from a/big to a/small:high. Your own model is unchanged.",
      },
    ]);
    // The wording is not a type, so check the installed source still says it.
    const source = Bun.resolveSync(
      "@oh-my-pi/pi-coding-agent/session/session-advisors",
      import.meta.dir,
    );
    expect(readFileSync(source, "utf8")).toContain("reason: `Advisor request failed: ");
  });

  test("unknown upstream events degrade to nothing, never throw", () => {
    expect(mapAll([{ type: "totally_new_event", data: 1 }, { type: "message_update" }])).toEqual(
      [],
    );
  });
});

describe("advisor note mapping", () => {
  test("batched advisor custom message yields one advisor.message per note", () => {
    const out = mapAll([
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "advisor",
          content: [{ type: "text", text: "<advisory>…</advisory>" }],
          details: {
            notes: [
              { note: "Consider a lock here.", severity: "concern", advisor: "Architecture" },
              { note: "Rename this.", severity: "nit", advisor: "Reviewer" },
            ],
          },
          timestamp: 1786650000000,
        },
      },
    ]);
    expect(out.length).toBe(2);
    const [a, b] = out as any[];
    expect(a.type).toBe("advisor.message");
    expect(a.advisorName).toBe("Architecture");
    expect(a.severity).toBe("concern");
    expect(a.text).toBe("Consider a lock here.");
    expect(b.advisorName).toBe("Reviewer");
    expect(b.severity).toBe("nit");
  });

  test("mapAdvisorCard surfaces a steered card that never arrived as an event", () => {
    // Real shape from a live session: OMP steers blocker advisories straight
    // into agent state with no message_start/message_end, so the worker
    // sweeps state and feeds the raw card through mapAdvisorCard.
    const mapper = new EventMapper({ sessionId: "S1" });
    const out = mapper.mapAdvisorCard({
      role: "custom",
      customType: "advisor",
      content:
        '<advisory advisor="Reviewer" severity="blocker" guidance="weigh, don\'t blindly obey">\nStop tracing the retired walkthrough handoff.\n</advisory>',
      details: {
        notes: [
          {
            note: "Stop tracing the retired walkthrough handoff.",
            severity: "blocker",
            advisor: "Reviewer",
          },
        ],
      },
      timestamp: Date.now(),
    } as never);
    expect(out.length).toBe(1);
    const [n] = out as any[];
    expect(n.type).toBe("advisor.message");
    expect(n.advisorName).toBe("Reviewer");
    expect(n.severity).toBe("blocker");
    expect(n.text).toBe("Stop tracing the retired walkthrough handoff.");
  });

  test("unknown severity degrades to 'unknown', not dropped", () => {
    const out = mapAll([
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "advisor",
          details: { notes: [{ note: "Something.", severity: "catastrophic", advisor: "A" }] },
        },
      },
    ]) as any[];
    expect(out.length).toBe(1);
    expect(out[0].severity).toBe("unknown");
  });

  test("noteless advisor message falls back to raw text", () => {
    const out = mapAll([
      {
        type: "message_end",
        message: {
          role: "custom",
          customType: "advisor",
          content: [{ type: "text", text: "raw advisory body" }],
        },
      },
    ]) as any[];
    expect(out.length).toBe(1);
    expect(out[0].text).toBe("raw advisory body");
  });

  test("non-advisor custom messages are ignored", () => {
    expect(
      mapAll([
        { type: "message_end", message: { role: "custom", customType: "other", content: [] } },
      ]),
    ).toEqual([]);
  });
});

describe("tool cards", () => {
  test("a call's arguments and result meet in one card", () => {
    // The result of an edit does not repeat the arguments, and the arguments
    // of an edit hold its path only inside `input`.
    const args = { input: "@@:open src/x.ts\n@@:find\noriginal\n@@:rep\nupdated\n" };
    const out = mapAll([
      { type: "tool_execution_start", toolCallId: "patch", toolName: "edit", args },
      {
        type: "tool_execution_end",
        toolCallId: "patch",
        toolName: "edit",
        isError: false,
        result: {
          content: [{ type: "text", text: "[src/x.ts]\n1:updated" }],
          details: { path: "/p/src/x.ts", op: "update", diff: "-1|original\n+1|updated" },
        },
      },
    ]);
    expect(only(out, "tool.start")[0]?.args).toEqual({ ...args, path: "src/x.ts" });
    expect(only(out, "tool.end")[0]?.detail).toEqual({
      kind: "edit",
      path: "/p/src/x.ts",
      additions: 1,
      deletions: 1,
      diff: "-1|original\n+1|updated",
    });
  });

  test("secrets in tool args are redacted before leaving the adapter", () => {
    const out = mapAll([
      {
        type: "tool_execution_start",
        toolCallId: "c2",
        toolName: "bash",
        args: { command: "curl", apiKey: "sk-super-secret-value" },
      },
    ]) as any[];
    const start = out.find((e) => e.type === "tool.start");
    expect(JSON.stringify(start.args)).not.toContain("sk-super-secret-value");
  });
});

describe("model features from OMP 18.x", () => {
  test("thinking_level_changed reports the configured selector and what auto resolved", () => {
    const out = mapAll([
      {
        type: "thinking_level_changed",
        thinkingLevel: "high",
        configured: "auto",
        resolved: "high",
      },
    ]);
    expect(out).toEqual([
      { type: "session.thinkingLevel", sessionId: "S1", level: "auto", resolved: "high" },
    ]);
  });

  test("a plain effort change carries the level itself and no resolution", () => {
    const out = mapAll([{ type: "thinking_level_changed", thinkingLevel: "xhigh" }]);
    expect(out).toEqual([
      { type: "session.thinkingLevel", sessionId: "S1", level: "xhigh", resolved: undefined },
    ]);
  });

  test("an upstream model different from the requested one is reported as served", () => {
    const out = mapAll([
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          model: "anthropic/claude-opus-5-5",
          upstreamModel: "claude-sonnet-5",
        },
      },
    ]);
    const end = out.find((e) => e.type === "assistant.message.end") as any;
    expect(end.servedModel).toBe("claude-sonnet-5");
  });

  test("the same model behind a router prefix is not reported as a substitution", () => {
    const out = mapAll([
      { type: "message_start", message: { role: "assistant" } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          model: "anthropic/claude-opus-5-5",
          upstreamModel: "claude-opus-5-5",
        },
      },
    ]);
    const end = out.find((e) => e.type === "assistant.message.end") as any;
    expect(end.servedModel).toBeUndefined();
  });
});

describe("commands that run longer than their call waits (OMP 19.4+)", () => {
  // Captured from the installed 19.8.14: `echo go; sleep 61; echo bad; exit 4`.
  const command = "echo go; sleep 61; echo bad; exit 4";
  const call = { toolCallId: "c1", toolName: "bash", args: { command } };
  const start = { type: "tool_execution_start", ...call } satisfies AgentSessionEvent;
  const frame = (text: string, details: BashToolDetails) =>
    ({
      type: "tool_execution_update",
      ...call,
      partialResult: { content: [{ type: "text", text }], details },
    }) satisfies AgentSessionEvent;
  const job = (state: "running" | "completed" | "failed" | "cancelled") =>
    ({ async: { state, jobId: "echo-go", type: "bash" } }) satisfies BashToolDetails;
  const handedOff = {
    type: "tool_execution_end",
    toolCallId: "c1",
    toolName: "bash",
    isError: false,
    result: {
      content: [{ type: "text", text: `go\n\n${formatBackgroundNotice("echo-go", 300)}` }],
      details: { ...job("running"), timeoutSeconds: 300 } satisfies BashToolDetails,
    },
  } satisfies AgentSessionEvent;

  test("each update carries everything printed so far, and repeats send nothing", () => {
    const out = mapAll([
      start,
      frame("", { job: "echo-go" }),
      frame("go\n", { job: "echo-go" }),
      frame("go\n", { job: "echo-go" }),
      frame("go\nmore\n", { job: "echo-go" }),
    ]);
    expect(only(out, "tool.update")).toEqual([
      { type: "tool.update", sessionId: "S1", callId: "c1", output: "go\n" },
      { type: "tool.update", sessionId: "S1", callId: "c1", output: "go\nmore\n" },
    ]);
  });

  test("a long-running command keeps the newest output, from a whole line", () => {
    const line = `${"x".repeat(99)}\n`;
    const [update] = only(mapAll([start, frame(`${line.repeat(1000)}last\n`, {})]), "tool.update");
    expect(update?.output).toStartWith("… earlier output hidden …\nxxx");
    expect(update?.output).toEndWith("xxx\nlast\n");
    expect(update?.output?.length).toBeLessThan(33 * 1024);
  });

  test("a private key never shows in part, whichever end of it is missing", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n";
    const open = `-----BEGIN PRIVATE KEY-----\n${body.repeat(20)}`;
    const key = `${open}-----END PRIVATE KEY-----\n`;
    const shown = (text: string) =>
      only(mapAll([start, frame(text, {})]), "tool.update")[0]?.output;
    // The limit falls inside the key, so its first line is no longer there.
    const cut = shown(`${key}${"x".repeat(99)}\n`.padEnd(32 * 1024 + 300, "y"));
    expect(cut).toContain("yyy");
    expect(cut).not.toContain(body.trim());
    // Its last line has not been printed yet.
    expect(shown(`before\n${open}`)).toBe("before\n[redacted]");
    expect(shown(`before\n${key}after\n`)).toBe("before\n[redacted]\nafter\n");
  });

  test("the call ends in the background, then ends again with the real result", () => {
    const mapper = new EventMapper({ sessionId: "S1" });
    mapper.map(start);
    const [first, ...none] = mapper.map(handedOff);
    expect(none).toEqual([]);
    expect(first).toMatchObject({
      type: "tool.end",
      callId: "c1",
      ok: true,
      background: true,
      // Without the line OMP adds for the model.
      output: "go",
      detail: { kind: "bash", command },
    });
    expect(first).toHaveProperty("durationMs", undefined);

    expect(mapper.map(frame("go\nbad\n", job("running")))).toEqual([
      {
        type: "tool.update",
        sessionId: "S1",
        callId: "c1",
        output: "go\nbad\n",
        background: true,
      },
    ]);

    const text = "go\nbad\n\n\n[took 71.13s]\n[ended by exit/errexit]\n\n[exit code 4]";
    const last = frame(text, { ...job("failed"), wallTimeMs: 71127.6, exitCode: 4 });
    expect(mapper.map(last)).toMatchObject([
      {
        type: "tool.end",
        callId: "c1",
        ok: false,
        background: undefined,
        output: text,
        error: text,
        durationMs: 71127.6,
        detail: { kind: "bash", command, exitCode: 4 },
        ompResult: { isError: true },
      },
    ]);
    // Nothing after it can bring the card back to life.
    expect(mapper.map(last)).toEqual([]);
    expect(mapper.map(frame("go\n", job("running")))).toEqual([]);
  });

  test("a job that settles before its call returns ends once, with its result", () => {
    const mapper = new EventMapper({ sessionId: "S1" });
    mapper.map(start);
    expect(mapper.map(frame("go\ndone\n", { ...job("completed"), wallTimeMs: 5 }))).toEqual([]);
    const ends = mapper.map(handedOff);
    expect(ends).toMatchObject([
      { type: "tool.end", ok: true, output: "go\ndone\n", durationMs: 5 },
    ]);
    expect(ends[0]).toHaveProperty("background", undefined);
    expect(mapper.map(frame("go\n", job("running")))).toEqual([]);
  });

  test("a stopped command is not a success", () => {
    const mapper = new EventMapper({ sessionId: "S1" });
    mapper.map(start);
    mapper.map(handedOff);
    expect(mapper.map(frame("", job("cancelled")))).toMatchObject([
      { type: "tool.end", ok: false, error: "Stopped before it finished." },
    ]);
  });

  test("output that only looks like OMP's notice is kept", () => {
    const text =
      "see [backgrounded as x, deadline 300s total; result arrives as follow-up; never poll]";
    const [end] = only(
      mapAll([
        start,
        { ...handedOff, result: { ...handedOff.result, content: [{ type: "text", text }] } },
      ]),
      "tool.end",
    );
    expect(end?.output).toBe(text);
  });
});

describe("the checklist", () => {
  const phases = [
    {
      name: "Build",
      tasks: [
        { content: "Read the code", status: "completed" as const },
        { content: "Write the fix", status: "in_progress" as const },
      ],
    },
  ];

  test("a change made outside the todo tool is shown", () => {
    const event = { type: "todo_updated", phases } satisfies AgentSessionEvent;
    expect(mapAll([event])).toEqual([{ type: "todo.update", sessionId: "S1", phases }]);
  });

  test("viewing the list does not change it", () => {
    const end = (op: string) => ({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "todo",
      isError: false,
      result: { content: [], details: { op, phases, storage: "session" } },
    });
    expect(only(mapAll([end("done")]), "todo.update")).toHaveLength(1);
    expect(only(mapAll([end("view")]), "todo.update")).toEqual([]);
  });
});

describe("reasoning and narration", () => {
  const start = { type: "message_start", message: { role: "assistant" } };
  const thought = (thinking: string, duration?: number): ThinkingContent => ({
    type: "thinking",
    thinking,
    duration,
  });
  const narration = (thinking: string): ThinkingContent => ({
    type: "thinking",
    thinking,
    narration: true,
    duration: 9000,
  });
  const update = (assistantMessageEvent: AssistantMessageEvent) => ({
    type: "message_update",
    assistantMessageEvent,
  });
  const partial = (...content: ThinkingContent[]) => ({ role: "assistant", content }) as never;
  const end = (content: unknown[]) =>
    only(
      mapAll([start, { type: "message_end", message: { role: "assistant", content } }]),
      "assistant.message.end",
    )[0];

  test("a finished message carries its reasoning and how long it took", () => {
    expect(
      end([
        thought("First.", 1200.4),
        thought("Second.", 300.2),
        { type: "text", text: "Answer." },
      ]),
    ).toMatchObject({ text: "Answer.", thinking: "First.\n\nSecond.", thinkingMs: 1501 });
  });

  test("reasoning that was never timed has no time, not zero", () => {
    expect(end([thought("Cut off")])).toMatchObject({ thinking: "Cut off", thinkingMs: undefined });
    const plain = end([{ type: "text", text: "Hi" }]);
    expect(plain?.thinking).toBeUndefined();
    expect(plain?.thinkingMs).toBeUndefined();
  });

  test("narration belongs to the answer and not to the reasoning", () => {
    expect(
      end([
        thought("Plan.", 100),
        narration("I will look at the tests first."),
        { type: "text", text: "Done." },
      ]),
    ).toMatchObject({
      text: "I will look at the tests first.\n\nDone.",
      thinking: "Plan.",
      thinkingMs: 100,
    });
    // It streamed as reasoning, so an empty string takes it back out.
    expect(end([narration("Looking.")])).toMatchObject({ text: "Looking.", thinking: "" });
  });

  test("narration joins the answer as soon as its block closes", () => {
    const block = narration("Checking the tests.");
    const out = mapAll([
      start,
      update({ type: "thinking_delta", contentIndex: 0, delta: "Plan.", partial: partial() }),
      update({
        type: "thinking_end",
        contentIndex: 0,
        content: "Plan.",
        partial: partial(thought("Plan.", 5)),
      }),
      update({
        type: "thinking_delta",
        contentIndex: 1,
        delta: "Checking the tests.",
        partial: partial(),
      }),
      update({
        type: "thinking_end",
        contentIndex: 1,
        content: "Checking the tests.",
        partial: partial(thought("Plan.", 5), block),
      }),
    ]);
    expect(only(out, "assistant.thinking").map((e) => e.delta)).toEqual([
      "Plan.",
      "\n\nChecking the tests.",
    ]);
    expect(only(out, "assistant.text").map((e) => e.delta)).toEqual(["Checking the tests.\n\n"]);
  });
});

describe("automatic compaction, in words", () => {
  type Start = Extract<AgentSessionEvent, { type: "auto_compaction_start" }>;
  type End = Extract<AgentSessionEvent, { type: "auto_compaction_end" }>;
  const result = {
    summary: "s",
    firstKeptEntryId: "e1",
    tokensBefore: 1000,
  } as unknown as End["result"];
  function notices(reason: Start["reason"], end: Partial<End>): string[] {
    return only(
      mapAll([
        { type: "auto_compaction_start", reason, action: "context-full" } satisfies Start,
        {
          type: "auto_compaction_end",
          action: "context-full",
          result: undefined,
          aborted: false,
          willRetry: false,
          ...end,
        } satisfies End,
      ]),
      "session.notice",
    ).map((e) => `${e.level}: ${e.message}`);
  }

  test("says why it started", () => {
    expect(notices("idle", { result })).toEqual([
      "info: Tidying the context while nothing is running.",
      "info: Tidied the context while idle.",
    ]);
    const done = "info: Condensed earlier messages to make room in the context.";
    expect(notices("threshold", { result })).toEqual([
      "info: The context is nearly full. Condensing earlier messages.",
      done,
    ]);
    expect(notices("overflow", { result })[0]).toBe(
      "info: The context is full. Condensing earlier messages.",
    );
    expect(notices("incomplete", { result })[0]).toBe(
      "info: The reply ran out of room. Condensing earlier messages.",
    );
    // Dropping old tool output in place returns no summary, and still worked.
    expect(notices("threshold", { action: "shake" })[1]).toBe(done);
  });

  test("only a real failure is a warning", () => {
    expect(notices("threshold", { aborted: true })[1]).toBe(
      "info: Stopped making room in the context.",
    );
    expect(notices("threshold", { skipped: true })[1]).toBe("info: The context was left as it is.");
    expect(notices("threshold", { errorMessage: "No API key" })[1]).toBe(
      "warning: Could not make room in the context: No API key",
    );
    expect(notices("threshold", {})[1]).toBe(
      "warning: Could not make room in the context. Carrying on.",
    );
  });

  test("one method giving way to the next is not worth a line", () => {
    // session-maintenance.ts:1962; the next method sends its own start event.
    const errorMessage = "remote compaction is unavailable for m; trying the next preferred method";
    expect(notices("threshold", { errorMessage })).toHaveLength(1);
    // OMP sends the same text as a notice of its own, also for a compaction
    // the user asked for (session-maintenance.ts:1960, 2267, 7756).
    const notice = (message: string) =>
      mapAll([
        {
          type: "notice",
          level: "warning",
          message,
          source: "compaction",
        } satisfies AgentSessionEvent,
      ]);
    expect(notice(errorMessage)).toEqual([]);
    expect(notice("This provider needs a shorter history.")).toHaveLength(1);
  });

  test("a skip whose reason OMP already gave is not reported a second time", () => {
    // session-maintenance.ts:8074-8092: the notice, then an end event with both
    // `skipped` and the notice's own text.
    const errorMessage = "context-full compaction would not reduce context.";
    expect(notices("threshold", { skipped: true, errorMessage })).toHaveLength(1);
  });
});

describe("events OMP 19.x added or reshaped", () => {
  test("a run waiting for its advisors says so", () => {
    const wait = (advisors: string[]) =>
      mapAll([{ type: "advisor_catchup_start", advisors } satisfies AgentSessionEvent]);
    expect(wait([])).toEqual([
      {
        type: "session.state",
        sessionId: "S1",
        runState: "thinking",
        activity: "Waiting for the advisor",
      },
    ]);
    expect(wait(["orch_a1", "orch_b2"])).toMatchObject([{ activity: "Waiting for the advisors" }]);
  });

  test("a bare model_changed reports nothing, since it names no model", () => {
    // agent-session-events.ts:96. The worker reads the session's model instead.
    expect(mapAll([{ type: "model_changed" } satisfies AgentSessionEvent])).toEqual([]);
  });

  test("kinds with nothing to show are known, not unmapped", () => {
    const logged: unknown[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      const quiet = [
        { type: "model_changed" },
        { type: "advisor_catchup_end" },
        { type: "tool_stream_update", toolCallId: "c1", toolName: "write", update: {} },
        { type: "advisor_yielded" },
        { type: "advisor_cost_changed" },
        { type: "config_warnings_changed" },
        { type: "manual_compaction_start" },
        { type: "manual_compaction_end", aborted: false },
        { type: "retry_fallback_succeeded", model: "a/b", role: "primary" },
      ] satisfies AgentSessionEvent[];
      expect(mapAll(quiet)).toEqual([]);
    } finally {
      console.error = error;
    }
    expect(logged).toEqual([]);
  });
});
