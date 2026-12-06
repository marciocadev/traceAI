import { useSyncExternalStore } from "react";

/** The user's choice; "system" follows the OS. Stored per machine. */
export type ThemePref = "system" | "light" | "dark";
export const THEME_KEY = "trace.theme";

export const resolveDark = (pref: ThemePref, systemDark: boolean): boolean => (pref === "system" ? systemDark : pref === "dark");

export const parsePref = (raw: string | null): ThemePref => (raw === "light" || raw === "dark" ? raw : "system");

const media = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
const listeners = new Set<() => void>();
let pref: ThemePref = typeof localStorage !== "undefined" ? parsePref(localStorage.getItem(THEME_KEY)) : "system";
let dark = resolveDark(pref, media?.matches ?? false);

function apply() {
  dark = resolveDark(pref, media?.matches ?? false);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  for (const l of listeners) l();
}

/** Applies the stored theme and keeps following the OS while the choice is "system". Call once at startup. */
export function initTheme() {
  apply();
  media?.addEventListener("change", apply);
}

export function setThemePref(next: ThemePref) {
  pref = next;
  localStorage.setItem(THEME_KEY, next);
  apply();
}

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  return () => listeners.delete(cb);
};

export const useThemePref = () => useSyncExternalStore(subscribe, () => pref);
/** True when the app is currently dark (by choice or by the OS). */
export const useIsDark = () => useSyncExternalStore(subscribe, () => dark);
