/** Action menu (dropdown and right-click). Arrow keys move, Enter runs. */

import type { JSX, KeyboardEvent, ReactNode } from "react";
import { Popover, type PopoverProps } from "./Popover";

export function Menu({
  children,
  className,
  ...popover
}: Omit<PopoverProps, "role" | "onKeyDown">): JSX.Element {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowDown: 1, ArrowUp: -1, Home: "first", End: "last" }[e.key];
    if (e.key === "Tab") {
      e.preventDefault();
      popover.onClose();
      return;
    }
    if (step === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    const items = [
      ...e.currentTarget.querySelectorAll<HTMLElement>("[role^=menuitem]:not(:disabled)"),
    ];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      step === "first"
        ? 0
        : step === "last"
          ? items.length - 1
          : at < 0
            ? step === 1
              ? 0
              : items.length - 1
            : (at + (step as number) + items.length) % items.length;
    items[next].focus();
  };
  return (
    <Popover
      {...popover}
      role="menu"
      className={`menu${className ? ` ${className}` : ""}`}
      onKeyDown={onKeyDown}
    >
      {children}
    </Popover>
  );
}

export function MenuItem({
  icon,
  children,
  trailing,
  danger,
  disabled,
  title,
  onSelect,
}: {
  icon?: ReactNode;
  children: ReactNode;
  trailing?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  onSelect: () => void;
}): JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      className={`menu-item${danger ? " danger" : ""}`}
      disabled={disabled}
      title={title}
      onClick={onSelect}
      // Pointer and keyboard share one highlight, as in a native menu.
      onPointerMove={(e) => {
        if (document.activeElement !== e.currentTarget)
          e.currentTarget.focus({ preventScroll: true });
      }}
    >
      {icon && <span className="menu-icon">{icon}</span>}
      <span className="menu-label">{children}</span>
      {trailing && <span className="menu-trailing">{trailing}</span>}
    </button>
  );
}

export function MenuSeparator(): JSX.Element {
  return <hr className="menu-separator" />;
}
