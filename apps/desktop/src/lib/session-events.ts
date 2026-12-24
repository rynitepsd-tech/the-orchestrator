/** Requests from menus and the palette to the page of the session on screen. */

import { useStore } from "../store";

/**
 * Ask the open session to show something of its own, such as its model menu.
 * Leaves Settings or Usage for it: what answers lives on the session's page.
 */
export function inSession(name: "change-model" | "configure-advisors"): void {
  const st = useStore.getState();
  if (!st.visibleSessionId) return;
  if (st.mainView !== "sessions") st.setMainView("sessions");
  // After that page is up again, and after the palette has given back the focus.
  setTimeout(() => window.dispatchEvent(new CustomEvent(`orchestrator:${name}`)), 0);
}

/** Show one of the open session's inspector tabs: what it changed, or its files. */
export function showInTab(tab: "changes" | "files"): void {
  const st = useStore.getState();
  if (!st.visibleSessionId) return;
  if (st.mainView !== "inbox") st.setMainView("sessions");
  st.setInspectorTab(tab);
}
