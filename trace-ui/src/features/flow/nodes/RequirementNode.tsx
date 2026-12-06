import { memo } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { reviewState, SUSPECT_LABEL, type RequirementData } from "../../../lib/graph";
import { STATUS } from "../../../lib/status";
import { cx } from "../../../lib/util";
import { KindTag, StatusBadge } from "../../../components/ui";

export type RequirementFlowNode = Node<RequirementData, "requirement">;

function RequirementNode({ data, selected }: NodeProps<RequirementFlowNode>) {
  const { node, stats, sessions, dimmed, suspects } = data;
  const style = STATUS[node.status];
  const review = reviewState(stats);
  const metCriteria = node.acceptance.filter((c) => c.met).length;
  return (
    <div
      className={cx(
        "h-24 w-62 rounded-xl border-2 bg-white px-3 py-2 shadow-xs transition-shadow dark:bg-zinc-900",
        style.border,
        node.kind === "implicit" && "bg-[repeating-linear-gradient(135deg,transparent_0_8px,rgb(0_0_0/0.03)_8px_16px)]",
        selected && "ring-3 ring-indigo-500/40",
        style.inactive && "opacity-60",
        dimmed && "opacity-30",
      )}
    >
      <Handle type="target" position={Position.Left} className="size-2.5! border-0! bg-zinc-400!" />
      <div className="flex items-center gap-1.5">
        <span className="font-mono text-xs font-bold text-zinc-500 dark:text-zinc-400">{node.id}</span>
        <StatusBadge status={node.status} />
        <KindTag kind={node.kind} />
        <div className="ml-auto flex items-center gap-1">
        {suspects.length > 0 && (
          <span
            title={suspects.map((s) => SUSPECT_LABEL[s]).join("; ")}
            className="rounded bg-amber-100 px-1.5 font-mono text-[10px] font-semibold text-amber-800 dark:bg-amber-400/15 dark:text-amber-300"
          >
            ⚠ {suspects.includes("no_changes") ? "no code" : "unmet"}
          </span>
        )}
        {node.acceptance.length > 0 && (
          <span
            title={`${metCriteria} of ${node.acceptance.length} acceptance criteria met`}
            className={cx(
              "rounded px-1.5 font-mono text-[10px] font-semibold",
              metCriteria === node.acceptance.length
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300"
                : "bg-zinc-100 text-zinc-700 dark:bg-zinc-700/50 dark:text-zinc-300",
            )}
          >
            ☑{metCriteria}/{node.acceptance.length}
          </span>
        )}
        {review !== "none" && (
          <span
            title={`${stats.reviewed} of ${stats.changes} diffs reviewed`}
            className={cx(
              "rounded px-1.5 font-mono text-[10px] font-semibold",
              review === "done"
                ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-300"
                : "bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300",
            )}
          >
            {review === "done" ? "✓ " : ""}{stats.reviewed}/{stats.changes}
          </span>
        )}
        {sessions.length > 0 && (
          <span title={`Active session: ${sessions.join(", ")}`} className="flex items-center gap-1 text-[10px] text-indigo-600 dark:text-indigo-300">
            <span className="size-2 animate-pulse rounded-full bg-indigo-500" />
            {sessions.length > 1 ? sessions.length : ""}
          </span>
        )}
        </div>
      </div>
      <p className={cx("mt-1 line-clamp-2 text-[13px] font-medium leading-snug", style.inactive && "line-through")}>{node.title}</p>
      <p className="mt-1 font-mono text-[11px] text-zinc-500 dark:text-zinc-400">
        {stats.changes === 0 ? (
          "no changes"
        ) : (
          <>
            {stats.changes} chg. · {stats.files} files · <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>{" "}
            <span className="text-rose-600 dark:text-rose-400">−{stats.removed}</span>
            {stats.outOfScope > 0 && (
              <span className="ml-1.5 font-semibold text-amber-600 dark:text-amber-400" title={`${stats.outOfScope} change(s) outside this requirement's scope`}>
                ⚠ {stats.outOfScope} out
              </span>
            )}
          </>
        )}
      </p>
      <Handle type="source" position={Position.Right} className="size-2.5! border-0! bg-zinc-400!" />
    </div>
  );
}

export default memo(RequirementNode);
