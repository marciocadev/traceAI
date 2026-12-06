import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeGitignore } from "./cli/init.js";

/** Settings written once, then owned by the user. `scopeMode`: warn | block. */
export const DEFAULT_CONFIG_FILE = { scopeMode: "warn", ignore: [], ignoreDefaults: true };

/**
 * A project is traced once it has a `.trace/` folder (made by `trace init`, or by the first use of a trace
 * tool). Until then the hooks do nothing, so installing trace as a plugin never gates an unrelated project.
 */
export const isEnabled = (projectDir: string): boolean => existsSync(join(projectDir, ".trace"));

/** Turns tracing on for a project: `.trace/config.json` and a `.gitignore` entry. Returns true if it was off. */
export function ensureEnabled(projectDir: string): boolean {
  if (isEnabled(projectDir)) return false;
  mkdirSync(join(projectDir, ".trace"), { recursive: true });
  writeFileSync(join(projectDir, ".trace", "config.json"), JSON.stringify(DEFAULT_CONFIG_FILE, null, 2) + "\n");
  // Only inside a repository: a stray .gitignore in a plain folder would be noise.
  if (existsSync(join(projectDir, ".git"))) {
    const gi = join(projectDir, ".gitignore");
    const old = existsSync(gi) ? readFileSync(gi, "utf8") : "";
    const next = mergeGitignore(old);
    if (next !== old) writeFileSync(gi, next);
  }
  return true;
}
