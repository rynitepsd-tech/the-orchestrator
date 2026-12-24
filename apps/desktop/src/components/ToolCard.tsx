/**
 * Tool calls. One quiet line each, output or diff only on request; a failed
 * call opens itself, because those are the ones worth reading.
 */

import type { ToolDetail, ToolFileChange } from "@orchestrator/protocol";
import type { JSX } from "react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { basename } from "../lib/prefs";
import type { TranscriptItem } from "../store";
import { fmtCount, fmtDuration, useStore } from "../store";
import type { OmpToolViewData, OmpToolViewElement } from "../types/omp-tool-view";
import {
  ChevronRightIcon,
  EyeIcon,
  FilePlusIcon,
  type IconComponent,
  PencilIcon,
  PlugIcon,
  SearchIcon,
  ShieldAskIcon,
  TerminalIcon,
  WrenchIcon,
} from "./icons";
import { CopyButton } from "./ui/CopyButton";
import { OrbitMark } from "./ui/marks";

export type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

function argSummary(name: string, args: Record<string, unknown>, detail?: ToolDetail): string {
  if (detail?.kind === "bash") return detail.command;
  if (detail?.kind === "edit" || detail?.kind === "write" || detail?.kind === "read")
    return detail.path;
  if (detail?.kind === "search") return `"${detail.query}"`;
  switch (name) {
    case "bash":
      return String(args.command ?? "");
    case "read":
    case "write":
    case "edit":
    case "ast_edit":
    case "apply_patch":
      return String(args.path ?? args.file ?? "");
    case "grep":
    case "ast_grep":
    case "glob":
      return String(args.pattern ?? args.query ?? "");
    default: {
      const first = Object.values(args).find((v) => typeof v === "string");
      return typeof first === "string" ? first.slice(0, 120) : "";
    }
  }
}

/** "server__tool" style MCP names render with explicit MCP identity. */
export function toolTitle(name: string): { label: string; mcp?: string } {
  // OMP names them mcp__<server>_<tool>; older sessions have mcp__<server>__<tool>.
  const m =
    /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name) ??
    /^mcp__([^_]+)_(.+)$/.exec(name) ??
    /^([^_]+)__(.+)$/.exec(name);
  if (m) return { label: m[2], mcp: m[1] };
  return { label: name };
}

/** Every file a call touched, whichever tool did it: edits run inside bash count too. */
export function toolChanges(d?: ToolDetail): ToolFileChange[] {
  if (d?.kind === "bash") return d.changes ?? [];
  if (d?.kind === "edit")
    return (
      d.files ?? [
        {
          path: d.path,
          op: "update",
          additions: d.additions,
          deletions: d.deletions,
          diff: d.diff,
        },
      ]
    );
  if (d?.kind === "write")
    return [{ path: d.path, op: d.created ? "create" : "update", additions: 0, deletions: 0 }];
  return [];
}

export type ToolCategory = "cmd" | "read" | "edit" | "search" | "other";

export function toolCategory(t: ToolItem): ToolCategory {
  const k = t.detail?.kind;
  if (k === "bash" || t.name === "bash") return "cmd";
  if (k === "read" || t.name === "read") return "read";
  if (
    k === "edit" ||
    k === "write" ||
    ["edit", "ast_edit", "apply_patch", "write"].includes(t.name)
  )
    return "edit";
  if (k === "search" || ["grep", "ast_grep", "glob", "search"].includes(t.name)) return "search";
  return "other";
}

const CATEGORY_ICON: Record<ToolCategory, IconComponent> = {
  cmd: TerminalIcon,
  read: EyeIcon,
  edit: PencilIcon,
  search: SearchIcon,
  other: WrenchIcon,
};

export function ToolIcon({ tool, size = 14 }: { tool: ToolItem; size?: number }): JSX.Element {
  const Glyph =
    tool.detail?.kind === "write" && tool.detail.created
      ? FilePlusIcon
      : toolTitle(tool.name).mcp
        ? PlugIcon
        : CATEGORY_ICON[toolCategory(tool)];
  return <Glyph size={size} className="tool-icon" />;
}

