import type { GraphHookError } from "../lib/types";
import { timeAgo } from "../lib/util";
import { Empty } from "./ui";

/** Hooks fail open, so each row here is a stretch of work that may be missing from the graph. */
export function HookErrorsPanel({ errors }: { errors: GraphHookError[] }) {
  if (errors.length === 0) return <Empty>No hook failures on record.</Empty>;
  return (
    <div className="space-y-3">
      <p className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-900 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
        A hook failed while Claude Code kept working, so some edits may be missing or misattributed. Fix the cause, then clear the list with{" "}
        <code className="font-mono">trace errors --clear</code> in your terminal. To make a failing <code className="font-mono">PreToolUse</code>{" "}
        block the edit instead, set <code className="font-mono">TRACE_STRICT=1</code>.
      </p>
      <ul className="space-y-2">
        {[...errors].reverse().map((e) => (
          <li key={e.id} className="space-y-1 rounded-lg border border-zinc-200 p-3 text-xs dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-zinc-500 dark:text-zinc-400">
              <span className="font-mono font-semibold text-rose-700 dark:text-rose-300">{e.event}</span>
              {e.session_id && <span className="truncate font-mono" title={e.session_id}>{e.session_id.slice(0, 12)}</span>}
              <span title={e.ts}>{timeAgo(e.ts)}</span>
            </div>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-700 dark:text-zinc-300">{e.message}</pre>
          </li>
        ))}
      </ul>
    </div>
  );
}
