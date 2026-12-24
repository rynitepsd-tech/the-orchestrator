import type { KeyboardEvent } from "react";

/**
 * Whether a key belongs to an input method, which is still turning what was
 * typed into Japanese, Chinese or Korean. WebKit ends the composition before
 * it reports the Enter or Escape that did so; key code 229 is all that marks it.
 */
export function composing(e: KeyboardEvent | globalThis.KeyboardEvent): boolean {
  const native = "nativeEvent" in e ? e.nativeEvent : e;
  return native.isComposing || native.keyCode === 229;
}
