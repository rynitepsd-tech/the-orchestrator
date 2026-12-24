/**
 * Tool cards, checked against the INSTALLED OMP package.
 *
 * Every card is built from fields OMP types for itself and we read untyped, so
 * a reshape upstream would quietly turn counts into nothing. The first half
 * runs OMP's real tools on real files and reads what they return. Where that
 * needs a whole session (MCP servers, staged edits), the fixture is checked
 * against OMP's own type with `satisfies`, so a renamed field fails typecheck.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit/index";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import type { AstEditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ast-edit";
import type { BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import type {
  EditToolDetails,
  EditToolPerFileResult,
} from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import type { MCPToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/mcp";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import type { ResolveDetails } from "@oh-my-pi/pi-coding-agent/tools/details/resolve";
import type { ToolCommandRenderDispatch } from "@oh-my-pi/pi-coding-agent/tools/details/tool-commands";
import type { WriteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/write";
import { FileChanges } from "@oh-my-pi/pi-coding-agent/tools/file-changes";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { ToolDetail } from "@orchestrator/protocol";
import { displayArgs, toolDetail } from "../src/tool-detail";

type EditDetail = Extract<ToolDetail, { kind: "edit" }>;
type BashDetail = Extract<ToolDetail, { kind: "bash" }>;

const edit = (args: object, details?: object): EditDetail =>
  toolDetail("edit", { args, result: { details } }) as EditDetail;
const bash = (details: BashToolDetails, command = "x"): BashDetail =>
  toolDetail("bash", { args: { command }, result: { details } }) as BashDetail;

describe("what OMP's own tools return", () => {
  let cwd: string;
  let session: ToolSession;

  beforeAll(() => {
    cwd = realpathSync(mkdtempSync(join(tmpdir(), "orch-tool-detail-")));
    const lines = Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};`);
    writeFileSync(join(cwd, "a.ts"), `${lines.join("\n")}\n`);
    writeFileSync(join(cwd, "b.ts"), "foo(1);\nfoo(2);\n");
    session = {
      cwd,
      hasUI: false,
      getSessionFile: () => null,
      getSessionSpawns: () => "*",
      settings: Settings.isolated(),
    } as unknown as ToolSession;
  });
  afterAll(() => rmSync(cwd, { recursive: true, force: true }));

  /** Run a real tool and draw its card the way the live mapper does. */
  async function card(
    name: string,
    tool: { execute(id: string, args: never): Promise<unknown> },
    args: Record<string, unknown>,
  ): Promise<ToolDetail> {
    const result = (await tool.execute("c1", args as never)) as { details?: unknown };
    return toolDetail(name, { args, result });
  }

  test("read counts the lines it showed and names the file it opened", async () => {
    const path = join(cwd, "a.ts");
    expect(await card("read", new ReadTool(session), { path: "a.ts" })).toEqual({
      kind: "read",
      path,
      lines: 12,
    });
    // A range shows fewer lines than the file has. `totalLines` still says 12.
    const part = (await card("read", new ReadTool(session), { path: "a.ts:2-4" })) as {
      path: string;
      lines: number;
    };
    expect(part.path).toBe(path);
    expect(part.lines).toBeGreaterThanOrEqual(3);
    expect(part.lines).toBeLessThan(12);
  });

  test("a folder has no line count", async () => {
    expect(await card("read", new ReadTool(session), { path: "." })).toEqual({
      kind: "read",
      path: cwd,
      lines: undefined,
    });
  });

  test("searches carry their own counts, including a real zero", async () => {
    expect(await card("grep", new GrepTool(session), { pattern: "foo", path: "." })).toEqual({
      kind: "search",
      query: "foo",
      matches: 2,
      files: 1,
    });
    expect(await card("grep", new GrepTool(session), { pattern: "absent", path: "." })).toEqual({
      kind: "search",
      query: "absent",
      matches: 0,
      files: 0,
    });
    expect(
      await card("ast_grep", new AstGrepTool(session), { pat: "foo($A)", path: "b.ts" }),
    ).toEqual({ kind: "search", query: "foo($A)", matches: 2, files: 1 });
  });

  test("glob finds files, not matches, and its query is the path", async () => {
    expect(await card("glob", new GlobTool(session), { path: "*.ts" })).toEqual({
      kind: "search",
      query: "*.ts",
      files: 2,
    });
  });

  test("a write is measured in bytes and never called a new file", async () => {
    expect(await card("write", new WriteTool(session), { path: "new.ts", content: "é\n" })).toEqual(
      { kind: "write", path: join(cwd, "new.ts"), bytes: 3, created: undefined },
    );
  });

  test("an ast_edit preview has changed nothing", async () => {
    expect(
      await card("ast_edit", new AstEditTool(session), {
        ops: [{ pat: "foo($A)", out: "bar($A)" }],
        paths: ["b.ts"],
      }),
    ).toEqual({ kind: "other" });
  });

  test("one edit call over two files lists both, counted from their diffs", async () => {
    const args = {
      input:
        "@@:open a.ts\n@@:find\nconst v1 = 1;\n@@:rep\nconst v1 = 2;\nconst x = 1;\n" +
        "@@:open b.ts\n@@:find\nfoo(2);\n@@:rep\nfoo(3);\n",
    };
    const detail = (await card("edit", new EditTool(session), args)) as EditDetail;
    expect(detail).toMatchObject({
      kind: "edit",
      path: join(cwd, "a.ts"),
      additions: 3,
      deletions: 2,
      files: [
        { path: join(cwd, "a.ts"), op: "update", additions: 2, deletions: 1 },
        { path: join(cwd, "b.ts"), op: "update", additions: 1, deletions: 1 },
      ],
    });
    expect(detail.diff).toBeUndefined();
    expect(detail.files?.[1]?.diff).toContain("+2|foo(3);");
  });

  test("a refused edit still names the file it aimed at", async () => {
    // Its result is only { diff: "", errorKind } (edit/index.ts), no path.
    const args = { input: "@@:open a.ts\n@@:find\nmissing\n@@:rep\nx\n" };
    const detail = await card("edit", new EditTool(session), args);
    expect(detail).toMatchObject({ kind: "edit", path: "a.ts", additions: 0, deletions: 0 });
    expect((detail as EditDetail).files).toBeUndefined();
  });

  test("a file whose every operation was refused is not among the changed ones", async () => {
    const input =
      "@@:open a.ts\n@@:find\nconst v3 = 3;\n@@:rep\nconst v3 = 4;\n" +
      "@@:open b.ts\n@@:find\nmissing\n@@:rep\nx\n";
    // OMP reports b.ts as an update with an empty diff and `rejected`, not as an error.
    const detail = (await card("edit", new EditTool(session), { input })) as EditDetail;
    expect(detail).toMatchObject({ path: join(cwd, "a.ts"), additions: 1, deletions: 1 });
    expect(detail.files).toBeUndefined();
  });

  test("the edit tool under its apply_patch name draws the same cards", async () => {
    // Codex-style models are offered it by that name, which the call keeps.
    const tool = new EditTool({
      ...session,
      settings: Settings.isolated({ "edit.mode": "apply_patch" }),
    } as ToolSession);
    expect(tool.customWireName).toBe("apply_patch");
    writeFileSync(join(cwd, "old.ts"), "one\ntwo\n");
    writeFileSync(join(cwd, "gone.ts"), "x\n");
    const input = [
      "*** Begin Patch",
      "*** Add File: added.ts",
      "+hello",
      "*** Delete File: gone.ts",
      "*** Update File: old.ts",
      "*** Move to: renamed.ts",
      "@@",
      " one",
      "-two",
      "+2",
      "*** End Patch",
      "",
    ].join("\n");
    expect(displayArgs("apply_patch", { input })).toMatchObject({ path: "added.ts" });
    const detail = (await card("apply_patch", tool, { input })) as EditDetail;
    expect(detail.files).toMatchObject([
      { path: join(cwd, "added.ts"), op: "create", additions: 1, deletions: 0 },
      { path: join(cwd, "gone.ts"), op: "delete", additions: 0, deletions: 1 },
      {
        path: join(cwd, "old.ts"),
        op: "move",
        movedTo: join(cwd, "renamed.ts"),
        additions: 1,
        deletions: 1,
      },
    ]);
  });
});