/** "Read", "Ran", "Edited": what happened, or is happening, in one word. */
function toolVerb(t: ToolItem): string | undefined {
  const running = t.state === "running";
  // Refused or failed: nothing was changed, so the past tense would be a lie.
  if (t.state === "error" && toolCategory(t) === "edit")
    return t.name === "write" || t.detail?.kind === "write" ? "Could not write" : "Could not edit";
  switch (toolCategory(t)) {
    case "cmd":
      return running ? "Running" : "Ran";
    case "read":
      return running ? "Reading" : "Read";
    case "edit":
      if (t.name === "write" || t.detail?.kind === "write")
        return running
          ? "Writing"
          : t.detail?.kind === "write" && t.detail.created
            ? "Created"
            : "Wrote";
      return running ? "Editing" : "Edited";
    case "search":
      return running ? "Searching" : "Searched";
    default:
      return undefined;
  }
}

/**
 * Tools with a NATIVE card here: file-link clicks, inline diffs, and the
 * compact one-line style. Everything else renders through OMP's own
 * <omp-tool-view> component — ~35 specialized renderers (todo, task, hub,
 * lsp, eval, browser, github, memory…) plus a decent generic card for
 * MCP/unknown tools, kept in sync with the OMP release automatically.
 */
const NATIVE_TOOL_NAMES = new Set([
  "bash",
  "edit",
  "ast_edit",
  "apply_patch",
  "write",
  "read",
  "grep",
  "ast_grep",
  "glob",
  "search",
]);

function OmpToolCard({ item }: { item: Extract<TranscriptItem, { kind: "tool" }> }): JSX.Element {
  const ref = useRef<OmpToolViewElement>(null);
  const data = useMemo<OmpToolViewData>(
    () => ({
      name: item.name,
      args: (item.args ?? {}) as Record<string, unknown>,
      result: item.ompResult
        ? {
            // content must be an array — the renderer iterates it unguarded.
            content: item.ompResult.content ?? [],
            details: item.ompResult.details,
            isError: item.ompResult.isError,
          }
        : undefined,
      running: item.state === "running" || undefined,
    }),
    [item.name, item.args, item.ompResult, item.state],
  );
  // The element takes its payload via PROPERTY; attributes are not observed.
  useEffect(() => {
    if (ref.current) ref.current.data = data;
  }, [data]);
  return (
    <div className="tool-omp">
      <omp-tool-view ref={ref} />
    </div>
  );
}

