import { memo } from "react";
import type { Node, NodeProps } from "@xyflow/react";
import type { OrphanData } from "../../../lib/graph";
import { cx } from "../../../lib/util";

export type OrphanFlowNode = Node<OrphanData, "orphan">;

/** The "AI did something I did not ask for" bucket: every change with no requirement node. */
function OrphanNode({ data, selected }: NodeProps<OrphanFlowNode>) {
  const { stats, dimmed } = data;
  const clean = stats.changes === 0;
  return (
    <div
      className={cx(
        "h-24 w-62 rounded-xl border-2 px-3 py-2",
        clean
          ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-200"
          : "border-rose-400 bg-rose-50 text-rose-900 dark:border-rose-500/60 dark:bg-rose-500/10 dark:text-rose-100",
        selected && "ring-3 ring-indigo-500/40",
        dimmed && "opacity-30",
      )}
    >
      <p className="text-sm font-semibold">{clean ? "✓ Nothing off the plan" : `⚠ No requirement (${stats.changes})`}</p>
      <p className="mt-1 text-xs leading-snug opacity-80">
        {clean ? "Every change is tied to a node." : `${stats.files} file(s) · +${stats.added} −${stats.removed}. Did the AI do something nobody asked for?`}
      </p>
    </div>
  );
}

export default memo(OrphanNode);
