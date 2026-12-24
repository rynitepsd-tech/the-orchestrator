/**
 * REQUEST ORDER: the engine handles requests side by side.
 *
 * It used to finish one before it read the next. The answer to a sign-in
 * question then waited behind the sign-in that asked it, and Stop or an approval
 * waited for whatever session happened to be starting. What must keep its order
 * without that queue is written down here, and driven through the real process:
 * its read loop is half of the behaviour.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  EngineResponse,
  ProductEvent,
  RequestPayloads,
  RequestType,
  SessionLaunchConfig,
  SessionSummary,
} from "@orchestrator/protocol";
import { PROTOCOL_VERSION } from "@orchestrator/protocol";
import { RequestLanes } from "../src/request-lanes";
import { waitFor } from "./harness";
import { type ScriptStep, script, startMockProvider } from "./mock-provider";

const ENTRY = join(import.meta.dir, "../src/main.ts");
const MODELS = ["mock-script", "mock-slow", "mock-bravo"];

const mock = startMockProvider();
const home = realpathSync(mkdtempSync(join(tmpdir(), "orch-order-")));
const engines: Engine[] = [];
afterAll(async () => {
  for (const engine of engines) engine.proc.kill();
  await Promise.all(engines.map((engine) => engine.proc.exited));
  mock.stop();
  rmSync(home, { recursive: true, force: true });
});

class Engine {
  readonly proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  readonly events: any[] = [];
  /** Request types, in the order their answers came. */
  readonly answered: string[] = [];
  readonly #waiting = new Map<string, (r: EngineResponse) => void>();
  #sent = 0;

  constructor(env: Record<string, string> = {}) {
    this.proc = Bun.spawn([process.execPath, ENTRY], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: tmpdir(),
        // Nothing here has any business on the network.
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "127.0.0.1,localhost",
        ORCHESTRATOR_TEST_MODE: "1",
        ORCHESTRATOR_TEST_PROVIDERS: JSON.stringify([
          { name: "mockprov", baseUrl: mock.url, apiKey: "mock-key", modelIds: MODELS },
        ]),
        ...env,
      },
    });
    engines.push(this);
    void this.#read();
  }

  async #read(): Promise<void> {
    const decoder = new TextDecoder();
    const reader = this.proc.stdout.getReader();
    let rest = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (rest + decoder.decode(value, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        const frame = JSON.parse(line);
        if (frame.requestId) this.#waiting.get(frame.requestId)?.(frame);
        else this.events.push(frame.event);
      }
    }
  }

  /** The answer, or the message of the error in its place. */
  ask<T extends RequestType>(type: T, payload: RequestPayloads[T]): Promise<any> {
    const requestId = `r${++this.#sent}`;
    const answer = new Promise<any>((resolve) => {
      this.#waiting.set(requestId, (r) => {
        this.answered.push(type);
        resolve(r.ok ? r.result : { error: r.error.message });
      });
    });
    this.proc.stdin.write(
      `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, requestId, type, payload })}\n`,
    );
    this.proc.stdin.flush();
    return answer;
  }

  async create(config: Partial<SessionLaunchConfig> = {}): Promise<SessionSummary> {
    const { session, error } = await this.ask("sessions.create", launch(config));
    if (error) throw new Error(error);
    return session;
  }

  of<T extends ProductEvent["type"]>(
    sessionId: string,
    type: T,
  ): Array<Extract<ProductEvent, { type: T }>> {
    return this.events.filter((e) => e.sessionId === sessionId && e.type === type);
  }

  text = (sessionId: string) =>
    this.of(sessionId, "assistant.text")
      .map((e) => e.delta)
      .join("");
  finished = (sessionId: string) => this.of(sessionId, "session.finished");

  children(): number[] {
    const { stdout } = Bun.spawnSync(["pgrep", "-P", String(this.proc.pid)]);
    return stdout.toString().split("\n").filter(Boolean).map(Number);
  }
}

const project = join(home, "project");
mkdirSync(project);
const launch = (config: Partial<SessionLaunchConfig>): SessionLaunchConfig => ({
  projectPath: project,
  model: "mockprov/mock-script",
  advisors: [],
  ...config,
});

const submit = (text: string): ScriptStep => ({
  calls: [{ name: "submit_answer", args: { requestId: "$requestId", text, dispositions: [] } }],
});
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let shared: Engine | undefined;
/** For everything that does not need an engine of its own. */
const engine = () => {
  shared ??= new Engine();
  return shared;
};

