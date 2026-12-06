import { EMPTY_STATS, type GraphIndex, type NodeStats } from "./graph";
import { STATUS } from "./status";
import type { GraphNode, NodeStatus } from "./types";

export type NodeKind = GraphNode["kind"];

export interface NodeFilter {
  /** Space-separated terms; every term must match the id, title, description or a file the node touched. */
  query: string;
  status: NodeStatus | "";
  kind: NodeKind | "";
  /** A session that worked on the node (edited it or has it active). */
  session: string;
  /** Only nodes with diffs you have not reviewed. */
  pendingReview: boolean;
  /** Only nodes that generated no code. */
  noChanges: boolean;
}

export const EMPTY_FILTER: NodeFilter = { query: "", status: "", kind: "", session: "", pendingReview: false, noChanges: false };

export const isFilterActive = (f: NodeFilter): boolean =>
  f.query.trim() !== "" || f.status !== "" || f.kind !== "" || f.session !== "" || f.pendingReview || f.noChanges;

const terms = (q: string): string[] => q.toLowerCase().split(/\s+/).filter(Boolean);

const statsOf = (idx: GraphIndex, id: string): NodeStats => idx.statsByNode.get(id) ?? EMPTY_STATS;

function sessionsOf(idx: GraphIndex, nodeId: string): Set<string> {
  const s = new Set((idx.changesByNode.get(nodeId) ?? []).map((c) => c.session_id));
  for (const id of idx.sessionsByNode.get(nodeId) ?? []) s.add(id);
  return s;
}

export function matchNode(idx: GraphIndex, node: GraphNode, f: NodeFilter): boolean {
  const stats = statsOf(idx, node.id);
  if (f.status && node.status !== f.status) return false;
  if (f.kind && node.kind !== f.kind) return false;
  if (f.session && !sessionsOf(idx, node.id).has(f.session)) return false;
  if (f.pendingReview && stats.changes === stats.reviewed) return false;
  if (f.noChanges && stats.changes !== 0) return false;
  const ts = terms(f.query);
  if (ts.length === 0) return true;
  const files = (idx.changesByNode.get(node.id) ?? []).map((c) => c.file);
  const haystack = [node.id, node.title, node.description, ...files].join("\n").toLowerCase();
  return ts.every((t) => haystack.includes(t));
}

/** The "no requirement" bucket only answers queries about files, sessions and review: it has no status or kind. */
export function matchOrphans(idx: GraphIndex, f: NodeFilter): boolean {
  if (f.status || f.kind || f.noChanges) return false;
  const stats = idx.orphanStats;
  if (f.pendingReview && stats.changes === stats.reviewed) return false;
  if (f.session && !idx.orphanChanges.some((c) => c.session_id === f.session)) return false;
  const ts = terms(f.query);
  if (ts.length === 0) return true;
  const haystack = ["no requirement", ...idx.orphanChanges.map((c) => c.file)].join("\n").toLowerCase();
  return ts.every((t) => haystack.includes(t));
}

/** Ids of the nodes that pass the filter, or null when no filter is set (so callers can skip dimming). */
export function matchingIds(idx: GraphIndex, f: NodeFilter): Set<string> | null {
  if (!isFilterActive(f)) return null;
  return new Set(idx.graph.nodes.filter((n) => matchNode(idx, n, f)).map((n) => n.id));
}

export type SortKey = "id" | "title" | "status" | "changes" | "toReview" | "criteria";
export interface Sort {
  key: SortKey;
  dir: "asc" | "desc";
}

const STATUS_ORDER: NodeStatus[] = ["proposed", "approved", "in_progress", "done", "dropped", "superseded", "rejected"];
const idNum = (id: string): number => Number(id.replace(/\D/g, "")) || 0;

export function sortNodes(idx: GraphIndex, nodes: GraphNode[], sort: Sort): GraphNode[] {
  const value = (n: GraphNode): number | string => {
    const s = statsOf(idx, n.id);
    switch (sort.key) {
      case "id": return idNum(n.id);
      case "title": return n.title.toLowerCase();
      case "status": return STATUS_ORDER.indexOf(n.status);
      case "changes": return s.changes;
      case "toReview": return s.changes - s.reviewed;
      case "criteria": return n.acceptance.length === 0 ? -1 : n.acceptance.filter((c) => c.met).length / n.acceptance.length;
    }
  };
  const sign = sort.dir === "asc" ? 1 : -1;
  return [...nodes].sort((a, b) => {
    const [x, y] = [value(a), value(b)];
    const c = typeof x === "string" ? x.localeCompare(y as string) : x - (y as number);
    return c !== 0 ? sign * c : idNum(a.id) - idNum(b.id); // ties keep the creation order
  });
}

/** Nodes shown in the list: filtered, hiding dropped/rejected/superseded unless asked for (or filtered by status). */
export function listNodes(idx: GraphIndex, f: NodeFilter, sort: Sort, showInactive: boolean): GraphNode[] {
  const base = idx.graph.nodes.filter((n) => (showInactive || f.status !== "" || !STATUS[n.status].inactive) && matchNode(idx, n, f));
  return sortNodes(idx, base, sort);
}

/** "/" or Ctrl/Cmd+K focuses the search, unless the user is already typing somewhere. */
export function isSearchShortcut(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }, typing: boolean): boolean {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") return true;
  return !typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === "/";
}
