import dagre from "@dagrejs/dagre";
import { fileOverlaps, type Overlap } from "@trace/overlap";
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
  /** Changes the user marked as reviewed. */
  reviewed: number;
}

export interface GraphIndex {
  graph: ExportedGraph;
  nodeById: Map<string, GraphNode>;
  changeById: Map<string, GraphChange>;
  changesByNode: Map<string, GraphChange[]>;
  orphanChanges: GraphChange[];
  statsByNode: Map<string, NodeStats>;
  orphanStats: NodeStats;
  /** Sessions currently holding a node as their active one. */
  sessionsByNode: Map<string, string[]>;
  /** Every session that touched the node: proposed or revised it, edited for it, or acted on it (activate, status, criteria). */
  workedByNode: Map<string, Set<string>>;
  dependents: Map<string, string[]>;
  revisionsByNode: Map<string, GraphRevision[]>;
  pendingProposals: GraphProposal[];
  /** Nodes touching the same files with no dependency between them (likely a missing link). */
  overlaps: Overlap[];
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
    reviewed: changes.filter((c) => c.reviewed_at !== null).length,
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

  const workedByNode = new Map<string, Set<string>>();
  const worked = (nodeId: string | null, sessionId: string | null | undefined) => {
    if (!nodeId || !sessionId) return;
    (workedByNode.get(nodeId) ?? workedByNode.set(nodeId, new Set()).get(nodeId)!).add(sessionId);
  };
  const promptSession = new Map(graph.prompts.map((p) => [p.id, p.session_id]));
  const proposalSession = new Map(graph.proposals.map((p) => [p.id, promptSession.get(p.prompt_id)]));
  for (const n of graph.nodes) worked(n.id, promptSession.get(n.prompt_id) ?? proposalSession.get(n.proposal_id));
  for (const r of graph.revisions) worked(r.node_id, proposalSession.get(r.proposal_id));
  for (const c of graph.changes) worked(c.node_id, c.session_id);
  for (const e of graph.events) if (e.ref && nodeById.has(e.ref)) worked(e.ref, e.session_id);
  for (const [nodeId, ids] of sessionsByNode) for (const id of ids) worked(nodeId, id);

  const dependents = new Map<string, string[]>();
  for (const n of graph.nodes) {
    for (const d of n.depends_on) (dependents.get(d) ?? dependents.set(d, []).get(d)!).push(n.id);
  }

  return {
    graph,
    nodeById,
    changeById: new Map(graph.changes.map((c) => [c.id, c])),
    changesByNode,
    orphanChanges,
    statsByNode,
    orphanStats: statsOf(orphanChanges),
    sessionsByNode,
    workedByNode,
    dependents,
    revisionsByNode: groupBy(graph.revisions, (r) => r.node_id),
    pendingProposals: graph.proposals.filter((p) => p.status === "pending"),
    overlaps: fileOverlaps(graph.nodes, graph.changes),
  };
}

// ------------------------------------------------------------------ flow

/**
 * Why a node marked `done` deserves a second look. This is the reverse of "no requirement":
 * the AI said the request was fulfilled, but nothing backs it up.
 */
export type Suspect = "no_changes" | "criteria_unmet";

export const SUSPECT_LABEL: Record<Suspect, string> = {
  no_changes: "done, but no code changes",
  criteria_unmet: "done, but acceptance criteria are not met",
};

/**
 * Only `done` nodes are judged. A `constraint` node may legitimately produce no code, so it is exempt from
 * the no-changes check (its criteria still count).
 */
export function suspectsOf(node: GraphNode, stats: Pick<NodeStats, "changes">): Suspect[] {
  if (node.status !== "done") return [];
  const out: Suspect[] = [];
  if (stats.changes === 0 && node.kind !== "constraint") out.push("no_changes");
  if (node.acceptance.some((c) => !c.met)) out.push("criteria_unmet");
  return out;
}

