/**
 * What a finished tool call did, in the shape the UI draws cards from.
 *
 * Live events and session replay both come through here, so a resumed card
 * says exactly what the live one said. Fields are read from OMP's own result
 * types (`tools/details/*.ts` in the installed package, OMP 19.8). Where OMP
 * reports no number the field stays undefined: a card without a count is
 * honest, a card saying "0 matches" is not.
 */
import { diffStats, getEditInputPaths } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { globSearchPath } from "@oh-my-pi/pi-coding-agent/tools/details/glob";
import { parseMCPToolName } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import {
  redactText,
  redactValue,
  type ToolCommand,
  type ToolDetail,
  type ToolFileChange,
} from "@orchestrator/protocol";

type Fields = Record<string, unknown>;

/** Files one card lists. OMP itself stops at 32 per bash run (tools/file-changes.ts). */
const MAX_FILES = 100;
/** Diff text one card carries, matching OMP's own limits for a bash run's changes. */
const MAX_FILE_DIFF_CHARS = 64 * 1024;
const MAX_DIFF_CHARS = 256 * 1024;
/** Tool commands one card lists. A loop in a script can dispatch thousands. */
const MAX_TOOL_COMMANDS = 200;
/** The last line OMP puts on a diff or file body it cut short. */
const CUT_MARK = "… (truncated)";
/**
 * With `edit.mode: apply_patch` (or a model variant that picks it) OMP offers
 * the edit tool under this name, and calls and transcripts keep it
 * (EditTool.customWireName, OMP 19.8). The result is the edit tool's own.
 */
const isEditTool = (name: string) => name === "edit" || name === "apply_patch";

/**
 * Structured detail for one call. `ev` is `{ args?, result }`: a live
 * `tool_execution_end`, or the persisted `toolResult` message as `result`.
 */
export function toolDetail(
  toolName: string,
  ev: { args?: unknown; result?: { details?: unknown } },
  rememberedArgs?: Fields,
): ToolDetail {
  const args = record(ev.args ?? rememberedArgs);
  const details = record(ev.result?.details);
  // Commands and diffs carry whatever was on the command line or in the file.
  return redactValue(detailOf(toolName, args, details));
}

/**
 * The arguments of a call as its card shows them. An edit sends one `input`
 * string that names its files inside (`@@:open <path>` in the default mode
 * since OMP 19.5), so a running card would have no path to show until the
 * result came back.
 */
export function displayArgs(toolName: string, args: Fields): Fields {
  if (!isEditTool(toolName) || argPath(args)) return args;
  const path = inputPath(args.input);
  return path ? { ...args, path } : args;
}

function detailOf(toolName: string, args: Fields, details: Fields): ToolDetail {
  switch (toolName) {
    case "bash":
      return bashDetail(args, details);
    case "edit":
    case "apply_patch": {
      const files = editedFiles(args, details);
      return editDetail(files?.length === 0 ? aimedAt(args, details) : files);
    }
    case "ast_edit":
      return editDetail(astEditedFiles(details));
    case "write": {
      // The write tool also carries messages, process input and settings, none
      // of which is a file. `xdev` and xd:// are how sessions from before
      // OMP 19.1 reached MCP tools; they must still replay as what they were.
      const path = pathOf(details.resolvedPath) ?? argPath(args);
      if (
        !path ||
        details.touchesNoFiles === true ||
        details.xdev !== undefined ||
        pathOf(args.path)?.startsWith("xd://")
      )
        return { kind: "other" };
      return {
        kind: "write",
        path,
        bytes: typeof args.content === "string" ? Buffer.byteLength(args.content, "utf8") : 0,
        // OMP does not say whether the file existed, so neither does the card.
        created: details.created === true ? true : undefined,
      };
    }
    case "read":
      return { kind: "read", path: readPath(args, details), lines: linesRead(details) };
    case "grep":
      return {
        kind: "search",
        query: text(args.pattern),
        matches: count(details.matchCount),
        files: count(details.fileCount),
      };
    case "ast_grep":
      return {
        kind: "search",
        query: text(args.pat ?? args.pattern),
        matches: count(details.matchCount),
        files: count(details.fileCount),
      };
    case "glob":
      // `path` is the glob itself; some models split it into path and pattern.
      return {
        kind: "search",
        query: globSearchPath(args) ?? "",
        files: count(details.fileCount),
      };
    default:
      return { kind: "other" };
  }
}

