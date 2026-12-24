/**
 * The session's bench of advisors: who is on it, what each is doing, and a
 * switch per advisor. Teal throughout, because teal means "advisor" everywhere.
 */

import type { AdvisorConfig, AdvisorState } from "@orchestrator/protocol";
import type { JSX } from "react";
import { useEffect, useRef, useState } from "react";
import { engine } from "../engine-client";
import { useModelLabel } from "../lib/models";
import { onLive } from "../lib/sessions";
import { type SessionView, useStore } from "../store";
import { UsersIcon } from "./icons";
import { ProviderIcon } from "./ui/marks";
import { Popover } from "./ui/Popover";

const STATE_LABEL: Record<AdvisorState, string> = {
  disabled: "Off",
  idle: "Watching",
  reviewing: "Reviewing",
  paused: "Paused",
  "quota-exhausted": "Out of quota",
  "no-model": "No model",
  failed: "Failed",
};
const TROUBLE = new Set<AdvisorState>(["quota-exhausted", "no-model", "failed"]);

export function AdvisorsButton({ view }: { view: SessionView }): JSX.Element {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const sessionId = view.summary.sessionId;
  const on = view.advisors.filter((a) => a.enabled);
  const states = on.map((a) => view.advisorStates[a.id]).filter(Boolean);
  const reviewing = view.advisorReviewActive || states.includes("reviewing");
  const trouble = states.some((s) => TROUBLE.has(s));

  // The menu bar and the command palette both open this.
  useEffect(() => {
    const show = () => setOpen(true);
    window.addEventListener("orchestrator:configure-advisors", show);
    return () => window.removeEventListener("orchestrator:configure-advisors", show);
  }, []);

  const toggle = (a: AdvisorConfig) => {
    const advisors = view.advisors.map((x) => (x.id === a.id ? { ...x, enabled: !x.enabled } : x));
    void onLive(sessionId, async () => {
      const r = await engine.request("session.advisors.set", { sessionId, advisors });
      // The store updates only after the worker confirms, from its echo.
      useStore.getState().setSessionAdvisors(sessionId, r.advisors);
    });
  };

  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`header-btn advisors-btn${open ? " on" : ""}${on.length ? " has" : ""}${trouble ? " trouble" : ""}`}
        title={
          on.length
            ? on
                .map((a) => {
                  const st = view.advisorStates[a.id];
                  return st ? `${a.name}: ${STATE_LABEL[st]}` : a.name;
                })
                .join("\n")
            : "No advisors on this session"
        }
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <UsersIcon size={14} />
        <span className={`header-btn-label${reviewing ? " shimmer" : ""}`}>
          {reviewing
            ? "Reviewing"
            : on.length
              ? `${on.length} advisor${on.length === 1 ? "" : "s"}`
              : "No advisors"}
        </span>
      </button>
      {open && (
        <Popover
          anchor={ref}
          onClose={() => setOpen(false)}
          align="end"
          label="Advisors for this session"
          className="advisors-pop"
        >
          <div className="pop-title">Advisors</div>
          {view.advisors.length === 0 ? (
            <div className="empty">
              No advisors on this session. Pick a preset that includes some, or add them when you
              start a session.
            </div>
          ) : (
            view.advisors.map((a) => (
              <AdvisorRow
                key={a.id}
                advisor={a}
                state={view.advisorStates[a.id]}
                onToggle={() => toggle(a)}
              />
            ))
          )}
        </Popover>
      )}
    </>
  );
}

function AdvisorRow({
  advisor,
  state,
  onToggle,
}: {
  advisor: AdvisorConfig;
  state?: AdvisorState;
  onToggle: () => void;
}): JSX.Element {
  const model = useModelLabel(advisor.model);
  const shown = advisor.enabled ? (state ?? "idle") : "disabled";
  return (
    <label className="advisor-toggle">
      <ProviderIcon model={advisor.model} size={15} />
      <span className="advisor-toggle-text">
        <span className="advisor-toggle-name">{advisor.name}</span>
        <span className="hint">
          {model}
          <span className={TROUBLE.has(shown) ? "advisor-trouble" : undefined}>
            {" · "}
            {STATE_LABEL[shown]}
          </span>
        </span>
      </span>
      <input
        type="checkbox"
        role="switch"
        aria-checked={advisor.enabled}
        checked={advisor.enabled}
        onChange={onToggle}
      />
    </label>
  );
}