describe("a sign-in that is open", () => {
  const prompts = (e: Engine) =>
    e.events.filter((ev) => ev.type === "engine.auth" && ev.status === "prompt");

  test("gets the answer to its question, and can be cancelled", async () => {
    const e = engine();
    const login = () => e.ask("providers.login", { provider: "github-copilot" });

    const answered = login();
    expect(await waitFor(() => prompts(e).length === 1)).toBe(true);
    // An address it cannot use ends this sign-in before it goes on the network.
    const answer = { promptId: prompts(e)[0].promptId, answer: "not an address" };
    expect(await e.ask("providers.loginAnswer", answer)).toEqual({ ok: true });
    expect((await answered).error).toContain("Invalid");

    const cancelled = login();
    expect(await waitFor(() => prompts(e).length === 2)).toBe(true);
    expect(await e.ask("providers.loginCancel", { provider: "github-copilot" })).toEqual({
      ok: true,
    });
    expect((await cancelled).error).toBe("Sign-in was cancelled.");
  }, 60_000);

  test("makes way for a new one at the same provider", async () => {
    const e = engine();
    const before = prompts(e).length;
    const first = e.ask("providers.login", { provider: "github-copilot" });
    expect(await waitFor(() => prompts(e).length === before + 1)).toBe(true);
    const second = e.ask("providers.login", { provider: "github-copilot" });
    expect((await first).error).toBe("Sign-in was cancelled.");
    expect(await waitFor(() => prompts(e).length === before + 2)).toBe(true);
    const cancel = { promptId: prompts(e).at(-1).promptId, cancel: true };
    expect(await e.ask("providers.loginAnswer", cancel)).toEqual({ ok: true });
    expect((await second).error).toBe("Sign-in was cancelled.");
  }, 60_000);
});

describe("while another session is starting", () => {
  test("an approval and Stop are answered", async () => {
    const e = engine();
    const { sessionId } = await e.create({ approvalMode: "always-ask" });
    const text = script(
      { calls: [{ name: "bash", args: { command: "sleep 30" } }] },
      submit("Not reached."),
    );
    await e.ask("session.prompt", { sessionId, text });
    expect(await waitFor(() => e.of(sessionId, "approval.request").length > 0)).toBe(true);
    const [request] = e.of(sessionId, "approval.request") as any[];
    e.answered.length = 0;

    const other = e.create();
    const option = request.options.find((o: any) => /allow/i.test(o.optionId + o.kind));
    expect(
      await e.ask("approval.respond", {
        sessionId,
        approvalId: request.approvalId,
        optionId: option.optionId,
      }),
    ).toEqual({ ok: true });
    expect(await e.ask("session.abort", { sessionId })).toEqual({ aborted: true });
    expect(e.answered).toEqual(["approval.respond", "session.abort"]);
    await other;
  }, 60_000);
});

describe("one session", () => {
  test("a message sent right after a model switch runs on the new model", async () => {
    const e = engine();
    const { sessionId } = await e.create();
    const switched = e.ask("session.setModel", { sessionId, model: "mockprov/mock-bravo" });
    const sent = e.ask("session.prompt", { sessionId, text: "go" });
    expect(await switched).toEqual({ ok: true, model: "mockprov/mock-bravo" });
    expect(await sent).toEqual({ accepted: true, mode: "started" });
    expect(await waitFor(() => e.finished(sessionId).length > 0)).toBe(true);
    expect(e.text(sessionId)).toContain("BRAVO");
  }, 60_000);

  test("Stop right after a message stops it", async () => {
    const e = engine();
    const { sessionId } = await e.create({ model: "mockprov/mock-slow" });
    const sent = e.ask("session.prompt", { sessionId, text: "go" });
    expect(await e.ask("session.abort", { sessionId })).toEqual({ aborted: true });
    expect(await sent).toEqual({ accepted: true, mode: "started" });
    expect(await waitFor(() => e.finished(sessionId).length > 0)).toBe(true);
    await Bun.sleep(1_500);
    expect(e.finished(sessionId).map((f) => f.runState)).toEqual(["interrupted"]);
    expect(e.of(sessionId, "session.state").at(-1)?.runState).toBe("interrupted");
    expect(e.text(sessionId)).toBe("");
    // And the next one is not stopped by it.
    await e.ask("session.setModel", { sessionId, model: "mockprov/mock-bravo" });
    await e.ask("session.prompt", { sessionId, text: "go" });
    expect(await waitFor(() => e.finished(sessionId).length === 2)).toBe(true);
    expect(e.finished(sessionId)[1].runState).toBe("completed");
  }, 60_000);

  test("a message still steers a run", async () => {
    const e = engine();
    const { sessionId } = await e.create({ model: "mockprov/mock-slow" });
    await e.ask("session.prompt", { sessionId, text: "go" });
    expect(await waitFor(() => e.text(sessionId).length > 0)).toBe(true);
    expect(await e.ask("session.prompt", { sessionId, text: "and this" })).toEqual({
      accepted: true,
      mode: "steered",
    });
    const queued = { sessionId, text: "then this", whenBusy: "queue" as const };
    expect(await e.ask("session.prompt", queued)).toEqual({ accepted: true, mode: "queued" });
    await e.ask("sessions.close", { sessionId });
  }, 60_000);
});

