/**
 * The GUI login controller against OMP's real login contract.
 *
 * These encode the new-user regressions from OMP 17.3.4: the localhost launch
 * URL must not be what the host opens; questions from the flow (API keys,
 * paste-code fallback, enterprise domain) are bridged to the UI as prompt
 * events and answered via providers.loginAnswer; and `onPrompt` must never
 * reject, because OMP's manual-input race retries a rejection in an
 * unthrottled loop (the "90 GB during setup" failure).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OAuthPrompt, oauthLogin, openAuthStorage } from "@orchestrator/omp-adapter";
import { type AuthLifecycleEvent, createLoginController } from "../src/auth-login";

function collector(): { events: AuthLifecycleEvent[]; emit: (e: AuthLifecycleEvent) => void } {
  const events: AuthLifecycleEvent[] = [];
  return { events, emit: (e) => events.push(e) };
}

const settled = (p: Promise<unknown>): Promise<boolean> =>
  Promise.race([
    p.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((r) => setTimeout(() => r(false), 50)),
  ]);

describe("createLoginController", () => {
  test("opens the https authorize URL, not the localhost launch route", () => {
    const { events, emit } = collector();
    const { ctrl } = createLoginController("anthropic", emit);
    ctrl.onAuth({
      url: "https://claude.ai/oauth/authorize?code=true&state=abc",
      launchUrl: "http://localhost:54545/launch",
      instructions: "Complete login in your browser.",
    });
    expect(events).toHaveLength(1);
    expect(events[0].status).toBe("browser");
    expect(events[0].url).toBe("https://claude.ai/oauth/authorize?code=true&state=abc");
  });

  test("falls back to the launch URL when no authorize URL is given", () => {
    const { events, emit } = collector();
    const { ctrl } = createLoginController("anthropic", emit);
    ctrl.onAuth({ launchUrl: "http://localhost:54545/launch" });
    expect(events[0].url).toBe("http://localhost:54545/launch");
  });

  test("bridges a prompt to the UI and resolves it with the typed answer", async () => {
    const { events, emit } = collector();
    const { ctrl, answerPrompt } = createLoginController("aiand", emit);
    // API-key providers ask for the key through onPrompt (like the CLI).
    const pending = ctrl.onPrompt({ message: "Enter your aiand API key", allowEmpty: false });

    const prompt = events.find((e) => e.status === "prompt");
    expect(prompt?.promptId).toBeTruthy();
    expect(prompt?.message).toBe("Enter your aiand API key");
    expect(prompt?.allowEmpty).toBe(false);

    expect(answerPrompt(prompt!.promptId!, "sk-test-123", false)).toBe(true);
    await expect(pending).resolves.toBe("sk-test-123");
  });

  test("carries allowEmpty through so optional questions can take the default", async () => {
    const { events, emit } = collector();
    const { ctrl, answerPrompt } = createLoginController("github-copilot", emit);
    const pending = ctrl.onPrompt({
      message: "GitHub Enterprise URL/domain (blank for github.com)",
      allowEmpty: true,
    });
    const prompt = events.find((e) => e.status === "prompt");
    expect(prompt?.allowEmpty).toBe(true);
    expect(answerPrompt(prompt!.promptId!, "", false)).toBe(true);
    await expect(pending).resolves.toBe("");
  });

  test("cancel aborts the flow without ever rejecting the prompt promise", async () => {
    const { events, emit } = collector();
    const { ctrl, failure, answerPrompt } = createLoginController("anthropic", emit);
    const pending = ctrl.onPrompt({ message: "Paste the authorization code:" });
    const prompt = events.find((e) => e.status === "prompt");

    expect(answerPrompt(prompt!.promptId!, undefined, true)).toBe(true);
    await expect(failure).rejects.toThrow(/cancelled/);
    expect(ctrl.signal.aborted).toBe(true);
    // A rejection here would spin OMP's manual-input retry loop.
    expect(await settled(pending)).toBe(false);
  });

  test("a flow that only waits for the browser can be cancelled too", async () => {
    const { emit } = collector();
    const { ctrl, failure, cancel } = createLoginController("anthropic", emit);
    ctrl.onAuth({ url: "https://claude.ai/oauth/authorize" });
    cancel();
    expect(ctrl.signal.aborted).toBe(true);
    await expect(failure).rejects.toThrow("Sign-in was cancelled.");
  });

  test("a refused key quoted by the provider is taken out of the error", async () => {
    // OMP's real key login, with the provider played by a replaced fetch. The
    // key has no known prefix, so the general redaction would let it through.
    const key = "q7Zr2mX9vLk4TbN8wYc1";
    const dir = mkdtempSync(join(tmpdir(), "orch-refused-"));
    const auth = await openAuthStorage(dir);
    const network = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({ error: { message: `Unknown key ${key}` } }, { status: 401 })) as never;
    try {
      const { events, emit } = collector();
      const { ctrl, answerPrompt, scrub } = createLoginController("aiand", emit);
      const login = oauthLogin(auth)!("aiand", ctrl) as Promise<unknown>;
      login.catch(() => {});
      while (!events.some((e) => e.status === "prompt")) await Bun.sleep(5);
      answerPrompt(events.find((e) => e.status === "prompt")!.promptId!, `${key}\n`, false);
      const message = await login.then(
        () => "",
        (e: Error) => e.message,
      );
      expect(message).toContain(key); // what OMP hands us
      expect(scrub(message)).not.toContain(key);
      expect(scrub(message)).toContain("Unknown key [redacted]");
      expect(JSON.stringify(events)).not.toContain(key);
    } finally {
      globalThis.fetch = network;
      auth.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns false for a stale or already-answered promptId", () => {
    const { events, emit } = collector();
    const { ctrl, answerPrompt } = createLoginController("aiand", emit);
    void ctrl.onPrompt({ message: "Enter key" });
    const id = events.find((e) => e.status === "prompt")!.promptId!;
    expect(answerPrompt(id, "value", false)).toBe(true);
    expect(answerPrompt(id, "value", false)).toBe(false);
    expect(answerPrompt("nonsense", "value", false)).toBe(false);
  });

  test("collapses identical consecutive frames so upstream loops cannot flood the pipe", () => {
    const { events, emit } = collector();
    const { ctrl } = createLoginController("anthropic", emit);
    for (let i = 0; i < 10_000; i++) ctrl.onProgress("Waiting for browser authentication...");
    expect(events.filter((e) => e.status === "progress")).toHaveLength(1);
  });

  test("caps stacked unanswered prompts instead of flooding the UI", () => {
    const { events, emit } = collector();
    const { ctrl } = createLoginController("anthropic", emit);
    for (let i = 0; i < 10_000; i++) {
      void ctrl.onPrompt({ message: "Paste the authorization code:" });
    }
    expect(events.filter((e) => e.status === "prompt").length).toBeLessThanOrEqual(4);
  });
});

describe("what a login prompt asks for", () => {
  test("a secret is marked, so the UI can mask it", () => {
    const { events, emit } = collector();
    const { ctrl } = createLoginController("kiro", emit);
    // Verbatim from OMP 19.8.14's Kiro login (pi-ai registry/oauth/kiro.ts).
    const prompt: OAuthPrompt = {
      message: "Paste your Kiro API key",
      placeholder: "ksk_...",
      secret: true,
    };
    void ctrl.onPrompt(prompt);
    expect(events[0]).toMatchObject({
      status: "prompt",
      message: "Paste your Kiro API key",
      placeholder: "ksk_...",
      secret: true,
    });
    expect(events[0].confirm).toBeUndefined();
  });

  test("an ordinary question is neither secret nor a risk", () => {
    const { events, emit } = collector();
    void createLoginController("github-copilot", emit).ctrl.onPrompt({ message: "Domain?" });
    expect(events[0].secret).toBeUndefined();
    expect(events[0].confirm).toBeUndefined();
  });

  /** Start OMP's own login for a provider with an account risk, and answer it. */
  async function answerRisk(
    answer: string,
  ): Promise<{ asked: AuthLifecycleEvent; stored: number }> {
    const dir = mkdtempSync(join(tmpdir(), "orch-risk-"));
    const auth = await openAuthStorage(dir);
    try {
      const { events, emit } = collector();
      const { ctrl, answerPrompt } = createLoginController("antigravity-cli", emit);
      const login = oauthLogin(auth)!("antigravity-cli", ctrl);
      login.catch(() => {});
      await Bun.sleep(0);
      const asked = events.find((e) => e.status === "prompt")!;
      expect(answerPrompt(asked.promptId!, answer, false)).toBe(true);
      await expect(login).rejects.toThrow(/cancel/i);
      return { asked, stored: auth.credentials.list("antigravity-cli").length };
    } finally {
      auth.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a risk OMP wants accepted is a yes or no question, without the typing hint", async () => {
    const { asked, stored } = await answerRisk("no");
    expect(asked.confirm).toBe(true);
    expect(asked.message).toContain("use at your own risk");
    // The provider's own warning is still there; what to type is not.
    expect(asked.message!.length).toBeGreaterThan(80);
    expect(asked.message).not.toContain('Type "yes"');
    expect(stored).toBe(0);
  });

  test("anything but yes stops the sign-in", async () => {
    for (const answer of ["", "true", "ok"]) {
      expect((await answerRisk(answer)).stored).toBe(0);
    }
  });
});
