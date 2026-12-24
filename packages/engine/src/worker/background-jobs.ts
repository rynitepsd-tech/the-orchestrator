/**
 * Which of a session's background jobs its task has to wait for.
 *
 * Since OMP 19.4.10 a command left running with `&` is a background job like
 * any other, dev servers included. OMP marks the ones nobody waits for
 * (`holdsRun: false`), and its own wait skips them. Counting every running job
 * instead let one dev server refuse `submit_answer` and stall settling.
 *
 * With `waitShellJobs` set on the session, a job started with a finite
 * `timeout` does hold the run: that is work with an end.
 */
import {
  type AsyncJob,
  type AsyncJobManagerApi,
  holdsOwnerRun,
} from "@oh-my-pi/pi-coding-agent/async/job-manager";

export { holdsOwnerRun };

/** The slice of `AgentSession` these need. */
export interface JobOwner {
  readonly asyncJobManager: AsyncJobManagerApi | undefined;
  getAgentId(): string | undefined;
}

/** Every job this session left running, dev servers included. */
export function runningJobs(session: JobOwner): AsyncJob[] {
  return session.asyncJobManager?.getRunningJobs({ ownerId: session.getAgentId() }) ?? [];
}

/** Whether a command or subagent this request waits for is running now. */
export function requiredWorkRuns(session: JobOwner, earlier: ReadonlySet<string>): boolean {
  return runningJobs(session).some((job) => holdsOwnerRun(job) && !earlier.has(job.id));
}

/**
 * Whether required background work is still running, or has finished and its
 * result has not reached the agent yet. Jobs in `earlier` belong to a previous
 * request and are not waited for.
 */
export function hasPendingWork(session: JobOwner, earlier: ReadonlySet<string>): boolean {
  if (requiredWorkRuns(session, earlier)) return true;
  const delivery = session.asyncJobManager?.getDeliveryState(
    { ownerId: session.getAgentId() },
    true,
  );
  return Boolean(delivery && (delivery.queued > 0 || delivery.delivering));
}

/**
 * Stop the work the current run is waiting for and leave dev servers running.
 * `cancelAll` would end those too, and pressing Stop says nothing about them.
 */
export function cancelRequiredJobs(session: JobOwner): void {
  const ownerId = session.getAgentId();
  for (const job of runningJobs(session)) {
    if (holdsOwnerRun(job)) session.asyncJobManager?.cancel(job.id, { ownerId });
  }
}

/** OMP kills what ignores the first signal after a moment; no exit waits longer than this. */
const STOP_ALL_MS = 1_500;

/**
 * End every command still running in the background, dev servers and the ones
 * subagents started included. For when the worker exits: OMP (19.4.10) leaves
 * them to a host that is not its own terminal. Once the worker is gone nothing
 * lists them any more, so they would hold their port until the next restart of
 * the computer.
 */
export async function stopBackgroundCommands(
  session: Pick<JobOwner, "asyncJobManager">,
): Promise<void> {
  const manager = session.asyncJobManager;
  const commands = manager?.getRunningJobs().filter((job) => job.origin === "shellChild") ?? [];
  if (!manager || !commands.length) return;
  for (const job of commands) manager.cancel(job.id);
  await Promise.race([
    Promise.allSettled(commands.map((job) => job.promise)),
    Bun.sleep(STOP_ALL_MS),
  ]);
}