export const ToolCard = memo(function ToolCard({
  item,
  projectPath,
}: {
  item: ToolItem;
  projectPath?: string;
}): JSX.Element {
  const { label, mcp } = toolTitle(item.name);
  const d = item.detail;
  // Hooks live above the OMP-card early return: the return condition can flip
  // mid-lifecycle (a running tool ending without an OMP payload), and a
  // changed hook count between renders is a React crash.
  const [openState, setOpen] = useState<boolean | null>(null);
  // Rich rendering for the long tail — only when we have the raw payload
  // (or the call is still running); old replays keep the text fallback.
  if (!NATIVE_TOOL_NAMES.has(item.name) && (item.state === "running" || item.ompResult)) {
    return <OmpToolCard item={item} />;
  }
  // File-flavoured tool calls get a clickable path, like Codex/Claude Code.
  const clickPath =
    d?.kind === "edit" || d?.kind === "write" || d?.kind === "read" ? d.path : undefined;
  const openPath = () => {
    if (!clickPath) return;
    if (!clickPath.startsWith("/") && !projectPath) return;
    const abs = clickPath.startsWith("/") ? clickPath : `${projectPath}/${clickPath}`;
    useStore.getState().openFilePreview({ path: abs, projectPath });
  };
  const failed = item.state === "error";
  const changes = d?.kind === "edit" || d?.kind === "bash" ? toolChanges(d) : [];
  // One edited file is already named by the row itself; more need a list.
  const listed = d?.kind === "bash" ? changes : changes.length > 1 ? changes : [];
  const single = d?.kind === "edit" && listed.length === 0 ? changes[0]?.diff : undefined;
  const commands = d?.kind === "bash" ? (d.toolCommands ?? []) : [];
  const hasBody = Boolean(single || listed.length || item.output || (item.error && failed));
  const open = hasBody && (openState ?? failed);
  const arg = argSummary(item.name, item.args, d);
  const toggle = () => setOpen((v) => !(v ?? failed));

  return (
    <div className={`tool-card ${item.state}${open ? " open" : ""}`}>
      <div
        className={`tool-head${hasBody ? " expandable" : ""}`}
        onClick={hasBody ? toggle : undefined}
      >
        {item.awaiting ? (
          <ShieldAskIcon size={14} className="tool-awaiting" />
        ) : item.state === "running" ? (
          <OrbitMark size={14} spinning />
        ) : (
          <ToolIcon tool={item} />
        )}
        {mcp && <span className="chip">{mcp}</span>}
        <span className="tool-verb">{toolVerb(item) ?? label}</span>
        {clickPath ? (
          <button
            type="button"
            className="tool-arg mono file-ref"
            title={`${arg}\nClick to preview`}
            onClick={(e) => {
              e.stopPropagation();
              openPath();
            }}
          >
            {basename(arg)}
            {listed.length > 1 &&
              ` and ${fmtCount(listed.length - 1 + (d?.kind === "edit" ? (d.filesOmitted ?? 0) : 0))} more`}
          </button>
        ) : (
          <span className="tool-arg mono" title={arg}>
            {arg}
          </span>
        )}
        {commands.slice(0, 3).map((c, i) => (
          <span
            key={i}
            className={`chip${c.ok ? "" : " danger"}`}
            title={`${c.server ? `${c.server}: ` : ""}${c.tool}${c.ok ? "" : ", failed"}`}
          >
            {c.server ? `${c.server}: ${c.tool}` : c.tool}
          </span>
        ))}
        {commands.length > 3 && <span className="hint">+{commands.length - 3}</span>}
        <span className="tool-meta">
          {item.awaiting && <span className="tool-awaiting">Waiting for approval</span>}
          {item.background && (
            <span title="The command was still running when this returned.">In background</span>
          )}
          {changes.some((c) => c.additions || c.deletions) && (
            <DiffStat
              additions={changes.reduce((n, c) => n + c.additions, 0)}
              deletions={changes.reduce((n, c) => n + c.deletions, 0)}
            />
          )}
          {d?.kind === "search" && d.matches !== undefined && (
            <span>
              {fmtCount(d.matches)} match{d.matches === 1 ? "" : "es"}
            </span>
          )}
          {d?.kind === "search" && d.matches === undefined && d.files !== undefined && (
            <span>
              {fmtCount(d.files)} file{d.files === 1 ? "" : "s"}
            </span>
          )}
          {d?.kind === "read" && d.lines !== undefined && d.lines > 0 && (
            <span>
              {fmtCount(d.lines)} line{d.lines === 1 ? "" : "s"}
            </span>
          )}
          {d?.kind === "bash" && typeof d.exitCode === "number" && d.exitCode !== 0 && (
            <span className="tool-exit">exit {d.exitCode}</span>
          )}
          {typeof item.durationMs === "number" && item.durationMs > 500 && (
            <span className="num">{fmtDuration(item.durationMs)}</span>
          )}
          {hasBody && (
            <button
              type="button"
              className="disclosure"
              aria-label={`${open ? "Hide" : "Show"} the result of ${label}`}
              aria-expanded={open}
              onClick={(e) => {
                e.stopPropagation();
                toggle();
              }}
            >
              <ChevronRightIcon size={13} />
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="tool-body">
          {single ? (
            <Diff diff={single} />
          ) : item.output && (d?.kind === "bash" || listed.length === 0) ? (
            <Output text={item.output} error={failed} />
          ) : null}
          {listed.length > 0 && (
            <ChangeList
              changes={listed}
              omitted={
                d?.kind === "bash"
                  ? d.changesOmitted
                  : d?.kind === "edit"
                    ? d.filesOmitted
                    : undefined
              }
            />
          )}
          {item.error && failed && !item.output && (
            <pre className="tool-output error">{item.error.slice(0, 600)}</pre>
          )}
        </div>
      )}
    </div>
  );
});

const OP_LABEL = { create: "New", delete: "Deleted", move: "Moved" } as const;

