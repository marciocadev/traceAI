import type { GraphIndex } from "../lib/graph";
import { AUDIT_HELP, GATED_HELP, agentOf } from "../lib/sessions";
import { timeAgo } from "../lib/util";
import { Empty, NodeChip } from "./ui";

export function SessionsPanel({ index, onSelect }: { index: GraphIndex; onSelect: (id: string) => void }) {
  const sessions = [...index.graph.sessions].reverse();
  if (sessions.length === 0) return <Empty>No sessions recorded yet.</Empty>;
  return (
    <ul className="space-y-2">
      {sessions.map((s) => {
        const count = index.graph.changes.filter((c) => c.session_id === s.id).length;
        const unattributed = index.graph.changes.filter((c) => c.session_id === s.id && c.node_id === null).length;
        return (
          <li key={s.id} className="space-y-1.5 rounded-lg border border-zinc-200 p-3 text-sm dark:border-zinc-800">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-xs" title={s.id}>{s.id}</span>
              <span className={s.ended_at ? "text-xs text-zinc-500" : "text-xs text-emerald-600 dark:text-emerald-400"}>
                {s.ended_at ? "ended" : "● open"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {s.mode === "audit" ? (
                <span title={AUDIT_HELP} className="rounded bg-amber-100 px-1.5 font-semibold text-amber-800 dark:bg-amber-400/15 dark:text-amber-300">
                  audit only
                </span>
              ) : (
                <span title={GATED_HELP} className="rounded bg-emerald-100 px-1.5 font-semibold text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300">
                  gated
                </span>
              )}
              <span className="text-zinc-600 dark:text-zinc-300" title={s.agent ?? undefined}>{agentOf(s)}</span>
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-500 dark:text-zinc-400">
              <span>seen {timeAgo(s.last_seen_at)}</span>
              <span>{count} change(s){unattributed > 0 && <b className="text-rose-600 dark:text-rose-300"> · {unattributed} with no node</b>}</span>
            </div>
            {s.active_node && (
              <div className="flex items-center gap-1.5 text-xs text-zinc-500">
                working on <NodeChip id={s.active_node} node={index.nodeById.get(s.active_node)} onClick={onSelect} />
              </div>
            )}
            {s.cwd && <p className="truncate text-[11px] text-zinc-400" title={s.cwd}>{s.cwd}</p>}
          </li>
        );
      })}
    </ul>
  );
}
