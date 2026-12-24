/**
 * Engine-wide state.
 *
 * Owns the read-only catalogue (models, providers, quotas, session discovery)
 * in the supervisor process, and delegates every live session to a dedicated
 * worker process via {@link WorkerSupervisor}.
 *
 * This is why `visibleSessionId !== runningSessionIds` is a normal state:
 * session lifetime is tied to a worker process, not to what the UI is showing.
 * Switching sessions in the sidebar never pauses, disposes, or aborts anything.
 */
import { join, resolve } from "node:path";
import {
  AuthApiUnavailableError,
  discoverAdvisors,
  discoverNestedTranscripts,
  discoverSessions,
  fetchProviderQuotas,
  forkSessionFile,
  integrateWorkspace,
  listDisabledProviderCauses,
  listModels,
  listProviders,
  loginNotice,
  newModelRegistry,
  type OAuthLoginIdentity,
  oauthLogin,
  ompAgentDir,
  openAuthStorage,
  providerAuthHealth,
  providerDisplayName,
  readSessionFileUsage,
  relocateProjectSessions,
  type SessionFileUsage,
  signOutProvider,
  storeApiKey,
  workspaceForPath,
  workspaceForSession,
} from "@orchestrator/omp-adapter";
import {
  type AdvisorConfig,
  CALLED_OFF,
  type DiscoveredSession,
  type ModelInfo,
  type ProductEvent,
  type ProviderInfo,
  type ProviderQuota,
  type ResponsePayloads,
  type SessionLaunchConfig,
  type SessionSummary,
  type UsageBreakdown,
} from "@orchestrator/protocol";
import { type AuthLifecycleEvent, createLoginController, type LoginController } from "./auth-login";
import { appSupportDir, logger } from "./logging";
import { RequestLanes } from "./request-lanes";
import { UsageIndex } from "./usage-index";
import { type TestProvider, type WorkerSpawnEnv, WorkerSupervisor } from "./worker/supervisor";

export interface RuntimeManagerOptions {
  agentDir?: string;
  emit: (event: ProductEvent) => void;
  /** Test hook: disable MCP/LSP in workers and auto-approve tools. */
  testMode?: boolean;
  /** Test hook: provider registrations injected into each worker. */
  workerEnv?: WorkerSpawnEnv;
}

export class RuntimeManager {
  readonly #opts: RuntimeManagerOptions;
  readonly #usageIndex = new UsageIndex();
  readonly #agentDir: string;
  readonly lanes = new RequestLanes();
  #supervisor!: WorkerSupervisor;

  #authStorage: unknown;
  #modelRegistry: unknown;
  #modelsCache: ModelInfo[] | null = null;
  /** Settles when no refresh of the catalogue is under way any more. */
  #refreshing: Promise<unknown> = Promise.resolve();

  constructor(opts: RuntimeManagerOptions) {
    this.#opts = opts;
    this.#agentDir = opts.agentDir ?? ompAgentDir();
  }

  get agentDir(): string {
    return this.#agentDir;
  }

  async init(): Promise<void> {
    // The supervisor process only READS OMP state (catalogue, session list).
    // It never creates an AgentSession, so process-global initializers such as
    // the memoized Settings singleton are never engaged here.
    this.#authStorage = await openAuthStorage(this.#agentDir);
    this.#modelRegistry = newModelRegistry(this.#authStorage as never);
    void (this.#modelRegistry as any)?.refreshInBackground?.();
    this.#refreshing = Promise.resolve(
      (this.#modelRegistry as any)?.awaitBackgroundRefresh?.(),
    ).catch(() => {}); // discovery failed outright; the bundled catalogue stands

    this.#supervisor = new WorkerSupervisor({
      agentDir: this.#agentDir,
      testMode: this.#opts.testMode,
      env: this.#opts.workerEnv ?? { testProviders: envTestProviders() },
      emit: (e) => this.#onSessionEvent(e),
    });

