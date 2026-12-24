/**
 * Usage: how much of each plan is left, then what the tokens went on.
 *
 * Plan limits lead because they are what stops work. The toolbar scopes
 * everything below it: totals, the trend, the split by role and one breakdown
 * table. All numbers come from the normalized usage subsystem: nothing is
 * re-derived in React, and absent cost is "not priced", never $0. Cache savings
 * are the one estimate on the page and are labelled as such (token counts times
 * catalogue rates).
 *
 * Colour is by role only, as everywhere in the app: blue for the primary agent,
 * teal for advisors, grey for subagents.
 */

import type { ModelInfo, TokenCounts, UsageRecord } from "@orchestrator/protocol";
import type { JSX, KeyboardEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { engine, errorMessage } from "../engine-client";
import { modelLabel } from "../lib/models";
import { projectDisplayName } from "../lib/prefs";
import { fmtCost, fmtCount, fmtTokens, providerLabel, useStore } from "../store";
import { QuotaSection } from "./Inspector";
import { CloseIcon, ErrorIcon, FolderIcon, PlugIcon, RefreshIcon, UsersIcon } from "./icons";
import { OrbitMark, ProjectTile, ProviderIcon } from "./ui/marks";
import { Select } from "./ui/Select";

type Range = "today" | "7d" | "30d" | "all";
type Role = UsageRecord["actorType"];
type Metric = "cost" | "tokens";
type Tab = "model" | "provider" | "project" | "session" | "day";
/** What failed decides what "Try again" does, and whether the figures still hold. */
interface Failure {
  from: "query" | "rescan";
  detail: string;
}

const RANGES: Array<[Range, string]> = [
  ["today", "Today"],
  ["7d", "7 days"],
  ["30d", "30 days"],
  ["all", "All"],
];
/** Stacking order too: the primary agent sits on the baseline. */
const ROLES: Array<{ id: Role; label: string }> = [
  { id: "primary", label: "Primary" },
  { id: "advisor", label: "Advisors" },
  { id: "subagent", label: "Subagents" },
];
const TABS: Array<[Tab, string]> = [
  ["model", "Model"],
  ["provider", "Provider"],
  ["project", "Project"],
  ["session", "Session"],
  ["day", "Day"],
];
/** Sessions and projects run to thousands; the rest are short by nature. */
const ROW_LIMIT = 20;

const UNPRICED_HINT =
  "OMP's catalogue lists no API price for some of these models (subscription-only), so their turns carry no cost";

function sinceFor(range: Range): string | undefined {
  const now = new Date();
  switch (range) {
    case "today": {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      return d.toISOString();
    }
    case "7d":
      return new Date(now.getTime() - 7 * 86_400_000).toISOString();
    case "30d":
      return new Date(now.getTime() - 30 * 86_400_000).toISOString();
    case "all":
      return undefined;
  }
}

function fmtDay(iso: string, weekday?: boolean): string {
  const d = new Date(`${iso}T12:00:00`);
  return d.toLocaleDateString(undefined, {
    weekday: weekday ? "short" : undefined,
    month: "short",
    day: "numeric",
    year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}

/**
 * LOCAL calendar day of a timestamp. Day buckets used to slice the UTC ISO
 * string, so west of UTC every evening's work filed under tomorrow while the
 * range filter used local midnight.
 */
function localDay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

const fmtShare = (share: number): string => `${(share * 100).toFixed(1)}%`;
const plural = (n: number, noun: string): string => `${fmtCount(n)} ${noun}${n === 1 ? "" : "s"}`;

export function UsageCenter(): JSX.Element {
  const prefs = useStore((s) => s.prefs);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const globalUsage = useStore((s) => s.globalUsage);
  const setGlobalUsage = useStore((s) => s.setGlobalUsage);
  const models = useStore((s) => s.models);
  const [range, setRange] = useState<Range>(prefs.usageRange);
  // True from the start: the first query leaves with the first render, and
  // "No usage" must not flash up before it answers.
  const [loading, setLoading] = useState(true);
  const [reindexing, setReindexing] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  // Held here, not in their sections, so an empty period in between keeps them.
  const [metric, setMetric] = useState<Metric>("cost");
  const [tab, setTab] = useState<Tab>("model");
  // Engine-side filters (implemented there all along; never sent before).
  const [actorFilter, setActorFilter] = useState<"" | Role>("");
  const [providerFilter, setProviderFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const filtered = Boolean(actorFilter || providerFilter || projectFilter);
  const projects = useStore((s) => s.projects);
  /**
   * Providers the index actually holds, captured from the UNFILTERED query. A
   * filtered one can only add to them: it says nothing about what it left out.
   *
   * The menu used to list the model catalogue's provider ids, which are not
   * the ids records carry: a ChatGPT subscription indexes every response under
   * `openai-codex` while the catalogue also advertises a plain `openai`, so
   * picking the option that read "OpenAI" filtered every row away and the tab
   * reported no usage at all.
   */
  const [seenProviders, setSeenProviders] = useState<string[]>([]);

  /** Newest query wins: a slow "All" must not land on top of a later "Today". */
  const query = useRef(0);
  const refresh = async (r: Range) => {
    const id = ++query.current;
    setLoading(true);
    try {
      setError(null);
      const res = await engine.request("usage.query", {
        since: sinceFor(r),
        actorType: actorFilter || undefined,
        provider: providerFilter || undefined,
        projectPath: projectFilter || undefined,
      });
      if (id !== query.current) return;
      setGlobalUsage({ records: res.records, breakdown: res.breakdown, fetchedAt: Date.now() });
      const found = res.records.map((r) => r.provider);
      setSeenProviders((seen) =>
        [...new Set(filtered ? [...seen, ...found] : found)].sort((a, b) => a.localeCompare(b)),
      );
    } catch (e) {
      if (id === query.current) setError({ from: "query", detail: errorMessage(e) });
    } finally {
      if (id === query.current) setLoading(false);
    }
  };
  // A rescan can take minutes; when it ends, the filters may have moved on.
  const reload = useRef(() => refresh(range));
  reload.current = () => refresh(range);

  useEffect(() => {
    void refresh(range);
  }, [range, actorFilter, providerFilter, projectFilter]);

  const setRangeAndSave = (r: Range) => {
    setRange(r);
    updatePrefs({ usageRange: r });
  };

  const reindex = async () => {
    setReindexing(true);
    setError((e) => (e?.from === "rescan" ? null : e));
    try {
      await engine.request("usage.reindex", {}, 300_000);
      await reload.current();
    } catch (e) {
      setError({ from: "rescan", detail: errorMessage(e) });
    } finally {
      setReindexing(false);
    }
  };

  const records = globalUsage?.records ?? [];
  const agg = useMemo(() => aggregate(records, models), [records, models]);
  // The last figures that loaded stay up after a failure, but they answer an
  // earlier question than the one the toolbar now shows.
  const outdated = error?.from === "query" && records.length > 0;

  const controls = useRef<HTMLDivElement>(null);
  const clearFilters = () => {
    setActorFilter("");
    setProviderFilter("");
    setProjectFilter("");
    // The button that was pressed is about to go.
    controls.current?.querySelector<HTMLElement>(".usage-filter")?.focus();
  };

  return (
    <div className="usage-page">
      <div className="usage-inner">
        <div className="usage-limits">
          <QuotaSection />
        </div>

        {/* Stays in view: every figure below answers to it, errors included. */}
        <div className="usage-controls" ref={controls}>
          <div className="usage-toolbar">
            <Segmented label="Period" options={RANGES} value={range} onChange={setRangeAndSave} />
            <Select<"" | Role>
              variant="ghost"
              className={`usage-filter${actorFilter ? " on" : ""}`}
              label="Role"
              title="Filter by role"
              value={actorFilter}
              onChange={setActorFilter}
              options={[
                { value: "", label: "All roles", icon: <UsersIcon size={14} /> },
                ...ROLES.map((r) => ({
                  value: r.id,
                  label: r.label,
                  icon: <RoleSwatch role={r.id} />,
                })),
              ]}
            />
            <Select
              variant="ghost"
              className={`usage-filter provider${providerFilter ? " on" : ""}`}
              label="Provider"
              title={
                providerFilter ? `Provider: ${providerLabel(providerFilter)}` : "Filter by provider"
              }
              value={providerFilter}
              onChange={setProviderFilter}
              options={[
                { value: "", label: "All providers", icon: <PlugIcon size={14} /> },
                ...seenProviders.map((p) => ({
                  value: p,
                  label: providerLabel(p),
                  icon: <ProviderIcon provider={p} />,
                })),
              ]}
            />
            {projects.length > 0 && (
              <Select
                variant="ghost"
                className={`usage-filter project${projectFilter ? " on" : ""}`}
                label="Project"
                title={
                  projectFilter
                    ? `Project: ${projectFilter}`
                    : "Filter by project. Lists the projects open in the app."
                }
                value={projectFilter}
                onChange={setProjectFilter}
                options={[
                  { value: "", label: "All projects", icon: <FolderIcon size={14} /> },
                  ...projects.map((p) => {
                    const name = projectDisplayName(p.path, prefs.projectAliases);
                    return {
                      value: p.path,
                      label: name,
                      icon: <ProjectTile path={p.path} name={name} />,
                    };
                  }),
                ]}
              />
            )}
            {filtered && (
              <button
                type="button"
                className="icon-btn small"
                onClick={clearFilters}
                title="Clear filters"
              >
                <CloseIcon size={14} />
              </button>
            )}
            <span className="spacer" />
            <button
              type="button"
              className="btn btn-ghost small usage-rescan"
              disabled={reindexing}
              onClick={() => void reindex()}
              aria-label={reindexing ? "Rescanning sessions" : "Rescan sessions"}
              title="Read every saved OMP session file again and rebuild these totals"
            >
              {reindexing ? <OrbitMark size={14} spinning /> : <RefreshIcon size={14} />}
              <span className="usage-rescan-label">{reindexing ? "Rescanning…" : "Rescan"}</span>
            </button>
          </div>

          {error && (
            <div className="banner" role="alert">
              <ErrorIcon size={16} />
              <div className="banner-body">
                <div className="usage-error-title">
                  {error.from === "query"
                    ? "Usage could not be loaded"
                    : "The rescan did not finish"}
                </div>
                <p className="selectable">{error.detail}</p>
                {outdated && (
                  <p>
                    The figures below are the last ones that loaded. They may not match the period
                    and filters above.
                  </p>
                )}
              </div>
              <div className="banner-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={loading || reindexing}
                  onClick={() => void (error.from === "query" ? refresh(range) : reindex())}
                >
                  Try again
                </button>
              </div>
            </div>
          )}
        </div>

        {records.length > 0 ? (
          <div
            className={`usage-report${loading || outdated ? " outdated" : ""}`}
            aria-busy={loading}
          >
            <Totals agg={agg} />
            <Trend records={records} agg={agg} chosen={metric} onChoose={setMetric} />
            <Breakdown
              agg={agg}
              models={models}
              aliases={prefs.projectAliases}
              tab={tab}
              onTab={setTab}
            />
          </div>
        ) : loading ? (
          <div className="usage-loading" role="status">
            <OrbitMark size={15} spinning /> Loading usage…
          </div>
        ) : (
          error?.from !== "query" && (
            <div className="usage-empty">
              <h3>{filtered ? "Nothing matches these filters" : "No usage in this period"}</h3>
              <p>
                {filtered
                  ? "Try a longer period, or clear the filters."
                  : "Run a session, or rescan to pull in history from your saved OMP sessions."}
              </p>
              {filtered && (
                <button type="button" className="btn small" onClick={clearFilters}>
                  Clear filters
                </button>
              )}
            </div>
          )
        )}
      </div>
    </div>
  );
}

function Segmented<V extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  /** Value, label, and why it cannot be chosen, if it cannot. */
  options: Array<[V, string, (string | false)?]>;
  value: V;
  onChange: (value: V) => void;
}): JSX.Element {
  return (
    <fieldset className="segmented" aria-label={label}>
      {options.map(([id, text, blocked]) => (
        <button
          key={id}
          type="button"
          className={`seg${value === id ? " on" : ""}`}
          aria-pressed={value === id}
          disabled={Boolean(blocked)}
          title={blocked || undefined}
          onClick={() => onChange(id)}
        >
          {text}
        </button>
      ))}
    </fieldset>
  );
}

function RoleSwatch({ role }: { role: Role }): JSX.Element {
  return <span className={`usage-swatch ${role}`} aria-hidden="true" />;
}

// ---------------------------------------------------------------------------
// Totals
// ---------------------------------------------------------------------------

type Aggregate = ReturnType<typeof aggregate>;

function Stat({
  label,
  value,
  hint,
  className,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  className?: string;
}): JSX.Element {
  return (
    <div className={`usage-stat${className ? ` ${className}` : ""}`}>
      <dt>{label}</dt>
      <dd className="usage-stat-value">{value}</dd>
      <dd className="usage-stat-hint">{hint}</dd>
    </div>
  );
}

function Totals({ agg }: { agg: Aggregate }): JSX.Element {
  const saved = agg.cacheSavings !== undefined && agg.cost !== undefined && agg.cost > 0;
  return (
    <dl className={`usage-totals${saved ? "" : " no-saving"}`}>
      <Stat
        className={`usage-stat-cost${agg.cost === undefined ? " none" : ""}`}
        label="Cost at API rates"
        value={fmtCost(agg.cost) ?? "Not priced"}
        hint={
          agg.cost === undefined ? (
            <span title={UNPRICED_HINT}>None of these models has an API price</span>
          ) : agg.costPartial ? (
            <span className="usage-partial" title={UNPRICED_HINT}>
              Partial: some models are not priced
            </span>
          ) : (
            "If billed at the full API rate"
          )
        }
      />
      {saved && (
        <Stat
          className="usage-stat-saved"
          label="Saved by caching"
          value={fmtCost(agg.cacheSavings)}
          hint={`Estimate, ${((agg.cacheSavings ?? 0) / (agg.cost ?? 1)).toFixed(1)}x the cost`}
        />
      )}
      <Stat
        label="Tokens"
        value={fmtTokens(agg.total)}
        hint={
          agg.activeDays > 1
            ? `${fmtTokens(Math.round(agg.total / agg.activeDays))} per active day`
            : agg.activeDays === 1 && "on 1 active day"
        }
      />
      <Stat
        label="Cached input"
        value={fmtTokens(agg.tokens.cacheReadTokens)}
        hint={
          agg.observedInput > 0 &&
          `${fmtShare(agg.tokens.cacheReadTokens / agg.observedInput)} of input`
        }
      />
      <Stat
        label="Uncached input"
        value={fmtTokens(agg.tokens.inputTokens)}
        hint={`${fmtTokens(agg.tokens.cacheWriteTokens)} cache writes`}
      />
      <Stat
        label="Output"
        value={fmtTokens(agg.tokens.outputTokens)}
        hint={`across ${plural(agg.sessionCount, "session")}`}
      />
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Trend: stacked columns by role, with the split by role as its legend
// ---------------------------------------------------------------------------

interface Amount {
  cost: number;
  tokens: number;
  /** Something in here had a price; without one, a cost of 0 is not $0. */
  priced: boolean;
}
interface Bucket {
  key: string;
  /** Full name, for the tooltip. */
  label: string;
  /** Short name, for the axis. */
  tick: string;
  total: Amount;
  roles: Map<Role, Amount>;
  providers: Map<string, Amount>;
}
type Unit = "Hourly" | "Daily" | "Weekly" | "Monthly";

const nothing = (): Amount => ({ cost: 0, tokens: 0, priced: false });

function add(to: Amount, r: UsageRecord): Amount {
  to.tokens += r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
  if (typeof r.cost === "number") {
    to.cost += r.cost;
    to.priced = true;
  }
  return to;
}

/**
 * Columns stay wide enough to read and to point at: one day is drawn by hour,
 * and long ranges by calendar week or month.
 */
function unitFor(days: number): Unit {
  if (days <= 1) return "Hourly";
  if (days <= 62) return "Daily";
  return days <= 62 * 7 ? "Weekly" : "Monthly";
}

function bucketKey(at: Date, unit: Unit): string {
  const day = localDay(at.toISOString());
  if (unit === "Hourly") return `${day}T${String(at.getHours()).padStart(2, "0")}`;
  if (unit === "Monthly") return day.slice(0, 7);
  if (unit === "Daily") return day;
  const monday = new Date(at);
  monday.setDate(at.getDate() - ((at.getDay() + 6) % 7));
  return localDay(monday.toISOString());
}

function bucketNames(key: string, unit: Unit): Pick<Bucket, "label" | "tick"> {
  if (unit === "Hourly") {
    const at = new Date(`${key}:00:00`);
    const tick = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return { tick, label: `${fmtDay(key.slice(0, 10))}, ${tick}` };
  }
  if (unit === "Monthly") {
    const at = new Date(`${key}-15T12:00:00`);
    return {
      // In full: "Nov 24" would read as a day.
      tick: at.toLocaleDateString(undefined, { month: "short", year: "numeric" }),
      label: at.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
    };
  }
  if (unit === "Weekly") return { tick: fmtDay(key), label: `Week of ${fmtDay(key)}` };
  return { tick: fmtDay(key), label: fmtDay(key, true) };
}

function bucketize(records: UsageRecord[], days: string[]): { unit: Unit; buckets: Bucket[] } {
  const unit = unitFor(days.length);
  const keys =
    unit === "Hourly" && days.length === 1
      ? Array.from({ length: 24 }, (_, h) => `${days[0]}T${String(h).padStart(2, "0")}`)
      : [...new Set(days.map((d) => bucketKey(new Date(`${d}T12:00:00`), unit)))];
  const buckets = new Map<string, Bucket>(
    keys.map((key) => [
      key,
      {
        key,
        ...bucketNames(key, unit),
        total: nothing(),
        roles: new Map(),
        providers: new Map(),
      },
    ]),
  );
  for (const r of records) {
    const at = new Date(r.completedAt ?? "");
    if (Number.isNaN(at.getTime())) continue;
    const bucket = buckets.get(bucketKey(at, unit));
    if (!bucket) continue;
    add(bucket.total, r);
    bucket.roles.set(r.actorType, add(bucket.roles.get(r.actorType) ?? nothing(), r));
    bucket.providers.set(r.provider, add(bucket.providers.get(r.provider) ?? nothing(), r));
  }
  return { unit, buckets: [...buckets.values()] };
}

/** Round gridline values: at most five above the baseline, closest to the tallest column. */
function niceTicks(max: number): number[] {
  if (!(max > 0)) return [0];
  const pow = 10 ** Math.floor(Math.log10(max / 5));
  const lines = (step: number) => Math.ceil(max / step - 1e-9);
  const step = [1, 2, 2.5, 5, 10]
    // Quarters need decimals below ten, where the other steps do not.
    .filter((m) => m !== 2.5 || pow >= 10)
    .map((m) => m * pow)
    .filter((v) => lines(v) <= 5)
    .reduce((best, v) => (lines(v) * v < lines(best) * best * (1 - 1e-9) ? v : best));
  return Array.from({ length: lines(step) + 1 }, (_, i) => i * step);
}

function fmtTick(v: number, step: number, top: number, metric: Metric): string {
  if (metric === "tokens") return fmtTokens(Math.round(v)).replace(/\.?0+(?=[kMB])/, "");
  if (v === 0) return "$0";
  if (top >= 10_000) return `$${Number((v / 1_000).toFixed(1))}k`;
  const digits = Number.isInteger(step) ? 0 : Math.max(2, Math.ceil(-Math.log10(step)));
  return `$${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

const fmtAmount = (a: Amount, metric: Metric): string =>
  metric === "tokens" ? fmtTokens(a.tokens) : (a.priced && fmtCost(a.cost)) || "Not priced";

function Trend({
  records,
  agg,
  chosen,
  onChoose,
}: {
  records: UsageRecord[];
  agg: Aggregate;
  chosen: Metric;
  onChoose: (metric: Metric) => void;
}): JSX.Element {
  // With no prices at all, a cost chart would be an empty one.
  const metric = agg.cost === undefined ? "tokens" : chosen;
  const { unit, buckets } = useMemo(() => bucketize(records, agg.days), [records, agg.days]);
  const period =
    agg.firstDay && agg.lastDay
      ? agg.firstDay === agg.lastDay
        ? fmtDay(agg.firstDay)
        : `${fmtDay(agg.firstDay)} to ${fmtDay(agg.lastDay)}`
      : "";

  return (
    <div className="usage-trend">
      <section className="usage-trend-chart">
        <div className="usage-head">
          <h2>
            {unit} {metric}
          </h2>
          <span className="usage-period">{period}</span>
          <span className="spacer" />
          <Segmented
            label="Measure"
            options={[
              ["cost", "Cost", agg.cost === undefined && "None of these models has an API price"],
              ["tokens", "Tokens"],
            ]}
            value={metric}
            onChange={onChoose}
          />
        </div>
        <TrendChart unit={unit} buckets={buckets} metric={metric} />
      </section>
      <RoleSplit agg={agg} metric={metric} />
    </div>
  );
}

function TrendChart({
  unit,
  buckets,
  metric,
}: {
  unit: Unit;
  buckets: Bucket[];
  metric: Metric;
}): JSX.Element {
  const [active, setActive] = useState<number>();
  const n = buckets.length;
  const ticks = niceTicks(Math.max(0, ...buckets.map((b) => b.total[metric])));
  const top = ticks[ticks.length - 1] || 1;
  // A week is labelled in full, anything longer about six times. Hours count
  // from midnight; dates count back from today.
  const every = n <= 8 ? 1 : Math.ceil(n / 6);
  const labelled = (i: number) => (unit === "Hourly" ? i : n - 1 - i) % every === 0;

  if (n === 0) return <div className="usage-plot-none">These records carry no dates.</div>;

  // The range can shrink under a pointer that has not moved.
  const at = active === undefined ? undefined : Math.min(active, n - 1);
  const current = at === undefined ? undefined : buckets[at];
  const onKeyDown = (e: KeyboardEvent) => {
    // The reading is on top of the page, so Escape puts that away first.
    if (e.key === "Escape" && at !== undefined) {
      e.preventDefault();
      e.stopPropagation();
      setActive(undefined);
      return;
    }
    const from = at ?? n - 1;
    const to = {
      ArrowLeft: from - 1,
      ArrowRight: from + 1,
      Home: 0,
      End: n - 1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setActive(Math.max(0, Math.min(n - 1, to)));
  };

  return (
    <div className="usage-chart">
      {/* A slider over time: arrow keys read each column out, as pointing does. */}
      <div
        className="usage-plot"
        role="slider"
        tabIndex={0}
        aria-label={`${unit} ${metric} by role`}
        aria-valuemin={0}
        aria-valuemax={n - 1}
        aria-valuenow={at ?? n - 1}
        aria-valuetext={describe(buckets[at ?? n - 1], metric)}
        onKeyDown={onKeyDown}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && setActive(at ?? n - 1)}
        onBlur={() => setActive(undefined)}
        onPointerLeave={(e) =>
          setActive(e.currentTarget.matches(":focus-visible") ? at : undefined)
        }
      >
        {ticks.map((t) => (
          <div key={t} className="usage-gridline" style={{ bottom: `${(t / top) * 100}%` }}>
            <span>{fmtTick(t, ticks[1] ?? 0, top, metric)}</span>
          </div>
        ))}
        <div className="usage-columns">
          {buckets.map((b, i) => (
            <div
              key={b.key}
              className={`usage-slot${i === at ? " on" : ""}`}
              onPointerEnter={() => setActive(i)}
              onPointerMove={() => i !== at && setActive(i)}
            >
              <div className="usage-column" style={{ height: `${(b.total[metric] / top) * 100}%` }}>
                {ROLES.map((r) => {
                  const v = b.roles.get(r.id)?.[metric] ?? 0;
                  return v > 0 ? (
                    <span key={r.id} className={`usage-fill ${r.id}`} style={{ flexGrow: v }} />
                  ) : null;
                })}
              </div>
            </div>
          ))}
          {current && at !== undefined && (
            <div
              className="usage-tip"
              style={
                at < n / 2
                  ? { left: `calc(${((at + 1) / n) * 100}% + 8px)` }
                  : { right: `calc(${((n - at) / n) * 100}% + 8px)` }
              }
            >
              <TipBody bucket={current} metric={metric} />
            </div>
          )}
        </div>
      </div>
      <div className={`usage-axis${n > 12 ? " tight" : ""}`} aria-hidden="true">
        {buckets.map((b, i) => (
          <span key={b.key}>{labelled(i) && <span>{b.tick}</span>}</span>
        ))}
      </div>
    </div>
  );
}

function describe(b: Bucket, metric: Metric): string {
  if (b.roles.size === 0) return `${b.label}: no usage`;
  return [
    `${b.label}: ${fmtAmount(b.total, metric)}`,
    ...ROLES.filter((r) => b.roles.has(r.id)).map(
      (r) => `${r.label} ${fmtAmount(b.roles.get(r.id)!, metric)}`,
    ),
  ].join(", ");
}

function TipBody({ bucket, metric }: { bucket: Bucket; metric: Metric }): JSX.Element {
  const roles = ROLES.filter((r) => bucket.roles.has(r.id));
  const providers = [...bucket.providers].sort((a, b) => b[1][metric] - a[1][metric]);
  return (
    <>
      <div className="usage-tip-title">{bucket.label}</div>
      {roles.length === 0 && <div className="usage-tip-none">No usage</div>}
      {roles.map((r) => (
        <div key={r.id} className="usage-tip-row">
          <RoleSwatch role={r.id} />
          <span>{r.label}</span>
          <strong>{fmtAmount(bucket.roles.get(r.id)!, metric)}</strong>
        </div>
      ))}
      {roles.length > 1 && (
        <div className="usage-tip-row total">
          <span>Total</span>
          <strong>{fmtAmount(bucket.total, metric)}</strong>
        </div>
      )}
      {providers.length > 1 && (
        <div className="usage-tip-providers">
          {providers.map(([id, amount]) => (
            <div key={id} className="usage-tip-row">
              <ProviderIcon provider={id} size={12} />
              <span>{providerLabel(id)}</span>
              <strong>{fmtAmount(amount, metric)}</strong>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** Who spent it. Doubles as the chart's legend, so it follows its measure. */
function RoleSplit({ agg, metric }: { agg: Aggregate; metric: Metric }): JSX.Element {
  const roles = ROLES.flatMap((r) => {
    const v = agg.byRole.get(r.id);
    return v ? [{ ...r, ...v }] : [];
  });
  const whole = (metric === "cost" ? agg.cost : agg.total) || 1;
  const lines = (tokens: number, cost: number | undefined) => {
    const share =
      metric === "tokens" ? tokens / whole : cost === undefined ? undefined : cost / whole;
    return {
      share,
      main: metric === "cost" ? (fmtCost(cost) ?? "Not priced") : fmtTokens(tokens),
      other: metric === "cost" ? fmtTokens(tokens) : (fmtCost(cost) ?? "Not priced"),
      sub: [
        share !== undefined && fmtShare(share),
        metric === "cost" ? `${fmtTokens(tokens)} tokens` : (fmtCost(cost) ?? "not priced"),
      ]
        .filter(Boolean)
        .join(" · "),
    };
  };
  return (
    <section className="usage-roles">
      <div className="usage-head">
        <h2>By role</h2>
      </div>
      {roles.length > 1 && (
        <div className="usage-split" aria-hidden="true">
          {roles.map((r) => {
            const share = lines(r.tokens, r.cost).share ?? 0;
            return share > 0 ? (
              <span
                key={r.id}
                className={`usage-fill ${r.id}`}
                style={{ flexGrow: share }}
                title={`${r.label}: ${fmtShare(share)} of ${metric}`}
              />
            ) : null;
          })}
        </div>
      )}
      <ul>
        {roles.map((r) => {
          const l = lines(r.tokens, r.cost);
          return (
            <li key={r.id} className={r.id}>
              <div className="usage-role">
                <RoleSwatch role={r.id} />
                <span className="usage-role-name">{r.label}</span>
                <span className="usage-role-value">{l.main}</span>
              </div>
              <div className="usage-role-sub">{l.sub}</div>
              {r.id === "advisor" && (
                <ul className="usage-advisors">
                  {agg.advisors.map((a) => {
                    const al = lines(a.total, a.cost);
                    return (
                      <li key={a.name} title={`${a.name}\n${al.sub}`}>
                        <span className="truncate">{a.name}</span>
                        <span className="usage-advisor-other">{al.other}</span>
                        <span>{al.main}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Breakdown table
// ---------------------------------------------------------------------------

interface Row {
  key: string;
  icon?: ReactNode;
  name: string;
  detail?: string;
  title?: string;
  tokens: number;
  cost?: number;
  /** Some of this row's turns carry no price. */
  partial?: boolean;
  share: number;
}

function rowsFor(
  tab: Tab,
  agg: Aggregate,
  models: ModelInfo[],
  aliases: Record<string, string>,
): Row[] {
  const projectName = (path: string) => projectDisplayName(path, aliases) || "Unknown project";
  switch (tab) {
    case "model":
      return agg.byModel.map((m) => ({
        ...m,
        icon: <ProviderIcon model={m.key} provider={m.provider} />,
        name: modelLabel(models, m.key),
        detail: providerLabel(m.provider),
        title: m.key,
      }));
    case "provider":
      return agg.byProvider.map((p) => ({
        key: p.provider,
        icon: <ProviderIcon provider={p.provider} />,
        name: providerLabel(p.provider),
        title: p.provider,
        tokens: p.tokens,
        cost: p.cost,
        partial: p.unpriced,
        share: p.share,
      }));
    case "project":
      return agg.byProject.map((p) => ({
        key: p.key,
        icon: <ProjectTile path={p.key} name={projectName(p.key)} />,
        name: projectName(p.key),
        title: p.key,
        tokens: p.total,
        cost: p.cost,
        share: agg.shareOf(p.cost, p.total),
      }));
    case "session":
      return agg.bySession.map((s) => ({
        key: s.key,
        icon: <ProjectTile path={s.project} name={projectName(s.project)} />,
        name: s.title ?? `Session ${s.key.slice(0, 8)}`,
        detail: projectName(s.project),
        title: [s.title, s.project, s.key].filter(Boolean).join("\n"),
        tokens: s.total,
        cost: s.cost,
        share: agg.shareOf(s.cost, s.total),
      }));
    case "day":
      return agg.byDay.map((d) => ({ ...d, name: fmtDay(d.key, true) }));
  }
}

function Breakdown({
  agg,
  models,
  aliases,
  tab,
  onTab,
}: {
  agg: Aggregate;
  models: ModelInfo[];
  aliases: Record<string, string>;
  tab: Tab;
  onTab: (tab: Tab) => void;
}): JSX.Element {
  const all = useMemo(() => {
    const rows = rowsFor(tab, agg, models, aliases);
    // Largest share first, except days, which read as a calendar.
    return tab === "day" ? rows : rows.sort((a, b) => b.share - a.share);
  }, [tab, agg, models, aliases]);
  const capped = tab === "session" || tab === "project";
  const rows = capped ? all.slice(0, ROW_LIMIT) : all;
  const basis = agg.cost !== undefined ? "cost" : "tokens";
  // A row with no price has no share of the cost, only one of the tokens.
  const comparable = (r: Row) => basis === "tokens" || r.cost !== undefined;
  const widest = Math.max(1e-9, ...all.filter(comparable).map((r) => r.share));

  return (
    <section className="usage-breakdown">
      <div className="usage-head">
        <h2>Breakdown</h2>
        <span className="spacer" />
        <Segmented label="Break down by" options={TABS} value={tab} onChange={onTab} />
      </div>
      <table className={`usage-table by-${tab}`}>
        <colgroup>
          <col />
          <col className="usage-col-share" />
          <col className="usage-col-tokens" />
          <col className="usage-col-cost" />
        </colgroup>
        <thead>
          <tr>
            <th scope="col">{TABS.find(([id]) => id === tab)?.[1]}</th>
            <th scope="col">Share of {basis}</th>
            <th scope="col">Tokens</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td title={r.title}>
                <div className="usage-name">
                  {r.icon}
                  <div className="usage-name-text">
                    <span>{r.name}</span>
                    {r.detail && <span className="usage-name-detail">{r.detail}</span>}
                  </div>
                </div>
              </td>
              <td>
                {comparable(r) ? (
                  <div className="usage-share">
                    <span className="usage-share-bar" aria-hidden="true">
                      <span style={{ width: `${(r.share / widest) * 100}%` }} />
                    </span>
                    <span className="usage-share-value">{fmtShare(r.share)}</span>
                  </div>
                ) : (
                  <span className="usage-unpriced">{fmtShare(r.share)} of tokens</span>
                )}
              </td>
              <td>{fmtTokens(r.tokens)}</td>
              <td title={r.cost === undefined || r.partial ? UNPRICED_HINT : undefined}>
                {r.partial && r.cost !== undefined && (
                  <span className="usage-unpriced">partial </span>
                )}
                {fmtCost(r.cost) ?? <span className="usage-unpriced">Not priced</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length < all.length && (
        <p className="usage-note">
          The largest {ROW_LIMIT} of {fmtCount(all.length)} {tab}s.
        </p>
      )}
      {agg.costPartial && (
        <p className="usage-note">
          Costs are partial: turns on models with no API price count as tokens only.
        </p>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function aggregate(records: UsageRecord[], models: ModelInfo[]) {
  const tokens: TokenCounts = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  const providers = new Map<
    string,
    { tokens: number; cost: number; hasCost: boolean; unpriced: boolean }
  >();
  const modelAgg = new Map<string, { tokens: number; cost: number; hasCost: boolean }>();
  const dayAgg = new Map<string, { tokens: number; cost: number; hasCost: boolean }>();
  const roles = new Map<Role, { tokens: number; cost: number; hasCost: boolean }>();
  const sessionsAgg = new Map<
    string,
    { total: number; cost: number; hasCost: boolean; project: string; title?: string }
  >();
  const projects = new Map<string, { total: number; cost: number; hasCost: boolean }>();
  const advisorsAgg = new Map<string, { total: number; cost: number; hasCost: boolean }>();

  // Catalogue rates for the savings estimate (rates are $/M tokens).
  const rates = new Map<string, { input: number; cacheRead: number }>();
  for (const m of models) {
    if (m.cost) rates.set(m.key, { input: m.cost.input, cacheRead: m.cost.cacheRead });
  }

  let total = 0;
  let cost = 0;
  let hasCost = false;
  let cacheSavings = 0;
  let hasSavings = false;

  for (const r of records) {
    const t = r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    total += t;
    tokens.inputTokens += r.inputTokens;
    tokens.outputTokens += r.outputTokens;
    tokens.cacheReadTokens += r.cacheReadTokens;
    tokens.cacheWriteTokens += r.cacheWriteTokens;
    if (typeof r.cost === "number") {
      cost += r.cost;
      hasCost = true;
    }

    const rate = rates.get(`${r.provider}/${r.model}`);
    if (rate && rate.input > rate.cacheRead && r.cacheReadTokens > 0) {
      cacheSavings += (r.cacheReadTokens * (rate.input - rate.cacheRead)) / 1_000_000;
      hasSavings = true;
    }

    const pv = providers.get(r.provider) ?? {
      tokens: 0,
      cost: 0,
      hasCost: false,
      unpriced: false,
    };
    pv.tokens += t;
    if (typeof r.cost === "number") {
      pv.cost += r.cost;
      pv.hasCost = true;
    } else if (t > 0) {
      pv.unpriced = true;
    }
    providers.set(r.provider, pv);

    const mk = `${r.provider}/${r.model}`;
    const mv = modelAgg.get(mk) ?? { tokens: 0, cost: 0, hasCost: false };
    mv.tokens += t;
    if (typeof r.cost === "number") {
      mv.cost += r.cost;
      mv.hasCost = true;
    }
    modelAgg.set(mk, mv);

    const day = localDay(r.completedAt ?? "");
    if (day) {
      const dv = dayAgg.get(day) ?? { tokens: 0, cost: 0, hasCost: false };
      dv.tokens += t;
      if (typeof r.cost === "number") {
        dv.cost += r.cost;
        dv.hasCost = true;
      }
      dayAgg.set(day, dv);
    }

    const role = roles.get(r.actorType) ?? { tokens: 0, cost: 0, hasCost: false };
    role.tokens += t;
    if (typeof r.cost === "number") {
      role.cost += r.cost;
      role.hasCost = true;
    }
    roles.set(r.actorType, role);

    const sk = r.ompSessionId || r.sessionId;
    const s = sessionsAgg.get(sk) ?? {
      total: 0,
      cost: 0,
      hasCost: false,
      project: r.projectId,
      title: undefined as string | undefined,
    };
    s.total += t;
    if (typeof r.cost === "number") {
      s.cost += r.cost;
      s.hasCost = true;
    }
    if (r.sessionTitle) s.title = r.sessionTitle;
    sessionsAgg.set(sk, s);

    const p = projects.get(r.projectId) ?? { total: 0, cost: 0, hasCost: false };
    p.total += t;
    if (typeof r.cost === "number") {
      p.cost += r.cost;
      p.hasCost = true;
    }
    projects.set(r.projectId, p);

    if (r.actorType === "advisor") {
      const name = r.actorName ?? r.actorId.replace(/^advisor:/, "");
      const a = advisorsAgg.get(name) ?? { total: 0, cost: 0, hasCost: false };
      a.total += t;
      if (typeof r.cost === "number") {
        a.cost += r.cost;
        a.hasCost = true;
      }
      advisorsAgg.set(name, a);
    }
  }

  // Share denominators: cost when we have it, tokens otherwise.
  const shareOf = (c: number, tk: number, has: boolean) =>
    hasCost && cost > 0 && has ? c / cost : total > 0 ? tk / total : 0;

  const byProvider = [...providers.entries()]
    .map(([provider, v]) => ({
      provider,
      tokens: v.tokens,
      cost: v.hasCost ? v.cost : undefined,
      /** Some of this provider's models carry no catalogue price. */
      unpriced: v.unpriced,
      share: shareOf(v.cost, v.tokens, v.hasCost),
    }))
    .sort((a, b) => b.share - a.share);

  // Continuous day axis from first to last observed day.
  const sortedDays = [...dayAgg.keys()].sort();
  const days: string[] = [];
  if (sortedDays.length > 0) {
    const first = new Date(`${sortedDays[0]}T12:00:00`);
    const last = new Date(`${sortedDays[sortedDays.length - 1]}T12:00:00`);
    for (let d = new Date(first); d <= last; d.setDate(d.getDate() + 1)) {
      days.push(localDay(d.toISOString()));
    }
  }

  return {
    total,
    tokens,
    observedInput: tokens.inputTokens + tokens.cacheReadTokens,
    cost: hasCost ? cost : undefined,
    /** Some token-spending records carried no cost, so the total under-counts. */
    costPartial: hasCost && byProvider.some((p) => p.unpriced),
    cacheSavings: hasSavings ? cacheSavings : undefined,
    activeDays: dayAgg.size,
    sessionCount: sessionsAgg.size,
    firstDay: sortedDays[0],
    lastDay: sortedDays[sortedDays.length - 1],
    days,
    shareOf: (c: number | undefined, tk: number) => shareOf(c ?? 0, tk, c !== undefined),
    byRole: new Map(
      [...roles].map(([id, v]) => [id, { tokens: v.tokens, cost: v.hasCost ? v.cost : undefined }]),
    ),
    byProvider,
    byModel: [...modelAgg.entries()]
      .map(([key, v]) => ({
        key,
        provider: key.split("/")[0],
        tokens: v.tokens,
        cost: v.hasCost ? v.cost : undefined,
        share: shareOf(v.cost, v.tokens, v.hasCost),
      }))
      .sort((a, b) => b.share - a.share),
    byDay: [...dayAgg.entries()]
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([key, v]) => ({
        key,
        tokens: v.tokens,
        cost: v.hasCost ? v.cost : undefined,
        share: shareOf(v.cost, v.tokens, v.hasCost),
      })),
    bySession: [...sessionsAgg.entries()]
      .map(([key, v]) => ({
        key,
        title: v.title,
        total: v.total,
        cost: v.hasCost ? v.cost : undefined,
        project: v.project,
      }))
      .sort((a, b) => b.total - a.total),
    byProject: [...projects.entries()]
      .map(([key, v]) => ({ key, total: v.total, cost: v.hasCost ? v.cost : undefined }))
      .sort((a, b) => b.total - a.total),
    advisors: [...advisorsAgg.entries()]
      .map(([name, v]) => ({ name, total: v.total, cost: v.hasCost ? v.cost : undefined }))
      .sort((a, b) => b.total - a.total),
  };
}
