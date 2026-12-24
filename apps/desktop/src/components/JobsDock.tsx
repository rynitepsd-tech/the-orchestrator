/**
 * What the agent left running: dev servers, watchers, long commands.
 *
 * They outlive the turn that started them and keep a port or a core busy, so
 * they stay in view with a way to stop each one.
 */

import type { BackgroundJob } from "@orchestrator/protocol";
import type { JSX } from "react";
import { useEffect, useState } from "react";
import { engine } from "../engine-client";
import { useStore } from "../store";
import { BotIcon, ChevronRightIcon, TerminalIcon } from "./icons";

/** "42s", "12m", "3h 5m": elapsed time that is glanced at, not measured. */
function elapsed(startedAt: string, now: number): string {
  const s = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  if (!Number.isFinite(s)) return "";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function JobsDock({
  jobs,
  sessionId,
}: {
  jobs: BackgroundJob[];
  sessionId: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);

  // The job leaves through the next jobs.update, not here: until the engine
  // says it is gone, it is still running.
  const stop = async (jobId: string) => {
    setStopping((prev) => new Set(prev).add(jobId));
    const failed = await engine.request("session.job.cancel", { sessionId, jobId }).then(
      // Refused: it ended just now, or is not this session's to stop.
      (r) => !r.ok,
      (e) => {
        useStore.getState().setEngineError(e);
        return true;
      },
    );
    if (!failed) return;
    setStopping((prev) => {
      const next = new Set(prev);
      next.delete(jobId);
      return next;
    });
  };

  return (
    <section className={`dock dock-jobs${open ? " open" : ""}`} aria-label="Running in background">
      <button
        type="button"
        className="todo-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <TerminalIcon size={14} />
        <span className="todo-count">
          {jobs.length === 1 ? "Running in background" : `${jobs.length} running in background`}
        </span>
        <span className={`todo-current truncate${jobs.length === 1 ? " mono" : ""}`}>
          {!open && jobs.length === 1 ? jobs[0].label : ""}
        </span>
        <span className="disclosure">
          <ChevronRightIcon size={13} />
        </span>
      </button>
      {open && (
        <ul className="job-list">
          {jobs.map((job) => (
            <li key={job.id} className="job-row">
              {job.kind === "task" ? <BotIcon size={14} /> : <TerminalIcon size={14} />}
              <span className="job-text">
                <span
                  className={`job-label truncate selectable${job.kind === "command" ? " mono" : ""}`}
                  title={job.label}
                >
                  {job.label}
                </span>
                {job.holdsRun && (
                  <span className="hint" title="The agent waits for this before it finishes.">
                    Agent is waiting
                  </span>
                )}
              </span>
              <span className="hint num">{elapsed(job.startedAt, now)}</span>
              <button
                type="button"
                className="btn small"
                disabled={stopping.has(job.id)}
                aria-label={`Stop ${job.label}`}
                onClick={() => void stop(job.id)}
              >
                {stopping.has(job.id) ? "Stopping…" : "Stop"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
