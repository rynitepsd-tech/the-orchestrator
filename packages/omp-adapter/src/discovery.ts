/**
 * Discovery of the user's existing OMP environment.
 *
 * The product rule: The Orchestrator and the OMP CLI are two interfaces over
 * ONE environment. Everything here reads what OMP already owns — credentials,
 * models, sessions, advisors, MCP, skills — and never creates a competing store.
 */
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
// Same exact version as pi-coding-agent's own pi-ai dependency (both pinned),
// so this resolves to the one shared registry instance.
import { getProviderDefinition, serviceTierFamily } from "@oh-my-pi/pi-ai";
import { providerPauseReason } from "@oh-my-pi/pi-ai/oauth";
// Same pin again: names, notices and links per provider, and the curated
// extended-context maxima, live in the catalog.
import {
  providerAccessOff,
  providerActiveNotice,
  providerDisplayName,
  providerLoginNotice,
  providerManageUrl,
} from "@oh-my-pi/pi-catalog/compat/auth";
import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";
import * as OMP from "@oh-my-pi/pi-coding-agent";
import {
  type AuthStorage,
  discoverAuthStorage,
  ModelRegistry,
  SessionManager,
} from "@oh-my-pi/pi-coding-agent";
import { realizesServiceTierSetting } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { isEmptySession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { getAgentDbPath } from "@oh-my-pi/pi-utils/dirs";
import {
  type AdvisorConfig,
  type DiscoveredSession,
  fromOmpAdvisorSelector,
  type GitChanges,
  type GitDiff,
  type ModelInfo,
  type ProjectInfo,
  type ProviderInfo,
  type ProviderQuota,
  toOmpAdvisorSelector,
} from "@orchestrator/protocol";
import {
  credentialOrigin,
  listDisabledCredentials,
  oauthLoginScopes,
  providerHasAuth,
  reloadCredentials,
  sealedLoginProviders,
  usageReports,
} from "./auth-compat";
import { isInsideRoot } from "./paths";
import { quotasFromReports } from "./provider-quota";

const exec = promisify(execFile);

/** OMP's agent directory (~/.omp/agent unless overridden). */
export function ompAgentDir(): string {
  return (OMP as any).getAgentDir();
}

/** The version of the OMP SDK actually loaded at runtime. */
export function ompVersion(): string {
  try {
    // OMP exports its own VERSION constant — the only lookup that survives
    // bundling into the compiled engine binary (package.json isn't in the
    // exports map, so requiring it throws and reported "unknown" forever).
    const v = (OMP as any).VERSION;
    return v ? String(v) : "unknown";
  } catch {
    return "unknown";
  }
}

export async function openAuthStorage(agentDir = ompAgentDir()): Promise<AuthStorage> {
  return discoverAuthStorage(agentDir);
}

// ---------------------------------------------------------------------------
// Models & providers
// ---------------------------------------------------------------------------

export function newModelRegistry(auth: AuthStorage): ModelRegistry {
  return new ModelRegistry(auth as any);
}

/**
 * Model kinds a session can hold a conversation with. OMP's catalogue also
 * carries role-specific runners (embedding, rerank, speech, image, video,
 * judge, search, tiny title models); an absent kind means chat.
 */
function isChatModel(m: { kind?: unknown }): boolean {
  return m.kind === undefined || m.kind === null || m.kind === "chat";
}

/**
 * The larger window a model reaches when OMP's `extendedContext` setting is
 * on, or undefined when it has none. The registry is built with the setting
 * off, so `contextWindow` is the standard (standard-pricing) window; this is
 * the curated or live-advertised maximum the setting unlocks.
 */
function extendedContextWindowOf(m: any): number | undefined {
  const standard = Number(m.contextWindow ?? 0);
  let maximum: number | undefined;
  try {
    maximum = resolveMaxContextWindow(m);
  } catch {
    maximum = undefined;
  }
  const live = Number(m.maxContextWindow ?? 0);
  const best = Math.max(maximum ?? 0, Number.isFinite(live) ? live : 0);
  return best > standard ? best : undefined;
}

/**
 * Whether OMP's slow mode (`AgentSession.setSlowMode`) does anything for this
 * model: the `flex` tier on the OpenAI and Google families, or the
 * low-priority subscription lane on direct Anthropic. Mirrors upstream's
 * private `#slowModeTarget` so the UI can hide the control instead of
 * offering a switch that silently fails.
 */
export function slowModeAvailable(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  const m = model as { provider?: unknown };
  if (m.provider === "anthropic") return true;
  // OpenAI's models, but without the tier; OMP refuses the switch there.
  if (m.provider === "stencil") return false;
  try {
    const family = serviceTierFamily(model as never);
    return family === "openai" || family === "google";
  } catch {
    return false;
  }
}

/**
 * Whether OMP's fast mode does anything for this model. The same question a
 * live session answers with `isFastModeSupported`, asked before there is one.
 */
export function fastModeAvailable(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  try {
    return realizesServiceTierSetting("priority", model as never);
  } catch {
    return false;
  }
}

/**
 * Normalize OMP's model catalogue.
 *
 * `thinking` is taken verbatim from the model, never invented — the new-session
 * sheet must only offer effort levels the selected model actually supports.
 * Non-chat runners are dropped: a session cannot converse with an embedding
 * or speech model, and listing them buried the real choices.
 */
export function listModels(registry: ModelRegistry, auth: AuthStorage): ModelInfo[] {
  const all = (registry.getAll() as any[]).filter(isChatModel);
  const authCache = new Map<string, boolean>();

  const isAuthed = (provider: string): boolean => {
    const hit = authCache.get(provider);
    if (hit !== undefined) return hit;
    let ok = false;
    try {
      ok = providerHasAuth(auth as never, provider);
    } catch {
      ok = false;
    }
    authCache.set(provider, ok);
    return ok;
  };

  return all.map((m) => ({
    key: `${m.provider}/${m.id}`,
    id: String(m.id),
    name: String(m.name ?? m.id),
    provider: String(m.provider),
    api: m.api ? String(m.api) : undefined,
    reasoning: Boolean(m.reasoning),
    contextWindow: Number(m.contextWindow ?? 0),
    extendedContextWindow: extendedContextWindowOf(m),
    maxTokens: Number(m.maxTokens ?? 0),
    thinking:
      m.thinking && Array.isArray(m.thinking.efforts)
        ? { mode: String(m.thinking.mode ?? "effort"), efforts: m.thinking.efforts.map(String) }
        : undefined,
    input: Array.isArray(m.input) ? m.input.map(String) : ["text"],
    cost: m.cost
      ? {
          input: Number(m.cost.input ?? 0),
          output: Number(m.cost.output ?? 0),
          cacheRead: Number(m.cost.cacheRead ?? 0),
          cacheWrite: Number(m.cost.cacheWrite ?? 0),
        }
      : undefined,
    fastMode: fastModeAvailable(m) || undefined,
    slowMode: slowModeAvailable(m) || undefined,
    authenticated: isAuthed(String(m.provider)),
  }));
}

/**
 * How a provider connects.
 *
 * "subscription": a real OAuth token flow (login + refreshToken in OMP's
 * registry) — sign in with an existing plan (Claude Pro/Max, ChatGPT,
 * Copilot, Gemini…), billed to the subscription, no API key involved.
 * "interactive": has a login flow, but it is key-based — OMP opens the
 * provider's key console and prompts for a pasted key (per-token billing).
 * "api-key": no login flow at all; a pasted key is stored directly.
 */
export function providerConnectKind(name: string): "subscription" | "interactive" | "api-key" {
  try {
    const def = (
      getProviderDefinition as (
        id: string,
      ) => { login?: unknown; refreshToken?: unknown } | undefined
    )(name);
    if (typeof def?.login !== "function") return "api-key";
    return typeof def.refreshToken === "function" ? "subscription" : "interactive";
  } catch {
    return "api-key";
  }
}

/** Shown as the reason a provider is signed out when its login exists but cannot be opened. */
const SEALED_LOGIN =
  "This login was saved by the omp command line and cannot be opened here. Sign in again.";

/**
 * Signed in, but every login lacks the permission the provider needs to serve
 * requests: it was declined while signing in, or turned off there later.
 */
function accessOff(auth: AuthStorage, provider: string): boolean {
  const scopes = oauthLoginScopes(auth as never, provider);
  return scopes.length > 0 && scopes.every((scope) => providerAccessOff(provider, scope));
}

export { providerDisplayName };

/** What to read once after signing in, e.g. how the provider may use prompts. Verbatim from OMP. */
export function loginNotice(provider: string): string | undefined {
  return providerLoginNotice(provider);
}

/** Group the catalogue into providers, reporting real authentication state. */
export function listProviders(models: ModelInfo[], auth: AuthStorage): ProviderInfo[] {
  const byProvider = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const list = byProvider.get(m.provider);
    if (list) list.push(m);
    else byProvider.set(m.provider, [m]);
  }

  const out: ProviderInfo[] = [];
  for (const [name, list] of byProvider) {
    let credentialSource: string | undefined;
    try {
      const origin = credentialOrigin(auth as never, name);
      credentialSource = origin
        ? [origin.kind, origin.envVar && `(${origin.envVar})`].filter(Boolean).join(" ")
        : undefined;
    } catch {
      credentialSource = undefined;
    }
    out.push({
      name,
      displayName: providerDisplayName(name),
      authenticated: list[0].authenticated,
      credentialSource: credentialSource || undefined,
      notice: providerActiveNotice(name),
      manageUrl: providerManageUrl(name),
      accessOff: accessOff(auth, name) || undefined,
      // OMP reaches a paused provider with no key at all, so it reads as
      // signed out whatever is stored. The reason is what tells them apart.
      pausedReason: providerPauseReason(name),
      modelCount: list.length,
      connect: providerConnectKind(name),
    });
  }
  out.sort((a, b) => {
    if (a.authenticated !== b.authenticated) return a.authenticated ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return out;
}

/**
 * Whether a provider has usable credentials RIGHT NOW, with the disable cause
 * when it does not.
 *
 * This is the auth gate's source of truth. The 2026-08-25 billing incident:
 * OMP tombstones an OAuth credential whose refresh fails, then keeps sending
 * the stale access token — which Anthropic accepts but bills to the org's
 * prepaid API credits instead of the subscription. Sessions must therefore be
 * refused while a provider's only credential is a tombstone. A provider that
 * authenticates via API key or env var is deliberately usable — per-token
 * billing the user explicitly configured is not a failure mode.
 *
 * The storage is reloaded from SQLite before answering. Credential state
 * changes in OTHER processes — a worker tombstoning the credential when its
 * refresh fails, or `omp login` restoring it — and the in-memory view may be
 * stale. The reload is one SQLite read; gate call sites are human-frequency,
 * so the cost is irrelevant and the answer must be current in both directions.
 *
 * Tombstoned rows are never part of OMP's active credential set, so a
 * provider whose only credential is a tombstone reads as unusable here. So
 * does one OMP has paused, and one whose login this app cannot open.
 */
export async function providerAuthHealth(
  auth: AuthStorage,
  provider: string,
  agentDir?: string,
): Promise<{ usable: boolean; disabledCause?: string; pausedReason?: string; sealed?: boolean }> {
  try {
    await reloadCredentials(auth as never);
  } catch {
    /* corrupt store: answer from the in-memory view rather than exploding */
  }
  // No try/catch: an OMP whose credential API we cannot read must surface as
  // an error at the gate, not as a plausible-looking "not connected".
  if (providerHasAuth(auth as never, provider)) return { usable: true };
  const pausedReason = providerPauseReason(provider);
  if (pausedReason !== undefined) return { usable: false, pausedReason };
  if (sealedLoginProviders(getAgentDbPath(agentDir)).has(provider)) {
    return { usable: false, disabledCause: SEALED_LOGIN, sealed: true };
  }
  let disabledCause: string | undefined;
  try {
    disabledCause = (await listDisabledCredentials(auth as never, provider))[0]?.cause;
  } catch {
    disabledCause = undefined;
  }
  return { usable: false, disabledCause };
}

/**
 * Why a stored login does not work, for every provider that has one: OMP
 * disabled it, or it was saved in a form this app cannot open.
 */
export async function listDisabledProviderCauses(
  auth: AuthStorage,
  agentDir?: string,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  // First, because a login that cannot be opened is newer than any that OMP
  // disabled before it.
  for (const provider of sealedLoginProviders(getAgentDbPath(agentDir))) {
    out.set(provider, SEALED_LOGIN);
  }
  try {
    for (const t of await listDisabledCredentials(auth as never)) {
      if (!out.has(t.provider)) out.set(t.provider, t.cause);
    }
  } catch {
    /* no tombstone API in this OMP build: nothing to report */
  }
  return out;
}

/**
 * Provider subscription/quota, strictly from OMP's own reporting.
 *
 * Never inferred from token volume. When a provider does not report limits the
 * caller surfaces "not reported by provider" rather than a guess.
 */
export async function fetchProviderQuotas(auth: AuthStorage): Promise<ProviderQuota[]> {
  try {
    return quotasFromReports(await usageReports(auth as never));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** One line of it is all there is room for. OMP says "(no messages)" where there is none. */
function firstMessage(text: unknown): string | undefined {
  const line = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return line && line !== "(no messages)" ? line.slice(0, 160) : undefined;
}

/**
 * List persisted OMP sessions.
 *
 * With no `projectPath`, lists across every project so the sidebar can group
 * by project on first launch.
 */
export async function discoverSessions(projectPath?: string): Promise<DiscoveredSession[]> {
  const raw: any[] = projectPath
    ? await (SessionManager as any).list(projectPath)
    : await (SessionManager as any).listAll();

  const cwdExists = new Map<string, boolean>();
  const checkCwd = (cwd: string): boolean => {
    const hit = cwdExists.get(cwd);
    if (hit !== undefined) return hit;
    const ok = Boolean(cwd) && existsSync(cwd);
    cwdExists.set(cwd, ok);
    return ok;
  };

  // A session is saved with its first request. One that was stopped before that
  // said anything has nothing to go back to. OMP finds a lone picture without
  // a reply empty as well, so look.
  const found = raw ?? [];
  const asked = await Promise.all(
    found.map(
      async (s) =>
        !isEmptySession(s) ||
        /"role":\s*"user"/.test(
          await Bun.file(s.path)
            .text()
            .catch(() => ""),
        ),
    ),
  );
  const worthKeeping = found.filter((_, at) => asked[at]);
  return worthKeeping.map((s) => {
    const cwd = String(s.cwd ?? "");
    return {
      ompSessionId: String(s.id ?? ""),
      path: String(s.path ?? ""),
      cwd,
      title: String(s.title ?? "").trim() || "Untitled session",
      created: toIso(s.created),
      modified: toIso(s.modified),
      firstMessage: firstMessage(s.firstMessage),
      sizeBytes: Number(s.size ?? 0),
      openInThisApp: false,
      // A session whose project folder is gone (deleted checkout, temp dir)
      // cannot be resumed; the UI hides it rather than offering a dead Resume.
      cwdMissing: !checkCwd(cwd) || undefined,
    };
  });
}

/**
 * Subagent and advisor transcripts nested under a session directory.
 *
 * OMP writes these one level BELOW the session files themselves —
 * `<sessions>/<project>/<session>/<Actor>.jsonl`, with advisors prefixed
 * `__advisor.` — while its own `listAllSessions()` globs exactly one level.
 * Every session-level consumer is therefore blind to them, and their tokens
 * are not folded into the parent either: a parent transcript's toolResult rows
 * carry no usage at all. For a setup that runs its advisors and subagents on a
 * different provider than the primary agent, that provider is simply missing
 * from any ledger built from session files alone.
 *
 * Returned paths are absolute; `parentPath` is the sibling session file whose
 * turn spent the tokens, so callers can attribute them to the right session.
 */
export interface NestedTranscript {
  path: string;
  parentPath: string;
  actorType: "advisor" | "subagent";
  actorId: string;
  actorName: string;
}

const JSONL = ".jsonl";
/** OMP's own journal of file changes, kept beside the nested transcripts. */
const CHANGES_LOG = "changes.jsonl";

/** Classify one nested transcript path (absolute) under `parentPath`. */
function nestedTranscript(path: string, parentPath: string): NestedTranscript {
  const base = basename(path, JSONL);
  // `__advisor.reviewer` -> reviewer; the bare `__advisor` predates named
  // advisors. Anything else is a subagent named after its agent label.
  const advisor = base === "__advisor" || base.startsWith("__advisor.");
  const name = advisor ? base.slice("__advisor.".length) || "advisor" : base;
  return {
    path,
    parentPath,
    actorType: advisor ? "advisor" : "subagent",
    // The id is what the filename actually says; the display name only
    // capitalizes it, because OMP lowercases advisor filenames and the
    // transcript's own title row is empty.
    actorId: `${advisor ? "advisor" : "subagent"}:${name}`,
    actorName: name.charAt(0).toUpperCase() + name.slice(1),
  };
}

/**
 * With `parentPath`, the transcripts belonging to that one session (a single
 * directory read, cheap enough to run at every turn end). Without it, every
 * nested transcript in the agent directory, for a full reindex.
 */
export async function discoverNestedTranscripts(parentPath?: string): Promise<NestedTranscript[]> {
  if (parentPath) {
    const dir = parentPath.endsWith(JSONL) ? parentPath.slice(0, -JSONL.length) : parentPath;
    if (!existsSync(dir)) return [];
    const names = await readdir(dir).catch(() => [] as string[]);
    return names
      .filter((n) => n.endsWith(JSONL) && n !== CHANGES_LOG)
      .sort()
      .map((n) => nestedTranscript(join(dir, n), parentPath));
  }
  const root = join(ompAgentDir(), "sessions");
  if (!existsSync(root)) return [];
  const out: NestedTranscript[] = [];
  for await (const rel of new Bun.Glob(`*/*/*${JSONL}`).scan(root)) {
    const cut = rel.lastIndexOf("/");
    if (rel.slice(cut + 1) === CHANGES_LOG) continue;
    out.push(nestedTranscript(join(root, rel), join(root, `${rel.slice(0, cut)}${JSONL}`)));
  }
  return out;
}

/**
 * Re-home every persisted session recorded under `fromCwd` to `toCwd`.
 *
 * Used when a project folder was moved or renamed on disk: the sessions'
 * recorded cwd points at a path that no longer exists, which makes them
 * unresumable (and previously made them vanish from the sidebar entirely —
 * indistinguishable from data loss). Relocation goes through OMP's own
 * `SessionManager.moveTo`, which moves the session file and artifacts and
 * rewrites the header cwd, so the CLI and this app stay in agreement.
 *
 * `skipSessionPaths` must contain the session files currently open in this
 * app: OMP session files have no lock and two writers silently lose data.
 */
export async function relocateProjectSessions(
  fromCwd: string,
  toCwd: string,
  skipSessionPaths: ReadonlySet<string> = new Set(),
): Promise<{ moved: Array<{ from: string; to: string }>; skipped: string[]; errors: string[] }> {
  const from = resolve(fromCwd);
  const to = resolve(toCwd);
  const moved: Array<{ from: string; to: string }> = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  const all: any[] = (await (SessionManager as any).listAll()) ?? [];
  const targets = all.filter((s) => s?.cwd && resolve(String(s.cwd)) === from && s?.path);

  for (const s of targets) {
    const path = String(s.path);
    if (skipSessionPaths.has(path)) {
      skipped.push(path);
      continue;
    }
    try {
      // initialCwd anchors the manager at the GONE recorded cwd — open()
      // falls back to the launch cwd for a missing recorded cwd, which would
      // make moveTo a no-op when it equals the destination. Same pattern as
      // OMP's own moved-project re-rooting.
      const mgr = await SessionManager.open(path, undefined, undefined, {
        initialCwd: from,
        suppressBreadcrumb: true,
      });
      try {
        await mgr.moveTo(to);
        moved.push({ from: path, to: mgr.getSessionFile() ?? path });
      } finally {
        // Closing gives up OMP's ownership of the session (see fork.ts), so
        // the worker that resumes it writes to this file and not to a copy.
        await mgr.close();
      }
    } catch (e) {
      errors.push(`${path}: ${(e as Error).message}`);
    }
  }
  return { moved, skipped, errors };
}

function toIso(v: unknown): string | undefined {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "number") return new Date(v).toISOString();
  if (typeof v === "string") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/** Stable project id derived from the canonical path. */
export function projectIdFor(path: string): string {
  return resolve(path);
}

export async function inspectProject(path: string): Promise<ProjectInfo> {
  const abs = resolve(path);
  return {
    projectId: projectIdFor(abs),
    path: abs,
    name: basename(abs) || abs,
    git: await gitInfo(abs),
  };
}

/**
 * Lightweight git detection. Read-only by design — this app never mutates git
 * state; the agent does that through OMP's own tools when asked.
 */
async function gitInfo(
  cwd: string,
): Promise<{ branch?: string; dirty: boolean; detached?: boolean } | undefined> {
  if (!existsSync(cwd)) return undefined;
  try {
    const { stdout: inside } = await exec("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd,
      timeout: 3000,
    });
    if (inside.trim() !== "true") return undefined;
  } catch {
    return undefined;
  }

  let branch: string | undefined;
  let detached = false;
  try {
    const { stdout } = await exec("git", ["symbolic-ref", "--short", "-q", "HEAD"], {
      cwd,
      timeout: 3000,
    });
    branch = stdout.trim() || undefined;
  } catch {
    detached = true;
    try {
      const { stdout } = await exec("git", ["rev-parse", "--short", "HEAD"], {
        cwd,
        timeout: 3000,
      });
      branch = stdout.trim() || undefined;
    } catch {
      branch = undefined;
    }
  }

  let dirty = false;
  try {
    const { stdout } = await exec("git", ["--no-optional-locks", "status", "--porcelain"], {
      cwd,
      timeout: 5000,
    });
    dirty = stdout.trim().length > 0;
  } catch {
    dirty = false;
  }

  return { branch, dirty, detached: detached || undefined };
}

/**
 * Working-tree changes for the Changes panel. Read-only.
 *
 * Uses `-z` porcelain so paths with spaces/unicode round-trip exactly. Rename
 * entries carry two NUL-separated paths (new, then old).
 */
export async function gitChanges(cwd: string): Promise<GitChanges> {
  const info = await gitInfo(cwd);
  const files: GitChanges["files"] = [];
  try {
    const { stdout } = await exec(
      "git",
      // It runs beside a commit, which fails if this holds the lock on the index.
      ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "-z"],
      {
        cwd,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const parts = stdout.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const path = entry.slice(3);
      if (!path) continue;
      let status: string;
      let renamedFrom: string | undefined;
      if (code === "??") status = "?";
      else if (code.includes("R") || code.includes("C")) {
        status = "R";
        // In -z format the ORIGINAL path follows as its own NUL-separated field.
        renamedFrom = parts[i + 1] || undefined;
        i += 1;
      } else if (code.includes("D")) status = "D";
      else if (code.includes("A")) status = "A";
      else if (code.includes("U")) status = "U";
      else status = "M";
      files.push({ path, status, renamedFrom });
    }
  } catch {
    /* not a repo, or git missing: empty list with whatever gitInfo saw */
  }
  return { branch: info?.branch, detached: info?.detached, files };
}

const DIFF_TRANSPORT_LIMIT = 512 * 1024;

/** Only what follows the first hunk counts: before it, "---" and "+++" name the file. */
function changedLines(diff: string): { additions: number; deletions: number } {
  const from = diff.search(/^@@/m);
  const lines = from < 0 ? [] : diff.slice(from).split("\n");
  return {
    additions: lines.filter((l) => l.startsWith("+")).length,
    deletions: lines.filter((l) => l.startsWith("-")).length,
  };
}

/**
 * Everything that changed in one file since the last commit, staged or not, or
 * a preview of a file git does not track. Read-only.
 */
export async function gitDiff(cwd: string, path: string): Promise<GitDiff> {
  for (const args of [
    ["diff", "--no-color", "HEAD", "--", path],
    // A repository with no commit yet has no HEAD to compare with.
    ["diff", "--no-color", "--staged", "--", path],
    ["diff", "--no-color", "--", path],
  ]) {
    try {
      const { stdout } = await exec("git", args, {
        cwd,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (!stdout.trim()) continue;
      if (/^Binary files /m.test(stdout)) {
        return { file: path, diff: "", binary: true, additions: 0, deletions: 0 };
      }
      const truncated = stdout.length > DIFF_TRANSPORT_LIMIT;
      return {
        file: path,
        diff: truncated ? stdout.slice(0, DIFF_TRANSPORT_LIMIT) : stdout,
        binary: false,
        truncated: truncated || undefined,
        ...changedLines(stdout),
      };
    } catch {
      /* try next */
    }
  }

  // Untracked file: show a bounded content preview instead of an empty diff.
  try {
    const abs = resolve(cwd, path);
    const file = Bun.file(abs);
    if (await file.exists()) {
      const size = file.size;
      if (size > 2 * 1024 * 1024) {
        return {
          file: path,
          diff: "",
          binary: false,
          truncated: true,
          additions: 0,
          deletions: 0,
          untracked: true,
        };
      }
      const text = await file.text();
      if (text.includes("\0")) {
        return { file: path, diff: "", binary: true, additions: 0, deletions: 0, untracked: true };
      }
      const truncated = text.length > DIFF_TRANSPORT_LIMIT;
      return {
        file: path,
        diff: truncated ? text.slice(0, DIFF_TRANSPORT_LIMIT) : text,
        binary: false,
        truncated: truncated || undefined,
        additions: text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0,
        deletions: 0,
        untracked: true,
      };
    }
  } catch {
    /* fall through */
  }
  return { file: path, diff: "", binary: false, additions: 0, deletions: 0 };
}

// ---------------------------------------------------------------------------
// Advisors
// ---------------------------------------------------------------------------

/**
 * Discover the advisor roster OMP would use for a project.
 *
 * Reads through OMP's own WATCHDOG discovery so the GUI shows exactly the
 * advisors the CLI would run, including precedence between project and user
 * configuration.
 */
export async function discoverAdvisors(cwd: string, agentDir: string): Promise<AdvisorConfig[]> {
  try {
    // Advisor discovery is not on the package root; it lives on the `advisor`
    // subpath, which the package exports explicitly via its `./*` mapping.
    // Using upstream's own walker means the GUI shows exactly the roster the
    // CLI would run, including project-over-user precedence.
    const advisorModule = await import("@oh-my-pi/pi-coding-agent/advisor/index");
    const discover = (advisorModule as any).discoverAdvisorConfigs;
    if (typeof discover !== "function") return [];

    // discoverAdvisorConfigs(cwd, agentDir?) -> { advisors, sharedInstructions }
    const res = await discover(cwd, agentDir);
    const list: any[] = Array.isArray(res) ? res : (res?.advisors ?? []);
    // `scope: subagent` (OMP 18.13+) attaches an advisor to advised subagents
    // only. The roster shown and applied here reviews the top-level session,
    // so those entries are not part of it.
    return list
      .filter((a) => a?.scope !== "subagent")
      .map((a, i) => normalizeAdvisor(a, i, "project"));
  } catch {
    // A malformed WATCHDOG file must never break opening a project; upstream
    // logs and skips, and so do we.
    return [];
  }
}

/** Convert an upstream `AdvisorConfig` into the product shape. */
function normalizeAdvisor(a: any, index: number, origin: AdvisorConfig["origin"]): AdvisorConfig {
  const name = String(a?.name ?? `Advisor ${index + 1}`);
  const { model, thinkingLevel } = fromOmpAdvisorSelector(
    typeof a?.model === "string" ? a.model : undefined,
  );
  return {
    id: `advisor:${name}`,
    name,
    enabled: a?.enabled !== false,
    model,
    thinkingLevel,
    tools: Array.isArray(a?.tools) ? a.tools.map(String) : undefined,
    instructions: typeof a?.instructions === "string" ? a.instructions : undefined,
    includeReasoning: typeof a?.includeReasoning === "boolean" ? a.includeReasoning : undefined,
    origin,
  };
}

/** Convert the product shape back into what OMP's advisor runtime expects. */
export function toOmpAdvisor(a: AdvisorConfig): Record<string, unknown> {
  const selector = toOmpAdvisorSelector(a.model, a.thinkingLevel);
  return {
    name: a.name,
    ...(selector ? { model: selector } : {}),
    ...(a.tools ? { tools: a.tools } : {}),
    ...(a.instructions ? { instructions: a.instructions } : {}),
    ...(a.includeReasoning !== undefined ? { includeReasoning: a.includeReasoning } : {}),
    enabled: a.enabled,
  };
}

// ---------------------------------------------------------------------------
// Project files (read-only, gitignore-aware)
// ---------------------------------------------------------------------------

/**
 * List project files for the Files panel. Uses git's index+untracked walk so
 * .gitignore is respected and node_modules never floods the panel; non-git
 * folders get a bounded filesystem walk instead.
 */
export async function listProjectFiles(
  cwd: string,
  query?: string,
  limit = 2_000,
): Promise<{ files: string[]; truncated: boolean }> {
  let files: string[] = [];
  try {
    const { stdout } = await exec("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd,
      timeout: 10_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    files = stdout.split("\0").filter(Boolean);
  } catch {
    // Not a git repo: shallow bounded walk, skipping dot/dependency dirs.
    try {
      const glob = new Bun.Glob("**/*");
      for await (const f of glob.scan({ cwd, onlyFiles: true, dot: false })) {
        if (/(^|\/)(node_modules|target|dist|build|\.git)\//.test(f)) continue;
        files.push(f);
        if (files.length >= limit * 2) break;
      }
    } catch {
      files = [];
    }
  }
  if (query) {
    const q = query.toLowerCase();
    files = files.filter((f) => f.toLowerCase().includes(q));
  }
  files.sort();
  const truncated = files.length > limit;
  return { files: truncated ? files.slice(0, limit) : files, truncated };
}

const FILE_PREVIEW_LIMIT = 512 * 1024;

/** Bounded read-only preview of one project file. */
export async function readProjectFile(
  cwd: string,
  file: string,
): Promise<{ file: string; content: string; binary: boolean; truncated: boolean }> {
  const empty = { file, content: "", binary: false, truncated: false };
  // Containment is checked on REAL paths: lexical prefix checks pass through
  // symlinks, and the caller-supplied cwd itself must resolve cleanly. The
  // engine additionally requires cwd to be an open project's root.
  const abs = resolve(cwd, file);
  try {
    const rootReal = realpathSync(resolve(cwd));
    if (!existsSync(abs)) return empty;
    if (!isInsideRoot(realpathSync(abs), rootReal)) return empty;
  } catch {
    return empty;
  }
  try {
    const f = Bun.file(abs);
    if (!(await f.exists())) return { file, content: "", binary: false, truncated: false };
    if (f.size > 4 * 1024 * 1024) return { file, content: "", binary: false, truncated: true };
    const text = await f.text();
    if (text.includes("\0")) return { file, content: "", binary: true, truncated: false };
    const truncated = text.length > FILE_PREVIEW_LIMIT;
    return {
      file,
      content: truncated ? text.slice(0, FILE_PREVIEW_LIMIT) : text,
      binary: false,
      truncated,
    };
  } catch {
    return { file, content: "", binary: false, truncated: false };
  }
}
