import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { runBridge, runBridgeContent } from "../src/cli/bridge-core.js";

let repo: TraceRepo;
beforeEach(() => {
  repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
  repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B", depends_on: ["a"] }] });
});

describe("bridge", () => {
  it("exports the graph", () => {
    const r = runBridge(repo, { op: "export" });
    expect(r.ok && r.data.nodes).toHaveLength(2);
  });

  it("approves partially and returns the fresh graph", () => {
    const r = runBridge(repo, { op: "approve", args: { proposalId: "PR1", nodeIds: ["R1"] } });
    expect(r.ok && r.data.nodes.map((n) => n.status)).toEqual(["approved", "proposed"]);
  });

  it("rejects and surfaces domain errors as data", () => {
    const bad = runBridge(repo, { op: "approve", args: { proposalId: "PR1", nodeIds: ["R2"] } });
    expect(bad).toMatchObject({ ok: false, error: { code: "dependency_not_approved" } });
    const ok = runBridge(repo, { op: "reject", args: { proposalId: "PR1" } });
    expect(ok.ok && ok.data.proposals[0]?.status).toBe("rejected");
  });

  it("assigns an orphan change to a node", () => {
    runBridge(repo, { op: "approve", args: { proposalId: "PR1" } });
    const c = repo.recordChange({ sessionId: "A", tool: "Edit", file: "f.ts", operation: "modify", patch: "x" });
    const r = runBridge(repo, { op: "assign_change", args: { changeId: c.id, nodeId: "R2" } });
    expect(r.ok && r.data.changes[0]).toMatchObject({ node_id: "R2", attribution: "declared" });
  });

  it("flags a manual assignment that lands outside the node's scope", () => {
    repo.createProposal({ prompt_text: "y", session_id: "A", new_nodes: [{ ref: "s", title: "Scoped", scope: ["src/**"] }] });
    runBridge(repo, { op: "approve", args: { proposalId: "PR1" } });
    runBridge(repo, { op: "approve", args: { proposalId: "PR2" } });
    const c = repo.recordChange({ sessionId: "A", tool: "Edit", file: "infra/x.yml", operation: "modify", patch: "x" });
    const r = runBridge(repo, { op: "assign_change", args: { changeId: c.id, nodeId: "R3" } });
    expect(r.ok && r.data.changes[0]).toMatchObject({ node_id: "R3", out_of_scope: true });
  });

  it("reviews changes and whole nodes through the bridge", () => {
    runBridge(repo, { op: "approve", args: { proposalId: "PR1" } });
    const [a, b] = ["a.ts", "b.ts"].map((file) =>
      repo.recordChange({ sessionId: "A", tool: "Edit", file, operation: "modify", patch: "x", nodeId: "R1" }));
    const one = runBridge(repo, { op: "review", args: { changeIds: [a!.id], reviewed: true } });
    expect(one.ok && one.data.changes.map((c) => c.reviewed_at !== null)).toEqual([true, false]);
    const all = runBridge(repo, { op: "review_node", args: { nodeId: "R1" } });
    expect(all.ok && all.data.changes.every((c) => c.reviewed_at !== null)).toBe(true);
    const undo = runBridge(repo, { op: "review", args: { changeIds: [b!.id], reviewed: false } });
    expect(undo.ok && undo.data.changes.map((c) => c.reviewed_at !== null)).toEqual([true, false]);
  });

  it("marks acceptance criteria through the bridge", () => {
    repo.createProposal({ prompt_text: "y", session_id: "A", new_nodes: [{ ref: "c", title: "C", acceptance: ["x", "y"] }] });
    runBridge(repo, { op: "approve", args: { proposalId: "PR2" } });
    const r = runBridge(repo, { op: "criterion", args: { nodeId: "R3", index: 1, met: true } });
    expect(r.ok && r.data.nodes.find((n) => n.id === "R3")!.acceptance.map((c) => c.met)).toEqual([false, true]);
    expect(runBridge(repo, { op: "criterion", args: { nodeId: "R3", index: 5, met: true } })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(runBridge(repo, { op: "criterion", args: { nodeId: "R3", index: -1, met: true } })).toMatchObject({ ok: false });
  });

  it("surfaces review errors as data", () => {
    expect(runBridge(repo, { op: "review", args: { changeIds: ["C9"], reviewed: true } })).toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(runBridge(repo, { op: "review", args: { changeIds: [], reviewed: true } })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(runBridge(repo, { op: "review_node", args: { nodeId: "R42" } })).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("rejects malformed requests and unknown ops", () => {
    expect(runBridge(repo, { op: "drop_tables" })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(runBridge(repo, { op: "approve", args: {} })).toMatchObject({ ok: false });
  });
});

describe("bridge change_content", () => {
  it("returns stored contents and rejects bad requests", () => {
    const c = repo.recordChange({
      sessionId: "A", tool: "Write", file: "f.ts", operation: "create", patch: "+x",
      contents: { before: { exists: false, text: null, skipped: null }, after: { exists: true, text: "x\n", skipped: null } },
    });
    const r = runBridgeContent(repo, { op: "change_content", args: { changeIds: [c.id, "C99"] } });
    expect(r.ok && Object.keys(r.contents)).toEqual([c.id]);
    expect(r.ok && r.contents[c.id]!.after.text).toBe("x\n");
    expect(runBridgeContent(repo, { op: "change_content", args: { changeIds: [] } })).toMatchObject({ ok: false });
    expect(runBridgeContent(repo, { op: "export" })).toMatchObject({ ok: false });
  });
});

