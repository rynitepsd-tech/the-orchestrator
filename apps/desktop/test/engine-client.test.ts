/** The engine client against a stand-in for Tauri: what goes out, what comes in. */

import { afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { ProductEvent } from "@orchestrator/protocol";
import type * as ClientModule from "../src/engine-client";

const listeners = new Map<string, (event: { payload: unknown }) => void>();
let sent: Array<{ requestId: string; type: string; payload: any }> = [];
let engine: ClientModule.EngineClient;
let events: ProductEvent[] = [];
let Client: typeof ClientModule.EngineClient;

beforeAll(async () => {
  (globalThis as any).window ??= {};
  Object.assign(globalThis.window as any, {
    __TAURI_INTERNALS__: {
      transformCallback: (callback: unknown) => callback,
      invoke: async (command: string, args: any) => {
        if (command === "plugin:event|listen") listeners.set(args.event, args.handler);
        if (command === "engine_send") sent.push(JSON.parse(args.frame));
      },
    },
  });
  Client = (await import("../src/engine-client")).EngineClient;
});

let sequence = 0;
const frame = (value: Record<string, unknown>) =>
  listeners.get("engine://frame")!({ payload: JSON.stringify({ protocolVersion: 2, ...value }) });
const event = (sessionId: string, title: string) =>
  frame({ sequence: ++sequence, event: { type: "session.title", sessionId, title } });

beforeEach(async () => {
  sent = [];
  events = [];
  sequence = 0;
  engine = new Client();
  engine.onEvent = (e) => events.push(e);
  await engine.connect();
});

const supervisor = (kind: string) => listeners.get("engine://supervisor")!({ payload: { kind } });
/** Nobody answers here. What is still open when a test ends would time out in a later one. */
afterEach(() => supervisor("spawning"));
const stop = (sessionId: string) =>
  void engine.request("session.abort", { sessionId }).catch(() => {});

test("a session keeps its id in the app through every process it has", () => {
  stop("a");
  engine.adopt("a", "p2");
  stop("a");
  engine.adopt("a", "p3");
  stop("a");
  stop("b");
  expect(sent.map((r) => r.payload.sessionId)).toEqual(["a", "p2", "p3", "b"]);

  event("p3", "now");
  event("b", "other");
  // What a process that was replaced still has to say is about a session that has moved on.
  event("a", "first");
  event("p2", "second");
  expect(events.map((e) => [e.sessionId, (e as { title: string }).title])).toEqual([
    ["a", "now"],
    ["b", "other"],
  ]);
});

test("events of a process nobody has taken over come through as they are", () => {
  event("p9", "early");
  expect(events[0]?.sessionId).toBe("p9");
});

test("dropped events still count, so they do not look like lost ones", () => {
  let gaps = 0;
  engine.onSequenceGap = () => gaps++;
  engine.adopt("a", "p2");
  event("p2", "one");
  event("a", "old");
  event("p2", "two");
  expect(gaps).toBe(0);
});

test("a restart fails what was in flight at once", async () => {
  const pending = engine.request("session.abort", { sessionId: "a" });
  supervisor("spawning");
  expect(await pending.catch((e) => e.kind)).toBe("engine");
});
