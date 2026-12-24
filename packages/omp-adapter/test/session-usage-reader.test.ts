/**
 * Session-file usage reader: parses OMP's persisted JSONL into authoritative
 * usage records. Fixture lines mirror the real on-disk shape of the pinned
 * OMP version.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { CHANGE_JOURNAL_FILE } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import type { DiscoveredSession } from "@orchestrator/protocol";
import { discoverNestedTranscripts } from "../src/discovery";
import { searchSessions } from "../src/session-search";
import { readSessionFileUsage } from "../src/session-usage-reader";

const dirs: string[] = [];
function fixture(lines: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "orch-reader-"));
  dirs.push(dir);
  const p = join(dir, "s.jsonl");
  writeFileSync(
    p,
    lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
  );
  return p;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const header = { type: "session", version: 3, id: "omp-123", cwd: "/proj" };
const assistantMsg = (responseId: string, input: number) => ({
  type: "message",
  id: "e1",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "hi" }],
    provider: "anthropic",
    model: "claude-fable-5",
    responseId,
    timestamp: 1786656890810,
    usage: {
      input,
      output: 50,
      cacheRead: 10,
      cacheWrite: 5,
      totalTokens: input + 65,
      cost: { input: 0.001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0012 },
    },
  },
});

describe("readSessionFileUsage", () => {
  test("extracts one omp-session record per assistant response", async () => {
    const p = fixture([
      { type: "title", title: "My session" },
      header,
      {
        type: "message",
        id: "u1",
        message: { role: "user", content: [{ type: "text", text: "go" }] },
      },
      assistantMsg("resp-A", 1000),
      assistantMsg("resp-B", 2000),
    ]);
    const res = await readSessionFileUsage(p);
    expect(res).not.toBeNull();
    expect(res!.ompSessionId).toBe("omp-123");
    expect(res!.cwd).toBe("/proj");
    expect(res!.title).toBe("My session");
    expect(res!.records.length).toBe(2);
    const [a] = res!.records;
    expect(a.source).toBe("omp-session");
    expect(a.inputTokens).toBe(1000);
    expect(a.cost).toBeCloseTo(0.0012);
    expect(a.ompSessionId).toBe("omp-123");
    expect(a.key).toContain("resp-A");
  });

  test("assistant messages without usage produce no records", async () => {
    const p = fixture([
      header,
      { type: "message", id: "e2", message: { role: "assistant", content: [] } },
    ]);
    const res = await readSessionFileUsage(p);
    expect(res!.records).toEqual([]);
  });

  test("a torn final line (crashed writer) is skipped, earlier records survive", async () => {
    const p = fixture([header, assistantMsg("resp-A", 500), '{"type":"message","id":"tor']);
    const res = await readSessionFileUsage(p);
    expect(res!.records.length).toBe(1);
  });

  test("a nested transcript is attributed to the parent session and its actor", async () => {
    // Advisor and subagent transcripts are separate files with their own
    // session headers, but the tokens were spent on the parent's behalf.
    const p = fixture([
      { type: "title", title: "" },
      { type: "session", version: 3, id: "advisor-own-id", cwd: "/proj" },
      assistantMsg("resp-adv", 700),
    ]);
    const res = await readSessionFileUsage(p, {
      actorType: "advisor",
      actorId: "advisor:reviewer",
      actorName: "Reviewer",
      ompSessionId: "omp-123",
      projectId: "/proj",
    });
    const [r] = res!.records;
    expect(r.actorType).toBe("advisor");
    expect(r.actorId).toBe("advisor:reviewer");
    expect(r.actorName).toBe("Reviewer");
    expect(r.sessionId).toBe("omp-123");
    expect(r.ompSessionId).toBe("omp-123");
    expect(r.source).toBe("omp-session");
    // Identity stays the provider response, so the same response observed
    // live as a subagent and here as a file row collapses to one record.
    expect(r.key).toContain("resp-adv");
  });

  test("discovers and classifies the transcripts nested beneath one session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-reader-nested-"));
    dirs.push(dir);
    const parent = join(dir, "turn.jsonl");
    const nested = join(dir, "turn");
    mkdirSync(nested);
    writeFileSync(parent, `${JSON.stringify(header)}\n`);
    writeFileSync(join(nested, "__advisor.reviewer.jsonl"), "");
    writeFileSync(join(nested, "ArchitectureAudit.jsonl"), "");

    const rows = await discoverNestedTranscripts(parent);
    expect(rows).toEqual([
      {
        path: join(nested, "ArchitectureAudit.jsonl"),
        parentPath: parent,
        actorType: "subagent",
        actorId: "subagent:ArchitectureAudit",
        actorName: "ArchitectureAudit",
      },
      {
        path: join(nested, "__advisor.reviewer.jsonl"),
        parentPath: parent,
        actorType: "advisor",
        actorId: "advisor:reviewer",
        actorName: "Reviewer",
      },
    ]);
  });

  test("a response whose tokens the provider never reported has no cost, not a free one", async () => {
    // Usage.tokensMissing (pi-catalog types.ts:323-328): its zeros mean unknown.
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      tokensMissing: true,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    } satisfies Usage;
    const row = assistantMsg("resp-A", 0);
    const { tokensMissing: _, ...free } = usage;
    const res = await readSessionFileUsage(
      fixture([
        header,
        { ...row, message: { ...row.message, usage } },
        { ...row, message: { ...row.message, responseId: "resp-B", usage: free } },
      ]),
    );
    expect(res?.records.map((r) => r.cost)).toEqual([undefined, 0]);
  });

  test("OMP's record of file changes is not a transcript", async () => {
    // `<session>/changes.jsonl`, beside the nested transcripts since OMP 19.x
    // (session/artifacts-dir-entries.ts). Its rows hold edited file contents.
    const p = join(dirname(fixture([header])), CHANGE_JOURNAL_FILE);
    writeFileSync(p, `${JSON.stringify(header)}\n${JSON.stringify(assistantMsg("resp-A", 9))}\n`);
    expect(CHANGE_JOURNAL_FILE).toEndWith(".jsonl");
    expect(await readSessionFileUsage(p)).toBeNull();
  });

  test("missing file returns null instead of throwing", async () => {
    expect(await readSessionFileUsage("/nonexistent/nope.jsonl")).toBeNull();
  });
});

describe("model_usage entries (spend with no message of its own)", () => {
  const warm = (id: string, cacheRead: number) => ({
    type: "model_usage",
    id,
    parentId: "e1",
    timestamp: "2026-09-28T12:00:00.000Z",
    purpose: "cache-warm",
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-opus-5-5",
    usage: {
      input: 3,
      output: 1,
      cacheRead,
      cacheWrite: 0,
      totalTokens: cacheRead + 4,
      cost: { input: 0, output: 0, cacheRead: 0.02, cacheWrite: 0, total: 0.02 },
    },
    stopReason: "aborted",
  });

  test("a cache-warming replay is counted with its cost and labelled", async () => {
    const r = await readSessionFileUsage(
      fixture([header, assistantMsg("resp-A", 1000), warm("w1", 40_000)]),
    );
    expect(r?.records.length).toBe(2);
    const w = r!.records.find((x) => x.actorName === "cache-warm");
    expect(w).toBeDefined();
    expect(w!.cacheReadTokens).toBe(40_000);
    expect(w!.cost).toBeCloseTo(0.02);
    expect(w!.model).toBe("claude-opus-5-5");
    expect(w!.source).toBe("omp-session");
  });

  test("a fork's copied warming entry keeps the same identity (dedups globally)", async () => {
    const a = await readSessionFileUsage(fixture([header, warm("w1", 40_000)]));
    const b = await readSessionFileUsage(
      fixture([{ ...header, id: "omp-fork" }, warm("w1", 40_000)]),
    );
    const idA = a!.records[0].key.split("\u0000").slice(2).join("\u0000");
    const idB = b!.records[0].key.split("\u0000").slice(2).join("\u0000");
    expect(idA).toBe(idB);
    expect(idA.startsWith("model-usage:")).toBe(true);
  });
});

test("OMP leaves sessions that another client started out of its listings", async () => {
  // SessionHeader.origin (session/session-entries.ts:78-99): OMP's Chrome side
  // panel keeps its sessions to itself. The sidebar, search and usage all start
  // from this listing, so nothing of ours filters them again.
  const list = async (extra: object) => {
    const path = fixture([{ ...header, ...extra }, assistantMsg("resp-A", 1000)]);
    return (await SessionManager.list("/proj", dirname(path))).map((s) => s.id);
  };
  expect(await list({})).toEqual(["omp-123"]);
  expect(await list({ origin: "chrome" })).toEqual([]);
});

describe("searching the same files", () => {
  const search = async (lines: unknown[]) => {
    const path = fixture(lines);
    const session = { ompSessionId: "omp-123", path, cwd: "/proj" } as DiscoveredSession;
    return searchSessions([session], "needle");
  };

  test("narration can be found, reasoning cannot", async () => {
    const said = (extra: object) => ({
      type: "message",
      id: "a1",
      message: {
        role: "assistant",
        content: [{ type: "thinking", thinking: "Found the needle.", ...extra }],
      },
    });
    expect((await search([header, said({ narration: true })])).hits).toHaveLength(1);
    expect((await search([header, said({})])).hits).toEqual([]);
  });

  test("a skill is found by what the user typed, not by the skill's own text", async () => {
    const skill = (prompt: string, content: string) => ({
      type: "custom_message",
      id: "s1",
      customType: "skill-prompt",
      attribution: "user",
      content,
      details: { name: "review", prompt },
    });
    const { hits } = await search([header, skill("/skill:review the needle", "# Review")]);
    expect(hits).toMatchObject([{ entryId: "s1", role: "user" }]);
    expect((await search([header, skill("/skill:review", "a needle")])).hits).toEqual([]);
  });
});
