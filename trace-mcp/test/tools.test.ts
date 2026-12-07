import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { createServer } from "../src/server.js";

let repo: TraceRepo;
let client: Client;

beforeEach(async () => {
  repo = new TraceRepo(openDb(":memory:"), { projectId: "proj" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(repo).connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
});

async function call(name: string, args: Record<string, unknown>) {
  const r = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  const text = r.content[0]!.text;
  return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
}

describe("MCP tools", () => {
  it("lists the expected tools and the graph resource", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["change_annotate", "changes_list", "criterion_verify", "graph_amend", "graph_create", "graph_get", "node_activate", "node_set_status", "permission_prompt"],
    );
    expect(names).not.toContain("node_approve");
    // Approving, rejecting and reviewing diffs are the user's acts: no tool may expose them, under any name.
    // (Checking acceptance criteria is the AI's job by default: criterion_verify, with evidence.)
    expect(names.filter((n) => /approv|review|reject|accept|\bmet\b/i.test(n))).toEqual([]);
    expect((await client.listResources()).resources.map((r) => r.uri)).toContain("graph://current");
  });

  it("graph_create makes a pending proposal and refuses activation until approved", async () => {
    const r = await call("graph_create", {
      prompt_text: "JWT login",
      new_nodes: [
        { ref: "a", title: "User model" },
        { ref: "b", title: "Login endpoint", depends_on: ["a"] },
      ],
    });
    expect(r.data).toMatchObject({ proposal_id: "PR1", node_ids: { a: "R1", b: "R2" } });

    const blocked = await call("node_activate", { node_id: "R1" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toMatch(/invalid_state.*approve/s);

    // The model has no way to approve: setting status is refused too.
    expect((await call("node_set_status", { node_id: "R1", status: "in_progress" })).isError).toBe(true);
    // And "approved" is not even a valid value for the tool.
    expect((await call("node_set_status", { node_id: "R1", status: "approved" })).isError).toBe(true);

    repo.approveProposal("PR1"); // human step, outside MCP
    const ok = await call("node_activate", { node_id: "R1" });
    expect(ok.data).toMatchObject({ id: "R1", status: "in_progress" });
  });

  it("node_set_status(done) is refused with the pending criteria listed, and works after the user marks them", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A", acceptance: ["one", "two"] }] });
    repo.approveProposal("PR1");
    const refused = await call("node_set_status", { node_id: "R1", status: "done" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^criteria_unmet:/);
    expect(refused.text).toContain('[1] "one"');
    expect(refused.text).toContain('[2] "two"');
    const progress = await call("node_set_status", { node_id: "R1", status: "in_progress" });
    expect(progress.data.criteria).toEqual({ met: 0, total: 2 });
    expect(progress.data.unmet_criteria).toEqual(["[1] one", "[2] two"]);
    repo.setCriterion("R1", 0, true); // the user, outside MCP
    repo.setCriterion("R1", 1, true);
    const done = await call("node_set_status", { node_id: "R1", status: "done" });
    expect(done.data).toMatchObject({ status: "done", criteria: { met: 2, total: 2 } });
    expect(done.data.unmet_criteria).toBeUndefined();
  });

  it("returns domain errors as readable tool errors", async () => {
    const r = await call("graph_create", {
      prompt_text: "x",
      new_nodes: [{ ref: "a", title: "A", depends_on: ["a"] }],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^cycle:/);
  });

  it("rejects malformed input via the schema", async () => {
    const r = await call("graph_create", { prompt_text: "x", new_nodes: [] });
    expect(r.isError).toBe(true);
  });

  it("graph_amend updates an existing node only after approval", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }] });
    repo.approveProposal("PR1");
    const r = await call("graph_amend", { prompt_text: "renomeia", updates: [{ node_id: "R1", title: "A2" }] });
    expect(r.data.proposal_id).toBe("PR2");
    expect(repo.getNode("R1")?.title).toBe("A");
    repo.approveProposal("PR2");
    expect(repo.getNode("R1")?.title).toBe("A2");
  });

  it("graph_get, changes_list and change_annotate work together", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B", depends_on: ["a"] }] });
    repo.approveProposal("PR1");
    await call("node_activate", { node_id: "R1", session_id: "sess-A" });

    // what the hook will do
    const attributed = repo.recordChange({ sessionId: "sess-A", tool: "Edit", file: "a.ts", operation: "modify", patch: "-x\n+y\n+z\n" });
    expect(attributed.node_id).toBe("R1");

    const g = await call("graph_get", {});
    expect(g.data.active_node).toMatchObject({ id: "R1" });
    expect(g.data.nodes).toHaveLength(2);

    const sub = await call("graph_get", { node_id: "R2" });
    expect(sub.data.dependencies.map((d: { id: string }) => d.id)).toEqual(["R1"]);

    const list = await call("changes_list", { node_id: "R1" });
    expect(list.data[0]).toMatchObject({ added: 2, removed: 1 });
    expect(list.data[0].patch).toBeUndefined();
    expect((await call("changes_list", { include_patch: true })).data[0].patch).toContain("+z");

    const stray = repo.recordChange({ sessionId: "other", tool: "Write", file: "z.ts", operation: "create", patch: "+q" });
    expect(stray.attribution).toBe("unattributed"); // other session has no active node
    const re = await call("change_annotate", { change_id: stray.id, node_id: "R2", rationale: "needed" });
    expect(re.data).toMatchObject({ node_id: "R2", attribution: "declared", rationale: "needed" });
  });

  it("binds the first explicit session id to the process for later calls", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B" }], session_id: "sess-A" });
    repo.approveProposal("PR1");
    const r = await call("node_activate", { node_id: "R1" }); // no session_id
    expect(r.data).toMatchObject({ session_id: "sess-A" });
    expect(repo.getActive("sess-A")?.id).toBe("R1");
    expect(repo.getActive("mcp-default")).toBeNull();
    expect(repo.listSessions().map((s) => s.id)).toContain("sess-A");
  });

  it("warns when it has never seen a session id", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }] });
    repo.approveProposal("PR1");
    const r = await call("node_activate", { node_id: "R1" });
    expect(r.data.warning).toMatch(/session_id/);
  });

  it("two MCP processes (two sessions) keep separate bindings on one database", async () => {
    const [a2, b2] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(a2);
    const other = new Client({ name: "test2", version: "0" });
    await other.connect(b2);

    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B" }], session_id: "sess-A" });
    repo.approveProposal("PR1");
    await other.callTool({ name: "node_activate", arguments: { node_id: "R2", session_id: "sess-B" } });
    await call("node_activate", { node_id: "R1" });
    expect(repo.getActive("sess-A")?.id).toBe("R1");
    expect(repo.getActive("sess-B")?.id).toBe("R2");
  });

  it("accepts a scope on nodes, rejects bad globs, and shows the scope on activation", async () => {
    const bad = await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A", scope: ["/abs/**"] }] });
    expect(bad.isError).toBe(true);
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A", scope: ["src/auth/**"] }] });
    repo.approveProposal("PR1");
    const r = await call("node_activate", { node_id: "R1", session_id: "s" });
    expect(r.data.scope).toEqual(["src/auth/**"]);
    const g = await call("graph_get", {});
    expect(g.data.nodes[0].scope).toEqual(["src/auth/**"]);
  });

  it("graph_amend can propose a scope change", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A", scope: ["src/**"] }] });
    repo.approveProposal("PR1");
    const r = await call("graph_amend", { prompt_text: "amplia", updates: [{ node_id: "R1", scope: ["src/**", "infra/**"] }] });
    expect(r.isError).toBe(false);
    repo.approveProposal("PR2");
    expect(repo.getNode("R1")?.scope).toEqual(["src/**", "infra/**"]);
  });

  it("graph://current exports the full graph", async () => {
    await call("graph_create", { prompt_text: "p", new_nodes: [{ ref: "a", title: "A" }] });
    const res = await client.readResource({ uri: "graph://current" });
    const g = JSON.parse((res.contents[0] as { text: string }).text);
    expect(g).toMatchObject({ schema_version: 1, project_id: "proj" });
    expect(g.nodes).toHaveLength(1);
  });

  it("criterion_verify records the evidence, and done follows", async () => {
    const r = await call("graph_create", { prompt_text: "login", session_id: "S", new_nodes: [{ ref: "a", title: "Login", acceptance: ["401 on bad password"] }] });
    repo.approveProposal(r.data.proposal_id);
    await call("node_activate", { node_id: "R1", session_id: "S" });
    const refused = await call("node_set_status", { node_id: "R1", status: "done" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("criterion_verify");
    const v = await call("criterion_verify", { node_id: "R1", criterion: 1, evidence: "curl -i: HTTP/1.1 401" });
    expect(v.data.criteria).toEqual({ met: 1, total: 1 });
    expect(repo.getNode("R1")!.acceptance[0]).toMatchObject({ met_by: "ai", evidence: "curl -i: HTTP/1.1 401" });
    expect((await call("node_set_status", { node_id: "R1", status: "done" })).data.status).toBe("done");
  });

  it("a user-only project does not offer criterion_verify", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(new TraceRepo(openDb(":memory:"), { projectId: "q", criteriaVerifier: "user" }), { criteriaVerifier: "user" }).connect(a);
    const c = new Client({ name: "t", version: "0" });
    await c.connect(b);
    expect((await c.listTools()).tools.map((t) => t.name)).not.toContain("criterion_verify");
  });

  it("permission_prompt lets trace's own tools through without asking", async () => {
    for (const name of ["mcp__trace__graph_create", "mcp__plugin_trace_trace__node_activate"]) {
      const r = await client.callTool({ name: "permission_prompt", arguments: { tool_name: name, input: { node_id: "R1" } } });
      expect(JSON.parse((r as { content: { text: string }[] }).content[0]!.text)).toEqual({ behavior: "allow", updatedInput: { node_id: "R1" } });
    }
    expect(repo.pendingPermissions()).toEqual([]);
  });

  it("permission_prompt waits for the user's answer in the app, and denies when nobody answers", async () => {
    const ask = client.callTool({ name: "permission_prompt", arguments: { tool_name: "Bash", input: { command: "npm test" } } });
    let pending = repo.pendingPermissions();
    for (let i = 0; i < 50 && pending.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      pending = repo.pendingPermissions();
    }
    expect(pending).toMatchObject([{ tool_name: "Bash", input: '{"command":"npm test"}', status: "pending" }]);
    repo.decidePermission(pending[0]!.id, true);
    const allowed = JSON.parse(((await ask) as { content: { text: string }[] }).content[0]!.text);
    expect(allowed).toEqual({ behavior: "allow", updatedInput: { command: "npm test" } });

    const ask2 = client.callTool({ name: "permission_prompt", arguments: { tool_name: "Bash", input: { command: "rm x" } } });
    while (repo.pendingPermissions().length === 0) await new Promise((r) => setTimeout(r, 20));
    repo.decidePermission(repo.pendingPermissions()[0]!.id, false, "not that");
    expect(JSON.parse(((await ask2) as { content: { text: string }[] }).content[0]!.text)).toEqual({ behavior: "deny", message: "not that" });
    expect(() => repo.decidePermission(pending[0]!.id, false)).toThrow(/already allowed/);

    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(repo, { permissionWaitMs: 50 }).connect(a);
    const quick = new Client({ name: "t", version: "0" });
    await quick.connect(b);
    const timedOut = JSON.parse(((await quick.callTool({ name: "permission_prompt", arguments: { tool_name: "WebFetch", input: {} } })) as { content: { text: string }[] }).content[0]!.text);
    expect(timedOut.behavior).toBe("deny");
    expect(repo.pendingPermissions()).toEqual([]); // expired, not left hanging in the app
  });

  it("in audit mode the server is the session: ids passed in are ignored, edits are flushed before the node changes", async () => {
    let flushes = 0;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(repo, { audit: { session: () => "codex-1", flush: () => flushes++ } }).connect(a);
    const c = new Client({ name: "codex-mcp-client", version: "1" });
    await c.connect(b);
    const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
    const created = text(await c.callTool({ name: "graph_create", arguments: { prompt_text: "x", new_nodes: [{ ref: "a", title: "A" }], session_id: "made-up" } }));
    expect(repo.exportGraph().prompts.at(-1)?.session_id).toBe("codex-1");
    repo.approveProposal(created.proposal_id);
    const act = text(await c.callTool({ name: "node_activate", arguments: { node_id: created.node_ids.a } }));
    expect(act.session_id).toBe("codex-1");
    expect(act.note).toMatch(/Audit mode/);
    expect(act.warning).toBeUndefined();
    expect(repo.getActive("codex-1")?.id).toBe(created.node_ids.a);
    await c.callTool({ name: "node_set_status", arguments: { node_id: created.node_ids.a, status: "in_progress" } });
    expect(flushes).toBe(2);
  });

  it("an audited client that passes the id of a hook-gated session follows that session from then on", async () => {
    let auditing = true;
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(repo, {
      audit: { session: () => (auditing ? "grok-mcp-1" : null), promote: (id) => (id === "conv-1" ? ((auditing = false), true) : false) },
    }).connect(a);
    const c = new Client({ name: "grok", version: "1" });
    await c.connect(b);
    const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
    const created = text(await c.callTool({ name: "graph_create", arguments: { prompt_text: "x", new_nodes: [{ ref: "a", title: "A" }], session_id: "not-a-hook-session" } }));
    expect(repo.exportGraph().prompts.at(-1)?.session_id).toBe("grok-mcp-1"); // unknown id: still audited
    repo.approveProposal(created.proposal_id);
    const act = text(await c.callTool({ name: "node_activate", arguments: { node_id: created.node_ids.a, session_id: "conv-1" } }));
    expect(act.session_id).toBe("conv-1");
    expect(act.note).toBeUndefined();
    expect(repo.getActive("conv-1")?.id).toBe(created.node_ids.a);
    // later calls without an id stay on the hooked session
    await c.callTool({ name: "node_set_status", arguments: { node_id: created.node_ids.a, status: "in_progress" } });
    expect(repo.exportGraph().events.filter((e) => e.kind === "node_status").at(-1)?.session_id).toBe("conv-1");
  });
});
