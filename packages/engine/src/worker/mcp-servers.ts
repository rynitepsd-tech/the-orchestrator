/** The session's MCP servers as the settings page shows them. */
import type { CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent";
import type { ResponsePayloads } from "@orchestrator/protocol";

type Manager = NonNullable<CreateAgentSessionResult["mcpManager"]>;
type McpServer = ResponsePayloads["mcp.status"]["servers"][number];

/** The slice of OMP's manager these need. */
export type McpServers = Pick<Manager, "listServers" | "getSource" | "getTools" | "restartServer">;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function mcpServers(manager: McpServers): McpServer[] {
  // OMP names a tool `mcp__github_create_issue`; the server itself says `create_issue`.
  const ownNames = new Map<string, string>();
  for (const tool of manager.getTools()) {
    const own = (tool as { mcpToolName?: unknown }).mcpToolName;
    if (typeof own === "string" && own) ownNames.set(tool.name, own);
  }
  return manager.listServers().map((server) => ({
    name: server.name,
    status: server.status,
    transport: server.transport,
    toolCount: server.tools.length,
    tools: server.tools.map((name) => ownNames.get(name) ?? name),
    source: sourceOf(manager, server.name),
    error: server.error,
  }));
}

/** Where a server is configured, e.g. "Claude Code, project config". */
function sourceOf(manager: McpServers, name: string): string | undefined {
  const source = manager.getSource(name);
  if (!source) return undefined;
  const level = source.level === "native" ? undefined : `${source.level} config`;
  return [source.providerName, level].filter(Boolean).join(", ") || undefined;
}

/**
 * Stop a server and start it again. OMP's `reconnectServer` answers a failed
 * attempt with null, which this app reported as success. `restartServer` says
 * what went wrong.
 */
export async function restartMcpServer(
  manager: McpServers | undefined,
  name: string,
): Promise<ResponsePayloads["mcp.reconnect"]> {
  if (!manager) return { ok: false, error: "MCP servers are turned off for this session." };
  try {
    const { status, error } = await manager.restartServer(name);
    return { ok: status === "connected", status, error };
  } catch (error) {
    const status = manager.listServers().find((server) => server.name === name)?.status;
    return { ok: false, status, error: message(error) };
  }
}