export interface RequirementData extends Record<string, unknown> {
  node: GraphNode;
  stats: NodeStats;
  sessions: string[];
  /** Reasons this done node looks unbacked; empty for everything else. */
  suspects: Suspect[];
  /** A filter is on (review, evidence or the search bar) and this node does not match it. */
  dimmed: boolean;
}
export interface OrphanData extends Record<string, unknown> {
  stats: NodeStats;
  dimmed: boolean;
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
  /** `overlap`: not a declared dependency, only "these two changed the same files". */
  kind: "depends" | "overlap";
  /** For overlap edges: the shared files, for a tooltip/label. */
  files?: string[];
}

export const EMPTY_STATS: NodeStats = { changes: 0, added: 0, removed: 0, files: 0, outOfScope: 0, reviewed: 0 };

/** Lays the requirement DAG out left→right (dependencies on the left) plus the "no requirement" node below. */
export function buildFlow(
  idx: GraphIndex,
  opts: { showInactive: boolean; selectedId: string | null; onlyUnreviewed?: boolean; onlySuspect?: boolean; matches?: ReadonlySet<string> | null; orphansMatch?: boolean },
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
        kind: "depends",
      });
    }
  }
  for (const o of idx.overlaps) {
    if (!ids.has(o.from) || !ids.has(o.to)) continue;
    g.setEdge(o.from, o.to); // lay the later node out after the one it overlaps
    edges.push({ id: `${o.from}~>${o.to}`, source: o.from, target: o.to, animated: false, dashed: true, kind: "overlap", files: o.files });
  }
  dagre.layout(g);

  let maxY = 0;
  const nodes: FlowNodeSpec[] = visible.map((n) => {
    const p = g.node(n.id);
    const position = { x: p.x - NODE_W / 2, y: p.y - NODE_H / 2 };
    const stats = idx.statsByNode.get(n.id) ?? EMPTY_STATS;
    const suspects = suspectsOf(n, stats);
    maxY = Math.max(maxY, position.y + NODE_H);
    return {
      id: n.id,
      type: "requirement",
      position,
      selected: opts.selectedId === n.id,
      data: {
        node: n,
        stats,
        sessions: idx.sessionsByNode.get(n.id) ?? [],
        suspects,
        dimmed: (!!opts.onlyUnreviewed && stats.changes === stats.reviewed) || (!!opts.onlySuspect && suspects.length === 0) || (!!opts.matches && !opts.matches.has(n.id)),
      },
    };
  });

  nodes.push({
    id: ORPHAN_ID,
    type: "orphan",
    position: { x: 8, y: visible.length ? maxY + 72 : 8 },
    selected: opts.selectedId === ORPHAN_ID,
    data: { stats: idx.orphanStats, dimmed: (!!opts.onlyUnreviewed && idx.orphanStats.changes === idx.orphanStats.reviewed) || !!opts.onlySuspect || opts.orphansMatch === false },
  });
  return { nodes, edges };
}

// --------------------------------------------------------------- summary

export function summarize(idx: GraphIndex): Record<"total" | "inProgress" | "done" | "proposed" | "orphans" | "outOfScope" | "unreviewed" | "changes" | "suspect", number> {
  const live = idx.graph.nodes.filter((n) => !STATUS[n.status].inactive);
  return {
    total: live.length,
    inProgress: live.filter((n) => n.status === "in_progress").length,
    done: live.filter((n) => n.status === "done").length,
    proposed: live.filter((n) => n.status === "proposed").length,
    orphans: idx.orphanChanges.length,
    outOfScope: idx.graph.changes.filter((c) => c.out_of_scope).length,
    unreviewed: idx.graph.changes.filter((c) => c.reviewed_at === null).length,
    changes: idx.graph.changes.length,
    suspect: live.filter((n) => suspectsOf(n, idx.statsByNode.get(n.id) ?? EMPTY_STATS).length > 0).length,
  };
}

/** How far the user's review of a node's diffs has come. */
export type ReviewState = "none" | "pending" | "partial" | "done";

export function reviewState(stats: Pick<NodeStats, "changes" | "reviewed">): ReviewState {
  if (stats.changes === 0) return "none";
  if (stats.reviewed === stats.changes) return "done";
  return stats.reviewed === 0 ? "pending" : "partial";
}
