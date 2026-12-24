/**
 * AUTH COMPAT — the credential store as OMP actually ships it.
 *
 * OMP 18.3 moved `AuthStorage` to namespaces. The adapter reached it through
 * `any`, so the change type-checked and then reported every provider as not
 * connected — the auth gate would have refused every session. These tests
 * run the adapter's helpers against a real OMP store in a temp directory, so
 * the next reshaping fails here.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage, type OAuthCredential, type UsageReport } from "@oh-my-pi/pi-ai";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { blockUsageReports } from "@oh-my-pi/pi-ai/auth/usage-report";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import {
  AuthApiUnavailableError,
  credentialOrigin,
  listDisabledCredentials,
  listDisabledProviderCauses,
  listProviders,
  loginNotice,
  openAuthStorage,
  providerAuthHealth,
  providerHasAuth,
  removeCredentials,
  sealedLoginProviders,
  signOutProvider,
  storeApiKey,
  usageReports,
} from "../src";
import { quotasFromReports } from "../src/provider-quota";

// A provider id no real env var or stored credential on a dev machine uses.
const P = "orchestrator-test-provider";

describe("auth helpers against a real OMP credential store", () => {
  let dir: string;
  let auth: AuthStorage;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "orch-auth-"));
    auth = await AuthStorage.create(join(dir, "agent.db"));
  });
  afterEach(() => {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("no credential reads as not connected, with no origin", () => {
    expect(providerHasAuth(auth, P)).toBe(false);
    expect(credentialOrigin(auth, P)).toBeUndefined();
  });

  test("a stored API key reads as connected, with its origin", async () => {
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    expect(providerHasAuth(auth, P)).toBe(true);
    expect(credentialOrigin(auth, P)?.kind).toBe("api_key");
    expect((await providerAuthHealth(auth as never, P)).usable).toBe(true);
  });

  test("a tombstoned credential is unusable and reports its cause (billing gate)", async () => {
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    const row = auth.credentials.list(P)[0];
    expect(row).toBeDefined();
    expect(await auth.credentials.disable(row!.id, "refresh token revoked")).toBe(true);
    expect(providerHasAuth(auth, P)).toBe(false);
    const health = await providerAuthHealth(auth as never, P);
    expect(health.usable).toBe(false);
    expect(health.disabledCause).toBe("refresh token revoked");
    expect(await listDisabledCredentials(auth, P)).toEqual([
      { provider: P, cause: "refresh token revoked" },
    ]);
  });

  test("removing credentials disconnects the provider", async () => {
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    await removeCredentials(auth, P);
    expect(providerHasAuth(auth, P)).toBe(false);
  });

  test("usage reports resolve without throwing", async () => {
    expect(Array.isArray(await usageReports(auth))).toBe(true);
  });
});

/** One catalogue entry of `provider`, enough for listProviders. */
function modelOf(provider: string, authenticated: boolean): Parameters<typeof listProviders>[0] {
  return [
    {
      key: `${provider}/m`,
      provider,
      id: "m",
      name: "M",
      contextWindow: 1,
      maxOutputTokens: 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      input: ["text"],
      reasoning: false,
      authenticated,
    } as never,
  ];
}

const ULTRA = "google-ai-ultra";
/** The scope OMP's `required-scope` rule names for Google AI Ultra. */
const ULTRA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";

// OMP keeps the old one of two logins that end in the same millisecond.
let expires = Date.now() + 3_600_000;
const oauthCredential = (over: Partial<OAuthCredential> = {}): OAuthCredential => ({
  type: "oauth",
  access: "test-access",
  refresh: "test-refresh",
  expires: ++expires,
  email: "someone@example.com",
  ...over,
});

