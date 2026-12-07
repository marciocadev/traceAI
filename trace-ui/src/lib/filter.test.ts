import { describe, expect, it } from "vitest";
import { EMPTY_FILTER, isFilterActive, isSearchShortcut, listNodes, matchingIds, matchNode, matchOrphans, sortNodes, type NodeFilter, type Sort } from "./filter";
import { indexGraph } from "./graph";
import type { ExportedGraph, GraphChange, GraphNode } from "./types";

const T = "2026-12-06T10:00:00Z";
const node = (id: string, title: string, status: GraphNode["status"], over: Partial<GraphNode> = {}): GraphNode => ({
  id, title, description: "", kind: "explicit", status, depends_on: [], acceptance: [], scope: [],
  prompt_id: "P1", proposal_id: "PR1", prompt_span: null, superseded_by: null, created_at: T, updated_at: T, ...over,
});
const change = (id: string, node_id: string | null, file: string, over: Partial<GraphChange> = {}): GraphChange => ({
  id, node_id, attribution: node_id ? "active" : "unattributed", session_id: "A", tool: "Edit", file, operation: "modify",
  patch: "@@ -1 +1 @@\n-a\n+b\n", before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts: T, has_content: true,
  content_skipped: null, out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false, ...over,
});

const graph: ExportedGraph = {
  schema_version: 1, project_id: "p", exported_at: T, hook_errors: [], permissions: [], active_nodes: {},
  prompts: [
    { id: "P1", text: "login", session_id: "A", created_at: T },
  ],
  proposals: [
    { id: "PR1", prompt_id: "P1", status: "approved", created_at: T, decided_at: T },
  ],
  revisions: [],
  events: [],
  sessions: [{ id: "B", cwd: null, started_at: T, last_seen_at: T, ended_at: null, active_node: "R3", mode: "gated", agent: null }],
  nodes: [
    node("R1", "Login endpoint", "done", { description: "returns a JWT" }),
    node("R2", "User model", "in_progress", { kind: "implicit" }),
    node("R3", "Docs", "approved"),
    node("R10", "Rate limit", "dropped"),
  ],
  changes: [
    change("C1", "R1", "src/auth/login.ts", { reviewed_at: T }),
    change("C2", "R2", "src/auth/user.ts"),
    change("C3", "R2", "src/db/schema.sql", { session_id: "B" }),
    change("C4", null, "package.json"),
  ],
};
const idx = indexGraph(graph);
const ids = (f: Partial<NodeFilter>) => [...(matchingIds(idx, { ...EMPTY_FILTER, ...f }) ?? [])].sort();

describe("search", () => {
  it("matches id, title, description and touched files, case-insensitively", () => {
    expect(ids({ query: "r2" })).toEqual(["R2"]);
    expect(ids({ query: "LOGIN" })).toEqual(["R1"]);
    expect(ids({ query: "jwt" })).toEqual(["R1"]);
    expect(ids({ query: "auth/" })).toEqual(["R1", "R2"]); // "everything that touched auth/"
    expect(ids({ query: "schema.sql" })).toEqual(["R2"]);
  });

  it("every term must match, in any order", () => {
    expect(ids({ query: "auth user" })).toEqual(["R2"]);
    expect(ids({ query: "user auth" })).toEqual(["R2"]);
    expect(ids({ query: "login docs" })).toEqual([]);
  });

  it("is a plain substring match: \"r1\" also finds R10, \"r10\" does not find R1", () => {
    expect(ids({ query: "r1" })).toEqual(["R1", "R10"]); // plain substring, like any search box
    expect(ids({ query: "r10" })).toEqual(["R10"]);
  });

  it("an empty or whitespace query is no filter", () => {
    expect(matchingIds(idx, EMPTY_FILTER)).toBeNull();
    expect(matchingIds(idx, { ...EMPTY_FILTER, query: "   " })).toBeNull();
    expect(isFilterActive({ ...EMPTY_FILTER, query: "  " })).toBe(false);
  });
});

describe("filters", () => {
  it("status, kind and the combination", () => {
    expect(ids({ status: "done" })).toEqual(["R1"]);
    expect(ids({ kind: "implicit" })).toEqual(["R2"]);
    expect(ids({ status: "in_progress", kind: "implicit" })).toEqual(["R2"]);
    expect(ids({ status: "done", kind: "implicit" })).toEqual([]);
  });

  it("session: nodes it proposed, edited, acted on or holds as active", () => {
    expect(ids({ session: "A" })).toEqual(["R1", "R10", "R2", "R3"]); // A's prompt P1 proposed R1, R2, R3, R10
    expect(ids({ session: "B" })).toEqual(["R2", "R3"]); // C3 edited R2; R3 is B's active node

    // A constraint with no code: proposed by session C, marked done by session D. Before, no session filter showed it.
    const g: ExportedGraph = {
      ...graph,
      prompts: [...graph.prompts, { id: "P2", text: "keep the API", session_id: "C", created_at: T }],
      proposals: [...graph.proposals, { id: "PR2", prompt_id: "P2", status: "approved", created_at: T, decided_at: T }],
      nodes: [...graph.nodes, node("R11", "Do not change the public API", "done", { kind: "constraint", prompt_id: "P2", proposal_id: "PR2" })],
      events: [{ id: 1, ts: T, session_id: "D", kind: "node_status", ref: "R11", detail: "done" }],
    };
    const gi = indexGraph(g);
    const in_ = (session: string, kind: NodeFilter["kind"] = "") => [...(matchingIds(gi, { ...EMPTY_FILTER, session, kind }) ?? [])].sort();
    expect(in_("C")).toEqual(["R11"]);
    expect(in_("D")).toEqual(["R11"]);
    expect(in_("C", "constraint")).toEqual(["R11"]);
    expect(in_("A", "constraint")).toEqual([]);
  });

  it("pending review and no changes", () => {
    expect(ids({ pendingReview: true })).toEqual(["R2"]); // R1 is fully reviewed, R3/R10 have nothing
    expect(ids({ noChanges: true })).toEqual(["R10", "R3"]);
  });

  it("filters combine with the search", () => {
    expect(ids({ query: "auth", pendingReview: true })).toEqual(["R2"]);
  });
});

