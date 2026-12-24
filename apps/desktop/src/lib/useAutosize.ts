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
    // It scrolls past the limit, and also where the page has less room to give
    // than it asks for. Rounding can make the two heights differ by one.
    const clip = () => {
      el.style.overflowY = el.scrollHeight > el.clientHeight + 1 ? "auto" : "hidden";
    };
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, max)}px`;
      clip();
    };
    fit();
    // Width changes rewrap the text: panes are resizable.
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return clip();
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, value, max]);
}
