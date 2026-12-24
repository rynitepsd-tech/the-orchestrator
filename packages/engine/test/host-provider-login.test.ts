/**
 * What signing in and out tells the user, end to end: RuntimeManager over OMP's
 * real Google AI Ultra flow, the one provider with a notice to show after
 * signing in, a permission that can be declined, and a sign-out of its own.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInfo, ResponsePayloads } from "@orchestrator/protocol";

const PLAN = "https://www.googleapis.com/auth/generative-language.peruserquota";
const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

interface Outcome {
  login: ResponsePayloads["providers.login"];
  connected: ProviderInfo;
  logout: ResponsePayloads["providers.logout"];
  after: ProviderInfo;
  paused: string;
  refused: string;
  statuses: string[];
}

async function signInAndOut(scope: string, signOutStatus: number): Promise<Outcome> {
  const home = mkdtempSync(join(tmpdir(), "orch-login-"));
  homes.push(home);
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "host-provider-login-child.ts"),
      scope,
      String(signOutStatus),
    ],
    {
      // No credentials and no way out: only what the child itself answers exists.
      env: {
        PATH: process.env.PATH,
        HOME: home,
        NODE_ENV: "test",
        HTTPS_PROXY: "http://127.0.0.1:9",
        HTTP_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "127.0.0.1,localhost",
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const line = out.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error(`no result from the sign-in:\n${out}\n${err}`);
  return JSON.parse(line.slice("RESULT ".length));
}

describe("signing in to a provider with terms of its own", () => {
  test("shows how prompts may be used, and signs out at the provider", async () => {
    const { login, connected, logout, after, paused, refused, statuses } = await signInAndOut(
      `openid ${PLAN}`,
      200,
    );
    expect(statuses).toContain("browser");
    expect(statuses.at(-1)).toBe("done");
    expect(login).toMatchObject({ ok: true, message: "Connected as someone@example.com." });
    expect(login.notice).toMatch(/human reviewers/i);
    expect(connected).toMatchObject({ displayName: "Google AI Ultra", authenticated: true });
    expect(connected.accessOff).toBeUndefined();
    expect(logout).toEqual({ ok: true, message: "Disconnected Google AI Ultra." });
    expect(after.authenticated).toBe(false);
    // A provider OMP paused is refused for that reason, not for a missing login.
    expect(paused).toMatch(/^Yolo-Auto is switched off: .*shut down.* Choose a model/);
    // Neither the error, which is logged, nor the events carry the key typed in.
    expect(refused).toContain("Unknown key [redacted]");
    expect(refused).not.toContain("q7Zr2mX9vLk4TbN8wYc1");
  }, 60_000);

  test("says so when the permission was declined, or the sign-out not confirmed", async () => {
    const { login, connected, logout, after } = await signInAndOut("openid email", 400);
    expect(login.ok).toBe(true);
    expect(login.message).toMatch(/permission to use its models was not given/);
    expect(login.notice).toBeUndefined();
    expect(connected).toMatchObject({ authenticated: true, accessOff: true });
    expect(logout.message).toMatch(/did not confirm the sign-out/);
    expect(logout.message).toContain("https://myaccount.google.com/connections");
    expect(after.authenticated).toBe(false);
  }, 60_000);
});
