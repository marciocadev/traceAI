import { describe, expect, it } from "vitest";
import { ORPHAN_ID } from "./graph";
import { buildTimeline, filterBySession } from "./timeline";
import type { ExportedGraph, GraphChange, GraphEvent, GraphNode } from "./types";

const t = (m: number) => new Date(Date.UTC(2026, 11, 6, 10, m)).toISOString();
const ev = (id: number, m: number, session_id: string | null, kind: GraphEvent["kind"], ref: string | null = null, detail: string | null = null): GraphEvent =>
  ({ id, ts: t(m), session_id, kind, ref, detail });
const node = (id: string, proposal_id: string): GraphNode => ({
  id, title: id, description: "", kind: "explicit", status: "approved", depends_on: [], acceptance: [], scope: [],
  prompt_id: "P1", proposal_id, prompt_span: null, superseded_by: null, created_at: t(0), updated_at: t(0),
});
const change = (id: string, m: number, session_id: string, node_id: string | null): GraphChange => ({
  id, node_id, attribution: node_id ? "active" : "unattributed", session_id, tool: "Edit", file: `${id}.ts`, operation: "modify", patch: "",
  before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts: t(m), has_content: false, content_skipped: null,
  out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false,
});
const graph = (over: Partial<ExportedGraph>): ExportedGraph => ({
  schema_version: 1, project_id: "p", exported_at: t(0), prompts: [], proposals: [], nodes: [], revisions: [], changes: [], sessions: [],
  active_nodes: {}, hook_errors: [], events: [], permissions: [], ...over,
});

const g = graph({
  nodes: [node("R1", "PR1"), node("R2", "PR2")],
  events: [
    ev(1, 0, "A", "session_start"),
    ev(2, 0, "A", "proposal_created", "PR1", "login"),
    ev(3, 1, null, "proposal_approved", "PR1"),
    ev(4, 2, "A", "node_activated", "R1"),
    ev(5, 2, "B", "proposal_created", "PR2", "docs"),
    ev(6, 3, null, "proposal_approved", "PR2"),
    ev(7, 6, "A", "node_status", "R1", "done"),
    ev(8, 7, null, "reviewed", "R2", "reviewed 1 change(s): C9"),
  ],
  changes: [change("C1", 4, "A", "R1"), change("C2", 4, "B", null)],
  hook_errors: [{ id: 1, event: "stop", session_id: "B", message: "boom", ts: t(5) }],
});

describe("buildTimeline", () => {
  const tl = buildTimeline(g);

  it("is chronological: events, edits and hook failures interleaved", () => {
    expect(tl.map((e) => e.key)).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "cC1", "cC2", "h1", "e7", "e8"]);
  });

  it("words each step for a human and says who acted", () => {
    const text = Object.fromEntries(tl.map((e) => [e.key, e.text]));
    expect(text["e2"]).toBe("Proposed PR1: “login”");
    expect(text["e3"]).toBe("You approved PR1");
    expect(text["e4"]).toBe("Started working on R1");
    expect(text["e7"]).toBe("Marked R1 done");
    expect(text["cC1"]).toBe("Edited C1.ts for R1");
    expect(text["cC2"]).toBe("Edited C2.ts (no requirement)");
    expect(text["h1"]).toBe("Hook stop failed: boom");
    expect(tl.filter((e) => e.human).map((e) => e.key)).toEqual(["e3", "e6", "e8"]);
  });

  it("clicking opens the node, the no-requirement bucket for stray edits, and nothing for proposals", () => {
    const target = Object.fromEntries(tl.map((e) => [e.key, e.target]));
    expect(target).toMatchObject({ e2: null, e3: null, e4: "R1", cC1: "R1", cC2: ORPHAN_ID, h1: null, e8: "R2" });
  });

  it("an empty graph has an empty timeline", () => {
    expect(buildTimeline(graph({}))).toEqual([]);
  });

  it("credits the AI, not the user, for criteria it verified, and opens the node", () => {
    const [e] = buildTimeline(graph({ events: [ev(1, 0, "A", "criterion_verified", "R1", "401 on bad password — curl: 401")] }));
    expect(e!.text).toBe("The AI verified a criterion of R1: 401 on bad password — curl: 401");
    expect(e!.human).toBe(false);
    expect(e!.target).toBe("R1");
  });

  it("marks resumed sessions", () => {
    expect(buildTimeline(graph({ events: [ev(1, 0, "A", "session_start", null, "resumed")] }))[0]!.text).toBe("Session resumed");
  });
});

describe("filterBySession", () => {
  const tl = buildTimeline(g);
  const keys = (id: string) => filterBySession(g, tl, id).map((e) => e.key);

  it("no session means everything", () => {
    expect(filterBySession(g, tl, "")).toHaveLength(tl.length);
  });

  it("keeps the session's own steps and edits", () => {
    expect(keys("A")).toEqual(expect.arrayContaining(["e1", "e2", "e4", "cC1", "e7"]));
    expect(keys("A")).not.toContain("cC2");
    expect(keys("B")).toEqual(expect.arrayContaining(["e5", "cC2", "h1"]));
  });

  it("keeps your approvals only for what that session proposed or worked on", () => {
    expect(keys("A")).toContain("e3"); // approved PR1, which A proposed
    expect(keys("A")).not.toContain("e6"); // approved PR2, B's proposal
    expect(keys("B")).toContain("e6");
    expect(keys("B")).not.toContain("e3");
  });

  it("keeps a review of a node the session proposed", () => {
    expect(keys("B")).toContain("e8"); // reviewed R2, which comes from B's PR2
    expect(keys("A")).not.toContain("e8");
  });

  it("an unknown session yields nothing", () => {
    expect(keys("Z")).toEqual([]);
  });
});