describe("running edit cards", () => {
  test("the path inside an edit's input is shown before the result arrives", () => {
    const input = "@@:open src/x.ts\n@@:find\na\n@@:rep\nb\n";
    expect(displayArgs("edit", { input })).toEqual({ input, path: "src/x.ts" });
    // The older hashline form (hashline-format.ts) names it as [path#tag].
    const hashline = "[src/y.ts#ABCD]\nPUT 1.=1:\n+updated\n";
    expect(displayArgs("edit", { input: hashline })).toMatchObject({ path: "src/y.ts" });
  });

  test("a call that already has a path, or is no edit, is left alone", () => {
    const args = { path: "src/x.ts", input: "@@:open src/other.ts\n" };
    expect(displayArgs("edit", args)).toBe(args);
    const read = { input: "@@:open src/x.ts\n" };
    expect(displayArgs("read", read)).toBe(read);
    const unreadable = { input: "not an edit" };
    expect(displayArgs("edit", unreadable)).toEqual(unreadable);
  });
});

describe("edit results", () => {
  test("a move names the new file, and says where it came from in a list", () => {
    // EditToolDetails, tools/details/edit.ts:67-101.
    const moved = {
      path: "/p/new.ts",
      sourcePath: "/p/old.ts",
      move: "/p/new.ts",
      op: "update",
      diff: "",
    } satisfies EditToolDetails;
    expect(edit({ path: "src/old.ts" }, moved)).toMatchObject({ kind: "edit", path: "/p/new.ts" });
    const other = { path: "/p/a.ts", op: "delete", diff: "-1|x" } satisfies EditToolPerFileResult;
    expect(edit({}, { diff: "", perFileResults: [moved, other] }).files).toEqual([
      { path: "/p/old.ts", op: "move", movedTo: "/p/new.ts", additions: 0, deletions: 0 },
      { path: "/p/a.ts", op: "delete", additions: 0, deletions: 1, diff: "-1|x" },
    ]);
  });

  test("a file whose edit failed is not listed as changed, unless part of it landed", () => {
    const perFileResults = [
      { path: "/p/a.ts", op: "update", diff: "+1|a" },
      { path: "/p/b.ts", diff: "", isError: true, errorText: "no match" },
      { path: "/p/c.ts", diff: "+1|c", isError: true, rejected: "operation 2" },
    ] satisfies EditToolPerFileResult[];
    const detail = edit({}, { diff: "", perFileResults } satisfies EditToolDetails);
    expect(detail.files?.map((f) => f.path)).toEqual(["/p/a.ts", "/p/c.ts"]);
    expect(detail.additions).toBe(2);
  });

  test("two edits of one file make one entry", () => {
    const detail = edit(
      {},
      {
        diff: "",
        perFileResults: [
          { path: "/p/a.ts", op: "create", diff: "+1|a\n+2|b" },
          { path: "/p/a.ts", op: "update", diff: "-2|b\n+2|c" },
        ] satisfies EditToolPerFileResult[],
      },
    );
    expect(detail).toEqual({
      kind: "edit",
      path: "/p/a.ts",
      additions: 3,
      deletions: 1,
      diff: "+1|a\n+2|b\n-2|b\n+2|c",
    });
  });

  test("a diff OMP left out is no diff, not an empty one", () => {
    const details = { path: "/p/a.ts", diff: "", diffOmitted: true } satisfies EditToolDetails;
    expect(edit({}, details)).toEqual({
      kind: "edit",
      path: "/p/a.ts",
      additions: 0,
      deletions: 0,
      diff: undefined,
    });
  });

  test.each([null, {}, [], [null], [{ path: "" }]].map((perFileResults) => ({ perFileResults })))(
    "unreadable per-file results do not fall back to an argument: %j",
    ({ perFileResults }) => {
      expect(edit({ path: "src/unrelated.ts" }, { perFileResults })).toEqual({
        kind: "other",
      } as never);
    },
  );

  test.each(
    [undefined, "", " \t ", 42, {}, ["src/x.ts"], "src/x.ts\nsrc/y.ts"].map((path) => ({ path })),
  )("a path that is no path makes no file card: %j", ({ path }) => {
    expect(edit({ path }, { path })).toEqual({ kind: "other" } as never);
    expect(
      toolDetail("write", { args: { path }, result: { details: { resolvedPath: path } } }),
    ).toEqual({ kind: "other" });
  });

  test("applied AST edits list their files and claim no line counts", () => {
    // AstEditToolDetails, tools/details/ast-edit.ts:4-28.
    const applied = {
      totalReplacements: 3,
      filesTouched: 2,
      filesSearched: 9,
      applied: true,
      limitReached: false,
      files: ["src/x.ts", "src/y.ts"],
      cwd: "/p",
    } satisfies AstEditToolDetails;
    const args = { ops: [{ pat: "a", out: "b" }], paths: ["src/**/*.ts"] };
    const files = ["/p/src/x.ts", "/p/src/y.ts"].map((path) => ({
      path,
      op: "update",
      additions: 0,
      deletions: 0,
    }));
    expect(toolDetail("ast_edit", { args, result: { details: applied } })).toMatchObject({ files });
    expect(
      toolDetail("ast_edit", { args, result: { details: { ...applied, files: ["src/x.ts"] } } }),
    ).toEqual({ kind: "edit", path: "/p/src/x.ts", additions: 0, deletions: 0, diff: undefined });
    // `paths` are search scopes, never proof of an edit.
    expect(toolDetail("ast_edit", { args })).toEqual({ kind: "other" });
  });
});

