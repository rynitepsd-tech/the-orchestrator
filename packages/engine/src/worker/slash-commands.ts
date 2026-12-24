/** What the composer can offer after a "/", from the live OMP session. */
import { loadSlashCommands } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";
import {
  type AvailableCommandsSession,
  type AvailableSlashCommandSource,
  buildAvailableSlashCommands,
  type InternalAvailableSlashCommand,
} from "@oh-my-pi/pi-coding-agent/slash-commands/available-commands";
import type { ResponsePayloads } from "@orchestrator/protocol";
import { BUNDLED, builtinDescription, offersBuiltin } from "./builtin-commands";

type SlashCommand = ResponsePayloads["slash.list"]["commands"][number];

/**
 * Since 19.2 OMP lists a built-in only where the host can run it, and has to
 * be told what that is. Plan, loop and goal mode have no surface here yet.
 */
const HOST_FEATURES = { plan: false, loop: false, goal: false } as const;

const GROUPS: Record<AvailableSlashCommandSource, SlashCommand["group"]> = {
  builtin: "command",
  skill: "skill",
  extension: "extension",
  // A TypeScript command from the project or the user's config: code, like an extension's.
  custom: "extension",
  mcp_prompt: "prompt",
  file: "prompt",
};

export async function listSlashCommands(
  session: AvailableCommandsSession,
): Promise<SlashCommand[]> {
  let files: Awaited<ReturnType<typeof loadSlashCommands>> = [];
  const available = (
    await buildAvailableSlashCommands(session, HOST_FEATURES, async (cwd) => {
      files = await loadSlashCommands({ cwd, extensionRoots: session.effectiveExtensionRoots });
      return files;
    })
  ).filter((command) => command.source !== "builtin" || offersBuiltin(command.name));

  // The user's own command of a built-in's name is the one that runs.
  const own = new Set([
    ...session.customCommands.map(({ command }) => command.name),
    ...files.filter((file) => file.source !== BUNDLED).map((file) => file.name),
  ]);
  const listed = available.filter((c) => c.source !== "builtin" || !own.has(c.name));

  // OMP keeps the names of its built-ins to itself, also of those not offered
  // here. A project's own command of such a name does run, so it is listed.
  const names = new Set(listed.map((command) => command.name));
  const add = (command: InternalAvailableSlashCommand) => {
    if (names.has(command.name)) return;
    names.add(command.name);
    listed.push(command);
  };
  for (const { command } of session.customCommands) {
    add({ name: command.name, description: command.description, source: "custom" });
  }
  for (const { name, description, argumentHint } of files) {
    add({
      name,
      description,
      input: argumentHint ? { hint: argumentHint } : undefined,
      source: "file",
    });
  }

  return listed.map((command) => {
    const ours = command.source === "builtin" ? builtinDescription(command.name) : undefined;
    return {
      name: command.name,
      description: ours?.description ?? (command.description || undefined),
      source: command.source,
      group: GROUPS[command.source] ?? "command",
      hint: ours?.hint ?? (command.input?.hint || undefined),
    };
  });
}
