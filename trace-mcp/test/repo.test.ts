import { beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/store/db.js";
import { TraceError, TraceRepo } from "../src/store/repo.js";

let db: DatabaseSync;
let repo: TraceRepo;
let t = 0;
const S = "sess1";

beforeEach(() => {
  db = openDb(":memory:");
  t = 0;
  repo = new TraceRepo(db, { projectId: "proj", now: () => `2026-12-06T10:00:${String(t++).padStart(2, "0")}Z` });
});

const code = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (e) { if (e instanceof TraceError) return e.code; throw e; }
  return undefined;
};

/** Proposes a -> b (b depends on a) and approves everything. */
function seedApproved() {
  const p = repo.createProposal({
    prompt_text: "JWT login",
    session_id: S,
    new_nodes: [
      { ref: "a", title: "User model" },
      { ref: "b", title: "Login endpoint", depends_on: ["a"], acceptance: ["401 on wrong password"] },
    ],
  });
  repo.approveProposal(p.proposal_id);
  return p;
}

describe("createProposal", () => {
  it("creates proposed nodes with stable project ids and resolves refs", () => {
    const p = repo.createProposal({
      prompt_text: "x",
      session_id: S,
      new_nodes: [
        { ref: "b", title: "B", depends_on: ["a"] }, // forward ref
        { ref: "a", title: "A" },
      ],
    });
    expect(p.node_ids).toEqual({ b: "R1", a: "R2" });
    expect(repo.getNode("R1")).toMatchObject({ status: "proposed", depends_on: ["R2"], proposal_id: p.proposal_id });
    expect(repo.listProposals("pending")).toHaveLength(1);
  });

  it("keeps ids stable across prompts", () => {
    seedApproved();
    const p2 = repo.createProposal({
      prompt_text: "agora OAuth",
      session_id: S,
      new_nodes: [{ ref: "o", title: "OAuth", depends_on: ["R2"] }],
    });
    expect(p2.node_ids["o"]).toBe("R3");
    expect(p2.prompt_id).toBe("P2");
  });

  it("rejects cycles, self-dependency and unknown deps", () => {
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A", depends_on: ["b"] }, { ref: "b", title: "B", depends_on: ["a"] } ] }))).toBe("cycle");
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A", depends_on: ["a"] } ] }))).toBe("cycle");
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A", depends_on: ["R99"] } ] }))).toBe("not_found");
    // failed proposals leave nothing behind
    expect(repo.listNodes()).toHaveLength(0);
    expect(repo.listProposals()).toHaveLength(0);
  });

  it("rejects an update that would create a cycle with existing nodes", () => {
    seedApproved(); // R2 depends on R1
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S, updates: [
      { node_id: "R1", depends_on: ["R2"] } ] }))).toBe("cycle");
  });

  it("rejects empty proposals and duplicate refs", () => {
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S }))).toBe("invalid_input");
    expect(code(() => repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A" }, { ref: "a", title: "A2" } ] }))).toBe("invalid_input");
  });
});

describe("approval gate", () => {
  it("blocks activation until approved", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [{ ref: "a", title: "A" }] });
    expect(code(() => repo.activate(S, "R1"))).toBe("invalid_state");
    expect(repo.checkGate(S)).toMatchObject({ ok: false, code: "no_active_node" });
  });

  it("allows activation after approval and flips status to in_progress", () => {
    seedApproved();
    expect(repo.activate(S, "R1").status).toBe("in_progress");
    const gate = repo.checkGate(S);
    expect(gate.ok && gate.node.id).toBe("R1");
  });

  it("the model-facing setStatus cannot approve", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [{ ref: "a", title: "A" }] });
    expect(code(() => repo.setStatus("R1", "in_progress"))).toBe("invalid_state");
    expect(repo.getNode("R1")?.status).toBe("proposed");
  });

  it("refuses to approve a node whose dependency is not approved", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A" }, { ref: "b", title: "B", depends_on: ["a"] } ] });
    expect(code(() => repo.approveProposal("PR1", { nodeIds: ["R2"] }))).toBe("dependency_not_approved");
    expect(repo.getNode("R2")?.status).toBe("proposed");
  });

  it("supports partial approval; proposal settles when nothing is pending", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A" }, { ref: "b", title: "B" } ] });
    repo.approveProposal("PR1", { nodeIds: ["R1"] });
    expect(repo.getNode("R1")?.status).toBe("approved");
    expect(repo.getNode("R2")?.status).toBe("proposed");
    expect(repo.listProposals("pending")).toHaveLength(1);
    repo.rejectProposal("PR1", { nodeIds: ["R2"] });
    expect(repo.getNode("R2")?.status).toBe("rejected");
    expect(repo.listProposals()[0]).toMatchObject({ status: "approved" });
  });

  it("rejecting a node cascades to its pending dependents; all-rejected => rejected proposal", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [
      { ref: "a", title: "A" }, { ref: "b", title: "B", depends_on: ["a"] } ] });
    repo.rejectProposal("PR1", { nodeIds: ["R1"] });
    expect(repo.listNodes().map((n) => n.status)).toEqual(["rejected", "rejected"]);
    expect(repo.listProposals()[0]).toMatchObject({ status: "rejected" });
  });

  it("cannot decide a proposal twice", () => {
    seedApproved();
    expect(code(() => repo.approveProposal("PR1"))).toBe("invalid_state");
    expect(code(() => repo.rejectProposal("PR1"))).toBe("invalid_state");
  });
});