describe("reads and writes that are not plain files", () => {
  test("a message or process write is not a file", () => {
    // WriteToolDetails, tools/details/write.ts:7-24.
    const details = { touchesNoFiles: true } satisfies WriteToolDetails;
    expect(
      toolDetail("write", {
        args: { path: "agent://Scout", content: "go on" },
        result: { details },
      }),
    ).toEqual({ kind: "other" });
  });

  test("sessions from before 19.1 replay their xd:// calls as what they were", () => {
    expect(toolDetail("write", { args: { path: "xd://resolve", content: "apply" } })).toEqual({
      kind: "other",
    });
    expect(toolDetail("write", { result: { details: { xdev: { name: "ast_edit" } } } })).toEqual({
      kind: "other",
    });
  });

  test("older argument names still give a path", () => {
    expect(toolDetail("write", {}, { file: "legacy.txt", content: "old" })).toMatchObject({
      kind: "write",
      path: "legacy.txt",
      bytes: 3,
    });
    expect(toolDetail("edit", {}, { file_path: "legacy.txt" })).toMatchObject({
      kind: "edit",
      path: "legacy.txt",
    });
  });

  test("addresses stay as written, and elided lines are not counted as read", () => {
    const details = {
      resolvedPath: "/home/me/.omp/skills/x/SKILL.md",
      displayContent: { text: "a\n…\nz", startLine: 1, lineNumbers: [1, null, 90] },
      summary: { lines: 90, elidedSpans: 1, elidedLines: 88 },
    } satisfies ReadToolDetails;
    expect(toolDetail("read", { args: { path: "skill://x" }, result: { details } })).toEqual({
      kind: "read",
      path: "skill://x",
      lines: 2,
    });
  });
});

