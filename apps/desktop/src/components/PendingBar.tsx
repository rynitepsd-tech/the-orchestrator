/**
 * What the agent is waiting for, docked on the composer.
 *
 * A request can scroll out of view while the transcript keeps streaming, so
 * the dock is where it is answered: approvals and extension prompts alike,
 * oldest first. The transcript only keeps the record.
 */

import type { JSX, ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { engine } from "../engine-client";
import { composing } from "../lib/keys";
import { answerInteraction } from "../lib/respond";
import type { SessionView, TranscriptItem } from "../store";
import { useStore } from "../store";
import { AlertIcon, ShieldAskIcon } from "./icons";

type Approval = Extract<TranscriptItem, { kind: "approval" }>;
type Interaction = Extract<TranscriptItem, { kind: "interaction" }>;

function reveal(id: string): void {
  // The transcript owns the reveal: it must first raise its render window if
  // the card scrolled past it (a plain DOM lookup silently no-ops there).
  window.dispatchEvent(new CustomEvent("orchestrator:reveal", { detail: { itemId: id } }));
}

export function PendingBar({ view }: { view: SessionView }): JSX.Element | null {
  const pending = view.transcript.filter(
    (i): i is Approval | Interaction =>
      (i.kind === "approval" || i.kind === "interaction") && i.state === "pending",
  );
  const first = pending[0];
  if (!first) return null;
  const sessionId = view.summary.sessionId;
  const queue = pending.length > 1 ? `1 of ${pending.length}` : undefined;
  // Keyed by request: a half-typed answer or a busy flag must not carry over
  // to the next question.
  return first.kind === "approval" ? (
    <ApprovalDock key={first.id} item={first} sessionId={sessionId} queue={queue} />
  ) : (
    <InteractionDock key={first.id} item={first} sessionId={sessionId} queue={queue} />
  );
}

function Dock({
  id,
  title,
  source,
  queue,
  warn,
  children,
  actions,
}: {
  id: string;
  title: string;
  source?: string;
  queue?: string;
  warn?: boolean;
  children?: ReactNode;
  actions: ReactNode;
}): JSX.Element {
  return (
    <section
      className="dock dock-request"
      aria-label={title}
      // The next request takes this one's place: the second half of a double
      // click must not answer it.
      onClickCapture={(e) => {
        if (e.detail > 1) e.stopPropagation();
      }}
    >
      <div className="dock-head" role="alert">
        {warn ? <AlertIcon size={15} /> : <ShieldAskIcon size={15} />}
        <span className="dock-title">{title}</span>
        {source && <span className="chip">{source}</span>}
        <span className="spacer" />
        {queue && <span className="hint">{queue}</span>}
        <button type="button" className="btn small btn-ghost" onClick={() => reveal(id)}>
          Show in transcript
        </button>
      </div>
      {children}
      <div className="dock-actions">{actions}</div>
    </section>
  );
}

function ApprovalDock({
  item,
  sessionId,
  queue,
}: {
  item: Approval;
  sessionId: string;
  queue?: string;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const respond = async (optionId: string) => {
    setBusy(true);
    try {
      await engine.request("approval.respond", {
        sessionId,
        approvalId: item.approvalId,
        optionId,
      });
      // The resolution event removes this dock; stay busy until it does.
    } catch (e) {
      setBusy(false);
      useStore.getState().setEngineError(e as never);
    }
  };
  // Refusing sits apart from allowing, so the two are never confused.
  const order = { deny: 0, "allow-always": 1, allow: 2 } as const;
  const options = [...item.options].sort((a, b) => order[a.kind] - order[b.kind]);
  // Several standing permissions, or a long one, read better as a list than as
  // a row of buttons that wraps.
  const standing = options.filter((o) => o.kind === "allow-always");
  const listed = standing.length > 1 || standing.some((o) => o.label.length > 28);
  return (
    <Dock
      id={item.id}
      title={item.summary || "Approval needed"}
      source={item.toolName}
      queue={queue}
      actions={options.map((o) =>
        listed && o.kind === "allow-always" ? null : (
          <button
            key={o.id}
            type="button"
            className={`btn ${o.kind === "deny" ? "btn-danger deny" : o.kind === "allow" ? "btn-primary" : ""}`}
            disabled={busy}
            onClick={() => void respond(o.id)}
          >
            {o.label}
          </button>
        ),
      )}
    >
      {item.detail && item.detail !== item.summary && (
        <pre className="dock-detail selectable">{item.detail}</pre>
      )}
      {item.toolName === "task" && (
        <p className="dock-text">
          A subagent works on its own: its commands and edits will not ask first.
        </p>
      )}
      {listed && (
        <div className="dock-options">
          {standing.map((o) => (
            <button
              key={o.id}
              type="button"
              className="dock-option"
              disabled={busy}
              onClick={() => void respond(o.id)}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
    </Dock>
  );
}

function InteractionDock({
  item,
  sessionId,
  queue,
}: {
  item: Interaction;
  sessionId: string;
  queue?: string;
}): JSX.Element {
  const ui = item.ui;
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState(ui.kind === "editor" ? ui.initial : "");

  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = Date.now();
    const at = document.activeElement;
    const typing =
      (at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement) && at.value !== "";
    // Never out of a sentence: the rest of it would land in the answer.
    if (!typing) field.current?.focus();
  }, []);

  const respond = async (value: unknown, cancelled = false) => {
    setBusy(true);
    try {
      await answerInteraction(sessionId, item.requestId, value, cancelled);
    } catch (e) {
      setBusy(false);
      useStore.getState().setEngineError(e as never);
    }
  };

  const source = item.extensionName !== "extension" ? item.extensionName : undefined;
  const cancel = (label = "Cancel") => (
    <button
      type="button"
      className="btn"
      disabled={busy}
      onClick={() => void respond(undefined, true)}
    >
      {label}
    </button>
  );

  switch (ui.kind) {
    case "confirm":
      return (
        <Dock
          id={item.id}
          title={ui.title}
          source={source}
          queue={queue}
          actions={
            <>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void respond(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void respond(true)}
              >
                Confirm
              </button>
            </>
          }
        >
          {ui.message && <p className="dock-text selectable">{ui.message}</p>}
        </Dock>
      );
    case "select":
      return (
        <Dock
          id={item.id}
          title={ui.title}
          source={source}
          queue={queue}
          warn={ui.options.some((o) => o.danger)}
          actions={cancel("Dismiss")}
        >
          {ui.message && <p className="dock-text pre selectable">{ui.message}</p>}
          <div className="dock-options">
            {ui.options.map((o) => (
              <button
                key={o.id}
                type="button"
                className={`dock-option${o.danger ? " danger" : ""}`}
                disabled={busy}
                onClick={() => void respond(o.id)}
              >
                {o.label}
                {o.description && <span className="menu-description">{o.description}</span>}
              </button>
            ))}
          </div>
        </Dock>
      );
    case "input":
    case "editor":
      return (
        <Dock
          id={item.id}
          title={ui.title}
          source={source}
          queue={queue}
          actions={
            <>
              {cancel()}
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy}
                onClick={() => void respond(text)}
              >
                Submit
              </button>
            </>
          }
        >
          {ui.kind === "input" ? (
            <input
              ref={field}
              className="input"
              type={ui.secret ? "password" : "text"}
              placeholder={ui.placeholder}
              aria-label={ui.title}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter" || composing(e) || e.repeat || busy) return;
                // An Enter this early was meant for what had the focus before.
                if (Date.now() - shownAt.current > 300) void respond(text);
              }}
            />
          ) : (
            <textarea
              ref={field}
              className="input"
              rows={8}
              aria-label={ui.title}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          )}
        </Dock>
      );
    default:
      return (
        <Dock
          id={item.id}
          title="This extension asked for something the app cannot show"
          source={source}
          queue={queue}
          warn
          actions={cancel("Dismiss")}
        >
          {ui.kind === "unsupported" && <p className="dock-text">{ui.description}</p>}
        </Dock>
      );
  }
}
