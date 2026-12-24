/** Turn what OMP asks through its extension UI into the host's dialog cards. */
import type {
  ExtensionUIDialogOptions,
  ExtensionUISelectItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { ProductEvent } from "@orchestrator/protocol";

/** The slice of OMP's `ExtensionUIDialogOptions` a desktop host can honour. */
export type DialogOptions = Pick<
  ExtensionUIDialogOptions,
  | "signal"
  | "timeout"
  | "onTimeout"
  | "onTimeoutStart"
  | "secret"
  | "helpText"
  | "selectionMarker"
  | "checkedIndices"
  | "markableCount"
  | "toolCallId"
  | "parentToolCallId"
>;

type UiRequest = Extract<ProductEvent, { type: "extension.ui.request" }>["ui"];
export type SelectRequest = Extract<UiRequest, { kind: "select" }>;

/**
 * OMP has one title to put everything in. Most prompts lead with the question
 * and explain below it. The `ask` tool does the opposite: the form's text
 * first, then the question as the last paragraph. It is the caller that passes
 * terminal key hints.
 */
function splitTitle(text: string, questionLast: boolean): { title: string; message?: string } {
  const trimmed = text.trim();
  const at = questionLast ? trimmed.lastIndexOf("\n\n") : trimmed.indexOf("\n");
  if (at < 0) return { title: trimmed };
  const head = trimmed.slice(0, at).trim();
  const rest = trimmed.slice(at).trim();
  return questionLast ? { title: rest, message: head } : { title: head, message: rest };
}

export function selectRequest(
  title: string,
  options: readonly ExtensionUISelectItem[],
  dialogOptions?: DialogOptions,
): SelectRequest {
  // OMP's `ask` tool walks a form one field at a time on hosts without a
  // form surface. A multi-select field is a select re-shown after every
  // toggle; mark the checked rows so the state survives each round trip.
  // The id stays the bare label: that is what OMP matches the answer on.
  const checked =
    dialogOptions?.selectionMarker === "checkbox"
      ? new Set(dialogOptions.checkedIndices ?? [])
      : undefined;
  const markable = dialogOptions?.markableCount ?? Number.POSITIVE_INFINITY;
  return {
    kind: "select",
    ...splitTitle(String(title ?? ""), dialogOptions?.helpText !== undefined),
    options: (options ?? []).map((option, i) => {
      const label = typeof option === "string" ? option : String(option.label);
      const description = typeof option === "string" ? undefined : option.description;
      return {
        id: label,
        label: checked && i < markable ? `${checked.has(i) ? "☑" : "☐"} ${label}` : label,
        ...(description ? { description } : {}),
        // OMP says so in words, e.g. for running tool calls a model wrote as text.
        ...(/^dangerously\b/i.test(label) ? { danger: true } : {}),
      };
    }),
    multi: false,
  };
}