describe("bash cards", () => {
  const mcpTool = "mcp__my_tracker_create_issue";
  // Recorded from the installed 19.8.14 with a real MCP server whose name has
  // an underscore; typed by ToolCommandRenderDispatch (tools/details/tool-commands.ts:3-14)
  // and MCPToolDetails (tools/details/mcp.ts:62-84).
  const called = {
    tool: mcpTool,
    mode: "execute",
    exitCode: 0,
    args: { title: "hello" },
    tier: "write",
    inner: {
      serverName: "my_tracker",
      mcpToolName: "create_issue",
      rawContent: [{ type: "text", text: "created hello" }],
      provider: "mcp-json",
      providerName: "MCP Config",
    } satisfies MCPToolDetails,
  } satisfies ToolCommandRenderDispatch;

  test("a plain command is only its command and exit code", () => {
    expect(bash({}, "ls")).toEqual({ kind: "bash", command: "ls", exitCode: undefined });
    expect(bash({ exitCode: 4 }, "ls")).toEqual({ kind: "bash", command: "ls", exitCode: 4 });
  });

  test("MCP calls show their server and tool; asking for help is not a call", () => {
    const detail = bash({
      exitCode: 2,
      toolCommands: [
        { tool: mcpTool, mode: "help", exitCode: 0 },
        called,
        // A bad flag never reached the server, so there is no result to name it.
        { tool: mcpTool, mode: "execute", exitCode: 2 },
        { tool: "mcp__github_list_issues", mode: "execute", exitCode: 1 },
        { tool: "lsp", mode: "execute", exitCode: 0 },
      ],
    });
    expect(detail.toolCommands).toEqual([
      { tool: "create_issue", server: "my_tracker", ok: true },
      { tool: "create_issue", server: "my_tracker", ok: false },
      { tool: "list_issues", server: "github", ok: false },
      { tool: "lsp", ok: true },
    ]);
    expect(
      bash({ toolCommands: [{ tool: mcpTool, mode: "help", exitCode: 0 }] }).toolCommands,
    ).toBeUndefined();
  });

  test("files the shell wrote come from OMP's own change report", async () => {
    // The class behind `details.changes` (tools/file-changes.ts:146).
    const report = new FileChanges();
    report.add({ path: "/p/made.txt", before: null, after: "one\ntwo\n" });
    report.add({ path: "/p/empty.txt", before: null, after: "" });
    report.add({ path: "/p/b.ts", before: "one\ntwo\nthree\n", after: "one\nTWO\nthree\nfour\n" });
    report.add({ path: "/p/gone.ts", before: "x\ny\n", after: null });
    report.add({ path: "/p/old.ts", before: "same\n", after: null });
    report.add({ path: "/p/new.ts", before: null, after: "same\n" });
    const detail = bash({ access: "write", ...(await report.details()) });
    expect(detail.changesOmitted).toBeUndefined();
    const byPath = new Map(detail.changes?.map((c) => [c.path, c]));
    expect(byPath.get("/p/made.txt")).toEqual({
      path: "/p/made.txt",
      op: "create",
      additions: 2,
      deletions: 0,
      diff: "+1|one\n+2|two",
    });
    expect(byPath.get("/p/empty.txt")).toEqual({
      path: "/p/empty.txt",
      op: "create",
      additions: 0,
      deletions: 0,
    });
    expect(byPath.get("/p/b.ts")).toMatchObject({ op: "update", additions: 2, deletions: 1 });
    expect(byPath.get("/p/gone.ts")).toMatchObject({ op: "delete", additions: 0, deletions: 2 });
    expect(byPath.get("/p/old.ts")).toEqual({
      path: "/p/old.ts",
      op: "move",
      movedTo: "/p/new.ts",
      additions: 0,
      deletions: 0,
    });
    expect(byPath.size).toBe(5);
  });

  test("what OMP left out stays counted, and a cut file says so", async () => {
    const report = new FileChanges();
    for (let i = 0; i < 40; i++) {
      report.add({ path: `/p/${i}.txt`, before: null, after: `${i}\n` });
    }
    const many = bash(await report.details());
    expect((many.changes?.length ?? 0) + (many.changesOmitted ?? 0)).toBe(40);
    expect(many.changesOmitted).toBeGreaterThan(0);

    const big = new FileChanges();
    big.add({ path: "/p/big.txt", before: null, after: "0123456789\n".repeat(10_000) });
    const [file] = bash(await big.details()).changes ?? [];
    expect(file?.diff).toEndWith("… (truncated)");
    // Counted over all the text OMP kept, which is more than the card shows.
    // OMP does not say how many lines it dropped, so 10,000 is not knowable.
    expect(file?.additions).toBeGreaterThan(file?.diff?.split("\n").length ?? 0);
    expect(file?.additions).toBeLessThan(10_000);
  });

  test("a staged ast_edit counts as changed when resolve applies it", () => {
    // Recorded from the installed 19.8.14: `ast_edit …`, then `resolve …`. The
    // second result has no folder, so its paths stay relative to the project.
    const source = {
      totalReplacements: 2,
      filesTouched: 1,
      filesSearched: 1,
      applied: true,
      limitReached: false,
      files: ["src/moved.ts"],
    } satisfies AstEditToolDetails;
    const resolve = (action: ResolveDetails["action"]) => ({
      toolCommands: [
        {
          tool: "resolve",
          mode: "execute" as const,
          exitCode: 0,
          inner: {
            action,
            reason: "ok",
            sourceToolName: "ast_edit",
            sourceResultDetails: source,
          } satisfies ResolveDetails,
        },
      ],
    });
    expect(bash(resolve("apply")).changes).toEqual([
      { path: "src/moved.ts", op: "update", additions: 0, deletions: 0 },
    ]);
    expect(bash(resolve("discard")).changes).toBeUndefined();
  });

  test("a tool command that was refused changed no file", () => {
    // dispatchToolCommand (tools/tool-commands.ts): a tool that throws leaves
    // its arguments and no `inner`; a refused edit returns no path or diff.
    const refused: ToolCommandRenderDispatch[] = [
      { tool: "write", mode: "execute", exitCode: 1, args: { path: "/p/a.txt", content: "x" } },
      { tool: "edit", mode: "execute", exitCode: 1, args: { path: "/p/b.txt" } },
      {
        tool: "edit",
        mode: "execute",
        exitCode: 1,
        args: { path: "/p/c.txt" },
        inner: { diff: "", errorKind: "no_match" } satisfies EditToolDetails,
      },
    ];
    expect(bash({ exitCode: 1, toolCommands: refused }).changes).toBeUndefined();
    // Failed in part: what landed is on disk.
    const inner: EditToolDetails = {
      path: "/p/d.txt",
      op: "update",
      diff: "+1|d",
      rejected: "operation 2",
    };
    expect(
      bash({ toolCommands: [{ tool: "edit", mode: "execute", exitCode: 1, inner }] }).changes,
    ).toEqual([{ path: "/p/d.txt", op: "update", additions: 1, deletions: 0, diff: "+1|d" }]);
  });

  test("two edits of one file in the same command are both counted", () => {
    const run = (diff: string): ToolCommandRenderDispatch => ({
      tool: "edit",
      mode: "execute",
      exitCode: 0,
      inner: { path: "/p/a.ts", op: "update", diff } satisfies EditToolDetails,
    });
    expect(bash({ toolCommands: [run("+1|a"), run("-4|b\n+4|c")] }).changes).toEqual([
      { path: "/p/a.ts", op: "update", additions: 2, deletions: 1, diff: "+1|a\n-4|b\n+4|c" },
    ]);
  });

  test("a card stays small however much changed", () => {
    const line = `+1|${"x".repeat(1000)}\n`;
    const changes: ToolCommandRenderDispatch[] = Array.from({ length: 150 }, (_, i) => ({
      tool: "edit",
      mode: "execute",
      exitCode: 0,
      args: { path: `/p/${i}.ts` },
      inner: { path: `/p/${i}.ts`, diff: line.repeat(100) } satisfies EditToolDetails,
    }));
    const toolCommands = Array.from({ length: 1000 }, () => called);
    const detail = bash({ changes, changesOmitted: 5, toolCommands });
    expect(JSON.stringify(detail).length).toBeLessThan(400 * 1024);
    expect(detail.changes).toHaveLength(100);
    expect(detail.changesOmitted).toBe(55);
    // Past the budget the diff goes, never the count.
    expect(detail.changes?.at(-1)).toEqual({
      path: "/p/99.ts",
      op: "update",
      additions: 100,
      deletions: 0,
    });
    expect(detail.toolCommands).toHaveLength(200);
  });

  test("credentials in commands and diffs never reach the card", () => {
    const secret = `ghp_${"a1B2".repeat(10)}`;
    const detail = bash(
      {
        changes: [
          {
            tool: "write",
            mode: "execute",
            exitCode: 0,
            args: { path: "/p/.env", content: `GITHUB=${secret}\n` },
            inner: { resolvedPath: "/p/.env" },
          },
        ],
      },
      `curl -H 'Authorization: Bearer ${secret}' https://example.com`,
    );
    expect(detail.changes).toHaveLength(1);
    expect(JSON.stringify(detail)).not.toContain(secret);
  });

  test("a private key that the size limit would cut in half is still removed", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
    const key = `-----BEGIN PRIVATE KEY-----\n${`${body}\n`.repeat(20)}-----END PRIVATE KEY-----`;
    const filler = `${"x".repeat(63)}\n`.repeat(970); // the key straddles 64K
    const diff = `${filler}${key}\n${filler}`.replace(/^/gm, "+1|");
    const detail = edit({}, { path: "/p/a.ts", op: "create", diff } satisfies EditToolDetails);
    expect(detail.diff).toEndWith("… (truncated)");
    expect(detail.diff).not.toContain(body);
  });
});
