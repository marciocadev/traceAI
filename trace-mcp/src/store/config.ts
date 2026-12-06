import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { validateGlob } from "../scope.js";

/** What to do when an edit lands outside the active node's scope. */
export const ScopeMode = z.enum(["warn", "block"]);
export type ScopeMode = z.infer<typeof ScopeMode>;

/** Generated or machine-written files that are noise in "no requirement" (matched by name at any depth). */
export const DEFAULT_IGNORE: readonly string[] = [
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "Cargo.lock", "poetry.lock", "uv.lock", "Pipfile.lock", "Gemfile.lock", "composer.lock", "go.sum", ".DS_Store",
];

const ConfigFile = z
  .object({
    scopeMode: ScopeMode.optional(),
    /** Extra globs the Stop reconciliation skips (same dialect as node scopes). */
    ignore: z.array(z.string()).optional(),
    /** Set false to drop the built-in lockfile list and use only `ignore`. */
    ignoreDefaults: z.boolean().optional(),
  })
  .passthrough();

export interface TraceConfig {
  scopeMode: ScopeMode;
  /** Effective ignore list: built-in defaults (unless disabled) plus the project's own globs. */
  ignore: string[];
}

export const DEFAULT_CONFIG: TraceConfig = { scopeMode: "warn", ignore: [...DEFAULT_IGNORE] };

/**
 * Project settings from `.trace/config.json`, with `TRACE_SCOPE_MODE` overriding the file.
 * A broken file never blocks work: it falls back to defaults and reports the problem in `warnings`.
 */
export function loadConfig(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: TraceConfig; warnings: string[] } {
  const warnings: string[] = [];
  const config: TraceConfig = { ...DEFAULT_CONFIG, ignore: [...DEFAULT_IGNORE] };

  const file = join(projectDir, ".trace", "config.json");
  if (existsSync(file)) {
    try {
      const parsed = ConfigFile.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) {
        if (parsed.data.scopeMode) config.scopeMode = parsed.data.scopeMode;
        const own: string[] = [];
        for (const g of parsed.data.ignore ?? []) {
          const problem = validateGlob(g);
          if (problem) warnings.push(`${file}: ignore "${g}": ${problem}`);
          else own.push(g);
        }
        config.ignore = [...(parsed.data.ignoreDefaults === false ? [] : DEFAULT_IGNORE), ...own];
      } else warnings.push(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    } catch (e) {
      warnings.push(`${file}: ${(e as Error).message}`);
    }
  }

  const fromEnv = env["TRACE_SCOPE_MODE"];
  if (fromEnv) {
    const parsed = ScopeMode.safeParse(fromEnv);
    if (parsed.success) config.scopeMode = parsed.data;
    else warnings.push(`TRACE_SCOPE_MODE="${fromEnv}" is not one of: ${ScopeMode.options.join(", ")}`);
  }
  return { config, warnings };
}
