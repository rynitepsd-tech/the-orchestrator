/**
 * Resolves the theme preference to `data-theme="light|dark"` on <html>.
 *
 * The stylesheet only ever reads the resolved value, so every dark rule exists
 * once instead of once per media query and once per override.
 */
import type { Prefs } from "./prefs";

const dark = window.matchMedia("(prefers-color-scheme: dark)");
let choice: Prefs["theme"] = "system";

function paint(): void {
  const resolved = choice === "system" ? (dark.matches ? "dark" : "light") : choice;
  document.documentElement.dataset.theme = resolved;
}

dark.addEventListener("change", paint);

export function applyTheme(theme: Prefs["theme"]): void {
  choice = theme;
  paint();
}
