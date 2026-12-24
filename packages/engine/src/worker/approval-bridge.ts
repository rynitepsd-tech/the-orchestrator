/**
 * What OMP's client bridge asks about, and which of those calls may run
 * without asking the user.
 *
 * Lives apart from `worker/main.ts` because that module is a process entry
 * point: importing it to test this would boot a whole worker.
 */
import { resolve } from "node:path";
import type { AgentSession, Settings } from "@oh-my-pi/pi-coding-agent";
import type {
  ClientBridge,
  ClientBridgePermissionToolCall,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import {
  approvalRestrictions,
  resolveApproval,
  resolveApprovalFromContext,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import { getApprovalGrants } from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { patchInputPaths } from "@oh-my-pi/pi-utils/edit-input-paths";
import { isInsideRoot, realParentPath } from "@orchestrator/omp-adapter";
import type { ApprovalMode } from "@orchestrator/protocol";

/**
 * Install `bridge` for bash and destructive file operations ONLY.
 *
 * Since 19.7 `setClientBridge` also points OMP's tier gate (write, plain edit,
 * eval, browser, MCP…) at the bridge: `ExtensionRunner.acpToolApprovals` is
 * preferred over the UI context's `approve()`. Requests that arrive that way
 * carry no tool name and none of the structured prompt (session choice,
 * remembered grants), and an "always allow" there would answer for calls the
 * card never described. Clearing the field puts the tier gate back on
 * `approve()`. It is set on every `setClientBridge`, so it has to be cleared
 * after every one.
 */
export function installClientBridge(
  session: Pick<AgentSession, "setClientBridge" | "extensionRunner">,
  bridge: ClientBridge,
): void {
  session.setClientBridge(bridge);
  const runner = session.extensionRunner;
  if (runner) runner.acpToolApprovals = undefined;
}

const PATHY_INPUT_KEYS = [
  "path",
  "file_path",
  "filePath",
  "old_path",
  "new_path",
  "oldPath",
  "newPath",
  "from",
  "to",
  "source",
  "destination",
] as const;

/**
 * Target paths of a bridged call that resolve outside the project folder.
 *
 * `locations` is OMP's own reading of the operation (absolute paths of what is
 * deleted or moved). The arguments are read as well, because a patch can hold
 * more files than the one operation OMP describes.
 */
export function pathsOutsideProject(
  call: Pick<ClientBridgePermissionToolCall, "rawInput" | "locations">,
  project: { path: string; real: string },
): string[] {
  const targets = (call.locations ?? []).map((location) => location.path);
  if (call.rawInput && typeof call.rawInput === "object") {
    const input = call.rawInput as Record<string, unknown>;
    for (const key of PATHY_INPUT_KEYS) {
      const value = input[key];
      if (typeof value === "string" && value) targets.push(value);
    }
    if (typeof input.input === "string") targets.push(...patchInputPaths(input.input));
  }
  const outside = new Set<string>();
  const seen = new Set<string>();
  for (const target of targets) {
    // Symlink-resolve the nearest existing ancestor so a link inside the
    // project cannot smuggle a write outside it.
    const real = realParentPath(resolve(project.path, target));
    if (seen.has(real)) continue;
    seen.add(real);
    if (!isInsideRoot(real, project.real)) outside.add(target);
  }
  return [...outside];
}

/** "Allow tool: <name>", the head row of every prompt OMP's tier gate builds. */
const PROMPT_HEAD = /^Allow tool:\s*/;

/** The text of a request that describes itself in content blocks instead of a tool name. */
function promptText(call: ClientBridgePermissionToolCall): string {
  for (const block of call.content ?? []) {
    const text = (block as { content?: { text?: unknown } } | null)?.content?.text;
    if (typeof text === "string" && PROMPT_HEAD.test(text)) return text;
  }
  return "";
}

/** What the approval card says about a bridged call. */
export function describeBridgeCall(
  call: ClientBridgePermissionToolCall,
  outside: readonly string[],
): { toolName: string; summary: string; detail?: string } {
  const [head = "", ...rest] = promptText(call).split("\n");
  const toolName = call.toolName || head.replace(PROMPT_HEAD, "").trim() || "tool";
  const input = call.rawInput as Record<string, unknown> | null | undefined;
  const command =
    toolName === "bash" && input && typeof input === "object" ? input.command : undefined;
  return {
    toolName,
    summary: call.title || head || `Allow tool: ${toolName}`,
    detail:
      typeof command === "string"
        ? command
        : outside.length > 0
          ? // Say WHY this is asking even in a permissive mode.
            `Outside the project folder: ${outside.join(", ")}`
          : rest.join("\n").trim() || undefined,
  };
}

/** Whether OMP's own rules let this exact call run without a prompt. */
export type OmpAllows = (toolName: string, args: unknown) => boolean;

/**
 * Ask OMP's approval resolver, with the session's live settings.
 *
 * An allow answered over the bridge skips the tier gate for the same
 * arguments, so anything that gate would have asked about has to be asked
 * here: the user's own `tools.approval.<tool>: prompt` and
 * `tools.restrictedFolders` both apply in every approval mode.
 */
export function ompApprovalCheck(
  session: Pick<AgentSession, "getToolByName" | "sessionManager">,
  settings: Settings,
): OmpAllows {
  return (toolName, args) => {
    const tool = session.getToolByName(toolName);
    if (!tool) return false;
    const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings });
    return (
      resolveApproval(
        tool,
        // The edit tool caches its reading of the arguments on the object.
        args && typeof args === "object" ? { ...args } : args,
        approvalMode,
        userPolicies,
        getApprovalGrants(settings.getAgentDir(), session.sessionManager.getSessionId()),
        approvalRestrictions(settings, session.sessionManager.getCwd()),
      ).policy === "allow"
    );
  };
}

/**
 * Approval policy applied on top of upstream's ClientBridge permission gate.
 * The gate consults the bridge for bash and for destructive file operations
 * (delete, move, an edit that deletes or moves a file, see
 * acp-permission-gate.ts).
 *
 *  - bash:  OMP resolves it first (the session's approval mode, the user's own
 *           `bash.patterns` rules, critical commands) and only reaches the
 *           bridge when that resolution says "ask". A bash request is therefore
 *           never auto-allowed here, in any mode.
 *  - "always-ask": every bridged call prompts the host.
 *  - "write":      every bridged call prompts too. A plain edit never gets
 *                  here; an edit that does deletes or renames a file, which
 *                  is the same destructive effect as `bash rm`.
 *  - "yolo":       OMP only sends the file operations the user's own
 *                  `tools.approval` rules single out, so what those rules say
 *                  decides.
 *
 * Two more things hold in yolo. Of the operations that get here, one whose
 * target resolves outside the project folder prompts; OMP does not ask about
 * the others, so this is no boundary around the project. And a call OMP's own
 * rules would ask about is never answered for the user.
 */
export function mayRunUnasked(
  call: Pick<ClientBridgePermissionToolCall, "toolName" | "rawInput">,
  mode: ApprovalMode,
  outside: readonly string[],
  ompAllows: OmpAllows,
): boolean {
  if (mode !== "yolo") return false;
  // A request that does not name its tool cannot be judged, so it asks.
  if (!call.toolName || call.toolName === "bash") return false;
  if (outside.length > 0) return false;
  try {
    return ompAllows(call.toolName, call.rawInput);
  } catch {
    return false;
  }
}
