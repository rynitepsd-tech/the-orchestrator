/**
 * Prompt composer.
 *
 * Enter sends (steering a busy session), ⌘Enter queues as a follow-up,
 * Shift+Enter inserts a newline. Typing "/" surfaces the session's real slash
 * commands, discovered live from the worker (builtins, skills, extensions,
 * MCP prompts) — never a hardcoded list.
 */

import {
  type ApprovalMode,
  isActiveRunState,
  type ResponsePayloads,
  type RunState,
} from "@orchestrator/protocol";
import type { JSX } from "react";
import { Fragment, useEffect, useRef, useState } from "react";
import { engine } from "../engine-client";
import type { Attachment } from "../lib/attachments";
import { composing } from "../lib/keys";
import { findModel, modelLabel, PERSISTENT_EFFORT } from "../lib/models";
import type { SessionPreset } from "../lib/prefs";
import { applyOptions } from "../lib/run-options";
import { useAttachments } from "../lib/useAttachments";
import { useAutosize } from "../lib/useAutosize";
import { fmtTokens, type SessionView, useStore } from "../store";
import { AttachmentChips } from "./AttachmentChips";
import {
  ApprovalSelect,
  AttachButton,
  PresetSelect,
  SendButton,
  StopButton,
} from "./ComposerParts";
import { EffortPicker } from "./EffortPicker";
import { ChevronDownIcon } from "./icons";
import { ModelMenu } from "./ModelPicker";
import { PromptDialog } from "./PromptDialog";
import { RunOptions } from "./RunOptions";
import { Gauge, ProviderIcon } from "./ui/marks";

type SlashCommand = ResponsePayloads["slash.list"]["commands"][number];

const SLASH_GROUPS: Array<{ id: SlashCommand["group"]; label: string }> = [
  { id: "command", label: "Commands" },
  { id: "skill", label: "Skills" },
  { id: "extension", label: "Extensions" },
  { id: "prompt", label: "Prompts" },
];

