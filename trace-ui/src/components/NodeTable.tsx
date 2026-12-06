import { EMPTY_STATS, type GraphIndex } from "../lib/graph";
import type { Sort, SortKey } from "../lib/filter";
import type { GraphNode } from "../lib/types";
import { cx } from "../lib/util";
import { Empty, StatusBadge } from "./ui";

interface Props {
  index: GraphIndex;
  nodes: GraphNode[];
  sort: Sort;
  onSort: (s: Sort) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
}

const COLUMNS: { key: SortKey; label: string; className?: string }[] = [
  { key: "id", label: "Id", className: "w-14" },
  { key: "title", label: "Requirement" },
  { key: "status", label: "Status", className: "w-28" },
  { key: "changes", label: "Changes", className: "w-20 text-right" },
  { key: "toReview", label: "To review", className: "w-24 text-right" },
  { key: "criteria", label: "Criteria", className: "w-20 text-right" },
];

/** The same nodes as the graph, as a sortable table: good for "what is still pending?". */
export function NodeTable({ index, nodes, sort, onSort, selectedId, onSelect }: Props) {
  if (nodes.length === 0) return <div className="p-6"><Empty>No requirement matches.</Empty></div>;
  const toggle = (key: SortKey) => onSort({ key, dir: sort.key === key && sort.dir === "asc" ? "desc" : "asc" });
  return (
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-sm">
        <thead className="sticky top-0 bg-zinc-50 text-left text-[11px] uppercase tracking-wider text-zinc-500 dark:bg-zinc-900 dark:text-zinc-400">
          <tr>
            {COLUMNS.map((c) => (
              <th key={c.key} scope="col" className={cx("px-3 py-2 font-semibold", c.className)} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                <button type="button" onClick={() => toggle(c.key)} className="uppercase tracking-wider hover:text-zinc-900 dark:hover:text-zinc-100">
                  {c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => {
            const s = index.statsByNode.get(n.id) ?? EMPTY_STATS;
            const met = n.acceptance.filter((c) => c.met).length;
            return (
              <tr
                key={n.id}
                onClick={() => onSelect(n.id)}
                className={cx("cursor-pointer border-t border-zinc-100 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/50", selectedId === n.id && "bg-indigo-50 dark:bg-indigo-500/10")}
                aria-selected={selectedId === n.id}
              >
                <td className="px-3 py-2 font-mono text-xs font-semibold">{n.id}</td>
                <td className="px-3 py-2">{n.title}</td>
                <td className="px-3 py-2"><StatusBadge status={n.status} /></td>
                <td className="px-3 py-2 text-right font-mono text-xs">{s.changes}</td>
                <td className={cx("px-3 py-2 text-right font-mono text-xs", s.changes - s.reviewed > 0 && "font-semibold text-sky-700 dark:text-sky-300")}>{s.changes - s.reviewed}</td>
                <td className="px-3 py-2 text-right font-mono text-xs">{n.acceptance.length ? `${met}/${n.acceptance.length}` : "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
