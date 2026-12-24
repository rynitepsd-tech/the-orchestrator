/**
 * Settings, a page in the main column.
 *
 * General (theme, notifications), Presets, Providers (connection state and
 * sign-in through OMP's own flow), MCP (per-session server status), Engine
 * (versions, workers, diagnostics) and About (updates).
 */

import type { ProviderInfo, ResponsePayloads, RunState } from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import type { JSX, ReactNode, RefObject } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { engine } from "../engine-client";
import { effortName, modelLabel, modelMissing } from "../lib/models";
import type { SessionPreset } from "../lib/prefs";
import { checkForUpdates, installUpdate } from "../lib/updater";
import {
  providerLabel,
  runStateLabel,
  type SettingsSection,
  signInExpired,
  useStore,
} from "../store";
import {
  AlertIcon,
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  CloseIcon,
  CopyIcon,
  CpuIcon,
  ExpandIcon,
  ExternalIcon,
  HourglassIcon,
  type IconComponent,
  InfoIcon,
  KeyIcon,
  LayersIcon,
  MonitorIcon,
  MoonIcon,
  PlugIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  SlidersIcon,
  SunIcon,
  TrashIcon,
} from "./icons";
import { PresetForm } from "./PresetForm";
import { CopyButton } from "./ui/CopyButton";
import { OrbitMark, ProviderIcon } from "./ui/marks";

const SECTIONS: Array<{ id: SettingsSection; label: string; Icon: IconComponent }> = [
  { id: "general", label: "General", Icon: SlidersIcon },
  { id: "presets", label: "Presets", Icon: LayersIcon },
  { id: "providers", label: "Providers", Icon: KeyIcon },
  { id: "mcp", label: "MCP", Icon: PlugIcon },
  { id: "engine", label: "Engine", Icon: CpuIcon },
  { id: "about", label: "About", Icon: InfoIcon },
];

const errorText = (e: unknown): string => String((e as { message?: string })?.message ?? e);

export function Settings({ onClose }: { onClose: () => void }): JSX.Element {
  const section = useStore((s) => s.settingsSection);
  const openSettings = useStore((s) => s.openSettings);
  const signInBroken = useStore((s) => s.providers.some(needsSignIn));
  const updateReady = useStore((s) => Boolean(s.updateAvailable));
  const pageRef = useRef<HTMLDivElement>(null);
  /** Leaves a sub-page (the preset editor); undefined when there is none. */
  const backRef = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    pageRef.current?.scrollTo({ top: 0 });
  }, [section]);

  // On the document, so Escape works with nothing focused. Popovers and dialogs
  // stop the event before it gets here. App has a window-level Escape for every
  // page, which would close this one straight from a text field or the preset
  // editor, so whatever is handled here must not reach it.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const st = useStore.getState();
      // These sit on top of the page and App closes them.
      if (st.paletteOpen || st.renameTarget || st.newSessionOpen || st.quitConfirm) return;
      e.stopPropagation();
      // An open menu normally has the focus and never lets Escape out. If focus
      // is elsewhere, the page underneath still is not the thing to close.
      if (document.querySelector(".popover, .modal")) return;
      const el = e.target as HTMLElement;
      if (el.matches?.('textarea, input:not([type="checkbox"])')) el.blur();
      else (backRef.current ?? closeRef.current)();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const notes: Partial<Record<SettingsSection, { tone: string; text: string }>> = {
    providers: signInBroken
      ? { tone: "attention", text: "A provider needs you to sign in again" }
      : undefined,
    about: updateReady ? { tone: "update", text: "An update is available" } : undefined,
  };

  return (
    <div className="settings" ref={pageRef}>
      <div className="settings-inner">
        <nav className="settings-nav" aria-label="Settings sections">
          {SECTIONS.map(({ id, label, Icon }) => {
            const note = notes[id];
            return (
              <button
                key={id}
                type="button"
                className={`settings-nav-item${section === id ? " on" : ""}`}
                aria-current={section === id ? "page" : undefined}
                title={note?.text}
                // On the section already open, it leads back out of a sub-page.
                onClick={() => (section === id ? backRef.current?.() : openSettings(id))}
              >
                <Icon size={15} />
                {label}
                {note && <span className={`dot ${note.tone}`} />}
              </button>
            );
          })}
        </nav>
        <div className="settings-body">
          {section === "general" && <General />}
          {section === "presets" && <Presets backRef={backRef} />}
          {section === "providers" && (
            <>
              <SectionHead title="Providers" />
              <Providers />
            </>
          )}
          {section === "mcp" && <Mcp />}
          {section === "engine" && <Engine />}
          {section === "about" && <About />}
        </div>
      </div>
    </div>
  );
}

// --- layout pieces ---------------------------------------------------------

function SectionHead({
  title,
  children,
  actions,
}: {
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}): JSX.Element {
  return (
    <div className="set-head">
      <div className="set-head-row">
        <h2>{title}</h2>
        {actions}
      </div>
      {children && <p>{children}</p>}
    </div>
  );
}

/** Refreshing often changes nothing on screen, so the icon turns to show it ran. */
function RefreshButton({ onRefresh }: { onRefresh: () => Promise<void> }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    await Promise.all([onRefresh(), new Promise((done) => setTimeout(done, 600))]);
    setBusy(false);
  };
  return (
    <button
      type="button"
      className={`btn${busy ? " set-refreshing" : ""}`}
      aria-busy={busy}
      onClick={() => void run()}
    >
      <RefreshIcon size={13} />
      Refresh
    </button>
  );
}

