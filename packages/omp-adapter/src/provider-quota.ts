/**
 * OMP's usage reports, reduced to what the app shows.
 *
 * Only what a provider itself reported. Providers without a usage endpoint come
 * back with `unavailableReason`, so the UI says so plainly instead of showing
 * 0%, and a refusal is shown as a refusal rather than as a full bar.
 */
import { RETRY_AFTER_WINDOW_ID } from "@oh-my-pi/pi-ai";
import type { ProviderQuota } from "@orchestrator/protocol";

type QuotaWindow = ProviderQuota["windows"][number];

export function quotasFromReports(raw: readonly unknown[], now = new Date()): ProviderQuota[] {
  return raw.map((report) => quotaFromReport(report as any, now));
}

function quotaFromReport(r: any, now: Date): ProviderQuota {
  const candidates: any[] = Array.isArray(r?.limits)
    ? r.limits
    : Array.isArray(r?.windows)
      ? r.windows
      : [];
  const windows = candidates.flatMap((w) => quotaWindow(w) ?? []);
  const fetchedMs = numOrUndef(r?.fetchedAt);
  // pi-ai's UsageReport has no `accountLabel`: identity lives in the
  // report metadata, or failing that on each limit's scope. Reading the
  // field that does not exist left every report of a multi-account
  // provider (Codex, precisely) labelled identically and keyed identically.
  const meta = (r?.metadata ?? {}) as Record<string, unknown>;
  const scopeAccount = candidates.find((w) => w?.scope?.accountId)?.scope?.accountId;
  const account = meta.email ?? meta.accountId ?? scopeAccount;
  return {
    provider: String(r?.provider ?? r?.name ?? "unknown"),
    accountLabel: account ? String(account) : undefined,
    windows,
    fetchedAt: (fetchedMs !== undefined ? new Date(fetchedMs) : now).toISOString(),
    unavailableReason: windows.length === 0 ? "Usage limit not reported by provider" : undefined,
  };
}

/** One limit, or undefined when it holds nothing the provider reported. */
function quotaWindow(w: any): QuotaWindow | undefined {
  // OMP's UsageLimit nests quantities under `amount` and the reset
  // timestamp under `window` (pi-ai usage.ts). Read those first; the
  // flat fallbacks keep older/foreign report shapes working.
  const amount = (w?.amount ?? {}) as Record<string, unknown>;
  const resetsMs = numOrUndef(w?.window?.resetsAt ?? w?.resetsAt);
  const resetsAt = resetsMs !== undefined ? new Date(resetsMs).toISOString() : undefined;
  const scope = (w?.scope ?? {}) as Record<string, unknown>;
  const label = String(w?.label ?? w?.window?.label ?? w?.name ?? "usage");
  // Codex reports spark/primary/secondary buckets that all carry the
  // same label; without upstream's id they collapse onto one row.
  const id = String(w?.id ?? (scope.tier ? `${label}:${String(scope.tier)}` : label));

  // For a provider without a usage endpoint OMP derives rows from refusals
  // (`blockUsageReports`, 19.4.2+): when a refused account may try again, and one
  // for each account that was not refused. It fills in a used fraction of 1 or
  // 0, which nobody measured. Only a refused account has a time to wait for.
  if (w?.window?.id === RETRY_AFTER_WINDOW_ID) {
    return resetsAt ? { id, label, limited: true, resetsAt } : undefined;
  }

  const used = numOrUndef(amount.used ?? w?.used ?? w?.utilization ?? w?.consumed);
  const limit = numOrUndef(amount.limit ?? w?.limit ?? w?.max ?? w?.total);

  // Fraction precedence mirrors pi-ai's resolveUsedFraction: explicit
  // fraction > used/limit > percent-unit used > inverted remaining.
  // A fraction above 1 is genuine overage: never rescale it.
  let fraction = numOrUndef(amount.usedFraction);
  if (fraction === undefined && used !== undefined && limit) fraction = used / limit;
  if (fraction === undefined && amount.unit === "percent" && used !== undefined) {
    fraction = used / 100;
  }
  if (fraction === undefined) {
    const remaining = numOrUndef(amount.remainingFraction);
    if (remaining !== undefined) fraction = Math.max(0, 1 - remaining);
  }
  if (fraction === undefined) {
    // Legacy flat shapes reported percent as 0..100.
    let legacy = numOrUndef(w?.fraction ?? w?.percent);
    if (legacy !== undefined && legacy > 1) legacy = legacy / 100;
    fraction = legacy;
  }
  return { id, label, fraction, used, limit, resetsAt };
}

function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