describe("amendments (updates and drops)", () => {
  it("updates take effect only after approval", () => {
    seedApproved();
    const p = repo.createProposal({ prompt_text: "renomeia", session_id: S, updates: [
      { node_id: "R1", title: "User model v2", acceptance: ["has unique email"] } ] });
    expect(repo.getNode("R1")?.title).toBe("User model");
    repo.approveProposal(p.proposal_id);
    expect(repo.getNode("R1")).toMatchObject({ title: "User model v2", acceptance: [{ text: "has unique email", met: false, met_at: null }] });
    expect(repo.exportGraph().revisions[0]).toMatchObject({ state: "applied", action: "update" });
  });

  it("supersedes a node and clears its active pointer", () => {
    seedApproved();
    repo.activate(S, "R2");
    const p = repo.createProposal({ prompt_text: "troca", session_id: S,
      new_nodes: [{ ref: "n", title: "Login via OAuth", depends_on: ["R1"] }],
      drops: [{ node_id: "R2", reason: "superseded", superseded_by: "n" }] });
    repo.approveProposal(p.proposal_id);
    expect(repo.getNode("R2")).toMatchObject({ status: "superseded", superseded_by: "R3" });
    expect(repo.getActive(S)).toBeNull();
  });

  it("refuses to drop a node that live nodes still depend on", () => {
    seedApproved(); // R2 depends on R1
    const p = repo.createProposal({ prompt_text: "x", session_id: S, drops: [{ node_id: "R1" }] });
    expect(code(() => repo.approveProposal(p.proposal_id))).toBe("has_live_dependents");
    expect(repo.getNode("R1")?.status).toBe("approved"); // rolled back
  });

  it("allows dropping a node together with its dependents", () => {
    seedApproved();
    const p = repo.createProposal({ prompt_text: "x", session_id: S, drops: [{ node_id: "R1" }, { node_id: "R2" }] });
    repo.approveProposal(p.proposal_id);
    expect(repo.listNodes().map((n) => n.status)).toEqual(["dropped", "dropped"]);
  });

  it("a done node can be reopened by activation", () => {
    seedApproved();
    repo.activate(S, "R1");
    repo.setStatus("R1", "done");
    expect(repo.activate(S, "R1").status).toBe("in_progress");
  });
});

describe("changes and attribution", () => {
  const base = { sessionId: S, tool: "Edit", file: "src/a.ts", operation: "modify", patch: "@@ -1 +1 @@\n-a\n+b\n" } as const;

  it("is unattributed when nothing is active", () => {
    seedApproved();
    const c = repo.recordChange(base);
    expect(c).toMatchObject({ node_id: null, attribution: "unattributed" });
    expect(repo.listChanges({ unattributed: true })).toHaveLength(1);
  });

  it("uses the active node, or the declared one when the model cites it", () => {
    seedApproved();
    repo.activate(S, "R1");
    expect(repo.recordChange(base)).toMatchObject({ node_id: "R1", attribution: "active" });
    expect(repo.recordChange({ ...base, nodeId: "R2" })).toMatchObject({ node_id: "R2", attribution: "declared" });
    expect(repo.listChanges({ nodeId: "R1" })).toHaveLength(1);
  });

  it("is idempotent on tool_use_id", () => {
    seedApproved();
    const a = repo.recordChange({ ...base, toolUseId: "toolu_1" });
    const b = repo.recordChange({ ...base, toolUseId: "toolu_1" });
    expect(b.id).toBe(a.id);
    expect(repo.listChanges()).toHaveLength(1);
  });

  it("annotateChange claims an unattributed change as declared", () => {
    seedApproved();
    const c = repo.recordChange(base);
    const d = repo.annotateChange(c.id, "R2", "needed by the endpoint");
    expect(d).toMatchObject({ node_id: "R2", attribution: "declared", rationale: "needed by the endpoint" });
    expect(repo.listChanges({ unattributed: true })).toHaveLength(0);
  });

  it("rejects changes for unknown nodes", () => {
    expect(code(() => repo.recordChange({ ...base, nodeId: "R42" }))).toBe("not_found");
  });
});

