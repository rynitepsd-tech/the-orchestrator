/**
 * What the user typed, where OMP keeps something else.
 *
 * `/fix-issue 12` from `.claude/commands` is stored and reported as the text of
 * that file. The conversation shows the command, so the worker recognises the
 * message when it turns up and notes in the session what it came from.
 */
import type { AgentSession, SessionEntry } from "@oh-my-pi/pi-coding-agent";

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

/** The messages OMP was given and has not reported yet, in the order it got them. */
export class SentTexts {
  #sent: string[] = [];

  add(text: string): void {
    this.#sent.push(text);
  }

  /** The command that `reported` was made from. Undefined when it is what the user typed. */
  take(reported: string): string | undefined {
    const same = this.#sent.indexOf(reported);
    if (same >= 0) {
      this.#sent.splice(same, 1);
      return undefined;
    }
    const command = this.#sent.findIndex((text) => text.startsWith("/"));
    return command < 0 ? undefined : this.#sent.splice(command, 1)[0];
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
