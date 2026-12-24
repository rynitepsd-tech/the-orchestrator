/**
 * Which visible tool call an approval belongs to.
 *
 * OMP gives a tool called from an eval cell an id of its own ("js-bash-<uuid>")
 * and sends no start event for it, so nothing in the transcript carries that
 * id. The tier gate names the call that started it; the client bridge, which
 * asks for bash, does not (19.8.14).
 */
import type { ProductEvent } from "@orchestrator/protocol";

export class ToolRows {
  /** Running calls that have a row, by id. In the background is still running. */
  readonly #running = new Map<string, string>();

  observe(event: ProductEvent): void {
    if (event.type === "tool.start") this.#running.set(event.callId, event.toolName);
    else if (event.type === "tool.end" && !event.background) this.#running.delete(event.callId);
    else if (event.type === "session.finished") this.#running.clear();
  }

  /** The row of `callId`, or of the only eval cell that can have called it. */
  owner(callId: string | undefined): string | undefined {
    if (!callId || this.#running.has(callId)) return callId || undefined;
    const cells = [...this.#running].filter(([, toolName]) => toolName === "eval");
    return cells.length === 1 ? cells[0]?.[0] : undefined;
  }
}