// --- bash --------------------------------------------------------------------

/**
 * Since OMP 19.1 MCP servers and most built-in tools run as shell commands, so
 * one bash call can hold several tool calls and file edits of its own.
 */
function bashDetail(args: Fields, details: Fields): ToolDetail {
  // `server/tool --help` only prints how to use a tool. It is not a call.
  const ran = records(details.toolCommands).filter((d) => d.mode === "execute");
  const files = new Map<string, ToolFileChange>();
  // `changes` is what the shell itself wrote. Edits made by a tool command are
  // only in that command's own result.
  for (const change of records(details.changes)) {
    const args = record(change.args);
    const inner = record(change.inner);
    if (change.tool === "write") addFiles(files, createdFile(args, inner));
    else if (change.tool === "edit") addFiles(files, compact([fileChange(inner)]));
  }
  const byShell = new Set(files.keys());
  for (const command of ran) {
    addFiles(
      files,
      commandFiles(command)?.filter((file) => !byShell.has(file.path)),
    );
  }
  const { listed, omitted } = bounded([...files.values()]);
  const changesOmitted = (count(details.changesOmitted) ?? 0) + omitted;
  return {
    kind: "bash",
    command: text(args.command),
    // OMP sets this only for a command that ran and failed.
    exitCode: count(details.exitCode),
    ...(ran.length > 0 ? { toolCommands: toolCommandsOf(ran) } : {}),
    ...(listed.length > 0 ? { changes: listed } : {}),
    ...(changesOmitted > 0 ? { changesOmitted } : {}),
  };
}

function toolCommandsOf(dispatches: Fields[]): ToolCommand[] {
  // An MCP result names its server and tool exactly.
  const exact = new Map<string, { tool: string; server: string }>();
  for (const { tool, inner } of dispatches) {
    const { serverName, mcpToolName } = record(inner);
    if (typeof serverName === "string" && typeof mcpToolName === "string") {
      exact.set(text(tool), { tool: mcpToolName, server: serverName });
    }
  }
  return dispatches.slice(0, MAX_TOOL_COMMANDS).map((dispatch) => {
    const name = text(dispatch.tool);
    return { ...(exact.get(name) ?? fromRegistryName(name)), ok: dispatch.exitCode === 0 };
  });
}

/**
 * Server and tool from OMP's registry name, for a call that never got a
 * result. The name is `mcp__<server>_<tool>`, so OMP's own parser takes the
 * part up to the first underscore for the server: right for most, short for a
 * server with an underscore in its name.
 */
function fromRegistryName(name: string): { tool: string; server?: string } {
  const parsed = parseMCPToolName(name);
  if (!parsed) return { tool: name };
  // Models also write `mcp__<server>__<tool>`, which OMP accepts.
  return { tool: parsed.toolName.replace(/^_/, ""), server: parsed.serverName };
}

/**
 * Files a tool run as a command changed, from the details that tool returned.
 * A refused edit changed nothing; one that failed in part lists what landed.
 */
function commandFiles(command: Fields): ToolFileChange[] | undefined {
  const args = record(command.args);
  const inner = record(command.inner);
  switch (command.tool) {
    case "edit":
    case "apply_patch":
      return editedFiles(args, inner);
    case "ast_edit":
      return astEditedFiles(inner);
    case "write": {
      // A write that threw has no result, only the path it was given.
      if (command.exitCode !== 0) return undefined;
      const path = pathOf(inner.resolvedPath) ?? pathOf(args.path);
      if (!path || inner.touchesNoFiles === true) return undefined;
      return [{ path, op: "update", additions: 0, deletions: 0 }];
    }
    case "resolve":
      // A staged ast_edit is written only when `resolve` applies it.
      return inner.action === "apply"
        ? commandFiles({
            tool: inner.sourceToolName,
            inner: inner.sourceResultDetails,
            exitCode: command.exitCode,
          })
        : undefined;
    default:
      return undefined;
  }
}