describe("exportGraph", () => {
  it("exports a consistent snapshot", () => {
    seedApproved();
    repo.activate(S, "R1");
    repo.recordChange({ sessionId: S, tool: "Write", file: "f.ts", operation: "create", patch: "+x" });
    const g = repo.exportGraph();
    expect(g).toMatchObject({ schema_version: 1, project_id: "proj", active_nodes: { [S]: "R1" } });
    expect(g.nodes).toHaveLength(2);
    expect(g.changes).toHaveLength(1);
    expect(g.prompts[0]?.text).toBe("JWT login");
  });
});

describe("multiple sessions", () => {
  const edit = (sessionId: string) =>
    repo.recordChange({ sessionId, tool: "Edit", file: "a.ts", operation: "modify", patch: "-a\n+b\n" });

  it("keeps the active node strictly per session", () => {
    seedApproved();
    repo.activate("A", "R1");
    repo.activate("B", "R2");
    expect(repo.getActive("A")?.id).toBe("R1");
    expect(repo.getActive("B")?.id).toBe("R2");
    expect(repo.getActive("C")).toBeNull();
  });

  it("attributes each session's edits to its own node, and an idle session's edits to nothing", () => {
    seedApproved();
    repo.activate("A", "R1");
    repo.activate("B", "R2");
    expect(edit("A")).toMatchObject({ node_id: "R1", attribution: "active" });
    expect(edit("B")).toMatchObject({ node_id: "R2", attribution: "active" });
    expect(edit("C")).toMatchObject({ node_id: null, attribution: "unattributed" });
  });

  it("gates each session independently and names the session id in the message", () => {
    seedApproved();
    repo.activate("A", "R1");
    expect(repo.checkGate("A").ok).toBe(true);
    const g = repo.checkGate("B");
    expect(g.ok).toBe(false);
    if (!g.ok) expect(g.message).toContain('session_id="B"');
  });

  it("two sessions may work on the same node; ending one leaves the other intact", () => {
    seedApproved();
    repo.activate("A", "R1");
    repo.activate("B", "R1");
    repo.endSession("A");
    expect(repo.getActive("A")).toBeNull();
    expect(repo.getActive("B")?.id).toBe("R1");
  });

  it("registers sessions (explicitly or via recorded changes) and reports them", () => {
    seedApproved();
    repo.touchSession("A", { cwd: "/p" });
    repo.activate("A", "R1");
    edit("B"); // auto-registers B
    repo.endSession("A");
    const s = Object.fromEntries(repo.listSessions().map((x) => [x.id, x]));
    expect(s["A"]).toMatchObject({ cwd: "/p", active_node: null });
    expect(s["A"]?.ended_at).not.toBeNull();
    expect(s["B"]).toMatchObject({ ended_at: null });
    // resuming reopens
    repo.touchSession("A");
    expect(repo.listSessions().find((x) => x.id === "A")?.ended_at).toBeNull();
  });

  it("dropping a node releases it from every session", () => {
    seedApproved();
    repo.activate("A", "R2");
    repo.activate("B", "R2");
    const p = repo.createProposal({ prompt_text: "x", session_id: "A", drops: [{ node_id: "R2" }] });
    repo.approveProposal(p.proposal_id);
    expect(repo.getActive("A")).toBeNull();
    expect(repo.getActive("B")).toBeNull();
  });
});

