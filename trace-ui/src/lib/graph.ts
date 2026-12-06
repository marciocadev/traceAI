import dagre from "@dagrejs/dagre";
import { countDiff } from "./diff";
import { STATUS } from "./status";
import type { ExportedGraph, GraphChange, GraphNode, GraphProposal, GraphRevision } from "./types";

export const NODE_W = 248;
export const NODE_H = 96;
export const ORPHAN_ID = "__orphans__";

export interface NodeStats {
  changes: number;
  added: number;
  removed: number;
  files: number;
  /** Changes outside the node's declared scope. */
  outOfScope: number;
}

export interface GraphIndex {
  graph: ExportedGraph;
  nodeById: Map<string, GraphNode>;
  changesByNode: Map<string, GraphChange[]>;
  orphanChanges: GraphChange[];
  statsByNode: Map<string, NodeStats>;
  orphanStats: NodeStats;
  /** Sessions currently holding a node as their active one. */
  sessionsByNode: Map<string, string[]>;
  dependents: Map<string, string[]>;
  revisionsByNode: Map<string, GraphRevision[]>;
  pendingProposals: GraphProposal[];
}

function statsOf(changes: GraphChange[]): NodeStats {
  let added = 0;
  let removed = 0;
  for (const c of changes) {
    const d = countDiff(c.patch);
    added += d.added;
    removed += d.removed;
  }
  return {
    changes: changes.length,
    added,
    removed,
    files: new Set(changes.map((c) => c.file)).size,
    outOfScope: changes.filter((c) => c.out_of_scope).length,
  };
}

function groupBy<T>(items: T[], key: (t: T) => string | null): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    if (k === null) continue;
    (m.get(k) ?? m.set(k, []).get(k)!).push(it);
  }
  return m;
}

export function indexGraph(graph: ExportedGraph): GraphIndex {
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const changesByNode = groupBy(graph.changes, (c) => c.node_id);
  const orphanChanges = graph.changes.filter((c) => c.node_id === null);

  const statsByNode = new Map<string, NodeStats>();
  for (const [id, cs] of changesByNode) statsByNode.set(id, statsOf(cs));

  const sessionsByNode = new Map<string, string[]>();
  for (const s of graph.sessions) {
    if (s.active_node && !s.ended_at) (sessionsByNode.get(s.active_node) ?? sessionsByNode.set(s.active_node, []).get(s.active_node)!).push(s.id);
  }

  const dependents = new Map<string, string[]>();
  for (const n of graph.nodes) {
    for (const d of n.depends_on) (dependents.get(d) ?? dependents.set(d, []).get(d)!).push(n.id);
  }

  return {
    graph,
    nodeById,
    changesByNode,
    orphanChanges,
    statsByNode,
    orphanStats: statsOf(orphanChanges),
    sessionsByNode,
    dependents,
    revisionsByNode: groupBy(graph.revisions, (r) => r.node_id),
    pendingProposals: graph.proposals.filter((p) => p.status === "pending"),
  };
}

// ------------------------------------------------------------------ flow

export interface RequirementData extends Record<string, unknown> {
  node: GraphNode;
  stats: NodeStats;
  sessions: string[];
}
export interface OrphanData extends Record<string, unknown> {
  stats: NodeStats;
}

export interface FlowNodeSpec {
  id: string;
  type: "requirement" | "orphan";
  position: { x: number; y: number };
  data: RequirementData | OrphanData;
  selected: boolean;
}
export interface FlowEdgeSpec {
  id: string;
  source: string;
  target: string;
  animated: boolean;
  dashed: boolean;
}

export const EMPTY_STATS: NodeStats = { changes: 0, added: 0, removed: 0, files: 0, outOfScope: 0 };

/** Lays the requirement DAG out left→right (dependencies on the left) plus the "no requirement" node below. */
export function buildFlow(
  idx: GraphIndex,
  opts: { showInactive: boolean; selectedId: string | null },
): { nodes: FlowNodeSpec[]; edges: FlowEdgeSpec[] } {
  const visible = idx.graph.nodes.filter((n) => opts.showInactive || !STATUS[n.status].inactive);
  const ids = new Set(visible.map((n) => n.id));

  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 28, ranksep: 84, marginx: 8, marginy: 8 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of visible) g.setNode(n.id, { width: NODE_W, height: NODE_H });

  const edges: FlowEdgeSpec[] = [];
  for (const n of visible) {
    for (const dep of n.depends_on) {
      if (!ids.has(dep)) continue;
      g.setEdge(dep, n.id);
      const depNode = idx.nodeById.get(dep)!;
      edges.push({
        id: `${dep}->${n.id}`,
        source: dep,
        target: n.id,
        animated: n.status === "in_progress",
        dashed: n.status === "proposed" || depNode.status === "proposed",
      });
    }
  }
  dagre.layout(g);

  let maxY = 0;
  const nodes: FlowNodeSpec[] = visible.map((n) => {
    const p = g.node(n.id);
    const position = { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 };
    maxY = Math.max(maxY, position.y + NODE_H);
    return {
      id: n.id,
      type: "requirement",
      position,
      selected: opts.selectedId === n.id,
      data: { node: n, stats: idx.statsByNode.get(n.id) ?? EMPTY_STATS, sessions: idx.sessionsByNode.get(n.id) ?? [] },
    };
  });

  nodes.push({
    id: ORPHAN_ID,
    type: "orphan",
    position: { x: 8, y: visible.length ? maxY + 72 : 8 },
    selected: opts.selectedId === ORPHAN_ID,
    data: { stats: idx.orphanStats },
  });
  return { nodes, edges };
}

// --------------------------------------------------------------- summary

export function summarize(idx: GraphIndex): Record<"total" | "inProgress" | "done" | "proposed" | "orphans" | "outOfScope", number> {
  const live = idx.graph.nodes.filter((n) => !STATUS[n.status].inactive);
  return {
    total: live.length,
    inProgress: live.filter((n) => n.status === "in_progress").length,
    done: live.filter((n) => n.status === "done").length,
    proposed: live.filter((n) => n.status === "proposed").length,
    orphans: idx.orphanChanges.length,
    outOfScope: idx.graph.changes.filter((c) => c.out_of_scope).length,
  };
}
