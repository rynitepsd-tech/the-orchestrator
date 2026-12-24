/**
 * Anchored floating surface: the base of every menu, select and picker.
 *
 * Portalled to <body> so no scroll container clips it, positioned against the
 * live anchor rect, flipped and clamped to stay on screen. Escape closes the
 * top one only (it must not also abort the run or close the view beneath), and
 * focus returns to whatever opened it.
 */

import type { JSX, KeyboardEvent, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { composing } from "../../lib/keys";

/** An element, or a point with the element it belongs to. */
export type PopoverAnchor =
  | RefObject<HTMLElement | null>
  | { x: number; y: number; el?: HTMLElement };

/** Open popovers, oldest first: a click inside a nested one is not "outside". */
const stack: HTMLElement[] = [];
const MARGIN = 8;

function anchorRect(anchor: PopoverAnchor): DOMRect | undefined {
  if ("x" in anchor) return new DOMRect(anchor.x, anchor.y, 0, 0);
  return anchor.current?.getBoundingClientRect();
}

export interface PopoverProps {
  onClose: () => void;
  anchor: PopoverAnchor;
  side?: "top" | "bottom";
  align?: "start" | "end";
  offset?: number;
  className?: string;
  role?: string;
  label?: string;
  /** Never narrower than the anchor. */
  matchWidth?: boolean;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

export function Popover({
  onClose,
  anchor,
  side = "bottom",
  align = "start",
  offset = 6,
  className,
  role = "dialog",
  label,
  matchWidth,
  onKeyDown,
  children,
}: PopoverProps): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; max: number; up: boolean }>();
  const [minWidth, setMinWidth] = useState<number>();
  const anchorRef = useRef(anchor);
  anchorRef.current = anchor;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Read while rendering: by the time effects run, an autofocused field inside
  // already has the focus.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  /** The field that focused itself, so a second run of the effect finds it again. */
  const inner = useRef<HTMLElement | null>(null);

  const place = useCallback(() => {
    const el = ref.current;
    const r = anchorRect(anchorRef.current);
    if (!el || !r) return;
    const w = el.offsetWidth;
    // scrollHeight, not offsetHeight: the natural height, before our own cap.
    const h = el.scrollHeight + (el.offsetHeight - el.clientHeight);
    const above = r.top - offset - MARGIN;
    const below = window.innerHeight - r.bottom - offset - MARGIN;
    const up = side === "top" ? above >= h || above >= below : below < h && above > below;
    const max = Math.max(120, up ? above : below);
    const height = Math.min(h, max);
    const left = align === "end" ? r.right - w : r.left;
    setPos({
      left: Math.round(Math.max(MARGIN, Math.min(left, window.innerWidth - w - MARGIN))),
      top: Math.round(up ? r.top - offset - height : r.bottom + offset),
      max,
      up,
    });
    if (matchWidth) setMinWidth(r.width);
  }, [side, align, offset, matchWidth]);

  useLayoutEffect(() => {
    place();
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [place]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    stack.push(el);
    const at = document.activeElement as HTMLElement | null;
    if (el.contains(at)) inner.current = at;
    else (inner.current ?? el).focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      const from = stack.indexOf(el);
      if (stack.slice(from).some((p) => p.contains(target))) return;
      const a = anchorRef.current;
      // The trigger toggles itself; closing here would make its click reopen.
      if (!("x" in a) && a.current?.contains(target)) return;
      closeRef.current();
    };
    const onBlur = () => closeRef.current();
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onBlur);
    // The page changed, or the palette opened over it.
    window.addEventListener("orchestrator:dismiss", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("orchestrator:dismiss", onBlur);
      const held = el.contains(document.activeElement) || document.activeElement === document.body;
      stack.splice(stack.indexOf(el), 1);
      if (!held) return;
      // WebKit does not focus a button that is clicked, so there may be no
      // opener to go back to; the anchor is what was clicked.
      const a = anchorRef.current;
      const own = "x" in a ? a.el : a.current;
      const back = opener && opener !== document.body ? opener : own;
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [opener]);

  return createPortal(
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: role is always a widget role that takes a label
    <div
      ref={ref}
      className={`popover${pos?.up ? " up" : ""}${className ? ` ${className}` : ""}`}
      role={role}
      aria-label={label}
      tabIndex={-1}
      style={{
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        maxHeight: pos?.max,
        minWidth,
        // Not visibility: a hidden element cannot take the focus.
        opacity: pos ? undefined : 0,
      }}
      // React bubbles portal events to the component that rendered the
      // popover; a click in here is not a click on that row or panel.
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        onKeyDown?.(e);
        if (e.key === "Escape" && !composing(e)) {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
