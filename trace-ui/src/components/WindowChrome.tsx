import { isTauri } from "@tauri-apps/api/core";
import { OS_NAME, titleBar } from "../lib/platform";
import { setThemePref, useThemePref, type ThemePref } from "../lib/theme";
import { cx } from "../lib/util";

const THEMES: { value: ThemePref; icon: string; label: string }[] = [
  { value: "light", icon: "☀", label: "Light" },
  { value: "dark", icon: "☾", label: "Dark" },
  { value: "system", icon: "◐", label: "Follow the system" },
];

export function ThemeSwitch() {
  const pref = useThemePref();
  return (
    <div role="radiogroup" aria-label="Theme" className="flex overflow-hidden rounded-md border border-zinc-300 dark:border-zinc-700">
      {THEMES.map((t) => (
        <button
          key={t.value}
          type="button"
          role="radio"
          aria-checked={pref === t.value}
          title={t.label}
          onClick={() => setThemePref(t.value)}
          className={cx(
            "px-1.5 py-0.5 text-xs",
            pref === t.value ? "bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-900" : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800",
          )}
        >
          {t.icon}
        </button>
      ))}
    </div>
  );
}

/**
 * Props for the app header. On macOS it sits under the native traffic lights (overlay title bar): it leaves
 * room for them on the left and is the drag area. Elsewhere the native title bar does all of that.
 */
export function headerChrome(): { className: string; dragRegion: boolean } {
  if (isTauri() && titleBar(OS_NAME).overlay) return { className: "pl-20 pr-4", dragRegion: true };
  return { className: "px-4", dragRegion: false };
}
