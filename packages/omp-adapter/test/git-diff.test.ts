/** What the Changes panel shows for one file, against a real repository. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitDiff } from "../src/discovery";

let dir: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: dir,
    stdio: "pipe",
  });
const write = (text: string) => writeFileSync(join(dir, "a.sql"), text);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orch-diff-"));
  git("init", "-q");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("gitDiff", () => {
  test("covers staged and unstaged changes together", async () => {
    write("one\ntwo\nthree\n");
    git("add", ".");
    git("commit", "-qm", "x");
    write("ONE\ntwo\nthree\n");
    git("add", ".");
    write("ONE\ntwo\nTHREE\n");
    const d = await gitDiff(dir, "a.sql");
    expect(d.diff).toContain("+ONE");
    expect(d.diff).toContain("+THREE");
    expect([d.additions, d.deletions]).toEqual([2, 2]);
  });

  test("counts changed lines that look like a diff header", async () => {
    write("-- drop me\nselect 1;\n");
    git("add", ".");
    git("commit", "-qm", "x");
    write("select 1;\n++ odd\n");
    const d = await gitDiff(dir, "a.sql");
    expect([d.additions, d.deletions]).toEqual([1, 1]);
  });

  test("works before the first commit", async () => {
    write("one\n");
    git("add", ".");
    const d = await gitDiff(dir, "a.sql");
    expect(d.untracked).toBeUndefined();
    expect(d.additions).toBe(1);
  });

  test("an untracked file has as many lines as it has", async () => {
    write("one\ntwo\n");
    expect((await gitDiff(dir, "a.sql")).additions).toBe(2);
    write("one\ntwo");
    expect((await gitDiff(dir, "a.sql")).additions).toBe(2);
    write("");
    expect((await gitDiff(dir, "a.sql")).additions).toBe(0);
  });
});
