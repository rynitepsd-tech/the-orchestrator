/**
 * App-wide tooltips from plain `title` attributes.
 *
 * Components keep writing `title`, which stays the accessible description at
 * rest. While a control is hovered this layer borrows the attribute, so the
 * slow, unstyled system tooltip never shows, and draws ours instead.
 */

import type { JSX } from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const DELAY = 450;
/** Moving along a toolbar should not re-wait for every button. */
const WARM = 350;

export function TooltipLayer(): JSX.Element | null {
  const [tip, setTip] = useState<{ text: string; rect: DOMRect } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let held: { el: Element; title: string; named: boolean } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastHidden = 0;
    let shown = false;

    const release = () => {
      clearTimeout(timer);
      if (held) {
        // React may have set a newer title meanwhile; that one wins.
        if (!held.el.hasAttribute("title")) held.el.setAttribute("title", held.title);
        if (held.named) held.el.removeAttribute("aria-label");
        held = null;
      }
      if (shown) lastHidden = Date.now();
      shown = false;
      setTip(null);
    };

    const onOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const el = (e.target as Element | null)?.closest?.("[title]") ?? null;
      if (held?.el.contains(e.target as Node) && (!el || !held.el.contains(el) || el === held.el))
        return;
      release();
      const title = el?.getAttribute("title");
      if (!el || !title || el.tagName === "IFRAME") return;
      const named = !el.hasAttribute("aria-label") && !el.textContent?.trim();
      if (named) el.setAttribute("aria-label", title);
      el.removeAttribute("title");
      held = { el, title, named };
      timer = setTimeout(
        () => {
          if (!held?.el.isConnected) return release();
          shown = true;
          setPos(undefined);
          setTip({ text: held.title, rect: held.el.getBoundingClientRect() });
        },
        Date.now() - lastHidden < WARM ? 0 : DELAY,
      );
    };
    const onLeave = (e: PointerEvent) => {
      if (!e.relatedTarget) release();
    };

    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerout", onLeave);
    document.addEventListener("pointerdown", release, true);
    document.addEventListener("keydown", release, true);
    document.addEventListener("scroll", release, true);
    window.addEventListener("blur", release);
    return () => {
      release();
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerout", onLeave);
      document.removeEventListener("pointerdown", release, true);
      document.removeEventListener("keydown", release, true);
      document.removeEventListener("scroll", release, true);
      window.removeEventListener("blur", release);
    };
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !tip) return;
    const { rect } = tip;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(
      8,
      Math.min(rect.left + rect.width / 2 - w / 2, window.innerWidth - w - 8),
    );
    const below = rect.bottom + 6;
    setPos({
      left: Math.round(left),
      top: Math.round(below + h > window.innerHeight - 8 ? rect.top - h - 6 : below),
    });
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={ref}
      className="tooltip"
      aria-hidden="true"
      style={{
        left: pos?.left ?? 0,
        top: pos?.top ?? 0,
        visibility: pos ? undefined : "hidden",
      }}
    >
      {tip.text}
    </div>
  );
}
