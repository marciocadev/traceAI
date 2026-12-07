import { useState } from "react";
import { parseDiff, countDiff } from "../lib/diff";
import { ATTRIBUTION_LABEL } from "../lib/status";
import type { GraphChange } from "../lib/types";
import { cx, timeAgo } from "../lib/util";
import { ReviewButton } from "./ui";

const LINE = {
  add: "bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200",
  del: "bg-rose-50 text-rose-900 dark:bg-rose-500/10 dark:text-rose-200",
  ctx: "text-zinc-700 dark:text-zinc-300",
  hunk: "bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300",
  meta: "text-zinc-400 dark:text-zinc-500",
  note: "italic text-zinc-500 dark:text-zinc-400",
} as const;
const SIGN = { add: "+", del: "−", ctx: " ", hunk: "", meta: "", note: "" } as const;

export function DiffView({ patch }: { patch: string }) {
  const lines = parseDiff(patch).filter((l) => l.kind !== "meta");
  return (
    <div className="overflow-x-auto rounded-md border border-zinc-200 bg-white font-mono text-xs leading-5 dark:border-zinc-800 dark:bg-zinc-950">
      <table className="w-full border-collapse">
        <tbody>
          {lines.map((l, i) => (
            <tr key={i} className={LINE[l.kind]}>
              <td className="w-10 select-none px-2 text-right text-zinc-400 dark:text-zinc-600">{l.oldNo ?? ""}</td>
              <td className="w-10 select-none px-2 text-right text-zinc-400 dark:text-zinc-600">{l.newNo ?? ""}</td>
              <td className="w-4 select-none text-center">{SIGN[l.kind]}</td>
              <td className="whitespace-pre pr-3">{l.text}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const OP = { create: "created", modify: "modified", delete: "deleted" } as const;

interface ChangeCardProps {
  change: GraphChange;
  defaultOpen?: boolean;
  footer?: React.ReactNode;
  /** Opens the whole-file viewer on this change. */
  onOpenEditor?: (changeId: string) => void;
  /** Marks/unmarks this change as reviewed; resolves to an error message or null. */
  onReview?: (changeId: string, reviewed: boolean) => Promise<string | null>;
}

const NO_CONTENT = {
  binary: "binary file",
  too_large: "file too large",
  sensitive: "sensitive file: content not stored",
} as const;

export function ChangeCard({ change, defaultOpen = false, footer, onOpenEditor, onReview }: ChangeCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const { added, removed } = countDiff(change.patch);
  const orphan = change.node_id === null;
  return (
    <article className={cx("rounded-lg border", orphan ? "border-rose-300 dark:border-rose-500/40" : change.out_of_scope ? "border-amber-300 dark:border-amber-500/40" : "border-zinc-200 dark:border-zinc-800")}>
      <div className="flex items-start gap-1 pr-2">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left">
        <span className="mt-0.5 text-zinc-400">{open ? "▾" : "▸"}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate font-mono text-xs font-medium" title={change.file}>{change.file}</span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
            <span className="font-mono">{change.id}</span>
            <span>{OP[change.operation]}</span>
            <span className="font-mono text-emerald-600 dark:text-emerald-400">+{added}</span>
            <span className="font-mono text-rose-600 dark:text-rose-400">−{removed}</span>
            <span>{ATTRIBUTION_LABEL[change.attribution]}</span>
            {change.out_of_scope && (
              <span className="rounded bg-amber-100 px-1.5 font-semibold text-amber-800 dark:bg-amber-400/15 dark:text-amber-300" title="This file is outside the requirement's declared scope">
                out of scope
              </span>
            )}
            {change.author_ambiguous && (
              <span className="rounded bg-amber-100 px-1.5 font-semibold text-amber-800 dark:bg-amber-400/15 dark:text-amber-300" title={change.rationale ?? "Another session was open and may have made this change"}>
                author unsure
              </span>
            )}
            {change.tool === "Bash-reconciled" && <span title="Detected at the end of the turn, outside Edit/Write">via shell</span>}
            {change.tool === "Observed" && <span title="Seen in the working tree: the agent that made it has no trace hooks (audit mode), so nothing blocked it">seen (audit)</span>}
            <span>{timeAgo(change.ts)}</span>
          </span>
        </span>
      </button>
      {onReview && (
        <div className="pt-1.5">
          <ReviewButton
            reviewed={change.reviewed_at !== null}
            onToggle={() => onReview(change.id, change.reviewed_at === null)}
            labelOn="Review"
            labelOff="✓ Reviewed"
          />
        </div>
      )}
      </div>
      {open && (
        <div className="space-y-2 border-t border-zinc-200 p-2 dark:border-zinc-800">
          <div className="flex items-start justify-between gap-2">
            {change.rationale ? <p className="px-1 text-xs text-zinc-600 dark:text-zinc-300">“{change.rationale}”</p> : <span />}
            {onOpenEditor && (
              <button
                type="button"
                disabled={!change.has_content}
                onClick={() => onOpenEditor(change.id)}
                title={change.has_content ? "Open the full file in the editor" : change.content_skipped ? NO_CONTENT[change.content_skipped] : "Full content not stored for this change"}
                className="shrink-0 rounded-md border border-zinc-300 px-2 py-0.5 text-xs font-medium hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                Open in editor ↗
              </button>
            )}
          </div>
          <DiffView patch={change.patch} />
          {footer}
        </div>
      )}
    </article>
  );
}