export function Composer({
  sessionId,
  runState,
  onSend,
  onAbort,
  disabled,
}: {
  sessionId: string;
  runState: RunState;
  onSend: (text: string, whenBusy: "steer" | "queue", attachments: Attachment[]) => void;
  onAbort: () => void;
  disabled?: boolean;
}): JSX.Element {
  const [text, setText] = useState("");
  const files = useAttachments();
  const { attachments, setAttachments } = files;
  const [slash, setSlash] = useState<SlashCommand[] | null>(null);
  const [slashSel, setSlashSel] = useState(0);
  const sentAt = useRef(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const commandsCache = useRef<SlashCommand[] | null>(null);
  /** ↑-history recall state; null while typing normally. */
  const historyRef = useRef<{ items: string[]; idx: number } | null>(null);

  const busy = isActiveRunState(runState);

  // Pre-flight contract, T3-style: the PRESET this session runs with sits on
  // the composer. Picking one applies its model/effort/fast mode live.
  const view = useStore((s) => s.sessions[sessionId]) as SessionView | undefined;
  const summary = view?.summary;
  const models = useStore((s) => s.models);
  const fastMode = Boolean(summary?.fastMode);
  const slowMode = Boolean(summary?.slowMode);
  const extendedContext = Boolean(summary?.extendedContext);
  const [presetDraft, setPresetDraft] = useState(false);

  const applyPreset = async (p: SessionPreset) => {
    const st = useStore.getState();
    st.setSessionPreset(sessionId, p.name);
    // One after the other: which options there are depends on the model.
    if (p.model) await setLiveModel(p.model, p.thinkingLevel);
    await applyOptions(sessionId, p);
    // The preset is the whole launch contract, so its advisor roster applies
    // too — reviewers start/stop to match (an advisor-less preset stops them).
    // The store updates only after the worker confirms, from its echo.
    try {
      const r = await engine.request("session.advisors.set", {
        sessionId,
        advisors: p.advisors.map((a) => ({ ...a })),
      });
      st.setSessionAdvisors(sessionId, r.advisors);
    } catch (e) {
      st.setEngineError(e as never);
    }
  };

  // "New preset…" captures the session's CURRENT contract under a name.
  const saveNewPreset = (name: string) => {
    const advisors = useStore.getState().sessions[sessionId]?.advisors ?? [];
    useStore.getState().addPreset({
      name,
      model: summary?.model,
      thinkingLevel: summary?.thinkingLevel,
      fastMode: fastMode || undefined,
      slowMode: slowMode || undefined,
      extendedContext: extendedContext || undefined,
      advisors,
    });
    useStore.getState().setSessionPreset(sessionId, name);
    setPresetDraft(false);
  };

  // Live model/effort switch (⌘⇧M): "this turn needs a bigger model" must
  // not require creating a preset. Same session.setModel presets use.
  const [modelPop, setModelPop] = useState(false);
  const modelRef = useRef<HTMLButtonElement>(null);
  const efforts = findModel(models, summary?.model)?.thinking?.efforts ?? [];

  const setLiveModel = async (model: string, thinkingLevel?: string) => {
    const st = useStore.getState();
    try {
      const r = await engine.request("session.setModel", { sessionId, model, thinkingLevel });
      if (!r.ok) {
        st.setEngineError({
          kind: "model-unavailable",
          message: `The model ${model} is not available.`,
        } as never);
      }
    } catch (e) {
      st.setEngineError(e as never);
    }
  };

  useEffect(() => {
    const openModel = () => setModelPop(true);
    window.addEventListener("orchestrator:change-model", openModel);
    return () => window.removeEventListener("orchestrator:change-model", openModel);
  }, []);

  const approvalMode = view?.approvalMode ?? "always-ask";
  const setApproval = async (mode: ApprovalMode) => {
    try {
      const r = await engine.request("session.setApprovalMode", { sessionId, mode });
      if (r.ok) useStore.getState().setSessionApproval(sessionId, mode);
    } catch (e) {
      useStore.getState().setEngineError(e as never);
    }
  };

  // Live mirrors for the draft-parking cleanup below — an effect cleanup
  // closes over the state from when it ran, not the state at switch time.
  const textRef = useRef(text);
  textRef.current = text;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;

  useEffect(() => {
    commandsCache.current = null;
    setSlash(null);
    historyRef.current = null;
    // Save-previous / restore-next, not clear-on-switch: switching sessions
    // is the app's most frequent action and routinely happens mid-thought
    // (visibleSessionId !== runningSessionIds is the documented core loop).
    // The old clear also kept the isolation guarantee the hard way — a draft
    // typed for one repo never SENDS to another, because it is parked under
    // its own session id and restored only there. In-memory only: drafts
    // survive switches, not relaunches.
    const draft = useStore.getState().drafts[sessionId];
    setText(draft?.text ?? "");
    setAttachments(draft?.attachments ?? []);
    // Switching sessions should land you ready to type, like every chat app.
    taRef.current?.focus();
    const park = () =>
      useStore.getState().setDraft(sessionId, {
        text: textRef.current,
        attachments: attachmentsRef.current,
      });
    window.addEventListener("orchestrator:park-draft", park);
    return () => {
      window.removeEventListener("orchestrator:park-draft", park);
      park();
    };
  }, [sessionId, setAttachments]);

  // A rewound message comes back here for editing.
  const prefill = useStore((s) => s.composerPrefill);
  useEffect(() => {
    if (prefill && prefill.sessionId === sessionId) {
      setText(prefill.text);
      if (prefill.attachments) setAttachments(prefill.attachments);
      useStore.getState().setComposerPrefill(undefined);
      taRef.current?.focus();
    }
  }, [prefill, sessionId, setAttachments]);

  useAutosize(taRef, text, 220);

  const refreshSlash = async (prefix: string) => {
    let commands = commandsCache.current;
    if (!commands) {
      // An empty or failed answer is not remembered: extensions and MCP servers
      // may still be loading, and the next keystroke should ask again.
      const res = await engine.request("slash.list", { sessionId }).catch(() => undefined);
      commands = res?.commands ?? [];
      if (commands.length) commandsCache.current = commands;
    }
    // The answer can arrive after the "/" was deleted or sent.
    if (!textRef.current.startsWith("/")) return;
    const q = prefix.slice(1).toLowerCase();
    // "review" finds /skill:code-review too, after the names that start with it.
    const starts = commands.filter((c) => c.name.toLowerCase().startsWith(q));
    const contains = q
      ? commands.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(q))
      : [];
    const found = [...starts, ...contains].slice(0, 40);
    const matches = SLASH_GROUPS.flatMap((g) => found.filter((c) => c.group === g.id));
    setSlash(matches.length ? matches : null);
    setSlashSel(0);
  };

  const onChange = (value: string) => {
    setText(value);
    const firstLine = value.split("\n", 1)[0];
    if (firstLine.startsWith("/") && !firstLine.includes(" ") && value === firstLine) {
      void refreshSlash(firstLine);
    } else if (slash) {
      setSlash(null);
    }
  };

  const acceptSlash = (cmd: SlashCommand) => {
    setText(`/${cmd.name} `);
    setSlash(null);
    taRef.current?.focus();
  };

  const send = (whenBusy: "steer" | "queue") => {
    const t = text.trim();
    // Attachments alone are a valid message (a screenshot IS the prompt).
    if ((!t && attachments.length === 0) || disabled) return;
    // Guard against double-submit from key-repeat or click+Enter races.
    if (Date.now() - sentAt.current < 300) return;
    sentAt.current = Date.now();
    // Before it goes: sending can wake the session under a new id, which takes
    // the parked draft along, and that must not be this message again.
    useStore.getState().clearDraft(sessionId);
    textRef.current = "";
    attachmentsRef.current = [];
    setText("");
    setAttachments([]);
    setSlash(null);
    onSend(t, whenBusy, attachments);
  };

  const canSend = Boolean(text.trim() || attachments.length);

  return (
    <div className="composer">
      {slash && (
        <div className="slash-pop" role="listbox" aria-label="Commands">
          {slash.map((c, i) => (
            <Fragment key={`${c.group}:${c.name}`}>
              {c.group !== slash[i - 1]?.group && (
                <div className="slash-group" role="presentation">
                  {SLASH_GROUPS.find((g) => g.id === c.group)?.label}
                </div>
              )}
              <button
                type="button"
                ref={i === slashSel ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
                className={`slash-item${i === slashSel ? " selected" : ""}`}
                onMouseMove={() => setSlashSel(i)}
                onClick={() => acceptSlash(c)}
                role="option"
                aria-selected={i === slashSel}
              >
                <span className="slash-name">/{c.name}</span>
                {c.hint && <span className="slash-hint">{c.hint}</span>}
                <span className="slash-description truncate">{c.description}</span>
              </button>
            </Fragment>
          ))}
        </div>
      )}
      <div className={`composer-card${files.dragOver ? " drag-over" : ""}`} {...files.dropZone}>
        {attachments.length > 0 && (
          <AttachmentChips attachments={attachments} onRemove={files.remove} />
        )}
        <textarea
          ref={taRef}
          className="composer-input"
          aria-label="Message"
          onPaste={files.onPaste}
          placeholder={
            busy
              ? "Steer the agent, or queue a follow-up"
              : "Ask for anything, or type / for commands"
          }
          value={text}
          rows={1}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // Mid-IME Enter confirms the composition, never sends — without
            // this a half-composed word fires as a prompt.
            if (composing(e)) return;
            if (slash) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSlashSel((n) => Math.min(slash.length - 1, n + 1));
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setSlashSel((n) => Math.max(0, n - 1));
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                acceptSlash(slash[slashSel]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setSlash(null);
                return;
              }
            }
            // ↑ on an empty composer recalls sent prompts, newest first; ↓
            // walks forward and clears past the newest. Any edit resets.
            if (e.key === "ArrowUp" && !text) {
              const sent = (useStore.getState().sessions[sessionId]?.transcript ?? [])
                .filter((i) => i.kind === "user")
                .map((i) => (i as { text: string }).text);
              if (sent.length) {
                e.preventDefault();
                historyRef.current = { items: sent, idx: sent.length - 1 };
                setText(sent[sent.length - 1]);
              }
              return;
            }
            if (historyRef.current && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              const h = historyRef.current;
              if (text === h.items[h.idx]) {
                e.preventDefault();
                if (e.key === "ArrowUp") {
                  if (h.idx > 0) {
                    h.idx -= 1;
                    setText(h.items[h.idx]);
                  }
                } else if (h.idx < h.items.length - 1) {
                  h.idx += 1;
                  setText(h.items[h.idx]);
                } else {
                  historyRef.current = null;
                  setText("");
                }
                return;
              }
              historyRef.current = null; // edited — stop hijacking arrows
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send(e.metaKey || e.ctrlKey ? "queue" : "steer");
            }
            // The Stop button advertises Esc; honour it.
            if (e.key === "Escape" && busy) {
              e.preventDefault();
              onAbort();
            }
          }}
        />
        <div className="composer-controls">
          <AttachButton onClick={() => void files.pick()} disabled={disabled} />
          <PresetSelect
            value={view?.presetName}
            title="Preset. Picking one applies its model, effort, options and advisors now."
            onPick={(p) => void applyPreset(p)}
            onNew={() => setPresetDraft(true)}
            disabled={disabled}
          />
          <button
            ref={modelRef}
            type="button"
            className={`select select-ghost model-btn${modelPop ? " open" : ""}`}
            title="Model for this session (⌘⇧M)"
            aria-haspopup="listbox"
            aria-expanded={modelPop}
            disabled={disabled}
            onClick={() => setModelPop((v) => !v)}
          >
            <ProviderIcon model={summary?.model} size={14} />
            <span className="select-value">{modelLabel(models, summary?.model)}</span>
            <ChevronDownIcon size={12} className="select-chevron" />
          </button>
          {modelPop && (
            <ModelMenu
              anchor={modelRef}
              side="top"
              value={summary?.model}
              onPick={(key) => {
                // The session keeps its effort across models, except the one
                // that can bill for a day of work: that is chosen per model.
                const persistent =
                  key !== summary?.model && summary?.thinkingLevel === PERSISTENT_EFFORT;
                if (key) void setLiveModel(key, persistent ? "auto" : undefined);
              }}
              onClose={() => setModelPop(false)}
            />
          )}
          <EffortPicker
            variant="ghost"
            side="top"
            efforts={efforts}
            value={summary?.thinkingLevel ?? ""}
            resolved={summary?.thinkingResolved}
            disabled={disabled}
            // Without a level the session keeps the one it has, so there is no
            // way back to "the model's own setting" to offer here.
            allowDefault={false}
            onChange={(lvl) => {
              if (summary?.model) void setLiveModel(summary.model, lvl);
            }}
          />
          <ApprovalSelect
            value={approvalMode}
            scope="session"
            disabled={disabled}
            onChange={(m) => void setApproval(m)}
          />
          {view && <RunOptions view={view} disabled={disabled} />}
          <span className="spacer" />
          {view && <ContextButton view={view} />}
          {busy && canSend && (
            <button
              type="button"
              className="btn small queue-btn"
              onClick={() => send("queue")}
              title="Send after this turn finishes (⌘↩)"
            >
              Queue
            </button>
          )}
          {busy && <StopButton onClick={onAbort} />}
          {(!busy || canSend) && (
            <SendButton
              onClick={() => send("steer")}
              disabled={!canSend || disabled}
              title={busy ? "Steer the current turn (↩)" : "Send (↩)"}
            />
          )}
        </div>
      </div>
      {presetDraft && (
        <PromptDialog
          title="Save this setup as a preset"
          placeholder="Preset name"
          submitLabel="Save preset"
          onCancel={() => setPresetDraft(false)}
          onSubmit={saveNewPreset}
        />
      )}
    </div>
  );
}

/** How full the context window is; opens the session's usage breakdown. */
function ContextButton({ view }: { view: SessionView }): JSX.Element | null {
  const setInspectorTab = useStore((s) => s.setInspectorTab);
  const { context, usage } = view;
  if (!context && !usage) return null;
  const pct = context ? Math.round(context.fraction * 100) : undefined;
  const total =
    usage &&
    usage.total.inputTokens +
      usage.total.outputTokens +
      usage.total.cacheReadTokens +
      usage.total.cacheWriteTokens;
  return (
    <button
      type="button"
      className="icon-btn context-btn"
      aria-label={pct === undefined ? "Session usage" : `Context ${pct}% full. Open session usage`}
      title={[
        context &&
          `Context: ${pct}% full, ${fmtTokens(context.usedTokens)} of ${fmtTokens(context.maxTokens)} tokens`,
        total ? `Session: ${fmtTokens(total)} tokens used` : undefined,
        "Click for the breakdown",
      ]
        .filter(Boolean)
        .join("\n")}
      onClick={() => setInspectorTab("usage")}
    >
      <Gauge value={context?.fraction ?? 0} size={17} />
    </button>
  );
}
