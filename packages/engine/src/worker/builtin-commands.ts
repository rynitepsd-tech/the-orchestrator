/**
 * OMP's own slash commands, for a prompt that is one.
 *
 * `session.prompt` runs the commands of a project, an extension or an MCP
 * server. OMP's built-in ones it leaves to the host, so typing `/compact` here
 * sent the word to the model. OMP offers more than fifty. Most assume a
 * terminal, replace the session behind the app's back or write to the user's
 * global config, so only the ones named here run and are offered.
 */
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import {
  getModelMatchPreferences,
  resolveCliModel,
  splitCliModelSpeed,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { modelSpeedError } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import {
  clearPluginRootsAndCaches,
  resolveActiveProjectRegistryPath,
} from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { parseSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";
import { refreshAgentDiscovery } from "@oh-my-pi/pi-coding-agent/task";

type OmpModel = NonNullable<AgentSession["model"]>;
type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

/** Run by OMP itself. */
const OMP_COMMANDS = ["compact", "context", "usage", "todo", "reload", "rename"] as const;
/**
 * Run by the worker, which has to tell the app about the change. OMP's own
 * `/slow` would also save the choice to the user's global config on Claude.
 */
const HOST_COMMANDS = ["model", "fast", "slow"] as const;

/** How OMP marks the command files it brings along. */
export const BUNDLED = "bundled";

type OmpCommand = (typeof OMP_COMMANDS)[number];
type HostCommand = (typeof HOST_COMMANDS)[number];

const HOST_DESCRIPTIONS: Record<HostCommand, { description: string; hint: string }> = {
  model: {
    description: "Switch the model of this session, or say which one it is",
    hint: "[model]",
  },
  fast: { description: "Turn fast mode on or off for this session", hint: "[on|off]" },
  slow: { description: "Turn slow mode on or off for this session", hint: "[on|off]" },
};

const isHostCommand = (name: string): name is HostCommand =>
  (HOST_COMMANDS as readonly string[]).includes(name);

/** Whether the app offers OMP's built-in command `name`. */
export function offersBuiltin(name: string): boolean {
  return isHostCommand(name) || (OMP_COMMANDS as readonly string[]).includes(name);
}

/** What to say about a built-in the worker runs itself, instead of OMP's text. */
export function builtinDescription(
  name: string,
): { description: string; hint: string } | undefined {
  return isHostCommand(name) ? HOST_DESCRIPTIONS[name] : undefined;
}

export interface BuiltinCommand {
  name: OmpCommand | HostCommand;
  args: string;
  text: string;
  /**
   * It rebuilds what the model is given. OMP does that by aborting the running
   * turn and resuming it, which the harness would take for the end of the task.
   */
  exclusive: boolean;
}

/**
 * Whether the project or the user has a command of the name `text` calls. That
 * one runs, also where a built-in or its alias is called the same.
 */
export function callsOwnCommand(
  session: Pick<AgentSession, "customCommands" | "slashCommands" | "extensionRunner">,
  text: string,
): boolean {
  const name = /^\/(\S+)/.exec(text)?.[1];
  if (!name) return false;
  return (
    session.customCommands.some(({ command }) => command.name === name) ||
    session.slashCommands.some((command) => command.name === name && command.source !== BUNDLED) ||
    Boolean(session.extensionRunner?.getCommand(name))
  );
}

/** The built-in command `text` calls, when it is one the app offers. */
export function parseBuiltinCommand(text: string): BuiltinCommand | undefined {
  const parsed = parseSlashCommand(text.trim());
  // An alias resolves to the command it stands for: `/models`, `/refresh`.
  const name = parsed && lookupBuiltinSlashCommand(parsed.name)?.name;
  if (!parsed || !name || !offersBuiltin(name)) return undefined;
  return {
    name: name as BuiltinCommand["name"],
    args: parsed.args,
    text: parsed.text,
    exclusive: name === "compact" || name === "reload",
  };
}

/** What the worker does for a command, in its own words for the app. */
export interface CommandHost {
  session: AgentSession;
  signal: AbortSignal;
  setModel(model: OmpModel, thinkingLevel: ThinkingLevel): Promise<void>;
  /** False when the current model has no such mode. */
  setFastMode(enabled: boolean): boolean;
  setSlowMode(enabled: boolean): boolean;
  /** Turning fast mode on can move requests from the plan to an API key. */
  fastMayUseApiKey(): boolean;
}

export interface CommandResult {
  /** To show to the user; empty when there is nothing to add. */
  message: string;
  failed: boolean;
  /** Something to send to the model in place of the command. */
  prompt?: string;
}

const done = (message = ""): CommandResult => ({ message, failed: false });
const refused = (message: string): CommandResult => ({ message, failed: true });

export async function runBuiltinCommand(
  command: BuiltinCommand,
  host: CommandHost,
): Promise<CommandResult> {
  switch (command.name) {
    case "model":
      return switchModel(command.args, host);
    case "fast":
    case "slow":
      return switchMode(command.name, command.args, host);
    default:
      return runOmpCommand(command, host);
  }
}

async function runOmpCommand(command: BuiltinCommand, host: CommandHost): Promise<CommandResult> {
  const { session, signal } = host;
  const said: string[] = [];
  const say = (text: string) => {
    said.push(text);
  };
  const result = await executeAcpBuiltinSlashCommand(command.text, {
    session,
    sessionManager: session.sessionManager,
    settings: session.settings,
    cwd: session.sessionManager.getCwd(),
    signal,
    output: say,
    // The composer asks for the list again by itself.
    refreshCommands: () => {},
    reloadPlugins: () => reloadPlugins(session),
  });
  if (result === false) return refused(`/${command.name} is not available in this version of OMP.`);
  // Written for a terminal, which can restart OMP and draws colours.
  const message = Bun.stripANSI(said.join("\n\n"))
    .replace("restart omp to apply their changes", "close and reopen the session to apply theirs")
    .trim();
  if ("prompt" in result) return { message, failed: false, prompt: result.prompt };
  return { message, failed: Boolean(result.failed) };
}

/** What OMP's ACP mode does for `/reload`: forget what it read from disk, then read it again. */
async function reloadPlugins(session: AgentSession): Promise<void> {
  const cwd = session.sessionManager.getCwd();
  const project = await resolveActiveProjectRegistryPath(cwd);
  clearPluginRootsAndCaches(project ? [project] : undefined);
  await refreshAgentDiscovery(cwd, session.effectiveExtensionRoots);
  await session.refreshSkillsAndCommands();
}

async function switchModel(args: string, host: CommandHost): Promise<CommandResult> {
  const { session } = host;
  const selector = args.trim();
  if (!selector) {
    const { model } = session;
    return model ? done(`This session runs on ${nameOf(model)}.`) : refused("No model is chosen.");
  }
  // As OMP's own `/model` reads it: `provider/id`, part of a name, `:high`, `:fast`.
  const { base, speed } = splitCliModelSpeed(selector, () => session.modelRegistry.getAll());
  const scoped = session.scopedModels.map((entry) => entry.model);
  const { model, thinkingLevel, error } = resolveCliModel({
    cliModel: base,
    modelRegistry: session.modelRegistry,
    availableModels: scoped.length > 0 ? scoped : undefined,
    settings: session.settings,
    preferences: getModelMatchPreferences(session.settings),
  });
  if (!model) return refused(error ?? `There is no model called ${selector}.`);
  const speedError = speed && modelSpeedError(model, speed);
  if (speedError) return refused(speedError);
  await host.setModel(model, thinkingLevel);
  if (speed) session.setModelSpeed(speed);
  // The app announces the switch itself.
  return done();
}

function switchMode(name: "fast" | "slow", args: string, host: CommandHost): CommandResult {
  const { session } = host;
  const label = name === "fast" ? "Fast mode" : "Slow mode";
  const isOn = () => (name === "fast" ? session.isFastModeEnabled() : session.isSlowModeEnabled());
  const wanted = { "": !isOn(), on: true, off: false }[args.trim().toLowerCase()];
  if (wanted === undefined) return refused(`Type /${name}, /${name} on or /${name} off.`);
  const applied = name === "fast" ? host.setFastMode(wanted) : host.setSlowMode(wanted);
  if (!applied) {
    const { model } = session;
    return refused(`${label} is not available for ${model ? nameOf(model) : "this session"}.`);
  }
  if (!isOn()) return done(`${label} is off.`);
  return done(
    name === "fast" && host.fastMayUseApiKey()
      ? "Fast mode is on. If your plan does not include it, requests may use your API key and be billed per token."
      : `${label} is on.`,
  );
}

const nameOf = (model: OmpModel): string => `${model.provider}/${model.id}`;