describe("the no-requirement bucket", () => {
  it("answers file, session and review queries, and ignores status/kind filters", () => {
    expect(matchOrphans(idx, { ...EMPTY_FILTER, query: "package.json" })).toBe(true);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, query: "auth" })).toBe(false);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, session: "A" })).toBe(true);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, session: "B" })).toBe(false);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, pendingReview: true })).toBe(true);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, status: "done" })).toBe(false);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, kind: "explicit" })).toBe(false);
    expect(matchOrphans(idx, { ...EMPTY_FILTER, noChanges: true })).toBe(false);
  });
});

describe("list and sorting", () => {
  const asc = (key: Sort["key"]): Sort => ({ key, dir: "asc" });
  const order = (sort: Sort) => sortNodes(idx, graph.nodes, sort).map((n) => n.id);

  it("sorts ids numerically, not alphabetically (R10 after R3)", () => {
    expect(order(asc("id"))).toEqual(["R1", "R2", "R3", "R10"]);
    expect(order({ key: "id", dir: "desc" })).toEqual(["R10", "R3", "R2", "R1"]);
  });

  it("sorts by status lifecycle, title, changes and what is left to review", () => {
    expect(order(asc("status"))).toEqual(["R3", "R2", "R1", "R10"]); // approved, in progress, done, dropped
    expect(order(asc("title"))).toEqual(["R3", "R1", "R10", "R2"]); // Docs, Login, Rate, User
    expect(order({ key: "changes", dir: "desc" })).toEqual(["R2", "R1", "R3", "R10"]);
    expect(order({ key: "toReview", dir: "desc" })[0]).toBe("R2");
  });

  it("sorts by criteria progress, nodes without criteria last when descending", () => {
    const g = indexGraph({ ...graph, nodes: [
      node("R1", "a", "done", { acceptance: [{ text: "x", met: true, met_at: T }, { text: "y", met: false, met_at: null }] }),
      node("R2", "b", "done", { acceptance: [{ text: "x", met: true, met_at: T }] }),
      node("R3", "c", "done"),
    ] });
    expect(sortNodes(g, g.graph.nodes, { key: "criteria", dir: "desc" }).map((n) => n.id)).toEqual(["R2", "R1", "R3"]);
  });

  it("ties keep creation order whatever the direction", () => {
    const tied = [graph.nodes[3]!, graph.nodes[2]!]; // R10 and R3 both have no changes
    expect(sortNodes(idx, tied, { key: "changes", dir: "asc" }).map((n) => n.id)).toEqual(["R3", "R10"]);
    expect(sortNodes(idx, tied, { key: "changes", dir: "desc" }).map((n) => n.id)).toEqual(["R3", "R10"]);
  });

  it("hides dropped/rejected unless shown or filtered by that status", () => {
    const f = EMPTY_FILTER;
    expect(listNodes(idx, f, asc("id"), false).map((n) => n.id)).toEqual(["R1", "R2", "R3"]);
    expect(listNodes(idx, f, asc("id"), true).map((n) => n.id)).toEqual(["R1", "R2", "R3", "R10"]);
    expect(listNodes(idx, { ...f, status: "dropped" }, asc("id"), false).map((n) => n.id)).toEqual(["R10"]);
  });
});

describe("matchNode", () => {
  it("matches a single node directly", () => {
    expect(matchNode(idx, graph.nodes[0]!, { ...EMPTY_FILTER, query: "login" })).toBe(true);
    expect(matchNode(idx, graph.nodes[1]!, { ...EMPTY_FILTER, query: "login" })).toBe(false);
  });
});

describe("search shortcut", () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, altKey: false, ...mods });
  it("/ focuses the search unless the user is already typing", () => {
    expect(isSearchShortcut(key("/"), false)).toBe(true);
    expect(isSearchShortcut(key("/"), true)).toBe(false);
  });
  it("Ctrl/Cmd+K works even while typing", () => {
    expect(isSearchShortcut(key("k", { ctrlKey: true }), true)).toBe(true);
    expect(isSearchShortcut(key("K", { metaKey: true }), false)).toBe(true);
  });
  it("ignores other keys and modified slashes", () => {
    expect(isSearchShortcut(key("a"), false)).toBe(false);
    expect(isSearchShortcut(key("/", { ctrlKey: true }), false)).toBe(false);
    expect(isSearchShortcut(key("k"), false)).toBe(false);
  });
});

describe("session labels", () => {
  it("marks audit-only sessions and names their agent", async () => {
    const { sessionOption, agentOf } = await import("./sessions");
    const audit = { id: "codex-mcp-client-7f3a91c2", cwd: null, started_at: T, last_seen_at: T, ended_at: null, active_node: null, mode: "audit" as const, agent: "codex-mcp-client 0.98.0" };
    expect(sessionOption(audit)).toBe("codex-mcp-cl · codex-mcp-client (audit)");
    expect(agentOf(audit)).toBe("codex-mcp-client");
    expect(sessionOption({ ...audit, id: "abc", mode: "gated", agent: null })).toBe("abc");
    expect(agentOf({ ...audit, mode: "gated", agent: null })).toBe("Claude Code");
    expect(agentOf({ ...audit, mode: "gated", agent: "grok-build 3.1.0" })).toBe("grok-build");
  });
});
