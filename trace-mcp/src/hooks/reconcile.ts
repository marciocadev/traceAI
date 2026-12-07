import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChangeOperation } from "../schema.js";
import { matchesAny } from "../scope.js";
import { DEFAULT_CONFIG } from "../store/config.js";
import type { HookCtx } from "./handlers.js";
import { unifiedDiff } from "./diff.js";
import { classify, isSensitivePath, readState, sha256, toSide } from "./snapshot.js";

interface DirtyFile {
  path: string;
  status: "created" | "modified" | "deleted";
}

function git(projectDir: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", projectDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null; // not a git repo, git missing, or no HEAD yet
  }
}

/** Files that differ from HEAD right now (tracked changes + untracked), excluding .trace/. */
export function dirtyFiles(projectDir: string): DirtyFile[] | null {
  const out = git(projectDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (out === null) return null;
  const files: DirtyFile[] = [];
  const parts = out.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy.includes("R") || xy.includes("C")) {
      const from = parts[++i]; // the entry after a rename/copy is its origin
      files.push({ path, status: "created" });
      if (from && xy.includes("R")) files.push({ path: from, status: "deleted" });
      continue;
    }
    const status = xy === "??" || xy.includes("A") ? "created" : xy.includes("D") ? "deleted" : "modified";
    files.push({ path, status });
  }
  return files.filter((f) => !f.path.startsWith(".trace/"));
}

const baselineFile = (projectDir: string, sessionId: string) =>
  join(projectDir, ".trace", "baseline", `${sessionId.replace(/[^A-Za-z0-9_.-]/g, "_")}.json`);

/** When the file last changed on disk (ISO), or null when it does not exist (deleted). */
function modifiedAt(projectDir: string, rel: string): string | null {
  try {
    return statSync(join(projectDir, rel)).mtime.toISOString();
  } catch {
    return null;
  }
}

const readFileOrNull = (abs: string): Buffer | null => (existsSync(abs) ? readFileSync(abs) : null);
const currentHash = (projectDir: string, rel: string): string | null => readState(join(projectDir, rel)).hash;

/**
 * Remembers which files were already dirty when the session began, so pre-existing
 * uncommitted work is not reported as something the AI did. Kept across resume/compact.
 */
export function captureBaseline(projectDir: string, sessionId: string): void {
  const file = baselineFile(projectDir, sessionId);
  if (existsSync(file)) return;
  const dirty = dirtyFiles(projectDir);
  if (dirty === null) return;
  const map: Record<string, string | null> = {};
  for (const f of dirty) map[f.path] = currentHash(projectDir, f.path);
  mkdirSync(join(projectDir, ".trace", "baseline"), { recursive: true });
  writeFileSync(file, JSON.stringify(map));
}

/** File content at HEAD (null if untracked there or git cannot say). */
export function headBytes(projectDir: string, rel: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", projectDir, "show", `HEAD:${rel}`], {
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function patchFor(projectDir: string, f: DirtyFile): string {
  if (isSensitivePath(f.path)) return `(sensitive file; content not stored)\n--- a/${f.path}\n+++ b/${f.path}\n`;
  if (f.status !== "created") {
    const d = git(projectDir, ["diff", "HEAD", "--", f.path]);
    if (d) return d;
  }
  if (f.status === "deleted") return `(deleted ${f.path})\n`;
  const after = readState(join(projectDir, f.path));
  if (after.skipped === "binary") return `(binary file; content not diffed)\n--- /dev/null\n+++ b/${f.path}\n`;
  if (after.skipped === "too_large") return `(large file; content not diffed)\n--- /dev/null\n+++ b/${f.path}\n`;
  return unifiedDiff(f.path, null, after.text);
}

/**
 * Known limit: the session whose Stop sees the file gets the credit, flagged `author_ambiguous` when another
 * session was open at the time (see issue #4).
 *
 * Records, as unattributed `Bash-reconciled` changes, every dirty file whose content is not
 * explained by a captured Edit/Write change or by the session baseline. Returns how many were recorded.
 */
export function reconcile(ctx: HookCtx, sessionId: string): number {
  const dirty = dirtyFiles(ctx.projectDir);
  if (dirty === null) return 0;

  let baseline: Record<string, string | null> = {};
  const bf = baselineFile(ctx.projectDir, sessionId);
  if (existsSync(bf)) baseline = JSON.parse(readFileSync(bf, "utf8")) as Record<string, string | null>;

  const ignore = (ctx.config ?? DEFAULT_CONFIG).ignore;
  let recorded = 0;
  for (const f of dirty) {
    const cur = currentHash(ctx.projectDir, f.path);
    const last = ctx.repo.listChanges({ file: f.path }).at(-1);
    const expected = last ? last.after_hash : f.path in baseline ? baseline[f.path] : undefined;
    // `undefined` = nobody accounts for this file. For a deleted file, `null` means "known absent".
    if (expected !== undefined && expected === cur) continue;

    // Unexplained, but the project said it is noise. Skipped here only: Edit/Write changes were captured above.
    if (matchesAny(ignore, f.path)) {
      ctx.repo.recordIgnored(sessionId, f.path);
      continue;
    }

    // Which session ran the shell command is unknowable. If another session was open when the file
    // last changed, either could have done it: say so instead of presenting a guess as fact.
    const at = modifiedAt(ctx.projectDir, f.path) ?? new Date().toISOString();
    const rivals = ctx.repo.concurrentSessions(sessionId, at);

    const operation: ChangeOperation = f.status === "created" ? "create" : f.status === "deleted" ? "delete" : "modify";
    ctx.repo.recordChange({
      sessionId,
      tool: "Bash-reconciled",
      file: f.path,
      operation,
      patch: patchFor(ctx.projectDir, f),
      beforeHash: last?.after_hash ?? null,
      afterHash: cur ?? (f.status === "deleted" ? null : sha256("")),
      contents: {
        before: toSide(classify(f.status === "created" ? null : headBytes(ctx.projectDir, f.path), f.path)),
        after: toSide(classify(f.status === "deleted" ? null : readFileOrNull(join(ctx.projectDir, f.path)), f.path)),
      },
      rationale:
        "Detected at turn end: changed outside Edit/Write (e.g. via the shell). Diff is relative to git HEAD." +
        (rivals.length ? ` Other open session(s): ${rivals.join(", ")}; the author may be any of them.` : ""),
      attribute: false,
      authorAmbiguous: rivals.length > 0,
    });
    recorded++;
  }
  return recorded;
}
