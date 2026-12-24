/** Display names for model keys. */

import type { ModelInfo } from "@orchestrator/protocol";
import { modelBasename, useStore } from "../store";

/** The registry runs to thousands of models; index each catalogue once. */
const indexes = new WeakMap<ModelInfo[], Map<string, ModelInfo>>();

export function findModel(models: ModelInfo[], key?: string): ModelInfo | undefined {
  if (!key) return undefined;
  let index = indexes.get(models);
  if (!index) {
    index = new Map(models.map((m) => [m.key, m]));
    indexes.set(models, index);
  }
  return index.get(key);
}

/**
 * "Claude Opus 5.6" → "Opus 5.6". The maker's mark sits next to the name
 * wherever this is used, so the prefix only costs width. Falls back to the id
 * for a model the catalogue does not list.
 */
export function modelLabel(models: ModelInfo[], key?: string): string {
  const name = findModel(models, key)?.name;
  return name ? name.replace(/^Claude\s+(?=\S)/, "") : modelBasename(key);
}

/**
 * True when a model someone saved is gone from the catalogue: providers retire
 * models and OMP drops providers. An empty catalogue proves nothing.
 */
export function modelMissing(models: ModelInfo[], key?: string): boolean {
  return Boolean(key) && models.length > 0 && !findModel(models, key);
}

export function useModelLabel(key?: string): string {
  return useStore((s) => modelLabel(s.models, key));
}

/** 1_050_000 → "1.05M", 272_000 → "272K". */
export function formatWindow(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
  return String(n);
}

/** The level some models offer that keeps one request working for hours. */
export const PERSISTENT_EFFORT = "persistent";

/** "xhigh" → "Extra high"; levels OMP adds later still read as words. */
export function effortName(level: string): string {
  if (level === "xhigh") return "Extra high";
  return level.charAt(0).toUpperCase() + level.slice(1);
}
