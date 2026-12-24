/**
 * Single-choice picker. Replaces native <select>, which cannot show an icon or
 * explain an option, and those explanations matter here (what "Full access"
 * allows, what an isolated worktree leaves behind).
 */

import type { JSX, KeyboardEvent, ReactNode } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, ChevronDownIcon } from "../icons";
import { Popover } from "./Popover";

export interface SelectOption<V extends string = string> {
  value: V;
  label: string;
  /** Second line: what choosing this does. */
  description?: ReactNode;
  icon?: ReactNode;
  /** Quiet text on the right of the row. */
  hint?: ReactNode;
  disabled?: boolean;
  /** Draws a rule above this row. */
  separated?: boolean;
}

export function Select<V extends string>({
  value,
  options,
  onChange,
  label,
  title,
  variant = "field",
  className,
  children,
  placeholder,
  disabled,
  side,
  align,
  menuClassName,
}: {
  value: V | "";
  options: SelectOption<V>[];
  onChange: (value: V) => void;
  /** Accessible name; the visible text is the current choice. */
  label: string;
  title?: string;
  /** "field" sits in a form, "ghost" sits in a toolbar. */
  variant?: "field" | "ghost";
  className?: string;
  /** Custom trigger content; defaults to the current option's icon and label. */
  children?: ReactNode;
  placeholder?: string;
  disabled?: boolean;
  side?: "top" | "bottom";
  align?: "start" | "end";
  menuClassName?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const id = useId();
  const current = options.find((o) => o.value === value);

  const show = () => {
    if (disabled) return;
    const at = options.findIndex((o) => o.value === value && !o.disabled);
    setActive(at >= 0 ? at : options.findIndex((o) => !o.disabled));
    setOpen(true);
  };
  const pick = (o: SelectOption<V> | undefined) => {
    if (!o || o.disabled) return;
    setOpen(false);
    if (o.value !== value) onChange(o.value);
  };
  const move = (dir: 1 | -1, from = active) => {
    for (let i = 1; i <= options.length; i++) {
      const at = (from + dir * i + options.length * i) % options.length;
      if (!options[at].disabled) return setActive(at);
    }
  };

  useLayoutEffect(() => {
    if (open)
      listRef.current
        ?.querySelector(`[data-index="${active}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [open, active]);

  // The list, not the box around it: that is what announces the active option.
  useLayoutEffect(() => {
    if (open) listRef.current?.focus({ preventScroll: true });
  }, [open]);

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowDown") move(1);
    else if (e.key === "ArrowUp") move(-1);
    else if (e.key === "Home") move(1, -1);
    else if (e.key === "End") move(-1, options.length);
    else if (e.key === "Enter" || e.key === " ") pick(options[active]);
    else if (e.key === "Tab") setOpen(false);
    else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      const text = (now - typed.current.at < 700 ? typed.current.text : "") + e.key.toLowerCase();
      typed.current = { text, at: now };
      const at = options.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(text));
      if (at >= 0) setActive(at);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`select select-${variant}${open ? " open" : ""}${className ? ` ${className}` : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${current?.label ?? placeholder ?? "none"}`}
        title={title}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            show();
          }
        }}
      >
        {children ?? (
          <>
            {current?.icon && <span className="select-icon">{current.icon}</span>}
            <span className={`select-value${current ? "" : " placeholder"}`}>
              {current?.label ?? placeholder}
            </span>
          </>
        )}
        <ChevronDownIcon size={variant === "field" ? 14 : 12} className="select-chevron" />
      </button>
      {open && (
        <Popover
          anchor={triggerRef}
          onClose={() => setOpen(false)}
          side={side}
          align={align}
          matchWidth={variant === "field"}
          role="presentation"
          className={`select-menu${menuClassName ? ` ${menuClassName}` : ""}`}
          onKeyDown={onListKey}
        >
          <div
            ref={listRef}
            role="listbox"
            aria-label={label}
            aria-activedescendant={`${id}-${active}`}
            tabIndex={-1}
            className="select-list"
          >
            {options.map((o, i) => (
              <div
                key={o.value}
                id={`${id}-${i}`}
                data-index={i}
                role="option"
                tabIndex={-1}
                aria-selected={o.value === value}
                aria-disabled={o.disabled || undefined}
                className={`menu-item select-option-row${i === active ? " active" : ""}${o.separated ? " separated" : ""}`}
                onPointerMove={() => !o.disabled && setActive(i)}
                onClick={() => pick(o)}
                onKeyDown={onListKey as never}
              >
                {o.icon && <span className="menu-icon">{o.icon}</span>}
                <span className="menu-label">
                  <span className="menu-title">{o.label}</span>
                  {o.description && <span className="menu-description">{o.description}</span>}
                </span>
                {o.hint && <span className="menu-trailing">{o.hint}</span>}
                <CheckIcon size={14} className="menu-check" />
              </div>
            ))}
          </div>
        </Popover>
      )}
    </>
  );
}