describe("change contents", () => {
  const side = (text: string | null, skipped: "binary" | "too_large" | "sensitive" | null = null) => ({ exists: text !== null || skipped !== null, text, skipped });
  const base = { sessionId: "A", tool: "Edit", file: "a.ts", operation: "modify", patch: "-a\n+b\n" } as const;

  it("stores whole-file text before/after and round-trips it exactly (compressed)", () => {
    const before = "line 1\n".repeat(5000);
    const after = before + "new action\n";
    const c = repo.recordChange({ ...base, contents: { before: side(before), after: side(after) } });
    expect(c).toMatchObject({ has_content: true, content_skipped: null });
    expect(repo.getChangeContents([c.id])[c.id]).toEqual({ before: side(before), after: side(after) });
    const raw = db.prepare("SELECT length(before_text) AS n FROM change_contents").get() as { n: number };
    expect(raw.n).toBeLessThan(before.length / 10); // zlib actually shrank it
  });

  it("keeps create/delete semantics and empty files distinct from absent ones", () => {
    const created = repo.recordChange({ ...base, operation: "create", contents: { before: side(null), after: side("") } });
    const got = repo.getChangeContents([created.id])[created.id]!;
    expect(got.before).toEqual({ exists: false, text: null, skipped: null });
    expect(got.after).toEqual({ exists: true, text: "", skipped: null });
  });

  it("flags skipped content and reports it on the change", () => {
    const c = repo.recordChange({ ...base, file: ".env", contents: { before: side(null, "sensitive"), after: side(null, "sensitive") } });
    expect(c).toMatchObject({ has_content: false, content_skipped: "sensitive" });
    expect(repo.getChangeContents([c.id])[c.id]!.after.text).toBeNull();
  });

  it("changes recorded without contents have none; unknown ids are omitted", () => {
    const c = repo.recordChange(base);
    expect(c).toMatchObject({ has_content: false, content_skipped: null });
    expect(repo.getChangeContents([c.id, "C999"])).toEqual({});
    expect(repo.listChanges()[0]!.has_content).toBe(false);
  });

  it("does not store contents twice for a replayed tool_use_id", () => {
    const input = { ...base, toolUseId: "t1", contents: { before: side("a"), after: side("b") } };
    const a = repo.recordChange(input);
    expect(repo.recordChange(input).id).toBe(a.id);
    expect((db.prepare("SELECT COUNT(*) AS n FROM change_contents").get() as { n: number }).n).toBe(1);
  });

  it("filters still work with the joined select", () => {
    seedApproved();
    repo.activate("A", "R1");
    repo.recordChange(base);
    repo.recordChange({ ...base, file: "z.ts", nodeId: "R2" });
    expect(repo.listChanges({ nodeId: "R2" }).map((c) => c.file)).toEqual(["z.ts"]);
    expect(repo.listChanges({ file: "a.ts" })).toHaveLength(1);
  });
});

describe("node scope", () => {
  const propose = (scope: string[], extra: Record<string, unknown> = {}) => {
    const p = repo.createProposal({
      prompt_text: "x", session_id: "A",
      new_nodes: [{ ref: "a", title: "Auth", scope }, { ref: "b", title: "Docs", scope: ["docs/**"] }],
      ...extra,
    });
    repo.approveProposal(p.proposal_id);
    return p;
  };
  const edit = (file: string, extra: Record<string, unknown> = {}) =>
    repo.recordChange({ sessionId: "A", tool: "Edit", file, operation: "modify", patch: "-a\n+b\n", ...extra });

  it("stores scope on proposed nodes and defaults to unrestricted", () => {
    propose(["src/auth/**"]);
    expect(repo.getNode("R1")?.scope).toEqual(["src/auth/**"]);
    repo.createProposal({ prompt_text: "y", session_id: "A", new_nodes: [{ ref: "c", title: "C" }] });
    expect(repo.getNode("R3")?.scope).toEqual([]);
  });

  it("rejects invalid globs at proposal time, leaving nothing behind", () => {
    for (const bad of ["/etc/**", "../x", ""]) {
      expect(code(() => repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "a", title: "A", scope: [bad] }] }))).toBe("invalid_input");
    }
    expect(repo.listNodes()).toHaveLength(0);
  });

  it("flags changes outside the active node's scope, not inside it", () => {
    propose(["src/auth/**"]);
    repo.activate("A", "R1");
    expect(edit("src/auth/login.ts").out_of_scope).toBe(false);
    expect(edit("infra/ci.yml")).toMatchObject({ out_of_scope: true, node_id: "R1", attribution: "active" });
    expect(repo.listChanges().map((c) => c.out_of_scope)).toEqual([false, true]);
  });

  it("applies to declared changes, and unrestricted or unattributed changes are never flagged", () => {
    propose(["src/auth/**"]);
    expect(edit("docs/readme.md", { nodeId: "R2" }).out_of_scope).toBe(false); // R2 owns docs/**
    expect(edit("src/auth/x.ts", { nodeId: "R2" }).out_of_scope).toBe(true);
    expect(edit("anything.ts").out_of_scope).toBe(false); // no active node => unattributed
    repo.createProposal({ prompt_text: "y", session_id: "A", new_nodes: [{ ref: "c", title: "Free" }] });
    repo.approveProposal("PR2");
    repo.activate("A", "R3");
    expect(edit("whatever/z.ts").out_of_scope).toBe(false); // empty scope
  });

  it("re-evaluates when a change is claimed by another node", () => {
    propose(["src/auth/**"]);
    const c = edit("docs/guide.md"); // unattributed
    expect(repo.annotateChange(c.id, "R1").out_of_scope).toBe(true);
    expect(repo.annotateChange(c.id, "R2").out_of_scope).toBe(false);
  });

  it("scope updates take effect only after approval", () => {
    propose(["src/auth/**"]);
    const p = repo.createProposal({ prompt_text: "amplia", session_id: "A", updates: [{ node_id: "R1", scope: ["src/auth/**", "infra/**"] }] });
    expect(repo.getNode("R1")?.scope).toEqual(["src/auth/**"]);
    expect(repo.exportGraph().revisions[0]?.scope).toEqual(["src/auth/**", "infra/**"]);
    repo.approveProposal(p.proposal_id);
    expect(repo.getNode("R1")?.scope).toEqual(["src/auth/**", "infra/**"]);
    repo.activate("A", "R1");
    expect(edit("infra/ci.yml").out_of_scope).toBe(false);
  });

  it("an update that omits scope leaves it alone; an empty scope lifts the restriction", () => {
    propose(["src/auth/**"]);
    repo.approveProposal(repo.createProposal({ prompt_text: "t", session_id: "A", updates: [{ node_id: "R1", title: "Auth v2" }] }).proposal_id);
    expect(repo.getNode("R1")?.scope).toEqual(["src/auth/**"]);
    repo.approveProposal(repo.createProposal({ prompt_text: "t", session_id: "A", updates: [{ node_id: "R1", scope: [] }] }).proposal_id);
    expect(repo.getNode("R1")?.scope).toEqual([]);
  });
});

