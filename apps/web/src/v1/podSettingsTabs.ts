// Which tabs a pod's settings has for this person, and which one is open (in
// the address as ?settings=<tab>, so Back closes the window and a link opens it).
import { useSyncExternalStore } from "react";

export type PodSettingsTab = "pitch" | "people" | "access" | "pod";
export const POD_SETTINGS_TABS: readonly PodSettingsTab[] = ["pitch", "people", "access", "pod"];

// The pod's hosts get Pitch and People; the builder gets all four.
export function podSettingsTabsFor(pod: { can_manage: boolean; can_edit: boolean }): PodSettingsTab[] {
  if (pod.can_edit) return [...POD_SETTINGS_TABS];
  if (pod.can_manage) return ["pitch", "people"];
  return [];
}

export function podSettingsTabFrom(search: string): PodSettingsTab | null {
  const value = new URLSearchParams(search).get("settings");
  return (POD_SETTINGS_TABS as readonly string[]).includes(value ?? "") ? value as PodSettingsTab : null;
}

const CHANGE = "polynet:pod-settings";
function subscribe(onChange: () => void): () => void {
  window.addEventListener("popstate", onChange);
  window.addEventListener(CHANGE, onChange);
  return () => { window.removeEventListener("popstate", onChange); window.removeEventListener(CHANGE, onChange); };
}

function withTab(tab: PodSettingsTab | null): string {
  const url = new URL(window.location.href);
  if (tab) url.searchParams.set("settings", tab); else url.searchParams.delete("settings");
  return `${url.pathname}${url.search}${url.hash}`;
}

const POD_SETTINGS_STATE_KEY = "__polynetPodSettingsParent";

function withPodSettingsMarker(state: unknown, parentPath: string | null): Record<string, unknown> {
  const base = state && typeof state === "object" && !Array.isArray(state)
    ? { ...(state as Record<string, unknown>) }
    : {};
  if (parentPath) base[POD_SETTINGS_STATE_KEY] = parentPath;
  else delete base[POD_SETTINGS_STATE_KEY];
  return base;
}

// Open on a tab (a step Back returns from), switch tabs (no new step), or close
// (popping our own pushed step cleanly so browser Back never hits a duplicate URL).
export function usePodSettingsTab(): { tab: PodSettingsTab | null; open: (tab: PodSettingsTab) => void; close: () => void } {
  const tab = useSyncExternalStore(subscribe, () => podSettingsTabFrom(window.location.search), () => null);
  const go = (next: PodSettingsTab | null, push: boolean) => {
    const path = withTab(next);
    if (next === null) {
      const marker =
        window.history.state && typeof window.history.state === "object"
          ? (window.history.state as Record<string, unknown>)[POD_SETTINGS_STATE_KEY]
          : null;
      if (marker === path && typeof window.history.back === "function") {
        window.history.back();
        return;
      }
      window.history.replaceState(withPodSettingsMarker(window.history.state, null), "", path);
      window.dispatchEvent(new Event(CHANGE));
      return;
    }
    if (push) {
      const parentPath = withTab(null);
      window.history.pushState(withPodSettingsMarker(window.history.state, parentPath), "", path);
    } else {
      window.history.replaceState(window.history.state, "", path);
    }
    window.dispatchEvent(new Event(CHANGE));
  };
  return {
    tab,
    open: (next) => go(next, tab === null),
    close: () => go(null, false),
  };
}

// Asked for from outside the pod (a pod card's Settings, or a pod just made):
// the pod's right column opens its settings on arrival. One ask at a time,
// for one pod, taken once.
let pendingAsk: { slug: string; tab: PodSettingsTab } | null = null;
export function askToOpenPodSettings(slug: string, tab: PodSettingsTab): void {
  pendingAsk = { slug, tab };
}
export function takePodSettingsAsk(slug: string): PodSettingsTab | null {
  if (!pendingAsk || pendingAsk.slug !== slug) return null;
  const { tab } = pendingAsk;
  pendingAsk = null;
  return tab;
}
