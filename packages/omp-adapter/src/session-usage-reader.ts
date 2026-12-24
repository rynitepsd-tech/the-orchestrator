/**
 * Read authoritative usage records out of a persisted OMP session file.
 *
 * Session files are append-only JSONL (see docs/SESSION_MODEL.md). Assistant
 * messages carry provider-reported usage in the same shape the live
 * `turn_end` path sees (see usage-extract.ts):
 *
 *   { type: "message", message: { role: "assistant",
 *       usage: { input, output, cacheRead, cacheWrite, totalTokens,
 *                cost: { total } },
 *       provider, model, responseId, timestamp } }
 *
 * `model_usage` entries record spend that has no message of its own (cache
 * warming, judge calls) with the same `usage` shape; they are read too.
 *
 * Records built here use source "omp-session" — the highest authority tier —
 * so a reindex reconciles (replaces) whatever live counters recorded.
 *
 * Identity note (fork correctness): a forked session file CONTAINS the parent's
 * history, including its responseIds. The global usage index dedups on
 * responseId across sessions, so reindexing a fork never double-counts the
 * provider activity that produced the copied history.
 */

import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import { CHANGE_JOURNAL_FILE } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import type { UsageRecord } from "@orchestrator/protocol";
import { usageMessageId, usageRecordFromMessage } from "./usage-extract";

export interface SessionFileUsage {
  ompSessionId: string;
  cwd: string;
  title?: string;
  records: UsageRecord[];
  advisorIdentities: Map<string, { id: string; name: string }>;
}

/**
 * Who the rows in a transcript belong to.
 *
 * A primary session file needs none of this — it *is* the session, and its
 * rows are the primary agent's. Nested transcripts (`<session-dir>/Foo.jsonl`
 * for a subagent, `<session-dir>/__advisor.foo.jsonl` for an advisor) are
 * separate files with their own session headers, but their tokens were spent
 * on behalf of the PARENT session and must be filed under it.
 */
interface TranscriptActor {
  actorType: UsageRecord["actorType"];
  actorId: string;
  actorName?: string;
  /** The parent session these rows are attributed to. */
  ompSessionId: string;
  /** The parent session's project, for the "By project" rollup. */
  projectId?: string;
}

export async function readSessionFileUsage(
  filePath: string,
  actor?: TranscriptActor,
): Promise<SessionFileUsage | null> {
  // OMP 19.x keeps its record of file changes beside the nested transcripts,
  // under the same extension. Nobody spent anything in it.
  if (basename(filePath) === CHANGE_JOURNAL_FILE) return null;
  let ompSessionId = "";
  let cwd = "";
  let title: string | undefined;
  const records: UsageRecord[] = [];
  const advisorIdentities: SessionFileUsage["advisorIdentities"] = new Map();

  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // a torn final line from a crashed writer is expected, not fatal
      }

      if (entry?.type === "session") {
        ompSessionId = String(entry.id ?? "");
        cwd = String(entry.cwd ?? "");
        continue;
      }
      if (entry?.type === "title" && typeof entry.title === "string" && entry.title.trim()) {
        title = entry.title.trim();
        continue;
      }
      if (entry?.type === "custom" && entry.customType === "orchestrator.review-owner") {
        const owner = entry.data;
        if (
          typeof owner?.sdkName === "string" &&
          typeof owner.advisorId === "string" &&
          typeof owner.advisorName === "string"
        ) {
          advisorIdentities.set(owner.sdkName, { id: owner.advisorId, name: owner.advisorName });
        }
        continue;
      }
      if (entry?.type === "model_usage" && entry.usage) {
        // Spend with no transcript message of its own: prompt-cache warming
        // replays (on by default since OMP 18.3.5), auto-effort
        // classification and other judge calls. Omitting these understated
        // what a session really cost.
        const scope = actor?.ompSessionId || ompSessionId || filePath;
        const at = Date.parse(String(entry.timestamp ?? ""));
        const rec = usageRecordFromMessage(
          {
            usage: entry.usage,
            provider: entry.provider,
            model: entry.model,
            timestamp: Number.isFinite(at) ? at : undefined,
          },
          {
            sessionId: scope,
            projectId: actor?.projectId ?? cwd,
            actorType: actor?.actorType ?? "primary",
            actorId: actor?.actorId ?? "primary",
            actorName:
              actor?.actorName ??
              (typeof entry.purpose === "string" && entry.purpose ? entry.purpose : undefined),
            // Entry id + timestamp: unique per billable event, and identical
            // in a fork's copied history, so the global index dedups it the
            // same way it dedups provider responseIds.
            messageId: `model-usage:${String(entry.id ?? records.length)}:${Number.isFinite(at) ? at : 0}`,
            source: "omp-session",
            ompSessionId: scope,
          },
        );
        if (rec) records.push(rec);
        continue;
      }
      if (entry?.type !== "message") continue;
      const msg = entry.message;
      if (msg?.role !== "assistant") continue;

      // Nested transcripts get the PARENT's scope and the real actor; a
      // primary file is its own scope and its rows are the primary agent's.
      const scope = actor?.ompSessionId || ompSessionId || filePath;
      const rec = usageRecordFromMessage(msg, {
        sessionId: scope,
        projectId: actor?.projectId ?? cwd,
        actorType: actor?.actorType ?? "primary",
        actorId: actor?.actorId ?? "primary",
        actorName: actor?.actorName,
        messageId: usageMessageId(msg, `entry:${String(entry.id ?? records.length)}`),
        source: "omp-session",
        ompSessionId: scope,
      });
      if (rec) records.push(rec);
    }
  } catch {
    return null; // unreadable file: skip rather than fail the whole reindex
  }

  if (!ompSessionId && records.length === 0) return null;
  return { ompSessionId, cwd, title, records, advisorIdentities };
}
