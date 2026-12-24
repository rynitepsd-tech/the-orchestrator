/**
 * Live todo checklist — the agent's plan, docked on the composer.
 *
 * Collapsed: progress plus the task in flight, readable from across the room.
 * Expanded: every phase and task with its status. Disappears when the list
 * is empty or fully done — a finished plan is history, not chrome.
 */

import type { TodoTaskItem } from "@orchestrator/protocol";
import type { JSX } from "react";
import { useState } from "react";
import { fmtCount } from "../store";
import {
  AlertIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  DashedCircleIcon,
  FailIcon,
  type IconComponent,
} from "./icons";
import { Gauge, OrbitMark } from "./ui/marks";

const STATUS: Record<TodoTaskItem["status"], { Icon?: IconComponent; label: string }> = {
  pending: { Icon: DashedCircleIcon, label: "To do" },
  in_progress: { label: "In progress" },
  completed: { Icon: CheckCircleIcon, label: "Done" },
  abandoned: { Icon: FailIcon, label: "Dropped" },
  blocked: { Icon: AlertIcon, label: "Blocked" },
};

export function TodoStrip({
  phases,
}: {
  phases: Array<{ name: string; tasks: TodoTaskItem[] }>;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const tasks = phases.flatMap((p) => p.tasks);
  const done = tasks.filter((t) => t.status === "completed" || t.status === "abandoned").length;
  const current = tasks.find((t) => t.status === "in_progress");
  const blocked = tasks.filter((t) => t.status === "blocked").length;

  if (tasks.length === 0 || done === tasks.length) return null;

  return (
    <section className={`dock dock-todo${open ? " open" : ""}`} aria-label="Plan">
      <button
        type="button"
        className="todo-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <Gauge value={done / tasks.length} size={15} />
        <span className="todo-count">
          {fmtCount(done)}/{fmtCount(tasks.length)}
        </span>
        <span className="todo-current truncate">
          {current ? current.content : blocked > 0 ? `${blocked} blocked` : "Plan"}
        </span>
        <span className="disclosure">
          <ChevronRightIcon size={13} />
        </span>
      </button>
      {open && (
        <div className="todo-body">
          {phases.map((p) => (
            <div key={p.name} className="todo-phase">
              {phases.length > 1 && <div className="todo-phase-name">{p.name}</div>}
              {p.tasks.map((t, i) => {
                const { Icon, label } = STATUS[t.status];
                return (
                  <div key={i} className={`todo-task s-${t.status}`}>
                    <span className="todo-icon" title={label}>
                      {Icon ? <Icon size={14} /> : <OrbitMark size={14} spinning />}
                    </span>
                    <span className="todo-task-text">
                      {t.content}
                      {t.blocker && <span className="todo-blocker">{t.blocker}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