describe("one session file", () => {
  const saved = async (e: Engine): Promise<string> => {
    const { sessionId, ompSessionPath } = await e.create();
    await e.ask("session.prompt", { sessionId, text: script(submit("Saved.")) });
    expect(await waitFor(() => e.finished(sessionId).length > 0)).toBe(true);
    await e.ask("sessions.close", { sessionId });
    return ompSessionPath!;
  };

  test("opened twice at once gets one process", async () => {
    const e = engine();
    const resumeSessionPath = await saved(e);
    const both = await Promise.all([
      e.ask("sessions.create", launch({ resumeSessionPath })),
      e.ask("sessions.create", launch({ resumeSessionPath })),
    ]);
    expect(both[0].session.ompSessionPath).toBe(resumeSessionPath);
    expect(both[1].error).toBe("That session is already open in The Orchestrator.");
  }, 60_000);

  test("opened while it is being closed waits for the process that has it", async () => {
    const e = engine();
    const resumeSessionPath = await saved(e);
    const { sessionId } = await e.create({ resumeSessionPath });
    const { workers } = await e.ask("engine.diagnostics", {});
    const { pid } = workers.find((w: any) => w.sessionId === sessionId);
    const closed = e.ask("sessions.close", { sessionId });
    const reopened = await e.create({ resumeSessionPath });
    expect(alive(pid)).toBe(false);
    expect(reopened.ompSessionPath).toBe(resumeSessionPath);
    expect(await closed).toEqual({ closed: true });
  }, 60_000);
});

describe("a session that was never saved", () => {
  const notices = (e: Engine, sessionId: string) =>
    e.of(sessionId, "session.notice").map((n) => [n.level, n.source, n.message]);
  const advisor = { id: "a", name: "A", enabled: true, model: "mockprov/mock-bravo" };

  test("starts again empty with what it had, and says so", async () => {
    const e = engine();
    const first = await e.create({ title: "New session" });
    expect(existsSync(first.ompSessionPath!)).toBe(false);
    await e.ask("sessions.close", { sessionId: first.sessionId });
    const again = await e.create({
      resumeSessionPath: first.ompSessionPath,
      model: "mockprov/mock-bravo",
      approvalMode: "always-ask",
      advisors: [{ ...advisor, origin: "session" }],
    });
    expect(again).toMatchObject({ model: "mockprov/mock-bravo", advisorCount: 1 });
    expect(again.ompSessionPath).not.toBe(first.ompSessionPath);
    expect(notices(e, again.sessionId)).toEqual([
      ["info", "session", "There is no saved conversation for this session, so it starts empty."],
    ]);
    await e.ask("session.prompt", { sessionId: again.sessionId, text: "go" });
    const asked = () => e.of(again.sessionId, "approval.request").length > 0;
    expect(await waitFor(asked)).toBe(true);
    await e.ask("sessions.close", { sessionId: again.sessionId });
  }, 60_000);

  test("goes on in its own checkout", async () => {
    const e = engine();
    const repo = join(home, "repo");
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    mkdirSync(repo);
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const first = await e.create({ projectPath: repo, workspaceMode: "isolated" });
    await e.ask("sessions.close", { sessionId: first.sessionId });
    const again = await e.create({
      projectPath: repo,
      resumeSessionPath: first.ompSessionPath,
    });
    expect(first.workspacePath).not.toBe(repo);
    expect(again).toMatchObject({ workspacePath: first.workspacePath, workspaceMode: "isolated" });
    await e.ask("sessions.close", { sessionId: again.sessionId });
  }, 60_000);

  test("is not put to sleep, one that was saved is", async () => {
    const e = new Engine({ ORCHESTRATOR_IDLE_HIBERNATE_MS: "1000" });
    const empty = await e.create();
    const used = await e.create();
    await e.ask("session.prompt", {
      sessionId: used.sessionId,
      text: script(submit("Saved.")),
    });
    const asleep = (s: SessionSummary) => e.of(s.sessionId, "session.hibernated").length > 0;
    expect(await waitFor(() => asleep(used))).toBe(true);
    await Bun.sleep(2_500);
    expect(asleep(empty)).toBe(false);

    // Asleep, it can still be forked by its id.
    const { session, error } = await e.ask("session.fork", {
      sessionId: used.sessionId,
      advisors: [{ ...advisor, origin: "session" }],
    });
    expect(error).toBeUndefined();
    expect(session.advisorCount).toBe(1);
    expect((await e.ask("session.fork", { sessionId: empty.sessionId })).error).toBe(
      "There is no saved conversation for this session, so it cannot be forked.",
    );
    expect((await e.ask("session.fork", { sessionId: "unknown" })).error).toBe(
      "This session is not open any more. Open it again to fork it.",
    );
    expect(await e.ask("engine.shutdown", {})).toEqual({ stopping: true });
    expect(await e.proc.exited).toBe(0);
  }, 90_000);

  test("is saved before its first reply", async () => {
    const e = engine();
    const { sessionId, ompSessionPath } = await e.create({ model: "mockprov/mock-slow" });
    await e.ask("session.prompt", { sessionId, text: "remember this" });
    expect(await waitFor(() => e.text(sessionId).length > 0)).toBe(true);
    const { workers } = await e.ask("engine.diagnostics", {});
    process.kill(workers.find((w: any) => w.sessionId === sessionId).pid, "SIGKILL");
    expect(await waitFor(() => e.finished(sessionId).length > 0)).toBe(true);
    expect(readFileSync(ompSessionPath!, "utf8")).toContain("remember this");
    const again = await e.create({ resumeSessionPath: ompSessionPath });
    const { events } = await e.ask("session.transcript", { sessionId: again.sessionId });
    expect(
      events.filter((ev: any) => ev.type === "user.message").map((ev: any) => ev.text),
    ).toEqual(["remember this"]);
    await e.ask("sessions.close", { sessionId: again.sessionId });
  }, 60_000);
});