describe("review marks", () => {
  const edit = (file: string, nodeId?: string) =>
    repo.recordChange({ sessionId: "A", tool: "Edit", file, operation: "modify", patch: "-a\n+b\n", nodeId });
  const reviewedIds = () => repo.listChanges().filter((c) => c.reviewed_at).map((c) => c.id);

  it("new changes start unreviewed", () => {
    seedApproved();
    expect(edit("a.ts", "R1").reviewed_at).toBeNull();
  });

  it("marks and unmarks, reporting only what actually changed", () => {
    seedApproved();
    const [a, b] = [edit("a.ts", "R1"), edit("b.ts", "R1")];
    expect(repo.setReviewed([a.id], true)).toEqual({ updated: 1 });
    expect(reviewedIds()).toEqual([a.id]);
    expect(repo.setReviewed([a.id, b.id], true)).toEqual({ updated: 1 }); // a already was
    expect(repo.setReviewed([a.id], false)).toEqual({ updated: 1 });
    expect(reviewedIds()).toEqual([b.id]);
    expect(repo.setReviewed([a.id], false)).toEqual({ updated: 0 });
  });

  it("keeps the original timestamp when marked twice", () => {
    seedApproved();
    const a = edit("a.ts", "R1");
    repo.setReviewed([a.id], true);
    const first = repo.listChanges()[0]!.reviewed_at;
    repo.setReviewed([a.id], true);
    expect(repo.listChanges()[0]!.reviewed_at).toBe(first);
  });

  it("is all-or-nothing: one unknown id aborts everything", () => {
    seedApproved();
    const a = edit("a.ts", "R1");
    expect(code(() => repo.setReviewed([a.id, "C999"], true))).toBe("not_found");
    expect(reviewedIds()).toEqual([]);
    expect(code(() => repo.setReviewed([], true))).toBe("invalid_input");
  });

  it("reviewNode marks only that node's pending changes", () => {
    seedApproved();
    const a = edit("a.ts", "R1");
    const b = edit("b.ts", "R1");
    const c = edit("c.ts", "R2");
    repo.setReviewed([a.id], true);
    expect(repo.reviewNode("R1")).toEqual({ updated: 1 });
    expect(reviewedIds()).toEqual([a.id, b.id]);
    expect(repo.reviewNode("R1")).toEqual({ updated: 0 });
    expect(repo.listChanges({ nodeId: "R2" })[0]!.reviewed_at).toBeNull();
    expect(c.id).toBeTruthy();
    expect(code(() => repo.reviewNode("R99"))).toBe("not_found");
  });

  it("a new change after a review leaves the node with pending work again", () => {
    seedApproved();
    edit("a.ts", "R1");
    repo.reviewNode("R1");
    expect(repo.listChanges({ nodeId: "R1" }).every((c) => c.reviewed_at)).toBe(true);
    edit("a.ts", "R1");
    const mine = repo.listChanges({ nodeId: "R1" });
    expect(mine.filter((c) => c.reviewed_at)).toHaveLength(1);
    expect(mine.filter((c) => !c.reviewed_at)).toHaveLength(1);
  });

  it("the mark survives re-attribution and reaches the export", () => {
    seedApproved();
    const c = edit("a.ts");
    repo.setReviewed([c.id], true);
    repo.annotateChange(c.id, "R2");
    expect(repo.exportGraph().changes[0]).toMatchObject({ node_id: "R2" });
    expect(repo.exportGraph().changes[0]!.reviewed_at).not.toBeNull();
  });
});