describe("what a provider says about itself, from the real catalogue", () => {
  let dir: string;
  let auth: AuthStorage;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "orch-auth-info-"));
    auth = await AuthStorage.create(join(dir, "agent.db"));
  });
  afterEach(() => {
    setUnpausedProviders([]);
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const info = (provider: string) =>
    listProviders(modelOf(provider, providerHasAuth(auth, provider)), auth as never)[0]!;

  test("names, notices and links", () => {
    expect(info("openai-codex").displayName).toBe("OpenAI Codex");
    expect(info(P).displayName).toBe(P); // the raw id when OMP has no name
    const ultra = info(ULTRA);
    expect(ultra.displayName).toBe("Google AI Ultra");
    expect(ultra.notice).toMatch(/Google AI Ultra plan/);
    expect(ultra.manageUrl).toBe("https://myaccount.google.com/connections");
    // What Google may do with prompts has to be shown when signing in.
    expect(loginNotice(ULTRA)).toMatch(/human reviewers/i);
    expect(loginNotice("anthropic")).toBeUndefined();
  });

  test("a login without the required permission reads as access off", async () => {
    expect(info(ULTRA).accessOff).toBeUndefined();
    await auth.credentials.set(ULTRA, oauthCredential({ scope: "openid email" }));
    expect(info(ULTRA).accessOff).toBe(true);
    await auth.credentials.set(ULTRA, oauthCredential({ scope: `openid ${ULTRA_SCOPE}` }));
    expect(info(ULTRA).accessOff).toBeUndefined();
    // Saved before OMP recorded scopes: unknown is not "off".
    await auth.credentials.set(ULTRA, oauthCredential());
    expect(info(ULTRA).accessOff).toBeUndefined();
  });

  test("a paused provider says so, instead of looking signed out", async () => {
    // Yolo-Auto closed on 2026-12-18, so its pause is not a matter of date.
    await storeApiKey(auth, "yolo-auto", "sk-test-not-a-real-key");
    expect(info("yolo-auto")).toMatchObject({
      authenticated: false,
      pausedReason: expect.stringMatching(/shut down/i),
    });
    const health = await providerAuthHealth(auth as never, "yolo-auto", dir);
    expect(health.usable).toBe(false);
    expect(health.pausedReason).toMatch(/shut down/i);
    // The user can switch it back on in OMP's own settings.
    setUnpausedProviders(["yolo-auto"]);
    expect(info("yolo-auto")).toMatchObject({ authenticated: true });
    expect(info("yolo-auto").pausedReason).toBeUndefined();
    expect((await providerAuthHealth(auth as never, "yolo-auto", dir)).usable).toBe(true);
  });

  test("the user's own unpaused providers apply when the store is opened", async () => {
    expect(info("yolo-auto").pausedReason).toBeDefined();
    writeFileSync(join(dir, "config.yml"), "auth:\n  unpausedProviders:\n    - yolo-auto\n");
    const opened = await openAuthStorage(dir);
    try {
      expect(info("yolo-auto").pausedReason).toBeUndefined();
    } finally {
      opened.close();
    }
  });
});

describe("a login that only the signed omp can open", () => {
  let dir: string;
  let auth: AuthStorage;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "orch-auth-sealed-"));
    auth = await AuthStorage.create(join(dir, "agent.db"));
  });
  afterEach(() => {
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Encrypt what is stored for `provider`, as a signed omp does (OMP's own cipher). */
  function seal(provider: string): void {
    const db = new Database(join(dir, "agent.db"));
    const cipher = new CredentialCipher(new Uint8Array(32).fill(7));
    for (const row of db
      .query("SELECT id, data FROM auth_credentials WHERE provider = ?")
      .all(provider) as Array<{ id: number; data: string }>) {
      const sealed = cipher.seal(row.data);
      db.run("UPDATE auth_credentials SET data = ?, salt = ? WHERE id = ?", [
        sealed.data,
        sealed.salt,
        row.id,
      ]);
    }
    db.close();
  }

  test("is reported as such, not as never signed in", async () => {
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    expect(sealedLoginProviders(join(dir, "agent.db")).size).toBe(0);
    seal(P);
    const health = await providerAuthHealth(auth as never, P, dir);
    expect(health).toMatchObject({ usable: false, sealed: true });
    expect(health.disabledCause).toMatch(/saved by the omp command line/);
    expect((await listDisabledProviderCauses(auth as never, dir)).get(P)).toBe(
      health.disabledCause,
    );
  });

  test("does not hide a login that works", async () => {
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    seal(P);
    await storeApiKey(auth, P, "sk-test-not-a-real-key-2");
    expect((await providerAuthHealth(auth as never, P, dir)).usable).toBe(true);
  });

  test("no database, or one without encryption, reports nothing", () => {
    expect(sealedLoginProviders(join(dir, "missing.db")).size).toBe(0);
    const old = new Database(join(dir, "old.db"));
    old.run("CREATE TABLE auth_credentials (id INTEGER, provider TEXT, data TEXT)");
    old.close();
    expect(sealedLoginProviders(join(dir, "old.db")).size).toBe(0);
  });
});

describe("signing out at the provider", () => {
  let dir: string;
  let auth: AuthStorage;
  const realFetch = globalThis.fetch;
  let asked: Array<{ url: string; body: string }> = [];
  let status = 200;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "orch-auth-out-"));
    auth = await AuthStorage.create(join(dir, "agent.db"));
    asked = [];
    status = 200;
    // Nothing here may reach Google.
    globalThis.fetch = (async (input: any, init: any) => {
      asked.push({ url: String(input?.url ?? input), body: String(init?.body ?? "") });
      return Response.json(status === 200 ? {} : { error: "invalid_token" }, { status });
    }) as never;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("ends the login there, then removes it here", async () => {
    await auth.credentials.set(ULTRA, oauthCredential({ scope: ULTRA_SCOPE }));
    expect(await signOutProvider(auth, ULTRA)).toEqual({ signOutError: undefined });
    expect(asked).toEqual([
      { url: "https://oauth2.googleapis.com/revoke", body: "token=test-refresh" },
    ]);
    expect(providerHasAuth(auth, ULTRA)).toBe(false);
  });

  test("removes it here even when the provider refuses, and says why", async () => {
    status = 400;
    await auth.credentials.set(ULTRA, oauthCredential({ scope: ULTRA_SCOPE }));
    expect((await signOutProvider(auth, ULTRA)).signOutError).toMatch(/did not revoke/);
    expect(providerHasAuth(auth, ULTRA)).toBe(false);
  });

  test("providers without a sign-out are only removed here", async () => {
    await auth.credentials.set("anthropic", oauthCredential());
    await storeApiKey(auth, P, "sk-test-not-a-real-key");
    expect(await signOutProvider(auth, "anthropic")).toEqual({ signOutError: undefined });
    expect(await signOutProvider(auth, P)).toEqual({ signOutError: undefined });
    expect(asked).toEqual([]);
    expect(providerHasAuth(auth, "anthropic")).toBe(false);
    expect(providerHasAuth(auth, P)).toBe(false);
  });
});

