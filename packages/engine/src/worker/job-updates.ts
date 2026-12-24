/**
 * Tells the host which background jobs a session still has running.
 *
 * OMP says when a job may have changed (`onJobsChanged`, 19.x), so nothing is
 * polled. It also says so for every line a job prints, which is why reports
 * are gathered for a moment and one is sent only when the list differs.
 */
import {
  type AsyncJob,
  collapseCommand,
  holdsOwnerRun,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { BackgroundJob } from "@orchestrator/protocol";
import { type JobOwner, runningJobs } from "./background-jobs";

const KINDS: Record<AsyncJob["type"], BackgroundJob["kind"]> = {
  bash: "command",
  task: "task",
  eval: "other",
  extension: "other",
};

/** Long enough to tell two commands apart; an inline script can be pages. */
const LABEL_MAX = 300;
const GATHER_MS = 50;

export function backgroundJob(job: AsyncJob): BackgroundJob {
  // OMP cuts the label of a command at 120 characters and keeps the whole one here.
  const label = collapseCommand(job.process?.command) || collapseCommand(job.label) || job.id;
  return {
    id: job.id,
    kind: KINDS[job.type] ?? "other",
    label: label.length > LABEL_MAX ? `${label.slice(0, LABEL_MAX - 1)}…` : label,
    startedAt: new Date(job.startTime).toISOString(),
    holdsRun: holdsOwnerRun(job),
  };
}

export function backgroundJobs(session: JobOwner): BackgroundJob[] {
  return runningJobs(session)
    .map(backgroundJob)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.id.localeCompare(b.id));
}

/**
 * Call `send` with the whole list whenever it differs from the one sent last.
 * The host starts out believing that nothing runs. Returns the unsubscribe.
 */
export function watchJobs(session: JobOwner, send: (jobs: BackgroundJob[]) => void): () => void {
  let sent = "[]";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const report = () => {
    timer = undefined;
    const jobs = backgroundJobs(session);
    const key = JSON.stringify(jobs);
    if (key === sent) return;
    sent = key;
    send(jobs);
  };
  const schedule = () => {
    timer ??= setTimeout(report, GATHER_MS);
  };
  const unsubscribe = session.asyncJobManager?.onJobsChanged(schedule);
  schedule();
  return () => {
    clearTimeout(timer);
    unsubscribe?.();
  };
}

/** Stop one of this session's running jobs. Undefined when it is not running any more. */
export function cancelJob(session: JobOwner, jobId: string): AsyncJob | undefined {
  const job = runningJobs(session).find(({ id }) => id === jobId);
  return job && session.asyncJobManager?.cancel(jobId, { ownerId: job.ownerId }) ? job : undefined;
}
