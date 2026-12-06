import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** What to do when an edit lands outside the active node's scope. */
export const ScopeMode = z.enum(["warn", "block"]);
export type ScopeMode = z.infer<typeof ScopeMode>;

const ConfigFile = z.object({ scopeMode: ScopeMode.optional() }).passthrough();

export interface TraceConfig {
  scopeMode: ScopeMode;
}

export const DEFAULT_CONFIG: TraceConfig = { scopeMode: "warn" };

/**
 * Project settings from `.trace/config.json`, with `TRACE_SCOPE_MODE` overriding the file.
 * A broken file never blocks work: it falls back to defaults and reports the problem in `warnings`.
 */
export function loadConfig(
  projectDir: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: TraceConfig; warnings: string[] } {
  const warnings: string[] = [];
  const config: TraceConfig = { ...DEFAULT_CONFIG };

  const file = join(projectDir, ".trace", "config.json");
  if (existsSync(file)) {
    try {
      const parsed = ConfigFile.safeParse(JSON.parse(readFileSync(file, "utf8")));
      if (parsed.success) Object.assign(config, parsed.data.scopeMode ? { scopeMode: parsed.data.scopeMode } : {});
      else warnings.push(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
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
