import type { SessionId, VerificationEvidence } from "@orchestrator/protocol";
import type { JSX } from "react";
import { useState } from "react";
import { engine, errorMessage } from "../engine-client";
import { wake } from "../lib/sessions";
import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  GlobeIcon,
  TerminalIcon,
} from "./icons";
import { CopyButton } from "./ui/CopyButton";

const RECENT_RUNS = 8;

/** Tool outcomes are supporting context, not a second answer or a test-success badge. */
export function EvidenceList({
  sessionId,
  requestId,
  evidence,
}: {
  sessionId: SessionId;
  requestId: string;
  evidence: VerificationEvidence[];
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string>();
  const records = evidence.filter((record) => record.requestId === requestId);
  const failed = records.filter((record) => record.status === "failed").length;
  const incomplete = records.some((record) => record.stale || !record.revision);
  const visible = showAll ? records : records.slice(-RECENT_RUNS);

  async function refresh() {
    if (refreshing) return;
    setRefreshing(true);
    setError(undefined);
    try {
      if (!(await wake(sessionId))) return;
      // task.updated owns the refreshed records; this does not rerun any tools.
      await engine.request("session.evidence.refresh", { sessionId, requestId });
    } catch (cause) {
      setError(`Could not check coverage: ${errorMessage(cause)}`);
    } finally {
      setRefreshing(false);
    }
  }

  return (
    <details
      className="outcome-card evidence-list"
      aria-label="Verification evidence"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary className="outcome-head">
        <TerminalIcon size={15} />
        <span className="outcome-title">
          {records.length === 1 ? "1 recorded run" : `${records.length} recorded runs`}
        </span>
        {failed > 0 && <span className="evidence-failure">{failed} failed</span>}
        {incomplete && (
          <span
            className="hint"
            title="Files changed after some of these ran, or the workspace state at the time is unknown."
          >
            May be out of date
          </span>
        )}
        <span className="tool-meta">
          <span className="disclosure">
            <ChevronRightIcon size={13} />
          </span>
        </span>
      </summary>
      {expanded && (
        <div className="evidence-content" aria-busy={refreshing}>
          <div className="evidence-toolbar">
            <p className="hint">
              What the agent ran and what came back. Not a claim that everything passed.
            </p>
            <button
              type="button"
              className="btn small"
              disabled={refreshing || records.length === 0}
              onClick={() => void refresh()}
              title="Compare these runs with the files as they are now, without running anything again"
            >
              {refreshing ? "Comparing…" : "Check if current"}
            </button>
          </div>
          {error && (
            <div className="banner" role="alert">
              <AlertIcon size={15} />
              <div className="banner-body">{error}</div>
            </div>
          )}
          {visible.map((record) => (
            <EvidenceRecord key={record.id} record={record} />
          ))}
          {records.length > RECENT_RUNS && (
            <button type="button" className="outcome-more" onClick={() => setShowAll(!showAll)}>
              {showAll ? `Show the latest ${RECENT_RUNS}` : `Show all ${records.length}`}
            </button>
          )}
        </div>
      )}
    </details>
  );
}

function outcomeOf(record: VerificationEvidence): string {
  if (record.status === "failed")
    return record.exitCode === undefined ? "Failed" : `Failed, exit ${record.exitCode}`;
  if (record.kind === "command")
    return record.exitCode === undefined ? "No exit code" : `Exit ${record.exitCode}`;
  return record.status === "passed" ? "Assertions passed" : "Observed";
}

function asText(record: VerificationEvidence): string {
  return [
    record.label,
    `${record.kind} · ${record.status}${record.exitCode === undefined ? "" : ` · exit ${record.exitCode}`}`,
    `Started: ${record.startedAt}\nFinished: ${record.finishedAt}`,
    `Revision: ${record.revision ?? "unavailable"} · ${record.stale ? "coverage unconfirmed" : "matched at last capture"}`,
    record.detail,
    record.output ?? "Output unavailable.",
    record.artifactPaths?.length ? `Artifacts:\n${record.artifactPaths.join("\n")}` : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function EvidenceRecord({ record }: { record: VerificationEvidence }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const failed = record.status === "failed";
  const command = record.kind === "command";
  return (
    <details
      className="evidence-record"
      onToggle={(event) => setExpanded(event.currentTarget.open)}
    >
      <summary>
        {failed ? (
          <CloseIcon size={14} className="evidence-failure" />
        ) : command ? (
          <CheckIcon size={14} className="tool-icon" />
        ) : (
          <GlobeIcon size={14} className="tool-icon" />
        )}
        <span className={`evidence-label truncate${command ? " mono" : ""}`} title={record.label}>
          {record.label}
        </span>
        <span className="tool-meta">
          <span className={failed ? "evidence-failure" : undefined}>{outcomeOf(record)}</span>
          <span className="disclosure">
            <ChevronRightIcon size={13} />
          </span>
        </span>
      </summary>
      {expanded && (
        <div className="evidence-body">
          <dl className="evidence-meta">
            <dt>Coverage</dt>
            <dd>
              {record.stale || !record.revision
                ? "Not confirmed for the files as they are now."
                : "Files matched at the last comparison. External and browser state are not covered."}
            </dd>
            <dt>Finished</dt>
            <dd>
              <time dateTime={record.finishedAt}>
                {new Date(record.finishedAt).toLocaleString()}
              </time>
            </dd>
            <dt>Revision</dt>
            <dd className="mono">{record.revision ?? "Unavailable"}</dd>
          </dl>
          {record.detail && <p className="hint">{record.detail}</p>}
          <div className="code-surface">
            <CopyButton text={asText(record)} label="Copy this run" />
            <pre className={`tool-output${failed ? " error" : ""}`}>
              {record.output ?? "Output unavailable."}
            </pre>
          </div>
          {record.artifactPaths?.length ? (
            <div className="evidence-artifacts">
              <span className="hint">Saved files</span>
              {record.artifactPaths.map((path) => (
                <span className="mono" key={path}>
                  {path}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      )}
    </details>
  );
}
