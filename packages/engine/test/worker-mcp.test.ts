/**
 * MCP SERVERS, against the installed OMP's own manager and a real stdio server.
 *
 * The worker used to read fields the manager does not have: servers were
 * listed without their tools, and a failed reconnect was reported as success.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { mcpServers, restartMcpServer } from "../src/worker/mcp-servers";

/** Newline-delimited JSON-RPC. It refuses to start while a file named "down" exists. */
const SERVER = `
import { existsSync } from "node:fs";
import * as readline from "node:readline";
if (existsSync(new URL("./down", import.meta.url))) {
  console.error("the database is locked");
  process.exit(3);
}
const results = {
  initialize: { protocolVersion: "2025-03-26", serverInfo: { name: "probe", version: "1.0.0" }, capabilities: { tools: {} } },
  "tools/list": { tools: ["list_issues", "create_issue"].map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) },
};
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] ?? {} }));
});
`;

let dir: string;
let manager: MCPManager;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "orch-mcp-"));
  writeFileSync(join(dir, "server.mjs"), SERVER);
  manager = new MCPManager(dir);
  await manager.connectServers(
    {
      tracker: { type: "stdio", command: process.execPath, args: [join(dir, "server.mjs")] },
      missing: { type: "stdio", command: join(dir, "no-such-program") },
    },
    {
      tracker: {
        provider: "claude",
        providerName: "Claude Code",
        path: join(dir, ".mcp.json"),
        level: "project",
      },
    },
  );
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && !settled()) await Bun.sleep(25);
}, 30_000);

afterAll(async () => {
  await manager?.disconnectAll();
  rmSync(dir, { recursive: true, force: true });
});

const settled = () =>
  manager.getTools().length > 0 &&
  manager.listServers().every((server) => server.status !== "connecting");

describe("MCP servers", () => {
  test("say what they offer, where they come from and why they are not connected", () => {
    const [missing, tracker] = mcpServers(manager);
    expect(tracker).toEqual({
      name: "tracker",
      status: "connected",
      transport: "stdio",
      toolCount: 2,
      // The server's own names, not OMP's mcp__tracker_create_issue.
      tools: ["create_issue", "list_issues"],
      source: "Claude Code, project config",
      error: undefined,
    });
    expect(missing).toMatchObject({ name: "missing", status: "disconnected", toolCount: 0 });
    expect(missing?.error).toBeTruthy();
    expect(missing?.source).toBeUndefined();
  });

  test("a reconnect answers with what happened", async () => {
    expect(await restartMcpServer(manager, "tracker")).toEqual({
      ok: true,
      status: "connected",
      error: undefined,
    });

    writeFileSync(join(dir, "down"), "");
    const failed = await restartMcpServer(manager, "tracker");
    expect(failed).toMatchObject({ ok: false, status: "disconnected" });
    expect(failed.error).toContain("tracker");
    // The list shows the same reason afterwards.
    const tracker = mcpServers(manager).find((server) => server.name === "tracker");
    expect(tracker?.status).toBe("disconnected");
    expect(failed.error).toContain(tracker!.error!);

    rmSync(join(dir, "down"));
    expect(await restartMcpServer(manager, "tracker")).toMatchObject({ ok: true });
    expect(mcpServers(manager).find((s) => s.name === "tracker")?.toolCount).toBe(2);
  }, 60_000);

  test("a server or a manager that does not exist is an error, not a success", async () => {
    const unknown = await restartMcpServer(manager, "nope");
    expect(unknown).toMatchObject({ ok: false });
    expect(unknown.error).toContain("nope");
    expect(await restartMcpServer(undefined, "tracker")).toMatchObject({ ok: false });
  });
});
