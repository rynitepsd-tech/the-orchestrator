/**
 * Model picker.
 *
 * A 4,000-model registry is unusable as a flat list. Ordering: favourites,
 * recents, then connected providers' models; the rest hide behind "Show all
 * models". Search always spans everything. Favouriting is Orchestrator-local
 * metadata — OMP's model configuration is never written.
 */

import type { ModelInfo } from "@orchestrator/protocol";
import { ask } from "@tauri-apps/plugin-dialog";
import type { JSX, KeyboardEvent } from "react";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { composing } from "../lib/keys";
import { findModel, formatWindow } from "../lib/models";
import { providerLabel, useStore } from "../store";
import { AlertIcon, CheckIcon, ChevronDownIcon, SearchIcon, StarIcon } from "./icons";
import { ProviderIcon } from "./ui/marks";
import { Popover, type PopoverAnchor } from "./ui/Popover";

const PAGE = 60;

type Row =
  | { kind: "head"; key: string; label: string }
  | { kind: "default"; key: string }
  | { kind: "model"; key: string; model: ModelInfo; grouped?: boolean };

function meta(m: ModelInfo, underProvider = false): string {
  // Listed under its provider's heading, the name is already on screen.
  const parts = underProvider ? [] : [providerLabel(m.provider)];
  if (m.contextWindow > 0) {
    parts.push(
      m.extendedContextWindow
        ? `${formatWindow(m.contextWindow)}, up to ${formatWindow(m.extendedContextWindow)}`
        : formatWindow(m.contextWindow),
    );
  }
  if (!m.authenticated) parts.push("Not connected");
  return parts.join(" · ");
}