/** A titled list of rows: one hairline box, rules between the rows. */
function Group({
  title,
  hint,
  children,
}: {
  title?: string;
  hint?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="set-group" aria-label={title}>
      {title && (
        <div className="set-group-head">
          <h3>{title}</h3>
          {hint && <p>{hint}</p>}
        </div>
      )}
      <div className="set-rows">{children}</div>
    </section>
  );
}

/** What a setting is on the left, the control for it on the right. */
function Row({
  label,
  hint,
  children,
  toggle,
}: {
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
  /** The control is a switch: the whole row flips it. */
  toggle?: boolean;
}): JSX.Element {
  const Tag = toggle ? "label" : "div";
  return (
    <Tag className="set-row">
      <span className="set-row-text">
        <span className="set-row-label">{label}</span>
        {hint && <span className="set-row-hint">{hint}</span>}
      </span>
      {children}
    </Tag>
  );
}

/** A fact rather than a setting: one line, value on the right. */
function Fact({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="set-row set-fact">
      <span className="set-row-label">{label}</span>
      <span className="set-fact-value num">{children}</span>
    </div>
  );
}

// --- general ---------------------------------------------------------------

const THEMES = [
  { id: "system", label: "System", Icon: MonitorIcon },
  { id: "light", label: "Light", Icon: SunIcon },
  { id: "dark", label: "Dark", Icon: MoonIcon },
] as const;

function General(): JSX.Element {
  const prefs = useStore((s) => s.prefs);
  const updatePrefs = useStore((s) => s.updatePrefs);

  return (
    <>
      <SectionHead title="General" />
      <Group title="Appearance">
        <Row label="Theme" hint="System follows the appearance set in macOS.">
          <fieldset className="segmented set-theme" aria-label="Theme">
            {THEMES.map(({ id, label, Icon }) => (
              <button
                key={id}
                type="button"
                className={`seg${prefs.theme === id ? " on" : ""}`}
                aria-pressed={prefs.theme === id}
                onClick={() => updatePrefs({ theme: id })}
              >
                <Icon size={14} />
                {label}
              </button>
            ))}
          </fieldset>
        </Row>
      </Group>

      <Group title="Notifications">
        <Row
          toggle
          label="Notify when an agent finishes"
          hint="The only notification the app sends, and only when you are not already looking at that session."
        >
          <input
            type="checkbox"
            role="switch"
            aria-checked={prefs.notifications.completion}
            checked={prefs.notifications.completion}
            onChange={(e) => updatePrefs({ notifications: { completion: e.target.checked } })}
          />
        </Row>
      </Group>

      <Group title="Window">
        <Row label="Close the window" hint="Hides it. Every session keeps running.">
          <span className="kbd">⌘W</span>
        </Row>
        <Row label="Quit" hint="Ends the app. Asks first when a session is still running.">
          <span className="kbd">⌘Q</span>
        </Row>
      </Group>
    </>
  );
}

// --- presets ---------------------------------------------------------------