describe("quota rows", () => {
  const now = Date.UTC(2026, 11, 24, 12);

  test("a refusal is a limit with a time, never a percentage", () => {
    const accounts = [1, 2].map((id) => ({
      id,
      provider: "devin",
      credential: oauthCredential({ email: `account${id}@example.com` }),
      disabledCause: null,
    }));
    // OMP's own derivation: account 1 was refused, account 2 was not.
    const reports = blockUsageReports(
      "devin",
      accounts,
      [{ credentialId: 1, blockedUntilMs: now + 3_600_000 }],
      now,
    );
    expect(reports.map((r) => r.limits[0]!.amount.usedFraction)).toEqual([1, 0]);

    const [refused, other] = quotasFromReports(reports);
    expect(refused).toMatchObject({ provider: "devin", accountLabel: "account1@example.com" });
    expect(refused!.windows).toEqual([
      {
        id: "retry-after",
        label: "Usage limit",
        limited: true,
        resetsAt: "2026-12-24T13:00:00.000Z",
      },
    ]);
    expect(refused!.unavailableReason).toBeUndefined();
    // Not refused is not the same as unused.
    expect(other!.windows).toEqual([]);
    expect(other!.unavailableReason).toBe("Usage limit not reported by provider");
  });

  test("what a provider measured keeps its figures", () => {
    const report: UsageReport = {
      provider: "openai-codex",
      fetchedAt: now,
      metadata: { email: "someone@example.com" },
      limits: [
        {
          id: "openai-codex:primary",
          label: "5 Hour",
          scope: { provider: "openai-codex" },
          window: { id: "5h", label: "5 Hour", resetsAt: now + 60_000 },
          amount: { usedFraction: 0.42, unit: "percent" },
          status: "ok",
        },
      ],
    };
    const [quota] = quotasFromReports([report]);
    expect(quota!.windows).toHaveLength(1);
    expect(quota!.windows[0]).toMatchObject({ id: "openai-codex:primary", fraction: 0.42 });
    expect(quota!.windows[0]!.limited).toBeUndefined();
  });
});

describe("auth helpers on the pre-18.3 flat API and on nothing", () => {
  test("flat hasAuth / getCredentialOrigin / set / logout still work", async () => {
    const stored = new Set<string>();
    const flat = {
      hasAuth: (p: string) => stored.has(p),
      getCredentialOrigin: (p: string) => (stored.has(p) ? { kind: "api_key" } : undefined),
      set: async (p: string) => void stored.add(p),
      logout: async (p: string) => void stored.delete(p),
    };
    await storeApiKey(flat, P, "k");
    expect(providerHasAuth(flat, P)).toBe(true);
    expect(credentialOrigin(flat, P)).toEqual({ kind: "api_key", envVar: undefined });
    await removeCredentials(flat, P);
    expect(providerHasAuth(flat, P)).toBe(false);
  });

  test("an unrecognised store throws instead of answering 'not connected'", async () => {
    expect(() => providerHasAuth({}, P)).toThrow(AuthApiUnavailableError);
    await expect(providerAuthHealth({} as never, P)).rejects.toThrow(AuthApiUnavailableError);
    await expect(storeApiKey({}, P, "k")).rejects.toThrow(AuthApiUnavailableError);
    await expect(removeCredentials({}, P)).rejects.toThrow(AuthApiUnavailableError);
  });
});
