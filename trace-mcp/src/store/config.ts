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

/** `block` refuses `done` while criteria are unmet; `warn` allows it and says so. */
export const CriteriaMode = z.enum(["block", "warn"]);
export type CriteriaMode = z.infer<typeof CriteriaMode>;

/** Who may mark acceptance criteria met: the AI too (after checking, with evidence), or only the user. */
export const CriteriaVerifier = z.enum(["ai", "user"]);
export type CriteriaVerifier = z.infer<typeof CriteriaVerifier>;

/**
 * Audit mode, for agents without trace hooks: the MCP server watches the working tree and records (and flags)
 * edits instead of blocking them. `auto` turns it on for any MCP client that is not Claude Code.
 */
export const AuditSetting = z.enum(["auto", "on", "off"]);
export type AuditSetting = z.infer<typeof AuditSetting>;

const ConfigFile = z
  .object({
    scopeMode: ScopeMode.optional(),
    /** When true, a failing PreToolUse hook blocks the tool call instead of letting it through. */
    strict: z.boolean().optional(),
    /** What `node_set_status(done)` does when acceptance criteria are still unmet. */
    criteriaMode: CriteriaMode.optional(),
    /** Who may mark criteria met: "ai" (default; the AI checks them itself) or "user" (only you). */
    criteriaVerifier: CriteriaVerifier.optional(),
    /** Extra globs the Stop reconciliation skips (same dialect as node scopes). */
    ignore: z.array(z.string()).optional(),
    /** Set false to drop the built-in lockfile list and use only `ignore`. */
    ignoreDefaults: z.boolean().optional(),
    /** Seconds the Stop hook waits for the user to decide on a pending proposal before letting the session idle. 0 = never wait. */
    waitForApproval: z.number().int().min(0).optional(),
    audit: AuditSetting.optional(),
  })
  .passthrough();

export interface TraceConfig {
  scopeMode: ScopeMode;
  /** Fail closed: a PreToolUse failure denies the tool call. Default false (fail open). */
  strict: boolean;
  criteriaMode: CriteriaMode;
  criteriaVerifier: CriteriaVerifier;
  /** Effective ignore list: built-in defaults (unless disabled) plus the project's own globs. */
  ignore: string[];
  /** Seconds a finished turn waits for the user to approve a pending proposal, then resumes the AI by itself. 0 = off. */
  waitForApproval: number;
  audit: AuditSetting;
}

export const DEFAULT_CONFIG: TraceConfig = { scopeMode: "warn", strict: false, criteriaMode: "block", criteriaVerifier: "ai", ignore: [...DEFAULT_IGNORE], waitForApproval: 600, audit: "auto" };

/**
 * Project settings from `.trace/config.json`, with `TRACE_SCOPE_MODE` and `TRACE_STRICT` overriding the file.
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
        if (parsed.data.strict !== undefined) config.strict = parsed.data.strict;
        if (parsed.data.criteriaMode) config.criteriaMode = parsed.data.criteriaMode;
        if (parsed.data.criteriaVerifier) config.criteriaVerifier = parsed.data.criteriaVerifier;
        if (parsed.data.waitForApproval !== undefined) config.waitForApproval = parsed.data.waitForApproval;
        if (parsed.data.audit) config.audit = parsed.data.audit;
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

  if (env["TRACE_STRICT"] !== undefined && env["TRACE_STRICT"] !== "") {
    config.strict = /^(1|true|yes|on)$/i.test(env["TRACE_STRICT"]);
  }

  const wait = env["TRACE_APPROVAL_WAIT"];
  if (wait !== undefined && wait !== "") {
    if (/^\d+$/.test(wait)) config.waitForApproval = Number(wait);
    else warnings.push(`TRACE_APPROVAL_WAIT="${wait}" is not a number of seconds`);
  }

  const crit = env["TRACE_CRITERIA_MODE"];
  if (crit) {
    const parsed = CriteriaMode.safeParse(crit);
    if (parsed.success) config.criteriaMode = parsed.data;
    else warnings.push(`TRACE_CRITERIA_MODE="${crit}" is not one of: ${CriteriaMode.options.join(", ")}`);
  }

  const verifier = env["TRACE_CRITERIA_VERIFIER"];
  if (verifier) {
    const parsed = CriteriaVerifier.safeParse(verifier);
    if (parsed.success) config.criteriaVerifier = parsed.data;
    else warnings.push(`TRACE_CRITERIA_VERIFIER="${verifier}" is not one of: ${CriteriaVerifier.options.join(", ")}`);
  }

  const audit = env["TRACE_AUDIT"];
  if (audit) {
    const parsed = AuditSetting.safeParse(audit);
    if (parsed.success) config.audit = parsed.data;
    else warnings.push(`TRACE_AUDIT="${audit}" is not one of: ${AuditSetting.options.join(", ")}`);
  }

  const fromEnv = env["TRACE_SCOPE_MODE"];
  if (fromEnv) {
    const parsed = ScopeMode.safeParse(fromEnv);
    if (parsed.success) config.scopeMode = parsed.data;
    else warnings.push(`TRACE_SCOPE_MODE="${fromEnv}" is not one of: ${ScopeMode.options.join(", ")}`);
  }
  return { config, warnings };
}
