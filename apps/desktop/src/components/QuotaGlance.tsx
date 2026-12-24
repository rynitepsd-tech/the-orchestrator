/**
 * Subscription limits, always in view: one line per signed-in plan showing the
 * window closest to running out, the tightest first. The point of a bench of
 * models is spending plans you already pay for, so "how much is left" should
 * not need a click. Providers that report nothing are left out rather than
 * drawn as zero.
 */

import type { ProviderQuota } from "@orchestrator/protocol";
import type { JSX } from "react";
import { providerLabel, useStore } from "../store";
import { ProviderIcon } from "./ui/marks";

type Window = ProviderQuota["windows"][number];

function tightest(q: ProviderQuota): (Window & { fraction: number }) | undefined {
  let worst: (Window & { fraction: number }) | undefined;
  for (const w of q.windows) {
    // Refused until a given time, with no figure: as tight as it gets.
    if (w.limited) return { ...w, fraction: 1 };
    if (typeof w.fraction !== "number") continue;
    if (!worst || w.fraction > worst.fraction) worst = { ...w, fraction: w.fraction };
  }
  return worst;
}

function resetText(iso?: string): string {
  if (!iso) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const today = at.toDateString() === new Date().toDateString();
  return `, resets ${at.toLocaleString(undefined, today ? { hour: "numeric", minute: "2-digit" } : { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
}

export function QuotaGlance({ onOpen }: { onOpen: () => void }): JSX.Element | null {
  const quotas = useStore((s) => s.quotas);
  const rows = quotas
    .map((q) => ({ q, w: tightest(q) }))
    .filter((r): r is { q: ProviderQuota; w: Window & { fraction: number } } => Boolean(r.w))
    .sort((a, b) => b.w.fraction - a.w.fraction)
    .slice(0, 3);
  if (rows.length === 0) return null;
  return (
    <button type="button" className="quota-glance" onClick={onOpen} aria-label="Open usage">
      {rows.map(({ q, w }) => {
        const pct = Math.round(Math.min(1, w.fraction) * 100);
        return (
          <span
            key={`${q.provider}:${q.accountLabel ?? ""}`}
            className={`quota-line${pct >= 90 ? " critical" : pct >= 75 ? " high" : ""}`}
            title={[
              `${providerLabel(q.provider)}${q.accountLabel ? `, ${q.accountLabel}` : ""}`,
              ...q.windows
                .filter((x) => x.limited || typeof x.fraction === "number")
                .map((x) =>
                  x.limited
                    ? `Limit reached${resetText(x.resetsAt)}`
                    : `${x.label}: ${Math.round((x.fraction ?? 0) * 100)}% used${resetText(x.resetsAt)}`,
                ),
            ].join("\n")}
          >
            <ProviderIcon provider={q.provider} size={13} />
            <span className="quota-label truncate">{w.label}</span>
            <span className="quota-track">
              <span className="quota-fill" style={{ width: `${pct}%` }} />
            </span>
            <span className="quota-pct">{w.limited ? "Limit" : `${pct}%`}</span>
          </span>
        );
      })}
    </button>
  );
}