    // Non-blocking: the persisted usage index loads off the startup path.
    setTimeout(() => {
      try {
        this.#usageIndex.load();
      } catch {
        /* index rebuilds via reindex */
      }
    }, 0);
  }

  // -------------------------------------------------------------------------
  // Catalogue (read-only, supervisor process)
  // -------------------------------------------------------------------------

  async models(refresh = false): Promise<ModelInfo[]> {
    if (refresh) await this.#refresh();
    if (!this.#modelsCache) {
      // Let discovery settle FIRST. `refreshInBackground()` in init() is
      // fire-and-forget, and the UI asks for the catalogue the instant the
      // engine reports ready — so this used to snapshot the bundled catalogue
      // mid-flight and then cache it forever. Every model the provider
      // announced after the pinned OMP release (a new GPT or Claude, or the
      // account-scoped Codex list) stayed invisible until the app was restarted
      // into a luckier race. The same goes for a refresh another view asked for.
      //
      // Bounded, because discovery talks to every configured provider: one
      // unreachable endpoint must not hold the model picker empty. On timeout
      // the bundled catalogue is served but NOT cached, so the next call
      // retries instead of freezing the incomplete list in place.
      const settled = await this.#catalogueSettled();
      const models = listModels(this.#modelRegistry as never, this.#authStorage as never);
      if (!settled) return models;
      this.#modelsCache = models;
    }
    return this.#modelsCache;
  }

  /**
   * Read the catalogue again, one refresh at a time: one that began before a
   * sign-in and ended after it would take the new models away again.
   */
  #refresh(): Promise<unknown> {
    // Whoever asks from now on waits for the new list.
    this.#modelsCache = null;
    this.#refreshing = this.#refreshing.then(async () => {
      try {
        await (this.#modelRegistry as any)?.refresh?.();
      } catch {
        /* keep last-known-good catalogue rather than emptying the picker */
      }
      this.#modelsCache = null;
    });
    return this.#refreshing;
  }

  /** True when no refresh is under way; false when it outran its budget. */
  async #catalogueSettled(timeoutMs = 8_000): Promise<boolean> {
    const timer = Promise.withResolvers<false>();
    const handle = setTimeout(() => timer.resolve(false), timeoutMs);
    try {
      return await Promise.race([this.#refreshing.then(() => true), timer.promise]);
    } finally {
      clearTimeout(handle);
    }
  }

  async providers(): Promise<ProviderInfo[]> {
    const out = listProviders(await this.models(), this.#authStorage as never);
    // Say why a stored login does not work (its grant expired, or this app
    // cannot open it), so the UI does not call the provider never connected.
    // Not for a paused provider: signing in again would change nothing there.
    try {
      const causes = await listDisabledProviderCauses(this.#authStorage as never, this.#agentDir);
      for (const p of out) {
        if (!p.authenticated && !p.pausedReason) p.disabledCause = causes.get(p.name);
      }
    } catch {
      /* tombstones are advisory; the list itself must never fail over them */
    }
    return out;
  }

  /** Provider subscription/quota, only what OMP itself reports. */
  async quotas(): Promise<ProviderQuota[]> {
    return fetchProviderQuotas(this.#authStorage as never);
  }

  // -------------------------------------------------------------------------
  // Discovery
  // -------------------------------------------------------------------------

  async discoverSessions(projectPath?: string): Promise<DiscoveredSession[]> {
    // OMP groups by tool cwd. Managed worktrees retain logical project grouping.
    const found = await discoverSessions();
    const open = this.#supervisor.openSessionPaths();
    const requested = projectPath
      ? workspaceForPath(projectPath, join(appSupportDir(), "worktrees")).projectPath
      : undefined;
    for (const session of found) {
      const workspace = workspaceForPath(session.cwd, join(appSupportDir(), "worktrees"));
      session.projectPath = workspace.projectPath;
      session.workspaceMode = workspace.workspaceMode;
      session.openInThisApp = open.has(session.path);
    }
    return requested ? found.filter((session) => session.projectPath === requested) : found;
  }

  /**
   * Re-home persisted sessions after their project folder moved on disk.
   * Sessions with a live worker are skipped — the single-writer rule that
   * guards resume applies to relocation too.
   */
  relocateSessions(
    fromCwd: string,
    toCwd: string,
  ): Promise<{ moved: Array<{ from: string; to: string }>; skipped: string[]; errors: string[] }> {
    // One at a time: asked twice, the second finds the files already moved.
    return this.lanes.run("sessions.relocate", () =>
      relocateProjectSessions(fromCwd, toCwd, this.#supervisor.openSessionPaths()),
    );
  }

  async projectAdvisors(projectPath: string): Promise<AdvisorConfig[]> {
    return discoverAdvisors(projectPath, this.#agentDir);
  }

  // -------------------------------------------------------------------------
  // Provider onboarding
  // -------------------------------------------------------------------------

  /** Login controllers with outstanding UI prompts, keyed by promptId. */
  readonly #loginControllers = new Map<string, LoginController>();
  /** The sign-in under way for each provider. */
  readonly #logins = new Map<string, LoginController>();

  /**
   * Sign-in through OMP's own flow (AuthStorage.login, pi-ai).
   *
   * The engine never opens a browser: `onAuth` surfaces the authorization URL
   * as a lifecycle event and the host opens it. Questions from the flow (API
   * keys, paste-code fallback) are bridged to the UI as "prompt" lifecycle
   * events and answered via {@link answerLoginPrompt}. Secrets never transit
   * logs — prompt answers ride requests, which are not logged.
   *
   * `apiKey` short-circuits the flow for providers with no login at all:
   * the key is stored directly through OMP's credential store, the same shape
   * `AuthStorage.login` itself stores for key-returning flows.
   */
  async login(
    provider: string,
    emitLifecycle: (e: AuthLifecycleEvent) => void,
    apiKey?: string,
  ): Promise<ResponsePayloads["providers.login"]> {
    const auth: any = this.#authStorage;
    try {
      if (apiKey !== undefined) {
        const key = apiKey.trim();
        if (!key) {
          throw Object.assign(new Error("The API key is empty."), { kind: "auth" });
        }
        try {
          await storeApiKey(auth, provider, key);
        } catch (e) {
          if (e instanceof AuthApiUnavailableError) {
            throw Object.assign(new Error("This OMP build does not expose credential storage."), {
              kind: "auth",
            });
          }
          throw e;
        }
        await this.#refresh();
        emitLifecycle({ type: "engine.auth", provider, status: "done" });
        return { ok: true, message: "API key saved." };
      }

      const login = oauthLogin(auth);
      if (!login) {
        throw Object.assign(
          new Error(
            "This OMP build does not expose a programmatic sign-in flow. Run `omp` once in a terminal; The Orchestrator reuses those credentials.",
          ),
          { kind: "auth" },
        );
      }

      const controller = createLoginController(provider, (e) => {
        if (e.status === "prompt" && e.promptId) {
          this.#loginControllers.set(e.promptId, controller);
        }
        emitLifecycle(e);
      });
      const earlier = this.#logins.get(provider);
      this.#logins.set(provider, controller);
      try {
        if (earlier) {
          // Both would wait for the browser on the same port, so the older one
          // ends, and gets a moment to let go of it.
          earlier.cancel();
          await Bun.sleep(50);
        }
        const loginPromise = login(provider, controller.ctrl) as Promise<
          OAuthLoginIdentity | undefined
        >;
        // When `failure` wins the race, OMP's own rejection is a wrapped
        // cancellation — observe it so it never surfaces as unhandled.
        loginPromise.catch(() => {});
        const identity = await Promise.race([loginPromise, controller.failure]);
        await this.#refresh();
        emitLifecycle({ type: "engine.auth", provider, status: "done" });
        if (identity?.accessOff) {
          // The login is stored but serves nothing, so what the provider does
          // with prompts is not the thing to read now.
          return {
            ok: true,
            message: `Signed in to ${providerDisplayName(provider)}, but the permission to use its models was not given. Sign in again and allow it.`,
          };
        }
        return {
          ok: true,
          message: identity?.email ? `Connected as ${identity.email}.` : "Connected.",
          notice: loginNotice(provider),
        };
      } catch (e) {
        throw new Error(controller.scrub(String((e as Error)?.message ?? e)));
      } finally {
        for (const [id, c] of this.#loginControllers) {
          if (c === controller) this.#loginControllers.delete(id);
        }
        if (this.#logins.get(provider) === controller) this.#logins.delete(provider);
      }
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      emitLifecycle({ type: "engine.auth", provider, status: "failed", message });
      throw Object.assign(
        new Error(
          message === CALLED_OFF.signIn
            ? message
            : `Sign-in with ${providerDisplayName(provider)} failed: ${message}`,
        ),
        { kind: "auth" },
      );
    }
  }

  /** Deliver a UI answer to a login prompt. False when the prompt is stale. */
  answerLoginPrompt(promptId: string, answer: string | undefined, cancel: boolean): boolean {
    const controller = this.#loginControllers.get(promptId);
    if (!controller) return false;
    this.#loginControllers.delete(promptId);
    return controller.answerPrompt(promptId, answer, cancel);
  }

  /** Stop a sign-in that is under way. False when there is none. */
  cancelLogin(provider: string): boolean {
    const controller = this.#logins.get(provider);
    controller?.cancel();
    return controller !== undefined;
  }

  /**
   * Sign a provider out through OMP's own store.
   *
   * The store is shared with the CLI, so this signs out `omp` too — the UI
   * says so before asking. Credentials supplied by environment variables are
   * not stored and survive removal; the message reports that honestly instead
   * of pretending the provider is gone.
   */
  async logout(provider: string): Promise<ResponsePayloads["providers.logout"]> {
    let signOutError: string | undefined;
    try {
      ({ signOutError } = await signOutProvider(this.#authStorage as never, provider));
    } catch (e) {
      if (!(e instanceof AuthApiUnavailableError)) throw e;
      throw Object.assign(
        new Error(
          "This OMP build does not expose credential removal. Run `omp logout` in a terminal.",
        ),
        { kind: "auth" },
      );
    }
    await this.#refresh();
    const still = (await this.providers()).find((p) => p.name === provider);
    const name = still?.displayName ?? provider;
    const removed = still?.authenticated
      ? `Stored credentials removed, but ${name} is still configured via ${still.credentialSource ?? "the environment"}.`
      : `Disconnected ${name}.`;
    if (signOutError === undefined) return { ok: true, message: removed };
    logger.warn("auth", `${provider} did not confirm the sign-out`, { reason: signOutError });
    return {
      ok: true,
      message: `${removed} ${name} did not confirm the sign-out, so it may still list this app as connected.${
        still?.manageUrl ? ` Check at ${still.manageUrl}` : ""
      }`,
    };
  }

  // -------------------------------------------------------------------------
  // Sessions (delegated to worker processes)
  // -------------------------------------------------------------------------

  /**
   * The provider auth gate.
   *
   * Refuses any action that would run inference through a provider with no
   * usable credentials. This exists because a dead OAuth grant does NOT mean
   * requests fail: OMP falls back to the stale access token, and Anthropic
   * has been observed accepting it while silently billing the org's prepaid
   * API credits instead of the subscription (2026-08-25 incident). Failing
   * loudly here is the only place the product can make that impossible.
   *
   * Providers authenticated via API key or env var pass: explicit per-token
   * billing the user set up themselves is allowed. Test-double providers
   * registered through workerEnv are exempt — their keys live only in the
   * worker's registry, which this storage cannot see.
   */
  async assertProvidersUsable(modelKeys: Array<string | undefined>, action: string): Promise<void> {
    const testProviders = this.#opts.workerEnv?.testProviders ?? envTestProviders() ?? [];
    const exempt = new Set(testProviders.map((p) => p.name));
    const providers = new Set<string>();
    for (const key of modelKeys) {
      if (!key) continue;
      const i = key.indexOf("/");
      // A bare model id carries no provider to check; the worker's own
      // resolution decides, and the prompt-time gate re-checks with the
      // resolved key it announces at boot.
      if (i <= 0) continue;
      const provider = key.slice(0, i);
      if (!exempt.has(provider)) providers.add(provider);
    }
    for (const provider of providers) {
      const health = await providerAuthHealth(this.#authStorage as never, provider, this.#agentDir);
      if (health.usable) continue;
      const name = providerDisplayName(provider);
      if (health.pausedReason) {
        // Signing in again would not help, so do not send anyone to do it.
        throw Object.assign(
          new Error(
            `${name} is switched off: ${health.pausedReason} Choose a model from another provider.`,
          ),
          { kind: "auth", provider },
        );
      }
      const expired = /expired|refresh|revoked/i.test(health.disabledCause ?? "");
      throw Object.assign(
        new Error(
          `${
            expired ? `Your ${name} sign-in has expired.` : `${name} has no usable credentials.`
          } ${action} is blocked so requests cannot silently bill API credits. ` +
            // A terminal sign-in would be stored in the same form again.
            `Reconnect ${name} in Settings → Providers${
              health.sealed ? "" : ` (or \`omp login ${provider}\`)`
            }, then try again.`,
        ),
        {
          kind: "auth",
          provider,
          ...(health.disabledCause ? { detail: health.disabledCause } : {}),
        },
      );
    }
  }

  /** Prompt-time gate for a live session, keyed off its announced model. */
  async assertSessionProvidersUsable(sessionId: string): Promise<void> {
    const s = this.list().find((x) => x.sessionId === sessionId);
    await this.assertProvidersUsable([s?.model], "Sending this message");
  }

  async create(config: SessionLaunchConfig): Promise<SessionSummary> {
    await this.assertProvidersUsable(
      [config.model, ...(config.advisors ?? []).filter((a) => a.enabled).map((a) => a.model)],
      "Starting this session",
    );
    return this.#supervisor.create(config);
  }

  list(): SessionSummary[] {
    return this.#supervisor.list();
  }

  has(sessionId: string): boolean {
    return this.#supervisor.has(sessionId);
  }

  activeCount(): number {
    return this.#supervisor.activeCount();
  }

  withWorkspaceStopped<T>(paths: string[], operation: () => Promise<T>): Promise<T> {
    return this.#supervisor.withWorkspaceStopped(paths, operation);
  }

  async integrateWorkspace(path: string) {
    const storage = join(appSupportDir(), "worktrees");
    const workspace = workspaceForPath(path, storage);
    return this.withWorkspaceStopped([workspace.workspacePath, workspace.projectPath], () =>
      integrateWorkspace(path, storage),
    );
  }

  /** Wait until the session's workspace is not being shipped or integrated. */
  workspaceFree(sessionId: string): Promise<void> {
    return this.#supervisor.workspaceFree(sessionId);
  }

  /** What is known of a session, also after its worker has stopped. */
  summary(sessionId: string): SessionSummary | undefined {
    return this.#supervisor.summary(sessionId);
  }

  /** Forward a session-scoped request to the owning worker. */
  route<T = unknown>(sessionId: string, type: string, payload: unknown): Promise<T> {
    return this.#supervisor.route<T>(sessionId, type, payload);
  }

  close(sessionId: string): Promise<void> {
    // Deliberately does NOT clear the session's rows from the usage index:
    // closing a session is a UI action; the tokens were still spent.
    this.#supervisor.noteClosing(sessionId);
    return this.lanes.interrupt(sessionId, () => this.#supervisor.close(sessionId));
  }

  async shutdown(): Promise<void> {
    // Flush BEFORE worker teardown: if the host loses patience and kills the
    // process mid-shutdown, the debounced usage records must already be on
    // disk — they are the one thing here that cannot be rebuilt.
    this.#usageIndex.flush();
    for (const login of this.#logins.values()) login.cancel();
    await this.#supervisor?.shutdown();
    // Workers may have shared final records while they drained.
    this.#usageIndex.flush();
  }

  /** End what a shutdown that is under way has not ended yet, without asking. */
  killWorkers(): void {
    this.#supervisor?.killWorkers();
  }

  // -------------------------------------------------------------------------
  // Usage
  // -------------------------------------------------------------------------

  /**
   * Mirror worker usage into the engine-wide index.
   *
   * Workers emit full breakdowns; the index keeps raw records so the Usage
   * centre can filter and re-aggregate without asking every worker again.
   */
  #onSessionEvent(e: ProductEvent): void {
    if (e.type === "session.persisted") {
      this.#supervisor.noteSessionPersisted(e.sessionId, e.ompSessionPath, e.ompSessionId);
    }
    if (e.type === "session.state") {
      this.#supervisor.noteRunState(e.sessionId, e.runState);
    }
    if (e.type === "session.finished") {
      this.#supervisor.noteRunState(e.sessionId, e.runState);
      // Reconcile this one session against its persisted file: upgrades the
      // live counters to omp-session authority without waiting for a manual
      // reindex. Single-file streaming read; failures never affect the turn.
      this.#reconcileLater(e.sessionId);
    }
    if (e.type === "advisor.review" && !e.active) {
      // Capture each review round as its nested transcripts settle, including
      // incomplete rounds that do not produce a published answer.
      this.#reconcileLater(e.sessionId);
    }
    if (e.type === "usage.records") {
      // Mirror worker records into the persistent engine-wide index. It
      // rejects cumulative advisor snapshots itself — see isSupersededSnapshot.
      const summary = this.list().find((session) => session.sessionId === e.sessionId);
      this.#usageIndex.ingest(
        summary
          ? e.records.map((record) => ({ ...record, projectId: summary.projectId }))
          : e.records,
      );
    }
    this.#opts.emit(e);
  }

  usageIndex(): UsageIndex {
    return this.#usageIndex;
  }

  /**
   * Fork a session file with upstream semantics and open the fork as a new
   * live session in its own worker. The source is only read, never mutated.
   */
  async fork(opts: {
    sourcePath: string;
    projectPath: string;
    title?: string;
    model?: string;
    thinkingLevel?: string;
    advisors?: SessionLaunchConfig["advisors"];
  }): Promise<SessionSummary> {
    const workspace = await workspaceForSession(
      opts.sourcePath,
      opts.projectPath,
      join(appSupportDir(), "worktrees"),
    );
    const forked = await forkSessionFile(
      opts.sourcePath,
      workspace.workspacePath,
      this.#agentDir,
      opts.title,
    );
    if (!forked.path) {
      throw Object.assign(new Error("Fork produced no session file."), {
        kind: "session-corruption",
      });
    }
    return this.create({
      projectPath: workspace.projectPath,
      title: opts.title,
      model: opts.model,
      thinkingLevel: opts.thinkingLevel,
      advisors: opts.advisors ?? [],
      resumeSessionPath: forked.path,
    });
  }

  /**
   * Reconcile a live session's persisted usage in the background. Never
   * awaited by an event handler: a slow disk must not stall the event stream,
   * and a failure here is a stale number, not a broken turn.
   */
  #reconcileLater(sessionId: string): void {
    const s = this.list().find((x) => x.sessionId === sessionId);
    if (!s?.ompSessionPath) return;
    void this.#reconcileSessionFile(s.ompSessionPath, s.title).catch(() => {});
  }

  /**
   * Bring one session's persisted usage into the index at `omp-session`
   * authority: the parent transcript plus the advisor and subagent
   * transcripts nested beside it. Streaming reads; failures never affect the
   * turn that triggered them.
   */
  async #reconcileSessionFile(path: string, fallbackTitle?: string): Promise<number> {
    const usage = await readSessionFileUsage(path);
    if (!usage) return 0;
    const title = usage.title ?? fallbackTitle;
    const projectId = workspaceForPath(usage.cwd, join(appSupportDir(), "worktrees")).projectPath;
    let indexed = this.#usageIndex.ingest(
      usage.records.map((r) => ({ ...r, sessionTitle: title, projectId })),
    );
    if (!usage.ompSessionId) return indexed;
    for (const n of await discoverNestedTranscripts(path)) {
      const advisor =
        n.actorType === "advisor"
          ? usage.advisorIdentities.get(n.actorId.slice("advisor:".length))
          : undefined;
      const nestedUsage = await readSessionFileUsage(n.path, {
        actorType: n.actorType,
        actorId: advisor ? `advisor:${advisor.id}` : n.actorId,
        actorName: advisor?.name ?? n.actorName,
        ompSessionId: usage.ompSessionId,
        projectId,
      });
      if (!nestedUsage) continue;
      indexed += this.#usageIndex.ingest(
        nestedUsage.records.map((r) => ({ ...r, sessionTitle: title })),
      );
    }
    return indexed;
  }

  /**
   * Rebuild the usage index from OMP's persisted session files. Authoritative
   * (`omp-session` source outranks live counters); global responseId identity
   * makes re-running this idempotent and fork-safe.
   *
   * Walks the nested advisor and subagent transcripts too. They are the only
   * record of what those actors spent — the parent transcript's toolResult
   * rows carry no usage — and OMP's own session listing cannot see them.
   */
  async reindexUsage(): Promise<{ indexed: number; durationMs: number }> {
    const startedAt = Date.now();
    let indexed = 0;
    /** Parent identity by session-file path, for attributing nested rows. */
    const parents = new Map<
      string,
      Pick<SessionFileUsage, "ompSessionId" | "cwd" | "title" | "advisorIdentities">
    >();
    const sessions = await discoverSessions(undefined);
    for (const s of sessions) {
      const usage = await readSessionFileUsage(s.path);
      if (!usage) continue;
      const projectId = workspaceForPath(usage.cwd, join(appSupportDir(), "worktrees")).projectPath;
      parents.set(resolve(s.path), { ...usage, cwd: projectId });
      // Carry the parsed title so "By session" can show a name, not an id.
      const records = usage.records.map((record) => ({
        ...record,
        projectId,
        sessionTitle: usage.title ?? record.sessionTitle,
      }));
      indexed += this.#usageIndex.ingest(records);
    }
    const nested = await discoverNestedTranscripts();
    for (const n of nested) {
      const parent = parents.get(resolve(n.parentPath));
      if (!parent?.ompSessionId) continue;
      const advisor =
        n.actorType === "advisor"
          ? parent.advisorIdentities.get(n.actorId.slice("advisor:".length))
          : undefined;
      const usage = await readSessionFileUsage(n.path, {
        actorType: n.actorType,
        actorId: advisor ? `advisor:${advisor.id}` : n.actorId,
        actorName: advisor?.name ?? n.actorName,
        ompSessionId: parent.ompSessionId,
        projectId: parent.cwd,
      });
      if (!usage) continue;
      indexed += this.#usageIndex.ingest(
        parent.title
          ? usage.records.map((r) => ({ ...r, sessionTitle: parent.title }))
          : usage.records,
      );
    }
    const durationMs = Date.now() - startedAt;
    logger.info("usage-index", `reindexed ${sessions.length} sessions`, {
      indexed,
      nested: nested.length,
      durationMs,
    });
    return { indexed, durationMs };
  }

  async sessionUsage(sessionId: string): Promise<UsageBreakdown> {
    const res = await this.route<{ breakdown: UsageBreakdown }>(sessionId, "usage.session", {
      sessionId,
    });
    return res.breakdown;
  }

  workerStats(): ReturnType<WorkerSupervisor["workerStats"]> {
    return this.#supervisor.workerStats();
  }
}

/**
 * Test-only provider injection.
 *
 * Lets the PACKAGED smoke test drive a real session against a local mock
 * provider, so packaging can be verified end to end without spending API
 * credit. An env var that registers an arbitrary provider endpoint is an
 * exfiltration channel if anything persistent (e.g. a prompt-injected agent
 * running launchctl setenv) can set it — so the Tauri shell scrubs it from
 * the engine's environment at spawn. Only direct spawns (tests, the packaged
 * smoke script) can reach this hook.
 */
function envTestProviders(): TestProvider[] | undefined {
  const raw = process.env.ORCHESTRATOR_TEST_PROVIDERS;
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
