/**
 * FAST AND SLOW MODE as the host sees them: whether this model has one, and
 * whether fast mode may be paid for by an API key instead of the plan.
 *
 * Since OMP 19.2.1 a request whose service tier no signed-in account offers
 * goes to a stored or environment API key ahead of the subscription. These run
 * against the installed OMP's own credential store.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ResponsePayloads } from "@orchestrator/protocol";
import { mayUseApiKey } from "../src/worker/fast-mode";
import { useHarness, waitFor } from "./harness";

describe("whether an API key may pay for fast mode", () => {
  const VARS = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "CLAUDE_CODE_USE_FOUNDRY",
  ];
  const saved = Object.fromEntries(VARS.map((name) => [name, process.env[name]]));
  let dir: string;
  let auth: AuthStorage;

  const login = {
    type: "oauth" as const,
    access: "access",
    refresh: "refresh",
    expires: Date.now() + 86_400_000,
  };
  const key = { type: "api_key" as const, key: "sk-test", source: "login" as const };

  const clearEnv = () => {
    for (const name of VARS) delete process.env[name];
  };
  const restoreEnv = () => {
    for (const name of VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "orch-fast-auth-"));
    auth = await AuthStorage.create(join(dir, "agent.db"));
    clearEnv();
  });
  afterEach(async () => {
    clearEnv();
    await auth.credentials.set("anthropic", []);
  });
  afterAll(() => {
    restoreEnv();
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("needs both a login and a key", async () => {
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
    await auth.credentials.set("anthropic", login);
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
    await auth.credentials.set("anthropic", [login, key]);
    expect(mayUseApiKey(auth, "anthropic")).toBe(true);
    // With the key alone nothing changes hands: it pays either way.
    await auth.credentials.set("anthropic", key);
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
  });

  test("a key in the environment counts, a subscription's own token does not", async () => {
    await auth.credentials.set("anthropic", login);
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-test";
    expect(mayUseApiKey(auth, "anthropic")).toBe(true);
    process.env.ANTHROPIC_API_KEY = "sk-ant-oat01-test";
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
    clearEnv();
    process.env.ANTHROPIC_OAUTH_TOKEN = "sk-ant-oat01-test";
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
  });

  test("another provider's key does not count", async () => {
    await auth.credentials.set("anthropic", login);
    process.env.OPENAI_API_KEY = "sk-test";
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
  });

  test("a key OMP uses ahead of the login is no change", async () => {
    await auth.credentials.set("anthropic", [login, key]);
    auth.keys.setRuntime("anthropic", "sk-runtime");
    expect(mayUseApiKey(auth, "anthropic")).toBe(false);
  });
});

describe("a model that has both modes", () => {
  const h = useHarness({ prefix: "orch-fast", provider: "openai", modelIds: ["gpt-5.4"] });
  const { eventsOfType, makeProject } = h;

  test("says so, and /fast and /slow switch them", async () => {
    const { sessionId } = await h.manager.create({
      projectPath: makeProject("fast"),
      title: "Fast",
      model: "openai/gpt-5.4",
      advisors: [],
    });
    const fast = () => eventsOfType(sessionId, "session.fastMode").at(-1);
    const slow = () => eventsOfType(sessionId, "session.slowMode").at(-1);
    expect(await waitFor(() => slow() !== undefined)).toBe(true);
    expect(fast()).toMatchObject({ enabled: false, available: true, mayUseApiKey: false });
    expect(slow()).toMatchObject({ enabled: false, available: true });

    const said = () =>
      eventsOfType(sessionId, "session.notice")
        .filter((e) => e.source === "command")
        .map((e) => e.message);
    const type = async (text: string) => {
      const count = said().length;
      await h.manager.route(sessionId, "session.prompt", { sessionId, text });
      expect(await waitFor(() => said().length > count, 10_000)).toBe(true);
      return said().at(-1);
    };
    expect(await type("/fast on")).toBe("Fast mode is on.");
    expect(fast()).toMatchObject({ enabled: true, active: true, available: true });
    // One tier per session: slow mode replaces fast mode, and both are told.
    expect(await type("/slow")).toBe("Slow mode is on.");
    expect(slow()).toMatchObject({ enabled: true });
    expect(fast()).toMatchObject({ enabled: false });
    expect(await type("/slow")).toBe("Slow mode is off.");
    expect(slow()).toMatchObject({ enabled: false });

    // A speed after the model's name works as it does in OMP.
    await h.manager.route(sessionId, "session.prompt", {
      sessionId,
      text: "/model openai/gpt-5.4:fast",
    });
    expect(await waitFor(() => fast()?.enabled === true, 10_000)).toBe(true);
    expect(await type("/fast off")).toBe("Fast mode is off.");
    expect(fast()).toMatchObject({ enabled: false });

    expect(
      await h.manager.route<ResponsePayloads["session.setFastMode"]>(
        sessionId,
        "session.setFastMode",
        { sessionId, enabled: true },
      ),
    ).toEqual({ ok: true, enabled: true, active: true });
  }, 60_000);
});

describe("a model without them", () => {
  const h = useHarness({ prefix: "orch-nofast", modelIds: ["mock-alpha"] });

  test("a session asked to start with one says that it stays off", async () => {
    const { sessionId } = await h.manager.create({
      projectPath: h.makeProject("nofast"),
      title: "No fast",
      model: "mockprov/mock-alpha",
      advisors: [],
      fastMode: true,
    });
    const notices = () =>
      h.eventsOfType(sessionId, "session.notice").filter((e) => e.source === "model");
    expect(await waitFor(() => notices().length > 0, 10_000)).toBe(true);
    expect(notices()).toMatchObject([
      {
        level: "warning",
        message: "Fast mode is not available for mockprov/mock-alpha, so it stays off.",
      },
    ]);
    expect(h.eventsOfType(sessionId, "session.fastMode").at(-1)).toMatchObject({
      enabled: false,
      available: false,
    });
  }, 60_000);
});
