import { describe, expect, it } from "vitest";
import { parseDiff, countDiff } from "./diff";
import { buildFlow, indexGraph, ORPHAN_ID, reviewState, summarize, suspectsOf } from "./graph";
import type { ExportedGraph, GraphChange, GraphNode } from "./types";

const T = "2026-12-06T10:00:00Z";
const node = (id: string, status: GraphNode["status"], depends_on: string[] = []): GraphNode => ({
  id, title: `Node ${id}`, description: "", kind: "explicit", status, depends_on, acceptance: [], scope: [],
  prompt_id: "P1", proposal_id: "PR1", prompt_span: null, superseded_by: null, created_at: T, updated_at: T,
});
const change = (id: string, node_id: string | null, patch = "@@ -1 +1 @@\n-a\n+b\n+c\n"): GraphChange => ({
  id, node_id, attribution: node_id ? "active" : "unattributed", session_id: "S", tool: "Edit", file: `f${id}.ts`,
  operation: "modify", patch, before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts: T, has_content: true, content_skipped: null, out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false,
});
const graph = (over: Partial<ExportedGraph> = {}): ExportedGraph => ({
  schema_version: 1, project_id: "p", exported_at: T, prompts: [], proposals: [], nodes: [], revisions: [],
  changes: [], sessions: [], active_nodes: {}, hook_errors: [], events: [], permissions: [], ...over,
});

describe("parseDiff", () => {
  it("numbers lines and classifies them", () => {
    const lines = parseDiff("--- a/x\n+++ b/x\n@@ -3,2 +3,3 @@\n ctx\n-old\n+new1\n+new2\n");
    expect(lines.map((l) => l.kind)).toEqual(["meta", "meta", "hunk", "ctx", "del", "add", "add"]);
    expect(lines[3]).toMatchObject({ oldNo: 3, newNo: 3, text: "ctx" });
    expect(lines[4]).toMatchObject({ oldNo: 4, newNo: null });
    expect(lines[6]).toMatchObject({ newNo: 5 });
  });

  it("treats placeholders and no-newline markers as notes, and counts only real changes", () => {
    expect(parseDiff("(binary file; content not diffed)\n--- a/x\n+++ b/x\n").map((l) => l.kind)).toEqual(["note", "meta", "meta"]);
    expect(parseDiff("@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n").at(-1)?.kind).toBe("note");
    expect(countDiff("--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n")).toEqual({ added: 2, removed: 1 });
  });

  it("does not mistake a removed line starting with '--' for a header", () => {
    expect(countDiff("@@ -1,2 +1,1 @@\n--- not a header\n+x\n")).toEqual({ added: 1, removed: 1 });
  });
});