describe("stopping the engine while a session starts", () => {
  const stop: Array<[string, (e: Engine) => Promise<any> | undefined]> = [
    ["on request", (e) => e.ask("engine.shutdown", {})],
    [
      "by closing its input",
      (e) => {
        e.proc.stdin.end();
        return undefined;
      },
    ],
    [
      "by a signal",
      (e) => {
        e.proc.kill();
        return undefined;
      },
    ],
  ];
  for (const [how, end] of stop) {
    for (const spawned of [false, true]) {
      test(`${how}, ${spawned ? "after" : "before"} its process does, leaves none behind`, async () => {
        const e = new Engine();
        await e.ask("engine.hello", { protocolVersion: PROTOCOL_VERSION });
        const created = e.ask("sessions.create", launch({}));
        const seen = new Set<number>();
        const look = () => {
          for (const pid of e.children()) seen.add(pid);
          return seen.size > 0;
        };
        if (spawned) expect(await waitFor(look)).toBe(true);
        const answer = end(e);
        const watch = setInterval(look, 20);
        expect(await e.proc.exited).toBe(0);
        clearInterval(watch);
        if (answer) expect(await answer).toEqual({ stopping: true });
        if (!spawned && answer) expect((await created).error).toBe("The engine is shutting down.");
        expect([...seen].filter(alive)).toEqual([]);
      }, 60_000);
    }
  }
});

test("stopping the engine ends a worker that hangs before the engine is ended itself", async () => {
  // As the app restarts it: the input closes, a signal follows 6 s later, and
  // 6 s after that the process is killed, whatever it is doing.
  const e = new Engine();
  await e.create();
  const [worker] = e.children();
  process.kill(worker, "SIGSTOP");
  e.proc.stdin.end();
  await Bun.sleep(1_000);
  const asked = Date.now();
  e.proc.kill();
  expect(await e.proc.exited).toBe(0);
  expect(Date.now() - asked).toBeLessThan(6_000);
  expect(alive(worker)).toBe(false);
}, 60_000);

describe("lanes", () => {
  test("one that fails does not hold up the next", async () => {
    const lanes = new RequestLanes();
    const first = lanes.run("s", () => Promise.reject(new Error("no")));
    const second = lanes.run("s", async () => "yes");
    expect(first).rejects.toThrow("no");
    expect(await second).toBe("yes");
  });

  test("Stop does not wait long, and what it overtakes is not sent", async () => {
    const lanes = new RequestLanes();
    const slow = Promise.withResolvers<void>();
    const log: string[] = [];
    const ahead = lanes.run("s", async (turn) => {
      await slow.promise;
      turn.assertWanted();
      log.push("sent");
    });
    ahead.catch(() => {});
    const asked = Date.now();
    await lanes.interrupt("s", async () => log.push("stopped"));
    expect(Date.now() - asked).toBeLessThan(1_000);
    const after = lanes.run("s", async (turn) => {
      turn.assertWanted();
      log.push("later");
    });
    slow.resolve();
    expect(ahead).rejects.toThrow("Stopped before it was sent.");
    await after;
    expect(log).toEqual(["stopped", "later"]);
  });
});
