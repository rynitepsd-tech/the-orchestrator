/** Grows a textarea with its content, wrapped lines included, up to a limit. */

import type { RefObject } from "react";
import { useLayoutEffect } from "react";

export function useAutosize(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  max: number,
): void {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, max)}px`;
      el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
    };
    fit();
    // Width changes rewrap the text: panes are resizable.
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, value, max]);
}
