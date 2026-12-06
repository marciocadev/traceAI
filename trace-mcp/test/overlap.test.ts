import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { fileOverlaps } from "../src/overlap.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { createServer } from "../src/server.js";
import { runBridge } from "../src/cli/bridge-core.js";

type N = Parameters<typeof fileOverlaps>[0][number];
const n = (id: string, status: string, scope: string[] = [], depends_on: string[] = []): N => ({ id, status, scope, depends_on }) as N;
const c = (node_id: string | null, file: string) => ({ node_id, file });

describe("fileOverlaps", () => {
  // The CDK case: R2 created the handler; a later request's R6 changed it without depending on R2.
  const nodes = [
    n("R1", "done", ["lib/**"]), n("R2", "done", ["lambda/**"]), n("R3", "done", ["lib/**"], ["R1", "R2"]),
    n("R5", "done", ["lib/**"]), n("R6", "done", ["lambda/**"]), n("R7", "done", ["lib/**"], ["R5", "R6"]),
  ];
  const changes = [c("R1", "lib/stack.ts"), c("R2", "lambda/h.ts"), c("R6", "lambda/h.ts"), c("R7", "lib/stack.ts"), c(null, "lib/stack.ts")];

  it("finds nodes that changed the same files with no dependency either way, earlier -> later", () => {
    expect(fileOverlaps(nodes, changes)).toEqual([
      { from: "R2", to: "R6", files: ["lambda/h.ts"] },
      { from: "R1", to: "R7", files: ["lib/stack.ts"] },
    ]);
  });

  it("is silent once they are linked, directly or through other nodes", () => {
    const linked = nodes.map((x) => (x.id === "R6" ? n("R6", "done", ["lambda/**"], ["R2"]) : x.id === "R5" ? n("R5", "done", ["lib/**"], ["R3"]) : x));
    expect(fileOverlaps(linked, changes)).toEqual([]);
  });

  it("judges a still-proposed node by its scope, and ignores rejected or dropped nodes", () => {
    const withProposal = [...nodes, n("R9", "proposed", ["lambda/**"]), n("R10", "rejected", ["lambda/**"]), n("R11", "proposed", [])];
    const hits = fileOverlaps(withProposal, changes).filter((o) => o.to === "R9" || o.to === "R10" || o.to === "R11");
    expect(hits).toEqual([{ from: "R2", to: "R9", files: ["lambda/h.ts"] }, { from: "R6", to: "R9", files: ["lambda/h.ts"] }]);
  });
});

describe("unlinked overlaps in proposals", () => {
  let repo: TraceRepo;
  const S = "A";
  beforeEach(() => {
    repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
    repo.approveProposal(repo.createProposal({ prompt_text: "consumer", session_id: S, new_nodes: [{ ref: "h", title: "Handler", scope: ["lambda/**"] }] }).proposal_id);
    repo.activate(S, "R1");
    repo.recordChange({ sessionId: S, tool: "Write", file: "lambda/h.ts", operation: "create", patch: "+x\n" });
  });

  it("graph_create tells the AI which existing node its new node would touch without depending on it", async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(repo).connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const call = async (args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name: "graph_create", arguments: args })) as { content: { text: string }[] }).content[0]!.text);
    const loose = await call({ prompt_text: "persist", session_id: S, new_nodes: [{ ref: "p", title: "Persist", scope: ["lambda/**"] }] });
    expect(loose.unlinked_overlaps).toEqual(["R2 would change lambda/h.ts, already changed by R1, but does not depend on R1"]);
    const tied = await call({ prompt_text: "persist", session_id: S, new_nodes: [{ ref: "p", title: "Persist", scope: ["lambda/**"], depends_on: ["R1"] }] });
    expect(tied.unlinked_overlaps).toBeUndefined();
  });

  it("the user links a proposed node to the existing one before approving", () => {
    repo.createProposal({ prompt_text: "persist", session_id: S, new_nodes: [{ ref: "p", title: "Persist", scope: ["lambda/**"] }] });
    const r = runBridge(repo, { op: "link", args: { nodeId: "R2", dependsOn: "R1" } });
    expect(r.ok && r.data.nodes.find((x) => x.id === "R2")?.depends_on).toEqual(["R1"]);
    expect(runBridge(repo, { op: "link", args: { nodeId: "R2", dependsOn: "R1" } }).ok).toBe(true); // idempotent
    expect(runBridge(repo, { op: "link", args: { nodeId: "R1", dependsOn: "R2" } })).toMatchObject({ ok: false, error: { code: "invalid_state" } }); // R1 is approved
    repo.approveProposal("PR2");
    expect(runBridge(repo, { op: "link", args: { nodeId: "R2", dependsOn: "R1" } })).toMatchObject({ ok: false, error: { code: "invalid_state" } });
  });

  it("refuses a link that would close a cycle between proposed nodes", () => {
    repo.createProposal({ prompt_text: "x", session_id: S, new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B", depends_on: ["a"] }] });
    expect(runBridge(repo, { op: "link", args: { nodeId: "R2", dependsOn: "R3" } })).toMatchObject({ ok: false, error: { code: "cycle" } });
  });
});