function Presets({ backRef }: { backRef: RefObject<(() => void) | undefined> }): JSX.Element {
  const prefs = useStore((s) => s.prefs);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const models = useStore((s) => s.models);
  const addPreset = useStore((s) => s.addPreset);
  const removePreset = useStore((s) => s.removePreset);
  const renamePreset = useStore((s) => s.renamePreset);
  // Name of the preset being edited, or "" for a brand-new one, or null.
  const [editing, setEditing] = useState<string | null>(null);
  /** The one last opened: its button takes the focus back when the editor closes. */
  const [opened, setOpened] = useState<string>();
  const editorRef = useRef<HTMLDivElement>(null);

  const open = (name: string) => {
    setOpened(name);
    setEditing(name);
  };

  // The editor replaces the list, so start at its top and take the focus along.
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (editing === null || !el) return;
    el.closest(".settings")?.scrollTo({ top: 0 });
    if (!el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [editing]);

  useEffect(() => {
    backRef.current = editing === null ? undefined : () => setEditing(null);
    return () => {
      backRef.current = undefined;
    };
  }, [editing, backRef]);

  const save = (original: string) => (p: SessionPreset) => {
    if (original && original !== p.name) renamePreset(original, p);
    else addPreset(p);
    setOpened(p.name);
    setEditing(null);
  };

  if (editing !== null) {
    return (
      <div ref={editorRef} className="set-editor" tabIndex={-1}>
        <button type="button" className="set-back" onClick={() => setEditing(null)}>
          <ChevronLeftIcon size={14} />
          Presets
        </button>
        <SectionHead title={editing ? "Edit preset" : "New preset"} />
        <PresetForm
          models={models}
          initial={prefs.presets.find((p) => p.name === editing)}
          onSave={save(editing)}
          onCancel={() => setEditing(null)}
        />
      </div>
    );
  }

  // The home screen starts the first preset when the default is gone; mark what
  // will really be used.
  const defaultName = (
    prefs.presets.find((p) => p.name === prefs.defaultPreset) ?? prefs.presets[0]
  )?.name;

  return (
    <>
      <SectionHead
        title="Presets"
        actions={
          <button type="button" className="btn" autoFocus={opened === ""} onClick={() => open("")}>
            <PlusIcon size={14} />
            New preset
          </button>
        }
      >
        One-click session templates: a primary model plus advisors. Keep at least two, a deep one
        and a quick one. They are stored in this app and never change your OMP config.
      </SectionHead>

      <Group>
        {prefs.presets.length === 0 && (
          <div className="empty">No presets yet. Create one to start sessions faster.</div>
        )}
        {prefs.presets.map((p) => {
          const advisors = p.advisors.filter((a) => a.enabled);
          return (
            <div key={p.name} className="set-row set-preset">
              <div className="set-row-text">
                <span className="set-preset-name">
                  <span className="truncate" title={p.name}>
                    {p.name}
                  </span>
                  {defaultName === p.name && (
                    <span className="chip" title="New sessions start with this preset">
                      Default
                    </span>
                  )}
                </span>
                <span className="set-crew">
                  <span className="set-crew-part">
                    <Agent
                      model={p.model}
                      title={p.model ?? "Whatever your OMP config resolves"}
                      detail={p.thinkingLevel && effortName(p.thinkingLevel)}
                    >
                      {p.model ? modelLabel(models, p.model) : "OMP default model"}
                    </Agent>
                    {p.fastMode && (
                      <span className="set-flag">
                        <BoltIcon size={12} />
                        Fast
                      </span>
                    )}
                    {p.slowMode && (
                      <span className="set-flag">
                        <HourglassIcon size={12} />
                        Slow
                      </span>
                    )}
                    {p.extendedContext && (
                      <span className="set-flag">
                        <ExpandIcon size={12} />
                        Extended context
                      </span>
                    )}
                  </span>
                  <span className="set-crew-part">
                    {advisors.map((a) => (
                      <Agent
                        key={a.id}
                        advisor
                        model={a.model}
                        title={`${a.name}: ${a.model ? modelLabel(models, a.model) : "OMP default model"}${
                          a.thinkingLevel
                            ? `, ${effortName(a.thinkingLevel).toLowerCase()} effort`
                            : ""
                        }`}
                      >
                        {a.name}
                      </Agent>
                    ))}
                    {advisors.length === 0 && <span className="set-flag">No advisors</span>}
                  </span>
                </span>
              </div>
              <div className="set-actions">
                {defaultName !== p.name && (
                  <button
                    type="button"
                    className="btn small btn-ghost"
                    title="New sessions from the home screen will start with this preset"
                    onClick={() => updatePrefs({ defaultPreset: p.name })}
                  >
                    Make default
                  </button>
                )}
                <button
                  type="button"
                  className="btn small"
                  aria-label={`Edit ${p.name}`}
                  autoFocus={opened === p.name}
                  onClick={() => open(p.name)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="icon-btn small set-delete"
                  title={`Delete ${p.name}`}
                  onClick={() => {
                    void ask(
                      `Are you sure you want to delete the “${p.name}” preset? You will have to set it up again.`,
                      { title: "Delete preset", kind: "warning" },
                    ).then((yes) => {
                      if (yes) removePreset(p.name);
                    });
                  }}
                >
                  <TrashIcon size={14} />
                </button>
              </div>
            </div>
          );
        })}
      </Group>
    </>
  );
}

/** A model or an advisor as a pill: blue for the primary, teal for advisors. */
function Agent({
  model,
  advisor,
  title,
  detail,
  children,
}: {
  model?: string;
  advisor?: boolean;
  title: string;
  detail?: string;
  children: ReactNode;
}): JSX.Element {
  // OMP retires models, and a preset outlives the one it names. The home screen
  // will not start it, so say here which of its models has to be replaced.
  const gone = useStore((s) => modelMissing(s.models, model));
  return (
    <span
      className={`set-agent${gone ? " gone" : advisor ? " advisor" : ""}`}
      title={
        gone
          ? `${title}\nOMP no longer offers this model. Edit the preset to choose another.`
          : title
      }
    >
      {gone ? <AlertIcon size={13} /> : <ProviderIcon model={model} size={13} />}
      <span className="truncate">{children}</span>
      {gone ? (
        <span className="set-agent-detail">No longer available</span>
      ) : (
        detail && <span className="set-agent-detail">{detail}</span>
      )}
    </span>
  );
}

// --- providers -------------------------------------------------------------

/** Stored sign-in that serves nothing until the user goes through it again. */
function needsSignIn(p: ProviderInfo): boolean {
  return Boolean(p.accessOff || (!p.authenticated && p.disabledCause));
}

/** How the credential was supplied decides who pays, so say it in words. */
function credentialText(source?: string): string {
  if (!source) return "Connected";
  if (/^oauth$/i.test(source)) return "Signed in";
  if (/^api[-_ ]key$/i.test(source)) return "Connected with an API key";
  const env = /^env\s*\((.+)\)$/.exec(source);
  if (env) return `Connected through ${env[1]}`;
  if (source === "env") return "Connected through an environment variable";
  if (source === "config") return "Connected through your OMP config";
  return `Connected (${source})`;
}

/** Provider texts are OMP's, word for word, and may hold a link. */
function Linked({ children }: { children: string }): JSX.Element {
  return (
    <>
      {children.split(/(https:\/\/[^\s)]*[^\s).,])/).map((part, i) =>
        i % 2 ? (
          <a
            key={part}
            href={part}
            onClick={(e) => {
              e.preventDefault();
              void openUrl(part);
            }}
          >
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

const DEVICE_CODE = /\bcode:?\s+([A-Z0-9]{4,}(?:-[A-Z0-9]{3,})*)(?![\w-])/;

/** Sign-in guidance. A code to type in the browser stands out and can be copied. */
function Guidance({ children }: { children: string }): JSX.Element {
  const code = DEVICE_CODE.exec(children)?.[1];
  if (!code) return <Linked>{children}</Linked>;
  const at = children.indexOf(code);
  return (
    <>
      <Linked>{children.slice(0, at)}</Linked>
      <span className="set-code">
        <code>{code}</code>
        <CopyButton text={code} label="Copy code" size={13} />
      </span>
      <Linked>{children.slice(at + code.length)}</Linked>
    </>
  );
}

const modelCount = (n: number): string => `${n.toLocaleString()} model${n === 1 ? "" : "s"}`;

/** Also a step of first-run setup, so it brings no heading of its own. */
export function Providers(): JSX.Element {
  const providers = useStore((s) => s.providers);
  const quotas = useStore((s) => s.quotas);
  const engineStage = useStore((s) => s.engineStage);
  const setCatalogue = useStore((s) => s.setCatalogue);
  const authNotice = useStore((s) => s.authNotice);
  const setAuthNotice = useStore((s) => s.setAuthNotice);
  const authPrompt = useStore((s) => s.authPrompt);
  const setAuthPrompt = useStore((s) => s.setAuthPrompt);
  // A sign-in goes on in the browser while this page is closed, so the store
  // remembers it: coming back finds it, and can still cancel it.
  const pendingSignIn = useStore((s) => s.signingIn);
  const setSigningIn = useStore((s) => s.setSigningIn);
  const [disconnecting, setDisconnecting] = useState<string | null>(null);
  const [result, setResult] = useState<{
    provider: string;
    text: string;
    /** To read after signing in, e.g. what the provider does with prompts. */
    notice?: string;
    failed?: boolean;
  }>();
  const [query, setQuery] = useState("");
  /** Provider whose inline API-key input is open (api-key-only providers). */
  const [keyEntry, setKeyEntry] = useState<string | null>(null);
  const [keyValue, setKeyValue] = useState("");
  const [promptValue, setPromptValue] = useState("");
  const resultRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Connecting moves a provider to the top group; keep its outcome in view.
  useEffect(() => {
    if (result) resultRef.current?.scrollIntoView({ block: "nearest" });
  }, [result, providers]);

  const refreshCatalogue = async () => {
    const [m, p] = await Promise.all([
      engine.request("models.list", { refresh: true }),
      engine.request("providers.list", {}),
    ]);
    setCatalogue(m.models, p.providers);
  };

  const connect = async (name: string, apiKey?: string) => {
    setSigningIn(name);
    setResult(undefined);
    setAuthNotice(undefined);
    setAuthPrompt(undefined);
    setPromptValue("");
    try {
      // Interactive login runs 10+ minutes worst case; the engine emits
      // engine.auth events (browser URL, prompts) which App handles globally.
      const res = await engine.request("providers.login", { provider: name, apiKey }, 600_000);
      setResult({ provider: name, text: res.message ?? "Connected.", notice: res.notice });
      setKeyEntry(null);
      setKeyValue("");
      // The sign-in worked; a list that fails to load must not read as if it had not.
      await refreshCatalogue().catch((e) =>
        setResult({
          provider: name,
          text: `Connected, but the list of providers could not be refreshed. ${errorText(e)}`,
          failed: true,
        }),
      );
    } catch (e) {
      const text = errorText(e);
      // Stopping it was the user's own doing, so there is nothing to report.
      setResult(
        text === "Sign-in was cancelled." ? undefined : { provider: name, text, failed: true },
      );
    } finally {
      setSigningIn(undefined);
    }
  };

  const disconnect = async (name: string) => {
    setDisconnecting(name);
    setResult(undefined);
    try {
      const res = await engine.request("providers.logout", { provider: name });
      setResult({ provider: name, text: res.message ?? `Disconnected ${providerLabel(name)}.` });
      await refreshCatalogue();
    } catch (e) {
      setResult({ provider: name, text: errorText(e), failed: true });
    } finally {
      setDisconnecting(null);
    }
  };

  const answerPrompt = async (cancel: boolean, answer = promptValue) => {
    if (!authPrompt) return;
    const { promptId } = authPrompt;
    setAuthPrompt(undefined);
    setPromptValue("");
    try {
      await engine.request("providers.loginAnswer", {
        promptId,
        answer: cancel ? undefined : answer,
        cancel: cancel || undefined,
      });
    } catch {
      /* a stale prompt means the flow already ended; the login result says so */
    }
  };

  const q = query.trim().toLowerCase();
  const matching = q
    ? providers.filter((p) => `${p.name} ${providerLabel(p.name)}`.toLowerCase().includes(q))
    : providers;
  // A sign-in that stopped working blocks sessions, so it leads and stays with
  // the connected ones instead of sinking into the list of providers to add.
  const broken = matching.filter(needsSignIn);
  const connected = matching.filter((p) => p.authenticated && !needsSignIn(p));
  // The product runs on subscriptions: real sign-ins lead, key-based
  // (per-token billed) providers are grouped separately below. One that OMP has
  // switched off cannot be connected, so it goes last.
  const rest = matching
    .filter((p) => !p.authenticated && !needsSignIn(p))
    .sort((a, b) => Number(Boolean(a.pausedReason)) - Number(Boolean(b.pausedReason)));
  const subscriptions = rest.filter((p) => p.connect === "subscription");
  const keyProviders = rest.filter((p) => p.connect !== "subscription");

  // Guidance belongs next to the button that started it. Unless a search has
  // since hidden that row: then it shows on top, never nowhere.
  const signingIn = authPrompt?.provider ?? pendingSignIn;
  const plan = providers.find((p) => p.name === authPrompt?.provider)?.connect === "subscription";
  // A plan sign-in only leaves an answer optional when it asks for an address
  // first: which GitHub, or an email. Everything else typed here is a secret.
  const asksAddress = Boolean(plan && authPrompt?.allowEmpty && !authPrompt.secret);
  const guide = (inRow: boolean) => (
    <div className="set-auth">
      {authNotice && (
        <p className="set-auth-notice selectable">
          <Guidance>{authNotice}</Guidance>
        </p>
      )}
      {!authPrompt && (
        <div className="row">
          {!authNotice && <p>Finish signing in from your browser window.</p>}
          <button
            className="btn small btn-ghost"
            type="button"
            onClick={() =>
              void engine
                .request("providers.loginCancel", { provider: signingIn ?? "" })
                .catch(() => {})
            }
          >
            Cancel
          </button>
        </div>
      )}
      {authPrompt && (
        <>
          <p className={`set-auth-notice selectable${authPrompt.confirm ? " risk" : ""}`}>
            {!inRow && <strong>{providerLabel(authPrompt.provider)}: </strong>}
            {/* The warning sign OMP draws for a terminal; here the icon is ours. */}
            {authPrompt.confirm && <AlertIcon size={14} />}
            <Linked>{authPrompt.message.replace(/^⚠\s*/, "").replace(/\n{2,}/g, "\n")}</Linked>
          </p>
          {authPrompt.confirm ? (
            <div className="row">
              {/* OMP goes on for exactly this word, and only before it opens the browser. */}
              <button className="btn" type="button" onClick={() => void answerPrompt(false, "yes")}>
                Accept and continue
              </button>
              <button
                className="btn btn-ghost"
                type="button"
                autoFocus
                onClick={() => void answerPrompt(true)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <>
              {plan && !asksAddress && (
                <p>
                  Finish signing in from the browser window. This field is only a fallback, for when
                  the browser cannot hand the code back by itself.
                </p>
              )}
              <form
                className="row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (promptValue.trim() || authPrompt.allowEmpty) void answerPrompt(false);
                }}
              >
                <input
                  className="input"
                  type={asksAddress ? "text" : "password"}
                  autoFocus
                  placeholder={authPrompt.placeholder ?? "Paste the code or key"}
                  spellCheck={false}
                  value={promptValue}
                  onChange={(e) => setPromptValue(e.target.value)}
                  aria-label={authPrompt.message}
                />
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={!promptValue.trim() && !authPrompt.allowEmpty}
                >
                  {authPrompt.allowEmpty && !promptValue.trim() ? "Use default" : "Submit"}
                </button>
                <button
                  className="btn btn-ghost"
                  type="button"
                  onClick={() => void answerPrompt(true)}
                >
                  Cancel
                </button>
              </form>
            </>
          )}
        </>
      )}
    </div>
  );
  const resultLine = result && (
    <div
      ref={resultRef}
      className={`set-result selectable${result.failed ? " failed" : ""}`}
      role={result.failed ? "alert" : "status"}
    >
      {result.failed ? <AlertIcon size={14} /> : <CheckIcon size={14} />}
      <div>
        <Linked>{result.text}</Linked>
        {result.notice && (
          <p>
            <Linked>{result.notice}</Linked>
          </p>
        )}
      </div>
    </div>
  );
  const shown = (name: string | null | undefined) => matching.some((p) => p.name === name);

  const closeKeyEntry = () => {
    setKeyEntry(null);
    setKeyValue("");
  };

  const locked = Boolean(pendingSignIn || disconnecting);

  const signIn = (p: ProviderInfo) => {
    const busy = pendingSignIn === p.name;
    if (p.connect === "subscription")
      return (
        <button
          type="button"
          className={`btn small${needsSignIn(p) ? " btn-primary" : ""}`}
          disabled={locked}
          onClick={() => void connect(p.name)}
        >
          {busy
            ? "Signing in…"
            : p.accessOff
              ? "Sign in again"
              : p.disabledCause
                ? "Reconnect"
                : "Sign in"}
        </button>
      );
    if (p.connect === "interactive")
      // OMP's key flow: opens the provider's key console in the browser, then
      // asks for the key through the prompt under this row.
      return (
        <button
          type="button"
          className="btn small set-key-btn"
          disabled={locked}
          onClick={() => void connect(p.name)}
        >
          {busy ? "Waiting for key…" : "Get API key…"}
        </button>
      );
    const open = keyEntry === p.name;
    return (
      <button
        type="button"
        className="btn small set-key-btn"
        disabled={locked}
        aria-expanded={open}
        onClick={() => {
          setKeyEntry(open ? null : p.name);
          setKeyValue("");
        }}
      >
        {busy ? "Saving…" : open ? "Cancel" : "Add API key…"}
      </button>
    );
  };

  const actions = (p: ProviderInfo) => (
    <div className="set-actions">
      {p.manageUrl && (p.authenticated || needsSignIn(p)) && (
        <button
          type="button"
          className="btn small btn-ghost"
          title={p.manageUrl}
          onClick={() => {
            const url = p.manageUrl;
            if (url)
              void openUrl(url).catch(() =>
                setResult({
                  provider: p.name,
                  text: `Could not open the page. Open it yourself: ${url}`,
                  failed: true,
                }),
              );
          }}
        >
          Manage
          <ExternalIcon size={12} />
        </button>
      )}
      {p.authenticated && (
        <button
          type="button"
          className="btn small btn-ghost"
          disabled={locked}
          onClick={() => {
            const name = providerLabel(p.name);
            void ask(
              p.name === "google-ai-ultra"
                ? `Disconnect ${name}? This ends OMP's access to your Google account on every computer you use it on, and in the omp CLI.`
                : `Disconnect ${name}? Credentials are shared with the omp CLI, so this signs the CLI out of ${name} too.`,
              { title: "Disconnect provider", kind: "warning" },
            ).then((yes) => {
              if (yes) void disconnect(p.name);
            });
          }}
        >
          {disconnecting === p.name ? "Disconnecting…" : "Disconnect"}
        </button>
      )}
      {(!p.authenticated || p.accessOff) && !p.pausedReason && signIn(p)}
    </div>
  );

  /** What a provider's sign-in is worth right now, under its name. */
  const status = (p: ProviderInfo) => {
    if (p.pausedReason)
      return (
        <span className="set-row-hint selectable">
          Switched off by OMP. <Linked>{p.pausedReason}</Linked>
        </span>
      );
    if (p.accessOff)
      return (
        <>
          <span className="set-provider-state warn">
            <span className="dot attention" />
            Signed in, but access is off
          </span>
          <span className="set-row-hint">
            The permission was declined or turned off. Sign in again and allow it.
          </span>
        </>
      );
    if (p.authenticated) {
      const accounts = quotas
        .filter((x) => x.provider === p.name && x.accountLabel)
        .map((x) => x.accountLabel)
        .join(", ");
      return (
        <>
          <span className="set-provider-state">
            <span className="dot ok" />
            <span className="truncate" title={accounts || undefined}>
              {[credentialText(p.credentialSource), accounts, modelCount(p.modelCount)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </span>
          {p.notice && (
            <span className="set-row-hint selectable">
              <Linked>{p.notice}</Linked>
            </span>
          )}
        </>
      );
    }
    if (p.disabledCause) {
      const expired = signInExpired(p.disabledCause);
      return (
        <>
          <span className="set-provider-state warn" title={p.disabledCause}>
            <span className="dot attention" />
            {expired
              ? "Sign-in expired, so its sessions are blocked"
              : "Signed out here, so its sessions are blocked"}
          </span>
          <span className="set-row-hint">
            {expired
              ? "Requests through an expired sign-in can be billed to your API credits instead of your subscription."
              : p.disabledCause}
          </span>
        </>
      );
    }
    return <span className="set-row-hint">{modelCount(p.modelCount)}</span>;
  };

  const row = (p: ProviderInfo) => {
    const name = providerLabel(p.name);
    const known = p.authenticated || needsSignIn(p);
    return (
      <div
        key={p.name}
        className={`set-provider${known ? " known" : ""}${p.pausedReason ? " paused" : ""}`}
      >
        <div className="set-row">
          <ProviderIcon provider={p.name} size={known ? 20 : 16} />
          <div className="set-row-text">
            <span className="set-row-label truncate" title={p.name}>
              {name}
            </span>
            {status(p)}
          </div>
          {actions(p)}
        </div>
        {keyEntry === p.name && (
          <form
            className="set-auth row"
            onSubmit={(e) => {
              e.preventDefault();
              if (keyValue.trim()) void connect(p.name, keyValue.trim());
            }}
            onKeyDown={(e) => {
              // One Escape puts the field away, not the page.
              if (e.key !== "Escape") return;
              e.stopPropagation();
              e.currentTarget.parentElement?.querySelector<HTMLElement>(".set-key-btn")?.focus();
              closeKeyEntry();
            }}
          >
            <input
              className="input"
              type="password"
              autoFocus
              placeholder={`${name} API key`}
              value={keyValue}
              onChange={(e) => setKeyValue(e.target.value)}
              aria-label={`${name} API key`}
            />
            <button className="btn btn-primary" type="submit" disabled={!keyValue.trim() || locked}>
              Save
            </button>
          </form>
        )}
        {signingIn === p.name &&
          !result &&
          (authNotice || authPrompt || p.connect === "subscription") &&
          (!p.authenticated || p.accessOff) &&
          guide(true)}
        {/* With access off the row itself says so; "Connected" under it would not be true. */}
        {result?.provider === p.name && !(p.accessOff && !result.failed) && resultLine}
      </div>
    );
  };

  return (
    <div className="set-providers">
      <p className="set-note">
        Sign-in runs through OMP, and secrets never leave its storage. Credentials are shared with
        the <code>omp</code> CLI, so connecting or disconnecting here applies there too.
      </p>
      {providers.length > 6 && (
        <div className="search set-search">
          <SearchIcon size={14} />
          <input
            ref={searchRef}
            className="input"
            placeholder="Search providers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || !query) return;
              e.stopPropagation();
              setQuery("");
            }}
            aria-label="Search providers"
          />
          {query && (
            <button
              type="button"
              className="icon-btn small"
              title="Clear search"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <CloseIcon size={13} />
            </button>
          )}
        </div>
      )}
      {(authNotice || authPrompt) && !shown(signingIn) && (
        <div className="banner info">
          <KeyIcon size={15} />
          <div className="banner-body">{guide(false)}</div>
        </div>
      )}
      {result && !shown(result.provider) && resultLine}

      {matching.length === 0 && (
        <div className="empty">
          {providers.length > 0
            ? `No provider matches “${query.trim()}”.`
            : engineStage === "ready"
              ? "OMP reported no providers."
              : engineStage === "offline"
                ? "The engine is not running, so providers cannot be listed."
                : "Providers appear once the engine has started."}
        </div>
      )}
      {broken.length + connected.length > 0 && (
        <Group title="Your providers">{[...broken, ...connected].map(row)}</Group>
      )}
      {subscriptions.length > 0 && (
        <Group
          title="Subscriptions"
          hint="Sign in with a plan you already pay for. No API billing."
        >
          {subscriptions.map(row)}
        </Group>
      )}
      {keyProviders.length > 0 && (
        <Group title="API keys" hint="Billed per token, with an API key from the provider.">
          {keyProviders.map(row)}
        </Group>
      )}
    </div>
  );
}

// --- mcp -------------------------------------------------------------------

type McpServer = ResponsePayloads["mcp.status"]["servers"][number];

const MCP_STATUS: Record<McpServer["status"], { dot: string; label: string }> = {
  connected: { dot: "ok", label: "Connected" },
  connecting: { dot: "active", label: "Connecting" },
  disconnected: { dot: "error", label: "Disconnected" },
};

/**
 * Which config a server came from. Typed as a string, but the worker passes on
 * OMP's whole source record, which used to print as "[object Object]".
 */
function mcpSource(source: unknown): string | undefined {
  if (typeof source === "string")
    return source === "project" || source === "user" ? `${source} config` : source || undefined;
  if (!source || typeof source !== "object") return undefined;
  const { providerName: from, level } = source as { providerName?: string; level?: string };
  return (
    [from, (level === "project" || level === "user") && `${level} config`]
      .filter(Boolean)
      .join(", ") || undefined
  );
}

function Mcp(): JSX.Element {
  const visibleId = useStore((s) => s.visibleSessionId);
  const sessions = useStore((s) => s.sessions);
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** A reconnect the server refused; its own status may not say why. */
  const [refused, setRefused] = useState<{ server: string; text: string }>();
  /** Server whose tool names are listed. */
  const [listed, setListed] = useState<string>();

  const view = visibleId ? sessions[visibleId] : undefined;

  const refresh = async () => {
    if (!visibleId) return;
    try {
      setErr(null);
      const res = await engine.request("mcp.status", { sessionId: visibleId });
      setServers(res.servers);
    } catch (e) {
      setErr(errorText(e));
    }
  };

  useEffect(() => {
    void refresh();
  }, [visibleId]);

  const reconnect = async (server: string) => {
    if (!visibleId) return;
    setBusy(server);
    setRefused(undefined);
    try {
      const res = await engine.request("mcp.reconnect", { sessionId: visibleId, server }, 60_000);
      await refresh();
      if (!res.ok) setRefused({ server, text: res.error ?? "The server did not reconnect." });
    } catch (e) {
      setRefused({ server, text: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <SectionHead title="MCP servers" actions={view && <RefreshButton onRefresh={refresh} />}>
        {view ? (
          <>
            Servers run per session. These belong to{" "}
            <span className="set-session">{view.summary.title}</span>.
          </>
        ) : (
          "Servers run per session."
        )}
      </SectionHead>
      {err && (
        <div className="banner set-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body selectable">{err}</div>
        </div>
      )}
      {!view ? (
        <Group>
          <div className="empty">Open a session to see the status of its servers.</div>
        </Group>
      ) : servers === null ? (
        !err && (
          <Group>
            <div className="empty" role="status">
              Loading…
            </div>
          </Group>
        )
      ) : (
        <Group>
          {servers.length === 0 && (
            <div className="empty">No MCP servers are configured for this session's project.</div>
          )}
          {servers.map((srv) => {
            const status = MCP_STATUS[srv.status] ?? { dot: "idle", label: srv.status };
            const problem =
              srv.error ??
              (refused?.server === srv.name && srv.status !== "connected"
                ? refused.text
                : undefined);
            const tools = srv.tools?.length ? srv.tools : undefined;
            const count = tools?.length ?? srv.toolCount;
            const counted =
              typeof count === "number" ? `${count} tool${count === 1 ? "" : "s"}` : undefined;
            const open = listed === srv.name;
            return (
              <div key={srv.name}>
                <div className="set-row">
                  <div className="set-row-text">
                    <span className="set-row-label truncate" title={srv.name}>
                      {srv.name}
                    </span>
                    <span className="set-provider-state">
                      <span className={`dot ${status.dot}`} />
                      <span className="truncate">
                        {[
                          status.label,
                          !tools && counted,
                          // "http" and "sse" are initials, "stdio" is a word.
                          srv.transport === "stdio" ? "stdio" : srv.transport?.toUpperCase(),
                          mcpSource(srv.source),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </span>
                    {problem && <span className="set-row-error selectable">{problem}</span>}
                  </div>
                  {tools && (
                    <button
                      type="button"
                      className="btn small btn-ghost set-disclose"
                      aria-expanded={open}
                      onClick={() => setListed(open ? undefined : srv.name)}
                    >
                      {counted}
                      <ChevronDownIcon size={13} />
                    </button>
                  )}
                  {srv.status !== "connected" && (
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy !== null}
                      onClick={() => void reconnect(srv.name)}
                    >
                      {busy === srv.name ? "Reconnecting…" : "Reconnect"}
                    </button>
                  )}
                </div>
                {open && tools && (
                  <ul className="set-tools selectable">
                    {tools.map((t) => (
                      <li key={t}>{t}</li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </Group>
      )}
    </>
  );
}

// --- engine ----------------------------------------------------------------

const megabytes = (bytes?: number): string =>
  bytes ? `${Math.round(bytes / 1024 / 1024)} MB` : "Unknown";

function Engine(): JSX.Element {
  const stage = useStore((s) => s.engineStage);
  const [diag, setDiag] = useState<ResponsePayloads["engine.diagnostics"] | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState<"done" | "failed">();

  const refresh = async () => {
    try {
      setDiag(await engine.request("engine.diagnostics", {}));
    } catch {
      setDiag(null);
    } finally {
      setLoading(false);
    }
  };

  // Again whenever the engine changes stage: after a restart, the versions and
  // workers of the old process would otherwise stay on screen.
  useEffect(() => {
    void refresh();
  }, [stage]);

  const copyDiagnostics = () => {
    if (!diag) return;
    // Sanitized by construction: versions, worker states, and paths only —
    // never prompts, source code, or credentials.
    const lines = [
      `The Orchestrator ${diag.info.engineVersion}`,
      `OMP ${diag.info.ompVersion} · protocol v${diag.info.protocolVersion}`,
      `${diag.info.platform}/${diag.info.arch} · bun ${diag.info.bunVersion}`,
      `agentDir: ${diag.info.agentDir}`,
      `sessions: ${diag.sessions} (${diag.activeSessions} active)`,
      ...diag.workers.map(
        (w) =>
          `worker ${w.sessionId.slice(0, 8)} pid=${w.pid ?? "?"} state=${w.runState} rss=${
            w.rssBytes ? `${Math.round(w.rssBytes / 1024 / 1024)}MB` : "?"
          } uptime=${w.uptimeMs ? `${Math.round(w.uptimeMs / 1000)}s` : "?"}`,
      ),
      ...(diag.warnings.length ? ["warnings:", ...diag.warnings] : []),
    ];
    const show = (outcome: "done" | "failed") => {
      setCopied(outcome);
      setTimeout(() => setCopied(undefined), outcome === "done" ? 1500 : 4000);
    };
    navigator.clipboard.writeText(lines.join("\n")).then(
      () => show("done"),
      () => show("failed"),
    );
  };

  return (
    <>
      <SectionHead
        title="Engine"
        actions={
          <>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!diag}
              title="Versions, worker states and paths. Never prompts, code or credentials."
              onClick={copyDiagnostics}
            >
              {copied === "done" ? (
                <CheckIcon size={13} />
              ) : copied ? (
                <AlertIcon size={13} />
              ) : (
                <CopyIcon size={13} />
              )}
              {copied === "done" ? "Copied" : copied ? "Could not copy" : "Copy diagnostics"}
            </button>
            <RefreshButton onRefresh={refresh} />
          </>
        }
      >
        The bundled OMP process that runs your sessions.
      </SectionHead>

      {diag?.warnings.map((w) => (
        <div key={w} className="banner warn set-banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">{w}</div>
        </div>
      ))}

      {!diag ? (
        <Group>
          <div className="empty" role="status">
            {loading
              ? "Loading diagnostics…"
              : "Diagnostics are unavailable. The engine may be stopped or still starting."}
          </div>
        </Group>
      ) : (
        <>
          <Group title="Details">
            <Fact label="Engine">{diag.info.engineVersion}</Fact>
            <Fact label="OMP">{diag.info.ompVersion}</Fact>
            <Fact label="Protocol">v{diag.info.protocolVersion}</Fact>
            <Fact label="Architecture">{diag.info.arch}</Fact>
            <Fact label="Sessions">
              {diag.sessions} ({diag.activeSessions} active)
            </Fact>
            <Fact label="Log file">
              <button
                type="button"
                className="btn small btn-ghost"
                title={diag.logPath}
                onClick={() => void revealItemInDir(diag.logPath).catch(() => {})}
              >
                Show in Finder
              </button>
            </Fact>
          </Group>

          {diag.workers.length > 0 && (
            <Group title="Workers" hint="Each open session runs in its own process.">
              <table className="set-table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>State</th>
                    <th className="num">PID</th>
                    <th className="num">Memory</th>
                  </tr>
                </thead>
                <tbody>
                  {diag.workers.map((w) => (
                    <tr key={w.sessionId}>
                      <td className="truncate" title={w.title}>
                        {w.title}
                      </td>
                      <td>{runStateLabel(w.runState as RunState) ?? w.runState}</td>
                      <td className="num">{w.pid ?? "Unknown"}</td>
                      <td className="num">{megabytes(w.rssBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Group>
          )}
        </>
      )}

      <Group>
        <Row
          label="Restart the engine"
          hint="Stops all running sessions. Saved transcripts are kept and can be resumed."
        >
          <button
            type="button"
            className="btn small btn-danger"
            onClick={() => void engine.restart()}
          >
            Restart engine
          </button>
        </Row>
      </Group>
    </>
  );
}

// --- about -----------------------------------------------------------------

function About(): JSX.Element {
  const info = useStore((s) => s.engineInfo);
  const updateAvailable = useStore((s) => s.updateAvailable);
  const updateBusy = useStore((s) => s.updateBusy);
  const [checking, setChecking] = useState(false);

  const checkNow = async () => {
    setChecking(true);
    try {
      await checkForUpdates({ silent: false });
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <div className="set-about">
        <OrbitMark size={46} />
        <div>
          <h2>The Orchestrator</h2>
          <p className="num">
            {info ? `Version ${info.engineVersion} (${info.arch})` : "Version unknown"}
          </p>
        </div>
      </div>
      <p className="set-about-text">
        An unofficial native macOS harness for OhMyPi (OMP), not affiliated with or endorsed by the
        OMP project. Local-first: no analytics, no telemetry, no cloud backend. Network traffic goes
        only to your configured model providers, through OMP.
      </p>

      <Group>
        {updateAvailable ? (
          <Row
            label={`Version ${updateAvailable.version} is available`}
            hint="Asks before it restarts the app."
          >
            <button
              type="button"
              className="btn small btn-primary"
              disabled={updateBusy}
              onClick={() => void installUpdate()}
            >
              {updateBusy ? "Installing…" : "Install and restart"}
            </button>
          </Row>
        ) : (
          <Row label="Updates" hint="Fetched from GitHub Releases.">
            <button
              type="button"
              className="btn small"
              disabled={checking}
              onClick={() => void checkNow()}
            >
              {checking ? "Checking…" : "Check for updates"}
            </button>
          </Row>
        )}
      </Group>

      <Group title="Built on">
        <Row
          label={info ? `OhMyPi ${info.ompVersion}` : "OhMyPi"}
          hint={`The open source agent that runs every session.${
            info ? ` Protocol v${info.protocolVersion}.` : ""
          }`}
        >
          <button
            type="button"
            className="btn small btn-ghost"
            onClick={() => void openUrl("https://github.com/can1357/oh-my-pi")}
          >
            View on GitHub
            <ExternalIcon size={12} />
          </button>
        </Row>
      </Group>
    </>
  );
}
