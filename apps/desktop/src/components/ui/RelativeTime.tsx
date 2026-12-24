/** Compact, self-updating age: "now", "6m", "3h", "2d", "14 Nov". */

import type { JSX } from "react";
import { useEffect, useState } from "react";

const listeners = new Set<() => void>();
let clock: ReturnType<typeof setInterval> | undefined;

/** One shared minute tick; a timer per row would be dozens of them. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = () => setNow(Date.now());
    listeners.add(tick);
    clock ??= setInterval(() => {
      for (const l of listeners) l();
    }, 60_000);
    return () => {
      listeners.delete(tick);
      if (listeners.size === 0) {
        clearInterval(clock);
        clock = undefined;
      }
    };
  }, []);
  return now;
}

export function shortAge(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const m = Math.floor(Math.max(0, now - at) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d`;
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

export function RelativeTime({
  iso,
  suffix,
}: {
  iso?: string;
  /** Adds " ago", for use in a sentence. */
  suffix?: boolean;
}): JSX.Element | null {
  const now = useMinute();
  if (!iso) return null;
  const age = shortAge(iso, now);
  if (!age) return null;
  return (
    <time dateTime={iso} title={new Date(iso).toLocaleString()}>
      {age === "now"
        ? suffix
          ? "just now"
          : "now"
        : suffix && /[mhd]$/.test(age)
          ? `${age} ago`
          : age}
    </time>
  );
}
