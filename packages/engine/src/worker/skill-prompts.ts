/**
 * `/skill:<name>`: the user asks for a skill by name.
 *
 * `session.prompt` does not load it. It sends the words as they are, and the
 * model is left to guess. The host builds the skill's prompt and sends that,
 * as OMP's RPC and ACP modes do. OMP then stores a custom message holding the
 * whole skill file, with what the user typed in its details, so the transcript
 * has to be told to show the latter: live, and again on replay.
 */
import type { AgentSession, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { parseSkillInvocation } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { createSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/modes/skill-command";
import {
  isUserInvokedSkillPrompt,
  type SkillPromptDetails,
} from "@oh-my-pi/pi-coding-agent/session/messages";

type SkillSession = Pick<
  AgentSession,
  "skills" | "skillsSettings" | "buildUserSkillPrompt" | "promptCustomMessage"
>;
type Images = NonNullable<Parameters<typeof createSkillPromptMessage>[1]>;

/**
 * Send `text` as a skill prompt when it names a skill the session has, at its
 * start or anywhere in it. Undefined when it does not, and nothing was sent.
 * Otherwise resolves like `session.prompt`: whether the agent got it.
 */
export function promptSkill(
  session: SkillSession,
  text: string,
  images: Images,
  streamingBehavior: "steer" | "followUp" = "steer",
): Promise<boolean> | undefined {
  if (!session.skillsSettings?.enableSkillCommands) return undefined;
  const invocation = parseSkillInvocation(text, [text]);
  const skill = invocation && session.skills.find((item) => item.name === invocation.name);
  if (!skill) return undefined;
  return (async () => {
    const built = await session.buildUserSkillPrompt(skill, invocation);
    return session.promptCustomMessage(
      createSkillPromptMessage(built, images.length ? images : undefined),
      { streamingBehavior, queueChipText: built.details.prompt, throwOnDrop: true },
    );
  })();
}

/** What the user typed for a stored or streamed skill prompt; undefined for any other message. */
export function typedSkillPrompt(message: unknown): string | undefined {
  const candidate = message as Parameters<typeof isUserInvokedSkillPrompt>[0] | undefined;
  if (!candidate || !isUserInvokedSkillPrompt(candidate)) return undefined;
  const { prompt, name, args } = (candidate.details ?? {}) as Partial<SkillPromptDetails>;
  if (prompt) return prompt;
  return name ? `/skill:${name}${args ? ` ${args}` : ""}` : undefined;
}

/** A session's entries with each skill prompt as the message the user typed. */
export function withTypedSkillPrompts(entries: readonly SessionEntry[]): unknown[] {
  return entries.map((entry) => {
    const text =
      entry.type === "custom_message" ? typedSkillPrompt({ ...entry, role: "custom" }) : undefined;
    return text === undefined
      ? entry
      : { type: "message", id: entry.id, message: { role: "user", content: text } };
  });
}