describe("acceptance criteria", () => {
  const withCriteria = (opts: { criteriaMode?: "block" | "warn"; criteriaVerifier?: "ai" | "user" } = {}) => {
    repo = new TraceRepo(openDb(":memory:"), { projectId: "p", ...opts });
    const p = repo.createProposal({
      prompt_text: "login", session_id: S,
      new_nodes: [{ ref: "a", title: "Login", acceptance: ["401 on wrong password", "token expires in 15 min"] }, { ref: "b", title: "Docs" }],
    });
    repo.approveProposal(p.proposal_id);
  };

  it("starts unmet", () => {
    withCriteria();
    expect(repo.getNode("R1")?.acceptance).toEqual([
      { text: "401 on wrong password", met: false, met_at: null },
      { text: "token expires in 15 min", met: false, met_at: null },
    ]);
  });

  it("marks and unmarks one criterion, keeping the first timestamp", () => {
    withCriteria();
    const first = repo.setCriterion("R1", 0, true).acceptance[0]!;
    expect(first).toMatchObject({ met: true });
    expect(first.met_at).not.toBeNull();
    expect(repo.setCriterion("R1", 0, true).acceptance[0]!.met_at).toBe(first.met_at);
    expect(repo.getNode("R1")!.acceptance[1]!.met).toBe(false);
    expect(repo.setCriterion("R1", 0, false).acceptance[0]).toEqual({ text: "401 on wrong password", met: false, met_at: null });
  });

  it("rejects unknown nodes, out-of-range indexes and frozen nodes", () => {
    withCriteria();
    expect(code(() => repo.setCriterion("R9", 0, true))).toBe("not_found");
    expect(code(() => repo.setCriterion("R1", 2, true))).toBe("invalid_input");
    expect(code(() => repo.setCriterion("R1", -1, true))).toBe("invalid_input");
    expect(code(() => repo.setCriterion("R2", 0, true))).toBe("invalid_input"); // no criteria at all
    repo.approveProposal(repo.createProposal({ prompt_text: "x", session_id: S, drops: [{ node_id: "R2", reason: "gone" }] }).proposal_id);
    expect(code(() => repo.setCriterion("R2", 0, true))).toBe("invalid_state");
  });

  it("done is refused while criteria are unmet, naming them and who can fix it (user-only project)", () => {
    withCriteria({ criteriaVerifier: "user" });
    repo.setCriterion("R1", 1, true);
    let msg = "";
    try {
      repo.setStatus("R1", "done");
    } catch (e) {
      msg = (e as Error).message;
      expect((e as { code: string }).code).toBe("criteria_unmet");
    }
    expect(msg).toContain('[1] "401 on wrong password"');
    expect(msg).not.toContain("token expires");
    expect(msg).toContain("trace accept R1 1");
    expect(repo.getNode("R1")!.status).toBe("approved");
  });

  it("by default the refusal tells the AI to check the criteria itself", () => {
    withCriteria();
    try {
      repo.setStatus("R1", "done");
      expect.fail("should refuse");
    } catch (e) {
      expect((e as Error).message).toContain("criterion_verify");
      expect((e as Error).message).not.toContain("trace accept");
    }
  });

  it("the AI verifies criteria with evidence, then done goes through", () => {
    withCriteria();
    repo.activate(S, "R1");
    const n = repo.verifyCriterion("R1", 0, "  npm test auth: 401 returned  ", S);
    expect(n.acceptance[0]).toMatchObject({ met: true, met_by: "ai", evidence: "npm test auth: 401 returned" });
    expect(n.acceptance[0]!.met_at).not.toBeNull();
    repo.verifyCriterion("R1", 1, "jwt exp = iat + 900", S);
    expect(repo.setStatus("R1", "done", S).status).toBe("done");
    const ev = repo.listEvents().filter((e) => e.kind === "criterion_verified");
    expect(ev.map((e) => [e.ref, e.session_id])).toEqual([["R1", S], ["R1", S]]);
    expect(ev[0]!.detail).toContain("401 on wrong password");
  });

  it("the user can untick what the AI verified, and keeps their own ticks", () => {
    withCriteria();
    repo.verifyCriterion("R1", 0, "checked", S);
    expect(repo.setCriterion("R1", 0, false).acceptance[0]).toEqual({ text: "401 on wrong password", met: false, met_at: null });
    repo.setCriterion("R1", 1, true);
    const kept = repo.verifyCriterion("R1", 1, "again", S).acceptance[1]!;
    expect(kept).toMatchObject({ met_by: "user" }); // already met by the user: not overwritten
    expect(kept.evidence).toBeUndefined();
  });

  it("refuses AI verification without evidence, on unworkable nodes, or when the project reserves it to the user", () => {
    withCriteria();
    expect(code(() => repo.verifyCriterion("R1", 0, "   ", S))).toBe("invalid_input");
    expect(code(() => repo.verifyCriterion("R1", 5, "x", S))).toBe("invalid_input");
    const p = repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [{ ref: "c", title: "Later", acceptance: ["x"] }] });
    expect(code(() => repo.verifyCriterion("R3", 0, "x", S))).toBe("invalid_state"); // still proposed
    expect(p.proposal_id).toBe("PR2");
    withCriteria({ criteriaVerifier: "user" });
    expect(code(() => repo.verifyCriterion("R1", 0, "x", S))).toBe("forbidden");
  });

  it("done works once every criterion is met, and for nodes without criteria", () => {
    withCriteria();
    repo.setCriterion("R1", 0, true);
    repo.setCriterion("R1", 1, true);
    expect(repo.setStatus("R1", "done").status).toBe("done");
    expect(repo.setStatus("R2", "done").status).toBe("done");
  });

  it("in_progress never needs criteria", () => {
    withCriteria();
    expect(repo.setStatus("R1", "in_progress").status).toBe("in_progress");
  });

  it("warn mode lets done through", () => {
    withCriteria({ criteriaMode: "warn" });
    expect(repo.setStatus("R1", "done").status).toBe("done");
  });

  it("an approved edit keeps the met state of unchanged criteria and resets new ones", () => {
    withCriteria();
    repo.setCriterion("R1", 0, true);
    const p = repo.createProposal({
      prompt_text: "tweak", session_id: S,
      updates: [{ node_id: "R1", acceptance: ["401 on wrong password", "token expires in 10 min", "audit log"] }],
    });
    expect(repo.getNode("R1")!.acceptance.map((c) => c.met)).toEqual([true, false]); // nothing changes before approval
    repo.approveProposal(p.proposal_id);
    expect(repo.getNode("R1")!.acceptance.map((c) => [c.text, c.met])).toEqual([
      ["401 on wrong password", true],
      ["token expires in 10 min", false],
      ["audit log", false],
    ]);
  });

  it("migration v8 turns the old plain-string criteria into unmet ones", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-mig-"));
    try {
      const file = join(dir, "graph.db");
      const first = openDb(file);
      const r = new TraceRepo(first, { projectId: "p" });
      r.approveProposal(r.createProposal({ prompt_text: "x", session_id: S, new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B" }] }).proposal_id);
      // Put the database back in its v7 shape: criteria as plain strings, version 7.
      first.exec(`UPDATE nodes SET acceptance = '["first","second"]' WHERE id = 'R1'`);
      first.exec("DROP INDEX changes_commit; ALTER TABLE changes DROP COLUMN commit_sha; ALTER TABLE changes DROP COLUMN author_ambiguous; DROP TABLE events; DROP TABLE permission_requests; ALTER TABLE sessions DROP COLUMN mode; ALTER TABLE sessions DROP COLUMN agent"); // later migrations re-add it
      first.exec("PRAGMA user_version = 7");
      first.close();
      const upgraded = new TraceRepo(openDb(file), { projectId: "p" });
      expect(upgraded.getNode("R1")!.acceptance).toEqual([
        { text: "first", met: false, met_at: null },
        { text: "second", met: false, met_at: null },
      ]);
      expect(upgraded.getNode("R2")!.acceptance).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("event timeline", () => {
  const kinds = (r: TraceRepo) => r.listEvents().map((e) => [e.kind, e.session_id, e.ref]);
  let r: TraceRepo;
  beforeEach(() => {
    r = new TraceRepo(openDb(":memory:"), { projectId: "p", criteriaMode: "warn" });
  });

  it("records the whole path prompt -> proposal -> approval -> activation -> done, in order, with sessions", () => {
    r.touchSession("S1");
    const { proposal_id } = r.createProposal({ prompt_text: "do it", session_id: "S1", new_nodes: [{ ref: "a", title: "A" }] });
    r.approveProposal(proposal_id);
    r.activate("S1", "R1");
    r.setStatus("R1", "done", "S1");
    r.endSession("S1");
    expect(kinds(r)).toEqual([
      ["session_start", "S1", null],
      ["proposal_created", "S1", "PR1"],
      ["proposal_approved", null, "PR1"], // the user's act: no session
      ["node_activated", "S1", "R1"],
      ["node_status", "S1", "R1"],
      ["session_end", "S1", null],
    ]);
    expect(r.listEvents()[1]!.detail).toBe("do it");
    expect(r.listEvents()[4]!.detail).toBe("done");
    const ts = r.listEvents().map((e) => e.ts);
    expect([...ts].sort()).toEqual(ts);
    expect(r.exportGraph().events).toHaveLength(6);
  });

  it("records rejections, criteria and reviews as human events", () => {
    r.createProposal({ prompt_text: "p", session_id: "S", new_nodes: [{ ref: "a", title: "A", acceptance: ["works"] }] });
    r.approveProposal("PR1");
    r.setCriterion("R1", 0, true);
    r.setCriterion("R1", 0, true); // idempotent: no second event
    r.recordChange({ sessionId: "S", tool: "Edit", file: "a.ts", operation: "create", patch: "+x\n", nodeId: "R1" });
    r.reviewNode("R1");
    r.reviewNode("R1"); // nothing left to review: no event
    r.createProposal({ prompt_text: "q", session_id: "S", new_nodes: [{ ref: "b", title: "B" }] });
    r.rejectProposal("PR2");
    const e = r.listEvents().filter((x) => x.session_id === null);
    expect(e.map((x) => x.kind)).toEqual(["proposal_approved", "criterion_marked", "reviewed", "proposal_rejected"]);
    expect(e[1]!.detail).toBe("met: works");
  });

  it("a refused action leaves no event, and a resumed session is logged as resumed", () => {
    expect(() => r.activate("S", "R9")).toThrow();
    r.createProposal({ prompt_text: "p", session_id: "S", new_nodes: [{ ref: "a", title: "A" }] });
    expect(() => r.activate("S", "R1")).toThrow(); // not approved yet
    expect(r.listEvents().map((x) => x.kind)).toEqual(["proposal_created"]);
    r.touchSession("S");
    r.touchSession("S"); // heartbeat only
    r.endSession("S");
    r.touchSession("S");
    expect(r.listEvents().filter((x) => x.kind === "session_start").map((x) => x.detail)).toEqual([null, "resumed"]);
  });
});

describe("approving with unticked criteria", () => {
  let r: TraceRepo;
  beforeEach(() => {
    r = new TraceRepo(openDb(":memory:"), { projectId: "p" });
    r.createProposal({ prompt_text: "p", session_id: "S", new_nodes: [{ ref: "a", title: "A", acceptance: ["one", "two", "three"] }, { ref: "b", title: "B", acceptance: ["x"] }] });
  });

  it("removes the unticked criteria from the node being approved, and logs it", () => {
    r.approveProposal("PR1", { dropCriteria: { R1: [1] } });
    expect(r.getNode("R1")!.acceptance.map((c) => c.text)).toEqual(["one", "three"]);
    expect(r.getNode("R2")!.acceptance.map((c) => c.text)).toEqual(["x"]);
    expect(r.listEvents().find((e) => e.kind === "proposal_approved")!.detail).toBe("R1: 1 criterion removed");
  });

  it("may drop every criterion, leaving a node with none", () => {
    r.approveProposal("PR1", { dropCriteria: { R2: [0] } });
    expect(r.getNode("R2")!.acceptance).toEqual([]);
  });

  it("refuses a bad index or a node that is not being approved, changing nothing", () => {
    expect(() => r.approveProposal("PR1", { dropCriteria: { R1: [3] } })).toThrow(/no criterion 4/);
    expect(() => r.approveProposal("PR1", { nodeIds: ["R1"], dropCriteria: { R2: [0] } })).toThrow(/not a new node being approved/);
    expect(() => r.approveProposal("PR1", { dropCriteria: { R9: [0] } })).toThrow();
    expect(r.getNode("R1")!.status).toBe("proposed");
    expect(r.getNode("R1")!.acceptance).toHaveLength(3);
  });
});