/** The searchable list itself, in a popover hung off any anchor. */
export function ModelMenu({
  anchor,
  value,
  onPick,
  onClose,
  allowDefault,
  side,
}: {
  anchor: PopoverAnchor;
  value?: string;
  onPick: (key: string | undefined, model?: ModelInfo) => void;
  onClose: () => void;
  /** Offer "whatever OMP is configured to use". */
  allowDefault?: boolean;
  side?: "top" | "bottom";
}): JSX.Element {
  const models = useStore((s) => s.models);
  const favorites = useStore((s) => s.prefs.favoriteModels);
  const recents = useStore((s) => s.prefs.recentModels);
  const updatePrefs = useStore((s) => s.updatePrefs);
  const provider = findModel(models, value)?.provider;
  // What the provider in use wants known, such as how prompts may be used.
  const notice = useStore((s) => s.providers.find((p) => p.name === provider)?.notice);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [active, setActive] = useState<string>();
  const listRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const q = query.trim().toLowerCase();

  const { rows, total } = useMemo(() => {
    const byName = (a: ModelInfo, b: ModelInfo) => a.name.localeCompare(b.name);
    const out: Row[] = [];
    let n = 0;
    const add = (label: string, list: ModelInfo[], grouped?: boolean) => {
      if (!list.length) return;
      out.push({ kind: "head", key: `h:${label}`, label });
      for (const model of list) out.push({ kind: "model", key: model.key, model, grouped });
      n += list.length;
    };
    if (q) {
      const hits = models.filter(
        (m) =>
          m.key.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q) ||
          providerLabel(m.provider).toLowerCase().includes(q),
      );
      add("Connected", hits.filter((m) => m.authenticated).sort(byName));
      add("Not connected", hits.filter((m) => !m.authenticated).sort(byName));
      return { rows: out, total: n };
    }
    if (allowDefault) out.push({ kind: "default", key: "__default" });
    const pinned = new Set(favorites);
    const recent = recents.filter((k) => !pinned.has(k));
    const seen = new Set([...pinned, ...recent]);
    const pick = (keys: string[]) =>
      keys.flatMap((k) => {
        const m = findModel(models, k);
        return m ? [m] : [];
      });
    add("Favourites", pick(favorites));
    add("Recent", pick(recent));
    const rest = models.filter((m) => !seen.has(m.key) && (showAll || m.authenticated));
    const providers = new Map<string, ModelInfo[]>();
    for (const m of rest) {
      const list = providers.get(m.provider);
      if (list) list.push(m);
      else providers.set(m.provider, [m]);
    }
    const connected = (p: string) => Boolean(providers.get(p)?.[0]?.authenticated);
    for (const p of [...providers.keys()].sort(
      (a, b) => Number(connected(b)) - Number(connected(a)) || a.localeCompare(b),
    ))
      add(providerLabel(p), (providers.get(p) ?? []).sort(byName), true);
    return { rows: out, total: n };
  }, [models, q, showAll, favorites, recents, allowDefault]);

  const shown = rows.slice(0, limit);
  const choices = shown.filter((r) => r.kind !== "head");
  const activeKey =
    choices.find((r) => r.key === active)?.key ??
    (q ? choices[0]?.key : (choices.find((r) => r.key === value)?.key ?? choices[0]?.key));

  const activeAt = shown.findIndex((r) => r.key === activeKey);

  useLayoutEffect(() => {
    listRef.current
      ?.querySelector(`[data-key="${CSS.escape(activeKey ?? "")}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeKey]);

  const choose = (r: Row | undefined) => {
    if (!r || r.kind === "head") return;
    onPick(r.kind === "model" ? r.model.key : undefined, r.kind === "model" ? r.model : undefined);
    onClose();
  };
  const toggleFav = (key: string) =>
    updatePrefs({
      favoriteModels: favorites.includes(key)
        ? favorites.filter((k) => k !== key)
        : [...favorites, key],
    });

  const onKeyDown = (e: KeyboardEvent) => {
    if (composing(e)) return;
    const at = choices.findIndex((r) => r.key === activeKey);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      const next = at + (e.key === "ArrowDown" ? 1 : -1);
      if (next >= choices.length && limit < rows.length) setLimit((n) => n + PAGE);
      setActive(choices[Math.max(0, Math.min(choices.length - 1, next))]?.key);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(choices[at]);
    }
  };

  return (
    <Popover
      anchor={anchor}
      onClose={onClose}
      side={side}
      label="Choose a model"
      className="model-menu"
      onKeyDown={onKeyDown}
    >
      <div className="model-menu-inner">
        <div className="pop-search">
          <SearchIcon size={14} />
          <input
            placeholder="Search models"
            aria-label="Search models"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={activeKey ? `${id}-${activeAt}` : undefined}
            value={query}
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(undefined);
              setLimit(PAGE);
            }}
          />
        </div>
        <div
          className="model-list"
          id={`${id}-list`}
          ref={listRef}
          role="listbox"
          aria-label="Models"
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollHeight - el.scrollTop - el.clientHeight < 200 && limit < rows.length)
              setLimit((n) => n + PAGE);
          }}
        >
          {shown.map((r, i) => {
            if (r.kind === "head")
              return (
                <div key={r.key} className="model-group">
                  {r.label}
                </div>
              );
            const selected = r.kind === "model" ? r.key === value : !value;
            const fav = r.kind === "model" && favorites.includes(r.key);
            return (
              <div
                key={r.key}
                id={`${id}-${i}`}
                data-key={r.key}
                className={`model-row${r.key === activeKey ? " active" : ""}`}
                role="option"
                tabIndex={-1}
                aria-selected={selected}
                onPointerMove={() => r.key !== activeKey && setActive(r.key)}
                onClick={() => choose(r)}
                onKeyDown={onKeyDown}
              >
                {r.kind === "model" ? (
                  <ProviderIcon model={r.model.key} provider={r.model.provider} size={15} />
                ) : (
                  <ProviderIcon size={15} />
                )}
                <span className="model-text">
                  <span className="model-name truncate">
                    {r.kind === "model" ? r.model.name : "OMP default model"}
                  </span>
                  <span className="model-meta truncate">
                    {r.kind === "model"
                      ? meta(r.model, r.grouped)
                      : "Whatever your OMP config resolves"}
                  </span>
                </span>
                {selected && <CheckIcon size={14} className="model-check" />}
                {r.kind === "model" && (
                  <button
                    type="button"
                    className={`icon-btn small fav-btn${fav ? " on" : ""}`}
                    title={fav ? "Remove from favourites" : "Add to favourites"}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleFav(r.key);
                    }}
                  >
                    <StarIcon size={13} fill={fav ? "currentColor" : "none"} />
                  </button>
                )}
              </div>
            );
          })}
          {choices.length === 0 && (
            <div className="empty">
              {models.length === 0 ? "Models are still loading." : `No model matches “${query}”.`}
            </div>
          )}
          {!q && !showAll && models.length > total && (
            <button type="button" className="outcome-more" onClick={() => setShowAll(true)}>
              Show all {models.length.toLocaleString()} models
            </button>
          )}
        </div>
        {notice && <p className="model-notice">{notice}</p>}
      </div>
    </Popover>
  );
}

/** Form field that opens the list. */
export function ModelPicker({
  value,
  onChange,
  unsaved,
}: {
  value?: string;
  onChange: (key: string | undefined, model?: ModelInfo) => void;
  /** The form around it holds something that goes when Settings opens. */
  unsaved?: boolean;
}): JSX.Element {
  const selected = useStore((s) => findModel(s.models, value));
  const openSettings = useStore((s) => s.openSettings);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const connect = async () => {
    const leave =
      !unsaved ||
      (await ask("What you have set up here is not saved yet and will be lost.", {
        title: "Go to Settings to connect?",
        kind: "warning",
        okLabel: "Go to Settings",
        cancelLabel: "Stay here",
      }));
    if (leave) openSettings("providers");
  };
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={`select select-field model-field${open ? " open" : ""}`}
        aria-label={`Model: ${selected?.name ?? value ?? "OMP default"}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ProviderIcon model={value} provider={selected?.provider} size={15} />
        <span className="select-value">{selected?.name ?? value ?? "OMP default model"}</span>
        <span className="hint truncate">
          {selected ? meta(selected) : value ? "" : "Whatever your OMP config resolves"}
        </span>
        <ChevronDownIcon size={14} className="select-chevron" />
      </button>
      {open && (
        <ModelMenu
          anchor={ref}
          value={value}
          onPick={onChange}
          onClose={() => setOpen(false)}
          allowDefault
        />
      )}
      {selected && !selected.authenticated && (
        <div className="banner warn field-banner">
          <AlertIcon size={15} />
          <div className="banner-body">
            {providerLabel(selected.provider)} is not connected, so this model cannot run yet.
          </div>
          <div className="banner-actions">
            <button type="button" className="btn small" onClick={() => void connect()}>
              Connect
            </button>
          </div>
        </div>
      )}
    </>
  );
}