/** A file the shell created. OMP reports its content, not a diff. */
function createdFile(args: Fields, inner: Fields): ToolFileChange[] | undefined {
  const path = pathOf(inner.resolvedPath) ?? pathOf(args.path);
  if (!path) return undefined;
  const lines = text(args.content).split("\n");
  const cut = lines.at(-1) === CUT_MARK;
  if (cut || lines.at(-1) === "") lines.pop();
  // Same numbered form as OMP's own diffs: `+<line>|<text>`.
  const diff = lines.map((line, i) => `+${i + 1}|${line}`).join("\n");
  return [
    {
      path,
      op: "create",
      additions: lines.length,
      deletions: 0,
      ...(diff ? { diff: cut ? `${diff}\n${CUT_MARK}` : diff } : {}),
    },
  ];
}

// --- edits -------------------------------------------------------------------

/** The card for the files an edit touched; undefined or empty means none are known. */
function editDetail(files: ToolFileChange[] | undefined): ToolDetail {
  const merged = new Map<string, ToolFileChange>();
  addFiles(merged, files);
  const all = [...merged.values()];
  const first = all[0];
  if (!first) return { kind: "other" };
  const { listed, omitted } = bounded(all);
  const additions = all.reduce((sum, file) => sum + file.additions, 0);
  const deletions = all.reduce((sum, file) => sum + file.deletions, 0);
  const path = first.movedTo ?? first.path;
  return all.length === 1
    ? { kind: "edit", path, additions, deletions, diff: listed[0]?.diff }
    : {
        kind: "edit",
        path,
        additions,
        deletions,
        files: listed,
        ...(omitted > 0 ? { filesOmitted: omitted } : {}),
      };
}

/**
 * Files changed by an `edit` result (EditToolDetails), empty when it changed
 * none. Undefined when the result is not readable as one, so nothing is
 * guessed from the arguments.
 */
function editedFiles(args: Fields, details: Fields): ToolFileChange[] | undefined {
  if (details.perFileResults !== undefined) {
    const entries = records(details.perFileResults);
    if (entries.length === 0 || entries.some((entry) => !fileChange(entry))) return undefined;
    return compact(entries.filter(landed).map(fileChange));
  }
  if (!landed(details)) return [];
  return compact([fileChange({ ...details, path: pathOf(details.path) ?? inputFile(args) })]);
}

/**
 * Whether an edit changed its file, by OMP's own rule (EditTool.#editedPaths,
 * edit/index.ts): an update without a diff had every operation refused.
 */
function landed(entry: Fields): boolean {
  if (text(entry.diff)) return true;
  if (entry.isError === true) return false;
  return (
    entry.op === "create" ||
    entry.op === "delete" ||
    pathOf(entry.sourcePath) !== undefined ||
    entry.diffOmitted === true
  );
}

/** The file an edit that changed nothing was meant for. Its result often has no path. */
function aimedAt(args: Fields, details: Fields): ToolFileChange[] {
  const first = records(details.perFileResults)[0] ?? details;
  return compact([fileChange({ path: pathOf(first.path) ?? inputFile(args) })]);
}

/** One file of an edit result (EditToolPerFileResult, or a single-file result). */
function fileChange(entry: Fields): ToolFileChange | undefined {
  const path = pathOf(entry.path);
  if (!path) return undefined;
  const diff = text(entry.diff);
  // An oversized diff is left out (`diffOmitted`), which leaves 0 and 0 with no
  // diff: changed, size unknown.
  const { added, removed } = diffStats(diff);
  const body = { additions: added, deletions: removed, ...(diff ? { diff } : {}) };
  // After a move `path` is already the new name.
  const from = pathOf(entry.sourcePath);
  if (from && from !== path) return { path: from, op: "move", movedTo: path, ...body };
  const op = entry.op === "create" || entry.op === "delete" ? entry.op : "update";
  return { path, op, ...body };
}

/**
 * Files changed by `ast_edit`. It reports which files, never a diff. `paths`
 * in its arguments are search scopes, and a preview has changed nothing yet.
 */
