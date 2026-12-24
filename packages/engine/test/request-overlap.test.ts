/**
 * What can overlap, because requests do not wait for each other: a push and a
 * message in the same folder, two looks at the model catalogue, and moving the
 * same session files twice.
 */
import { expect, spyOn, test } from "bun:test";
import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { RequestPayloads, RequestType } from "@orchestrator/protocol";
import { handleRequest } from "../src/handlers";
import { useHarness, waitFor } from "./harness";
import { script } from "./mock-provider";

const h = useHarness({ prefix: "orch-overlap", modelIds: ["mock-script", "mock-bravo"] });

const ask = <T extends RequestType>(type: T, payload: RequestPayloads[T]): Promise<any> =>
  handleRequest({ manager: h.manager } as never, { type, payload } as never);

const create = async (projectPath: string) =>
  (await h.manager.create({ projectPath, model: "mockprov/mock-script", advisors: [] })).sessionId;

test("a message waits for a push in its folder, settings and new sessions elsewhere do not", async () => {
  const folder = h.makeProject("push");
  const sessionId = await create(folder);
  const push = Promise.withResolvers<void>();
  const pushing = h.manager.withWorkspaceStopped([folder], () => push.promise);

  await ask("session.setTitle", { sessionId, title: "During the push" });
  await create(h.makeProject("elsewhere"));
  let answered = false;
  const sent = ask("session.prompt", { sessionId, text: script() }).then((r) => {
    answered = true;
    return r;
  });
  await Bun.sleep(300);
  expect(answered).toBe(false);
  push.resolve();
  await pushing;
  expect(await sent).toEqual({ accepted: true, mode: "started" });
  expect(await waitFor(() => h.finishedFor(sessionId).length > 0)).toBe(true);
}, 60_000);

test("Stop also stops a message whose image is still being read", async () => {
  const folder = h.makeProject("image");
  const sessionId = await create(folder);
  const path = join(folder, "a.png");
  const PIXEL =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  writeFileSync(path, Buffer.from(PIXEL, "base64"));
  const attachments = [{ kind: "image", path }];
  // Straight to the worker: in the engine Stop waits a moment for the message.
  const prompt = { sessionId, text: script(), attachments };
  const sent = h.manager.route(sessionId, "session.prompt", prompt);
  sent.catch(() => {});
  await h.manager.route(sessionId, "session.abort", { sessionId });
  await expect(sent).rejects.toThrow("Stopped before it was sent.");
  await Bun.sleep(1_000);
  expect(h.finishedFor(sessionId)).toEqual([]);
}, 60_000);

test("a push waits for a session that is being closed in its folder", async () => {
  const folder = h.makeProject("closing");
  const sessionId = await create(folder);
  const { pid } = (await h.manager.workerStats()).find((w) => w.sessionId === sessionId)!;
  const closed = ask("sessions.close", { sessionId });
  const gone = await h.manager.withWorkspaceStopped([folder], async () => {
    try {
      process.kill(pid!, 0);
      return false;
    } catch {
      return true;
    }
  });
  expect(gone).toBe(true);
  await closed;
}, 60_000);

test("the model catalogue is read again once at a time, and nobody gets the old list", async () => {
  await h.manager.models(true);
  let running = 0;
  let most = 0;
  let done = 0;
  const refresh = spyOn(ModelRegistry.prototype, "refresh").mockImplementation(async () => {
    most = Math.max(most, ++running);
    await Bun.sleep(100);
    running--;
    done++;
  });
  try {
    const both = [h.manager.models(true), h.manager.models(true)];
    await h.manager.models();
    expect(done).toBe(2);
    await Promise.all(both);
    expect(most).toBe(1);
  } finally {
    refresh.mockRestore();
  }
}, 60_000);

test("session files are moved once when it is asked for twice", async () => {
  // As sessions record it, and the app asks for it: with links resolved.
  const from = realpathSync(h.makeProject("moved"));
  const sessionId = await create(from);
  await ask("session.prompt", { sessionId, text: script() });
  expect(await waitFor(() => h.finishedFor(sessionId).length > 0)).toBe(true);
  const path = h.manager.summary(sessionId)!.ompSessionPath!;
  await h.manager.close(sessionId);
  const to = `${from}-there`;
  h.roots.push(to);
  renameSync(from, to);

  const move = () => ask("sessions.relocate", { fromCwd: from, toCwd: to });
  const [first, second] = await Promise.all([move(), move()]);
  expect(first).toMatchObject({ moved: [{ from: path }], skipped: [], errors: [] });
  expect(second).toEqual({ moved: [], skipped: [], errors: [] });
  const again = { projectPath: to, advisors: [], resumeSessionPath: first.moved[0].to };
  expect((await h.manager.create(again)).workspacePath).toBe(realpathSync(to));
}, 60_000);
