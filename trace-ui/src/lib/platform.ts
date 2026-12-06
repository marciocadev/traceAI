/** The OS the app runs on, from the webview's user agent (no plugin needed for this). */
export type OS = "macos" | "windows" | "linux";

export function detectOS(userAgent: string): OS {
  if (/Mac OS X|Macintosh/i.test(userAgent)) return "macos";
  if (/Windows/i.test(userAgent)) return "windows";
  return "linux";
}

export const OS_NAME: OS = typeof navigator === "undefined" ? "linux" : detectOS(navigator.userAgent);

/**
 * How the window's title bar is handled per OS:
 *  - macOS: the native traffic lights sit over the app's header (overlay title bar), which is the drag area;
 *    the header leaves room for them on the left.
 *  - Windows: the native title bar has minimize/maximize/close; the app adds nothing.
 *  - Linux: the native bar too; the app makes GTK put minimize/maximize next to close when the desktop's
 *    layout leaves them out (GNOME and WSLg default to close only). See `with_min_max` in src-tauri.
 */
export const titleBar = (os: OS) => ({ overlay: os === "macos" });
