import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TraceRepo } from "../store/repo.js";

/** Where failures go when the database itself is the problem. One JSON object per line. */
export const fallbackLog = (projectDir: string): string => join(projectDir, ".trace", "hook-errors.log");

export interface HookFailure {
  event: string;
  session_id: string | null;
  message: string;
  ts: string;
}

/** Appends a failure to the fallback log. Never throws: this is the last line of defense. */
export function appendFallback(projectDir: string, failure: HookFailure): boolean {
  try {
    const file = fallbackLog(projectDir);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(failure) + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * Records a failure where the user will see it: the database if it works, otherwise the fallback log
 * (which `flushFallback` moves into the database next time it is reachable). Returns where it landed.
 */
export function reportFailure(
  repo: TraceRepo | null,
  projectDir: string,
  failure: Omit<HookFailure, "ts">,
): "db" | "file" | "lost" {
  const full: HookFailure = { ...failure, ts: new Date().toISOString() };
  if (repo) {
    try {
      repo.recordHookError(full.event, full.session_id, full.message, full.ts);
      return "db";
    } catch {
      // fall through to the file
    }
  }
  return appendFallback(projectDir, full) ? "file" : "lost";
}

/** Moves failures parked in the fallback log into the database. Safe to call on every hook run. */
export function flushFallback(repo: TraceRepo, projectDir: string): number {
  const file = fallbackLog(projectDir);
  if (!existsSync(file)) return 0;
  // Claim the file first so two hooks flushing at once cannot import the same lines twice.
  const claimed = `${file}.${process.pid}.flushing`;
  try {
    renameSync(file, claimed);
  } catch {
    return 0;
  }
  let n = 0;
  try {
    for (const line of readFileSync(claimed, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const f = JSON.parse(line) as Partial<HookFailure>;
        repo.recordHookError(String(f.event ?? "unknown"), f.session_id ?? null, String(f.message ?? ""), f.ts);
        n++;
      } catch {
        // a torn or foreign line is not worth losing the rest for
      }
    }
    rmSync(claimed, { force: true });
  } catch {
    appendFallback(projectDir, { event: "flush", session_id: null, message: `could not import ${claimed}`, ts: new Date().toISOString() });
  }
  return n;
}