/** Files changed by one call, each opening its own diff. */
function ChangeList({
  changes,
  omitted,
}: {
  changes: ToolFileChange[];
  omitted?: number;
}): JSX.Element {
  return (
    <div className="change-list">
      {changes.map((c, i) => {
        const path = c.movedTo ?? c.path;
        const name = basename(path);
        const row = (
          <>
            <span className="file-name">{name}</span>
            <span className="file-dir truncate">
              {c.movedTo ? `from ${c.path}` : path.slice(0, -name.length - 1)}
            </span>
            <span className="tool-meta">
              {c.op !== "update" && (
                <span className={c.op === "delete" ? "tool-exit" : undefined}>
                  {OP_LABEL[c.op]}
                </span>
              )}
              {(c.additions > 0 || c.deletions > 0) && (
                <DiffStat additions={c.additions} deletions={c.deletions} />
              )}
              {c.diff && (
                <span className="disclosure">
                  <ChevronRightIcon size={13} />
                </span>
              )}
            </span>
          </>
        );
        return c.diff ? (
          <details key={i} className="change-row">
            <summary title={path}>{row}</summary>
            <Diff diff={c.diff} />
          </details>
        ) : (
          <div key={i} className="change-row" title={path}>
            <div className="change-line">{row}</div>
          </div>
        );
      })}
      {omitted ? (
        <div className="hint change-line">
          {fmtCount(omitted)} more file{omitted === 1 ? "" : "s"} changed
        </div>
      ) : null}
    </div>
  );
}

export function DiffStat({
  additions,
  deletions,
}: {
  additions: number;
  deletions: number;
}): JSX.Element {
  return (
    <span className="diffstat">
      {additions > 0 && <span className="add">+{fmtCount(additions)}</span>}
      {deletions > 0 && <span className="del">−{fmtCount(deletions)}</span>}
    </span>
  );
}

const OUTPUT_COLLAPSE_LINES = 14;

const Output = memo(function Output({
  text,
  error,
}: {
  text: string;
  error?: boolean;
}): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const lines = text.replace(/\n+$/, "").split("\n");
  const long = lines.length > OUTPUT_COLLAPSE_LINES;
  const shown =
    long && !expanded
      ? [...lines.slice(0, 6), `… ${fmtCount(lines.length - 12)} lines …`, ...lines.slice(-6)]
      : lines;
  return (
    <div className="code-surface">
      <CopyButton text={text} label="Copy output" />
      <pre className={`tool-output${error ? " error" : ""}`}>{shown.join("\n")}</pre>
      {long && (
        <button type="button" className="code-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Collapse" : `Show all ${fmtCount(lines.length)} lines`}
        </button>
      )}
    </div>
  );
});

const DIFF_COLLAPSE_LINES = 80;

function diffLineClass(lines: string[], i: number): string | undefined {
  const l = lines[i];
  // "--- a" then "+++ b" names a file. Alone, either is a changed line that
  // happens to start that way, such as a removed SQL comment.
  if (l.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) return undefined;
  if (l.startsWith("+++ ") && lines[i - 1]?.startsWith("--- ")) return undefined;
  if (l.startsWith("+")) return "l-add";
  if (l.startsWith("-")) return "l-del";
  if (l.startsWith("@@")) return "l-hunk";
  return undefined;
}

export const Diff = memo(function Diff({ diff }: { diff: string }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const all = diff.replace(/\n+$/, "").split("\n");
  // git's preamble only repeats the path the row above already shows. A diff
  // with no hunks (a mode change, a binary file) has nothing else to say.
  const lines = all.slice(
    Math.max(
      0,
      all.findIndex((l) => l.startsWith("@@")),
    ),
  );
  const long = lines.length > DIFF_COLLAPSE_LINES;
  const shown = expanded ? lines : lines.slice(0, DIFF_COLLAPSE_LINES);
  return (
    <div className="code-surface">
      <CopyButton text={diff} label="Copy diff" />
      <pre className="diff">
        {/* The inner box is as wide as the longest line, so a line's tint
            still covers it after scrolling sideways. */}
        <div className="diff-lines">
          {shown.map((l, i) => (
            <div key={i} className={diffLineClass(shown, i)}>
              {l || " "}
            </div>
          ))}
        </div>
      </pre>
      {long && (
        <button type="button" className="code-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Collapse" : `Show all ${fmtCount(lines.length)} lines`}
        </button>
      )}
    </div>
  );
});
