/**
 * What the user typed, where OMP keeps something else.
 *
 * `/fix-issue 12` from `.claude/commands` is stored and reported as the text of
 * that file. The conversation shows the command, so the worker recognises the
 * message when it turns up and notes in the session what it came from.
 */
import type { AgentSession, SessionEntry } from "@oh-my-pi/pi-coding-agent";
import { expandPromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { expandSlashCommand } from "@oh-my-pi/pi-coding-agent/extensibility/slash-commands";

export const TYPED_ENTRY_TYPE = "orchestrator.typed";

export interface TypedNote {
  /** The stored message. */
  entryId: string;
  text: string;
}

/** Whether `text` runs an extension's command. That is code: OMP reports no message for it. */
export function isExtensionCommand(
  session: Pick<AgentSession, "extensionRunner">,
  text: string,
): boolean {
  if (!text.startsWith("/")) return false;
  return Boolean(session.extensionRunner?.getCommand(text.slice(1).split(" ", 1)[0]!));
}

/**
 * What OMP makes of a command that is a text file. Undefined when `text` names
 * none, or one that is code: of two with the same name, that is the one to run.
 */
export function expandedCommand(
  session: Pick<AgentSession, "customCommands" | "slashCommands" | "promptTemplates">,
  text: string,
): string | undefined {
  if (!text.startsWith("/")) return undefined;
  const name = text.slice(1).split(" ", 1)[0];
  if (session.customCommands.some(({ command }) => command.name === name)) return undefined;
  const command = expandSlashCommand(text, session.slashCommands);
  const expanded = expandPromptTemplate(command, [...session.promptTemplates]);
  return expanded === text ? undefined : expanded;
}

interface SentText {
  text: string;
  /** How it will be reported, where that is known. */
  expanded?: string;
  /** What the app calls the message. */
  id?: string;
}

/** The messages OMP was given and has not reported yet, in the order it got them. */
export class SentTexts {
  #sent: SentText[] = [];

  add(sent: SentText): SentText {
    this.#sent.push(sent);
    return sent;
  }

  /** It will not be reported. False when it has been. */
  drop(sent: SentText): boolean {
    const at = this.#sent.indexOf(sent);
    if (at >= 0) this.#sent.splice(at, 1);
    return at >= 0;
  }

  /** The message that `reported` was made from. */
  take(reported: string): SentText | undefined {
    const sent =
      this.#sent.find((s) => (s.expanded ?? s.text).trim() === reported.trim()) ??
      // A command that is code: only OMP knows what it says.
      this.#sent.find((s) => s.text.startsWith("/") && s.expanded === undefined);
    if (sent) this.drop(sent);
    return sent;
  }

  clear(): void {
    this.#sent = [];
  }
}

/** The notes in a session, by the id of the message each is about. */
export function typedNotes(entries: readonly SessionEntry[]): Map<string, string> {
  const notes = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== TYPED_ENTRY_TYPE) continue;
    const { entryId, text } = (entry.data ?? {}) as Partial<TypedNote>;
    if (entryId && text) notes.set(entryId, text);
  }
  return notes;
}

/** A session's entries with what the user typed in place of what a command made of it. */
export function withTypedCommands(entries: readonly SessionEntry[]): SessionEntry[] {
  const notes = typedNotes(entries);
  return entries.map((entry) => {
    const text = notes.get(entry.id);
    if (text === undefined || entry.type !== "message" || entry.message.role !== "user")
      return entry;
    const { content } = entry.message;
    const images = typeof content === "string" ? [] : content.filter((c) => c.type !== "text");
    return {
      ...entry,
      message: { ...entry.message, content: [{ type: "text", text }, ...images] },
    };
  });
}
