import type { TranscriptItem } from "../store";
import { typedText } from "../store";

type UserItem = Extract<TranscriptItem, { kind: "user" }>;

/**
 * Where to rewind to for a message on screen. Read back from the session file,
 * it has the id OMP gave it. Otherwise it is the n-th message of its text, as
 * long as both sides count the same number of them: a wrong guess would cut
 * the conversation in the wrong place. Commands and lone pictures are in the
 * conversation, and OMP does not offer them.
 */
export function rewindPoint<P extends { entryId: string; text: string }>(
  points: P[],
  items: TranscriptItem[],
  item: UserItem,
): P | undefined {
  const known = points.find((p) => p.entryId === item.id);
  if (known) return known;
  // The files attached to a message are lines of its text over there.
  const same = (a: { text: string }) =>
    typedText(a).slice(0, 120) === typedText(item).slice(0, 120);
  const shown = items.filter((i) => i.kind === "user" && same(i));
  const offered = points.filter(same);
  return shown.length === offered.length ? offered[shown.indexOf(item)] : undefined;
}
