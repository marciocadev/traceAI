import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { ChangeOperation, GraphChange } from "./schema.js";
import { matchesAny } from "./scope.js";
import type { AuditSetting } from "./store/config.js";
import type { TraceRepo } from "./store/repo.js";
import { describeChange } from "./hooks/diff.js";
import { dirtyFiles, headBytes } from "./hooks/reconcile.js";
import { classify, readState, toSide, type Snapshot } from "./hooks/snapshot.js";

/**
 * Audit mode, for coding agents that run trace's MCP server without trace's hooks (Codex, Gemini CLI, Grok Build,
 * Copilot...). Nothing can block their edits, so the server watches the working tree instead: every file that
 * changes is recorded, attributed to the session's active node, and flagged when no approved node was active
 * (unattributed) or the file is outside the node's scope. It records and flags; it never blocks.
 */

/** Claude Code is the client trace's hooks are written for; every other MCP client is audited under `auto`. */
export const isClaudeCode = (clientName: string | undefined): boolean => /claude/i.test(clientName ?? "");

export function auditWanted(setting: AuditSetting, clientName: string | undefined): boolean {
  if (setting === "on") return true;
  if (setting === "off") return false;
  return clientName !== undefined && !isClaudeCode(clientName);
}

/** A readable, unique session id for an audited agent: `codex-mcp-client-1a2b3c4d`. */
export function auditSessionId(clientName: string | undefined): string {
  const slug = (clientName ?? "agent").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "agent";
  return `${slug}-${randomUUID().slice(0, 8)}`;
}

export interface ScanOptions {
  /**
   * Skip files written in the last `settleMs` (default true): one may still be mid-write, or a hooked session may be
   * about to record it itself. Off when flushing before the active node changes or at shutdown.
   */
  settle?: boolean;
}

export class AuditWatcher {
  /** The last state of each file this session accounted for (baseline, or what it last recorded or saw). */
  private readonly known = new Map<string, Snapshot>();

  constructor(
    private readonly repo: TraceRepo,
    private readonly projectDir: string,
    readonly sessionId: string,
    private readonly ignore: readonly string[],
    private readonly opts: { settleMs?: number; now?: () => number } = {},
  ) {}

  /**
   * Remembers what was already uncommitted when the session began, so that is never reported as the agent's work.
   * Returns false when the project is not a git repository (audit mode needs git to find changed files).
   */
  start(): boolean {
    const dirty = dirtyFiles(this.projectDir);
    if (dirty === null) return false;
    for (const f of dirty) this.known.set(f.path, readState(join(this.projectDir, f.path)));
    return true;
  }

  private before(path: string): Snapshot {
    return this.known.get(path) ?? classify(headBytes(this.projectDir, path), path);
  }

  private mtime(path: string): number | null {
    try {
      return statSync(join(this.projectDir, path)).mtimeMs;
    } catch {
      return null;
    }
  }

  /** Records every file whose content changed since this session last looked. Returns the changes recorded. */
  scan(opts: ScanOptions = {}): GraphChange[] {
    const dirty = dirtyFiles(this.projectDir);
    if (dirty === null) return [];
    const now = (this.opts.now ?? Date.now)();
    const settleMs = this.opts.settleMs ?? 1000;
    // Files known but no longer dirty were reverted (or committed): look at them too.
    const paths = new Set([...dirty.map((f) => f.path), ...this.known.keys()]);
    const recorded: GraphChange[] = [];

    for (const path of paths) {
      const after = readState(join(this.projectDir, path));
      const before = this.before(path);
      if (before.hash === after.hash) {
        this.known.set(path, after);
        continue;
      }
      const at = this.mtime(path);
      if (opts.settle !== false && at !== null && now - at < settleMs) continue; // look again next round

      // Already recorded in this state (by a hooked session, or another audited one): nothing to add.
      const last = this.repo.listChanges({ file: path }).at(-1);
      if (last && last.after_hash === after.hash) {
        this.known.set(path, after);
        continue;
      }
      if (matchesAny(this.ignore, path)) {
        this.repo.recordIgnored(this.sessionId, path);
        this.known.set(path, after);
        continue;
      }

      const when = new Date(at ?? now).toISOString();
      const rivals = this.repo.concurrentSessions(this.sessionId, when);
      const operation: ChangeOperation = !before.existed ? "create" : !after.existed ? "delete" : "modify";
      recorded.push(
        this.repo.recordChange({
          sessionId: this.sessionId,
          tool: "Observed",
          file: path,
          operation,
          patch: describeChange(path, before, after),
          beforeHash: before.hash,
          afterHash: after.hash,
          contents: { before: toSide(before), after: toSide(after) },
          rationale:
            "Seen in the working tree (audit mode: this agent has no trace hooks, so edits are recorded after the fact, not blocked)." +
            (rivals.length ? ` Other open session(s): ${rivals.join(", ")}; the author may be any of them.` : ""),
          authorAmbiguous: rivals.length > 0,
        }),
      );
      this.known.set(path, after);
    }
    return recorded;
  }
}