describe("indexGraph / buildFlow", () => {
  const g = graph({
    nodes: [node("R1", "done"), node("R2", "in_progress", ["R1"]), node("R3", "proposed", ["R2"]), node("R4", "rejected")],
    changes: [change("C1", "R1"), change("C2", "R2"), change("C3", "R2"), change("C4", null)],
    sessions: [
      { id: "A", cwd: null, started_at: T, last_seen_at: T, ended_at: null, active_node: "R2", mode: "gated", agent: null },
      { id: "B", cwd: null, started_at: T, last_seen_at: T, ended_at: T, active_node: "R2", mode: "gated", agent: null },
    ],
  });
  const idx = indexGraph(g);

  it("aggregates changes per node and isolates orphans", () => {
    expect(idx.statsByNode.get("R2")).toEqual({ changes: 2, added: 4, removed: 2, files: 2, outOfScope: 0, reviewed: 0 });
    expect(idx.orphanChanges.map((c) => c.id)).toEqual(["C4"]);
    expect(idx.dependents.get("R1")).toEqual(["R2"]);
  });

  it("tracks review progress per node, overall and in the flow filter", () => {
    const done = { ...change("C1", "R1"), reviewed_at: T };
    const idx2 = indexGraph(graph({
      nodes: [node("R1", "in_progress"), node("R2", "approved")],
      changes: [done, change("C2", "R1"), { ...change("C3", "R2"), reviewed_at: T }],
    }));
    expect(idx2.statsByNode.get("R1")).toMatchObject({ changes: 2, reviewed: 1 });
    expect(summarize(idx2)).toMatchObject({ changes: 3, unreviewed: 1 });
    expect(idx2.changeById.get("C2")?.id).toBe("C2");
    const dim = (only: boolean) =>
      Object.fromEntries(buildFlow(idx2, { showInactive: false, selectedId: null, onlyUnreviewed: only }).nodes.map((n) => [n.id, (n.data as { dimmed: boolean }).dimmed]));
    expect(dim(false)).toMatchObject({ R1: false, R2: false });
    expect(dim(true)).toMatchObject({ R1: false, R2: true }); // R2 has nothing left to review
  });

  it("flags done nodes with no code or unmet criteria, and nothing else", () => {
    const withCriteria = (n: GraphNode, met: boolean): GraphNode => ({ ...n, acceptance: [{ text: "x", met, met_at: met ? T : null }] });
    const none = { changes: 0 };
    const some = { changes: 2 };
    expect(suspectsOf(node("R1", "done"), none)).toEqual(["no_changes"]);
    expect(suspectsOf(node("R1", "done"), some)).toEqual([]);
    expect(suspectsOf(withCriteria(node("R1", "done"), false), some)).toEqual(["criteria_unmet"]);
    expect(suspectsOf(withCriteria(node("R1", "done"), false), none)).toEqual(["no_changes", "criteria_unmet"]);
    expect(suspectsOf(withCriteria(node("R1", "done"), true), some)).toEqual([]);
    // not claimed as finished yet: nothing to doubt
    for (const s of ["approved", "in_progress", "proposed", "dropped"] as const) expect(suspectsOf(node("R1", s), none)).toEqual([]);
    // a constraint legitimately produces no code, but its criteria still count
    expect(suspectsOf({ ...node("R1", "done"), kind: "constraint" }, none)).toEqual([]);
    expect(suspectsOf(withCriteria({ ...node("R1", "done"), kind: "constraint" }, false), none)).toEqual(["criteria_unmet"]);
  });

  it("counts suspect nodes and dims the rest when filtering", () => {
    const idx3 = indexGraph(graph({
      nodes: [node("R1", "done"), node("R2", "done"), node("R3", "in_progress")],
      changes: [change("C1", "R2")],
    }));
    expect(summarize(idx3).suspect).toBe(1);
    const dim = Object.fromEntries(
      buildFlow(idx3, { showInactive: false, selectedId: null, onlySuspect: true }).nodes.map((n) => [n.id, (n.data as { dimmed: boolean }).dimmed]),
    );
    expect(dim).toMatchObject({ R1: false, R2: true, R3: true });
  });

  it("classifies review state", () => {
    expect(reviewState({ changes: 0, reviewed: 0 })).toBe("none");
    expect(reviewState({ changes: 3, reviewed: 0 })).toBe("pending");
    expect(reviewState({ changes: 3, reviewed: 2 })).toBe("partial");
    expect(reviewState({ changes: 3, reviewed: 3 })).toBe("done");
  });

  it("counts out-of-scope changes per node and overall", () => {
    const flagged = indexGraph(graph({
      nodes: [node("R1", "in_progress")],
      changes: [change("C1", "R1"), { ...change("C2", "R1"), out_of_scope: true }, { ...change("C3", null), out_of_scope: false }],
    }));
    expect(flagged.statsByNode.get("R1")?.outOfScope).toBe(1);
    expect(summarize(flagged).outOfScope).toBe(1);
  });

  it("counts only open sessions as working on a node", () => {
    expect(idx.sessionsByNode.get("R2")).toEqual(["A"]);
  });

  it("hides inactive nodes unless asked, and always adds the orphan node", () => {
    const hidden = buildFlow(idx, { showInactive: false, selectedId: null });
    expect(hidden.nodes.map((n) => n.id)).toEqual(["R1", "R2", "R3", ORPHAN_ID]);
    expect(buildFlow(idx, { showInactive: true, selectedId: null }).nodes.map((n) => n.id)).toContain("R4");
  });

  it("lays dependencies out to the left and puts the orphan node below everything", () => {
    const { nodes, edges } = buildFlow(idx, { showInactive: false, selectedId: "R2" });
    const pos = Object.fromEntries(nodes.map((n) => [n.id, n.position]));
    expect(pos["R1"]!.x).toBeLessThan(pos["R2"]!.x);
    expect(pos["R2"]!.x).toBeLessThan(pos["R3"]!.x);
    expect(pos[ORPHAN_ID]!.y).toBeGreaterThan(Math.max(pos["R1"]!.y, pos["R2"]!.y, pos["R3"]!.y));
    expect(edges.map((e) => e.id)).toEqual(["R1->R2", "R2->R3"]);
    expect(edges.find((e) => e.id === "R2->R3")).toMatchObject({ dashed: true });
    expect(edges.find((e) => e.id === "R1->R2")).toMatchObject({ animated: true, dashed: false });
    expect(nodes.find((n) => n.id === "R2")?.selected).toBe(true);
  });

  it("draws a 'same files' edge between nodes that changed the same file without depending on each other", () => {
    const g2 = indexGraph(graph({
      nodes: [node("R2", "done"), node("R6", "done"), node("R7", "done", ["R6"])],
      changes: [{ ...change("C4", "R2"), file: "lambda/h.ts" }, { ...change("C10", "R6"), file: "lambda/h.ts" }, { ...change("C12", "R7"), file: "lambda/h.ts" }],
    }));
    expect(g2.overlaps).toEqual([
      { from: "R2", to: "R6", files: ["lambda/h.ts"] },
      { from: "R2", to: "R7", files: ["lambda/h.ts"] },
    ]); // R6 -> R7 is a declared dependency: no overlap edge
    const { edges } = buildFlow(g2, { showInactive: false, selectedId: null });
    expect(edges.filter((e) => e.kind === "overlap").map((e) => e.id)).toEqual(["R2~>R6", "R2~>R7"]);
    expect(edges.find((e) => e.id === "R6->R7")).toMatchObject({ kind: "depends" });
  });

  it("drops edges to hidden nodes and survives an empty graph", () => {
    const only = indexGraph(graph({ nodes: [node("R1", "rejected"), node("R2", "approved", ["R1"])] }));
    expect(buildFlow(only, { showInactive: false, selectedId: null }).edges).toEqual([]);
    expect(buildFlow(indexGraph(graph()), { showInactive: false, selectedId: null }).nodes).toHaveLength(1);
  });

  it("summarizes live nodes", () => {
    expect(summarize(idx)).toEqual({ total: 3, inProgress: 1, done: 1, proposed: 1, orphans: 1, outOfScope: 0, unreviewed: 4, changes: 4, suspect: 0 });
  });
});
