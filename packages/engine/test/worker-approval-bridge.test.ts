/**
 * APPROVAL BRIDGE: the decisions behind the approval cards, without a worker.
 * approval-tier.test.ts drives the same code end to end.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ClientBridge,
  ClientBridgePermissionToolCall,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ProductEvent } from "@orchestrator/protocol";
import {
  describeBridgeCall,
  installClientBridge,
  mayRunUnasked,
  pathsOutsideProject,
} from "../src/worker/approval-bridge";
import { ToolRows } from "../src/worker/tool-rows";

const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-bridge-")));
const project = { path: join(root, "project"), real: join(root, "project") };
mkdirSync(project.path);
mkdirSync(join(root, "elsewhere"));
symlinkSync(join(root, "elsewhere"), join(project.path, "link"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A gated edit as OMP's acp-permission-gate builds it. */
function editCall(input: string, paths: string[]): ClientBridgePermissionToolCall {
  return {
    toolCallId: "call_1",
    toolName: "edit",
    title: `Delete ${paths[0]}`,
    status: "pending",
    rawInput: { input },
    locations: paths.map((path) => ({ path })),
  };
}

describe("installing the bridge", () => {
  test("the tier gate is taken off the bridge again, every time", () => {
    // `setClientBridge` as OMP 19.8.14 implements it: it sets both.
    const runner = { acpToolApprovals: undefined as unknown };
    let installed: ClientBridge | undefined;
    const session = {
      extensionRunner: runner,
      setClientBridge(bridge: ClientBridge | undefined) {
        installed = bridge;
        runner.acpToolApprovals = bridge && {};
      },
    } as unknown as Parameters<typeof installClientBridge>[0];
    const bridge: ClientBridge = { capabilities: { requestPermission: true } };
    for (let i = 0; i < 2; i++) {
      installClientBridge(session, bridge);
      expect(installed).toBe(bridge);
      expect(runner.acpToolApprovals).toBeUndefined();
    }
  });
});

describe("paths outside the project", () => {
  test("files inside it are not", () => {
    const call = editCall("*** Begin Patch\n*** Delete File: a.txt\n*** End Patch", [
      join(project.path, "a.txt"),
    ]);
    expect(pathsOutsideProject(call, project)).toEqual([]);
  });

  test("every file of a patch counts, not only the one OMP names", () => {
    const patch =
      "*** Begin Patch\n*** Delete File: a.txt\n*** Delete File: ../elsewhere/b.txt\n*** End Patch";
    expect(pathsOutsideProject(editCall(patch, [join(project.path, "a.txt")]), project)).toEqual([
      "../elsewhere/b.txt",
    ]);
  });

  test("a link inside the project does not hide where it leads", () => {
    const target = join(project.path, "link", "b.txt");
    expect(
      pathsOutsideProject({ rawInput: { path: "link/b.txt" }, locations: [] }, project),
    ).toEqual(["link/b.txt"]);
    expect(pathsOutsideProject({ locations: [{ path: target }] }, project)).toEqual([target]);
  });
});

describe("running unasked", () => {
  const allow = () => true;
  const edit = { toolName: "edit", rawInput: {} };

  test("always-ask never does", () => {
    expect(mayRunUnasked(edit, "always-ask", [], allow)).toBe(false);
  });

  test("a shell command never does, in any mode", () => {
    for (const mode of ["always-ask", "write", "yolo"] as const) {
      expect(mayRunUnasked({ toolName: "bash", rawInput: {} }, mode, [], allow)).toBe(false);
    }
  });

  test("a request without a tool name asks, even in full access", () => {
    expect(mayRunUnasked({ toolName: undefined, rawInput: {} }, "yolo", [], allow)).toBe(false);
  });

  test("auto-accept never answers for one: whatever reaches the bridge deletes or renames", () => {
    expect(mayRunUnasked(edit, "write", [], allow)).toBe(false);
    expect(mayRunUnasked({ toolName: "delete", rawInput: {} }, "write", [], allow)).toBe(false);
    expect(mayRunUnasked(edit, "yolo", [], allow)).toBe(true);
    expect(mayRunUnasked({ toolName: "delete", rawInput: {} }, "yolo", [], allow)).toBe(true);
  });

  test("leaving the project asks, and so does whatever OMP's own rules ask about", () => {
    expect(mayRunUnasked(edit, "yolo", ["/etc/hosts"], allow)).toBe(false);
    expect(mayRunUnasked(edit, "yolo", [], () => false)).toBe(false);
  });

  test("a rule that cannot be read asks", () => {
    const broken = () => {
      throw new Error("bad pattern");
    };
    expect(mayRunUnasked(edit, "yolo", [], broken)).toBe(false);
  });
});

describe("the card", () => {
  test("a shell command is shown whole", () => {
    const command = "rm -rf build && make";
    expect(
      describeBridgeCall(
        { toolCallId: "c", toolName: "bash", title: "rm -rf build", rawInput: { command } },
        [],
      ),
    ).toEqual({ toolName: "bash", summary: "rm -rf build", detail: command });
  });

  test("a file operation outside the project says why it asks", () => {
    const call = editCall("", ["/etc/hosts"]);
    expect(describeBridgeCall(call, ["/etc/hosts"])).toEqual({
      toolName: "edit",
      summary: "Delete /etc/hosts",
      detail: "Outside the project folder: /etc/hosts",
    });
  });

  // createAcpToolApprovals sends a tier prompt like this. The worker keeps
  // those off the bridge; if one arrives anyway it must still be readable.
  test("a request that only has prompt text takes its name from there", () => {
    expect(
      describeBridgeCall(
        {
          toolCallId: "c",
          title: "",
          content: [
            { type: "content", content: { type: "text", text: "Allow tool: write\nPath: a.txt" } },
          ],
        } as ClientBridgePermissionToolCall,
        [],
      ),
    ).toEqual({ toolName: "write", summary: "Allow tool: write", detail: "Path: a.txt" });
  });
});

describe("the row a card belongs to", () => {
  const sessionId = "s";
  const start = (callId: string, toolName: string): ProductEvent => ({
    type: "tool.start",
    sessionId,
    callId,
    toolName,
    args: {},
  });
  const end = (callId: string, background?: boolean): ProductEvent => ({
    type: "tool.end",
    sessionId,
    callId,
    ok: true,
    background,
  });

  test("is the call's own, or the eval cell that made the call", () => {
    const rows = new ToolRows();
    rows.observe(start("call_1", "bash"));
    expect(rows.owner("call_1")).toBe("call_1");
    // OMP's id for a call from a cell (eval/js/tool-bridge.ts); it has no start event.
    const inner = "js-bash-7f0c4a52-5d0e-4a55-9c39-0b8f2f4a6d11";
    expect(rows.owner(inner)).toBeUndefined();
    rows.observe(start("call_2", "eval"));
    expect(rows.owner(inner)).toBe("call_2");
    rows.observe(end("call_2", true));
    expect(rows.owner(inner)).toBe("call_2");
    // Two cells: naming one would be a guess.
    rows.observe(start("call_3", "eval"));
    expect(rows.owner(inner)).toBeUndefined();
    rows.observe(end("call_2"));
    expect(rows.owner(inner)).toBe("call_3");
  });
});