function astEditedFiles(details: Fields): ToolFileChange[] | undefined {
  if (details.applied === false || !Array.isArray(details.files)) return undefined;
  const cwd = pathOf(details.cwd);
  const files = details.files.map(pathOf);
  if (files.some((path) => !path)) return undefined;
  return (files as string[]).map((path) => ({
    path: cwd && !path.startsWith("/") ? `${cwd.replace(/\/+$/, "")}/${path}` : path,
    op: "update",
    additions: 0,
    deletions: 0,
  }));
}

/** Add files to a card, joining the parts of a file that was edited twice. */
function addFiles(into: Map<string, ToolFileChange>, files: ToolFileChange[] | undefined): void {
  for (const file of files ?? []) {
    const seen = into.get(file.path);
    into.set(
      file.path,
      seen
        ? {
            ...seen,
            // Created, then edited: still a new file. Otherwise the last word wins.
            op: seen.op === "create" && file.op === "update" ? "create" : file.op,
            movedTo: file.movedTo ?? seen.movedTo,
            additions: seen.additions + file.additions,
            deletions: seen.deletions + file.deletions,
            diff: [seen.diff, file.diff].filter(Boolean).join("\n") || undefined,
          }
        : file,
    );
  }
}

/** Keep a card small enough to send. The counts always cover every line. */
function bounded(files: ToolFileChange[]): { listed: ToolFileChange[]; omitted: number } {
  let budget = MAX_DIFF_CHARS;
  const listed = files.slice(0, MAX_FILES).map((file) => {
    if (!file.diff) return file;
    const { diff: whole, ...rest } = file;
    // Before the cut, which could split a private key and leave it unmatched.
    const diff = cut(redactText(whole));
    if (diff.length > budget) return rest;
    budget -= diff.length;
    return { ...rest, diff };
  });
  return { listed, omitted: files.length - listed.length };
}

/** Cut a diff at a line end, marked the way OMP marks one it cut itself. */
function cut(diff: string): string {
  if (diff.length <= MAX_FILE_DIFF_CHARS) return diff;
  const end = diff.lastIndexOf("\n", MAX_FILE_DIFF_CHARS);
  return `${diff.slice(0, end > 0 ? end : MAX_FILE_DIFF_CHARS)}\n${CUT_MARK}`;
}

// --- read --------------------------------------------------------------------

/**
 * The file a read opened. OMP puts it in `resolvedPath` when it had to resolve
 * the request and in `meta.source` otherwise. URLs and OMP's own addresses
 * (`agent://`, `skill://`) stay as the agent wrote them.
 */
function readPath(args: Fields, details: Fields): string {
  const asked = text(args.path);
  if (details.kind === "url" || /^[a-z][a-z0-9+.-]*:\/\//i.test(asked)) return asked;
  const source = record(record(details.meta).source);
  return (
    pathOf(details.resolvedPath) ??
    (source.type === "path" ? pathOf(source.value) : undefined) ??
    asked
  );
}

/** Lines the agent was shown, or the file's length when OMP only says that. */
function linesRead(details: Fields): number | undefined {
  const shown = record(details.displayContent);
  if (Array.isArray(shown.lineNumbers)) {
    return shown.lineNumbers.filter((line) => line !== null).length;
  }
  if (typeof shown.text === "string") return shown.text ? shown.text.split("\n").length : 0;
  return count(details.totalLines);
}

// --- helpers -----------------------------------------------------------------

function record(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Fields)
    : {};
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function compact<T>(values: (T | undefined)[]): T[] {
  return values.filter((value) => value !== undefined);
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function pathOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 && !/\p{Cc}/u.test(value)
    ? value
    : undefined;
}

/** `file` and `file_path` are how older sessions named it. */
function argPath(args: Fields): string | undefined {
  return pathOf(args.path) ?? pathOf(args.file) ?? pathOf(args.file_path);
}

/** The file an edit call names, in its own argument or inside its `input`. */
function inputFile(args: Fields): string | undefined {
  return argPath(args) ?? inputPath(args.input);
}

/** The first file named inside an edit's `input`. */
function inputPath(input: unknown): string | undefined {
  if (typeof input !== "string") return undefined;
  try {
    return pathOf(getEditInputPaths(input)[0]);
  } catch {
    return undefined; // not readable as an edit: the card shows no path
  }
}
