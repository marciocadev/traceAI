import { useMemo, useState } from "react";
import { buildTimeline, filterBySession, type EntryKind } from "../lib/timeline";
import type { ExportedGraph } from "../lib/types";
import { cx, timeAgo } from "../lib/util";
import { Empty } from "./ui";

const DOT: Record<EntryKind, string> = {
  session_start: "bg-zinc-400",
  session_end: "bg-zinc-400",
  proposal_created: "bg-violet-500",
  proposal_approved: "bg-emerald-500",
  proposal_rejected: "bg-rose-500",
  edit_blocked: "bg-orange-500",
  ai_resumed: "bg-indigo-400",
  node_activated: "bg-indigo-500",
  node_status: "bg-sky-500",
  criterion_marked: "bg-emerald-500",
  criterion_verified: "bg-teal-500",
  permission_requested: "bg-fuchsia-400",
  permission_decided: "bg-fuchsia-600",
  reviewed: "bg-emerald-500",
  change: "bg-amber-500",
  hook_error: "bg-rose-600",
};

/** How the AI got here: prompts, proposals, your approvals, activations, edits and completions, in order. */
export function TimelinePanel({ graph, onSelect }: { graph: ExportedGraph; onSelect: (id: string) => void }) {
  const [session, setSession] = useState("");
  const all = useMemo(() => buildTimeline(graph), [graph]);
  const entries = useMemo(() => filterBySession(graph, all, session), [graph, all, session]);

  if (all.length === 0) return <Empty>Nothing has happened yet.</Empty>;
  return (
    <div className="space-y-3">
      <label className="flex items-center gap-2 text-xs text-zinc-500">
        Session
        <select
          value={session}
          onChange={(e) => setSession(e.target.value)}
          aria-label="Filter by session"
          className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        >
          <option value="">All sessions</option>
          {graph.sessions.map((s) => <option key={s.id} value={s.id}>{s.id.slice(0, 16)}</option>)}
        </select>
        <span>{entries.length} event(s)</span>
      </label>
      {entries.length === 0 ? (
        <Empty>No events for this session.</Empty>
      ) : (
        <ol className="relative space-y-0.5 border-l border-zinc-200 pl-4 dark:border-zinc-800">
          {entries.map((e) => (
            <li key={e.key} className="relative">
              <span className={cx("absolute -left-[21px] top-2 size-2.5 rounded-full ring-2 ring-white dark:ring-zinc-900", DOT[e.kind])} aria-hidden />
              <button
                type="button"
                disabled={!e.target}
                onClick={() => e.target && onSelect(e.target)}
                className={cx("flex w-full items-baseline gap-2 rounded px-2 py-1 text-left text-xs", e.target ? "hover:bg-zinc-100 dark:hover:bg-zinc-800" : "cursor-default")}
              >
                <span className={cx("flex-1", e.human && "font-medium", e.kind === "hook_error" && "text-rose-600 dark:text-rose-300")}>{e.text}</span>
                {!session && e.sessionId && <span className="font-mono text-[10px] text-zinc-400" title={e.sessionId}>{e.sessionId.slice(0, 6)}</span>}
                <span className="shrink-0 text-[10px] text-zinc-400" title={e.ts}>{timeAgo(e.ts)}</span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
