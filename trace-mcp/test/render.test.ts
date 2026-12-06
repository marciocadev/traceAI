import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runBridgeReport } from "../src/cli/bridge-core.js";
import { runCommand } from "../src/cli/index.js";
import { mermaidOf, renderHtml, renderMarkdown, svgOf } from "../src/render.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

let repo: TraceRepo;
const NASTY = "<script>alert(1)</script> & \"quotes\"";

beforeEach(() => {
  repo = new TraceRepo(openDb(":memory:"), { projectId: "demo" });
  repo.approveProposal(
    repo.createProposal({
      prompt_text: "Add login\nwith <b>html</b>",
      session_id: "S",
      new_nodes: [
        { ref: "a", title: "User model", acceptance: ["hashes passwords"] },
        { ref: "b", title: NASTY, depends_on: ["a"], description: "second\nline" },
        { ref: "c", title: "Docs", depends_on: ["b"] },
      ],
    }).proposal_id,
  );
  repo.recordChange({ sessionId: "S", tool: "Edit", file: "src/user.ts", operation: "modify", patch: "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new\n", nodeId: "R1", attribute: false });
  repo.recordChange({ sessionId: "S", tool: "Edit", file: "README.md", operation: "modify", patch: "@@ -1 +1 @@\n-x\n+```js\n+<script>1</script>\n", nodeId: "R2", attribute: false });
  repo.recordChange({ sessionId: "S", tool: "Write", file: "stray.ts", operation: "create", patch: "+x\n", attribute: false });
});

const graph = () => repo.exportGraph();

describe("Markdown", () => {
  it("has a mermaid diagram with nodes, dependency edges and a no-requirement box", () => {
    const md = renderMarkdown(graph());
    const m = md.match(/```mermaid\n([\s\S]*?)\n```/)![1]!;
    expect(m.startsWith("flowchart LR")).toBe(true);
    expect(m).toContain('R1["R1: User model"]:::approved');
    expect(m).toContain("R1 --> R2");
    expect(m).toContain("R2 --> R3");
    expect(m).toContain('NONE["No requirement"]:::orphan');
    expect(m).not.toMatch(/<script>|"quotes"/); // labels cannot break the diagram syntax
  });

  it("lists nodes with criteria and changes, diffs collapsed", () => {
    const md = renderMarkdown(graph());
    expect(md).toContain("### R1: User model (approved)");
    expect(md).toContain("- [ ] hashes passwords");
    expect(md).toContain("Depends on: R1");
    expect(md).toMatch(/- `src\/user.ts` modify \(\+1 −1\) — not reviewed/);
    expect(md).toContain("<details><summary>diff</summary>");
    expect(md).toContain("+new");
    expect(md).toContain("## Changes with no requirement");
    expect(md).toContain("`stray.ts` create");
    expect(md).toContain("> Add login");
  });

  it("a diff containing a code fence cannot close its own block", () => {
    const md = renderMarkdown(graph());
    const block = md.match(/^ *(`{4,})diff\n[\s\S]*?\n *\1$/m); // longer than the ``` inside the diff
    expect(block).not.toBeNull();
    expect(block![0]).toContain("+```js");
  });

  it("--no-content leaves out diffs and prompts but keeps the shape", () => {
    const md = renderMarkdown(graph(), { omitContent: true });
    expect(md).not.toContain("+new");
    expect(md).not.toContain("<details>");
    expect(md).not.toContain("## Requests");
    expect(md).not.toContain("Add login");
    expect(md).toContain("`src/user.ts` modify (+1 −1)");
    expect(md).toContain("Diffs and prompts omitted.");
  });

  it("an empty graph still renders", () => {
    const empty = new TraceRepo(openDb(":memory:"), { projectId: "e" }).exportGraph();
    const md = renderMarkdown(empty);
    expect(md).toContain("_None._");
    expect(md).toContain("flowchart LR");
    expect(md).not.toContain("NONE[");
  });

  it("mermaid omits dropped/rejected nodes and their edges", () => {
    repo.createProposal({ prompt_text: "x", session_id: "S", new_nodes: [{ ref: "d", title: "Nope", depends_on: ["R1"] }] });
    repo.rejectProposal("PR2");
    expect(mermaidOf(graph())).not.toContain("Nope");
  });
});

describe("HTML", () => {
  let html = "";
  beforeEach(() => {
    html = renderHtml(graph());
  });

  it("is self-contained: no scripts, stylesheets, images or network references", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).not.toMatch(/<script>(?!alert)/i); // any real tag would be a script; escaped text has no "<"
    expect(html.match(/<script/gi)).toBeNull();
    expect(html).not.toMatch(/<link\b|<img\b|<iframe\b|@import|url\(|\bsrc=/i);
    expect(html.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:\/\//);
  });

  it("escapes everything the AI or the user wrote", () => {
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<b>html</b>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;");
    expect(html).toContain("&lt;script&gt;1&lt;/script&gt;"); // from the diff
  });

  it("shows the graph, criteria, collapsed diffs and the no-requirement section", () => {
    expect(html).toContain("<svg");
    expect(html).toContain("☐ hashes passwords");
    expect(html).toContain("<details><summary>");
    expect(html).toContain('<span class="add">+new</span>');
    expect(html).toContain("<code>stray.ts</code>");
    expect(html).toContain('href="#R1"');
  });

  it("--no-content drops diffs and prompts", () => {
    const slim = renderHtml(graph(), { omitContent: true });
    expect(slim).not.toContain("<pre>");
    expect(slim).not.toContain("Add login");
    expect(slim).toContain("<code>src/user.ts</code>");
  });

  it("the SVG places dependents to the right of their dependencies and survives a cycle in foreign data", () => {
    const g = graph();
    const xs = Object.fromEntries([...svgOf(g).matchAll(/<rect x="(\d+)"[^>]*\/><text[^>]*>(R\d)/g)].map((m) => [m[2], Number(m[1])]));
    expect(xs["R1"]!).toBeLessThan(xs["R2"]!);
    expect(xs["R2"]!).toBeLessThan(xs["R3"]!);
    const cyc = { ...g, nodes: g.nodes.map((n) => (n.id === "R1" ? { ...n, depends_on: ["R3"] } : n)) };
    expect(() => svgOf(cyc)).not.toThrow();
  });
});

describe("CLI and bridge", () => {
  const run = (args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = runCommand(args, repo, { out: (s) => out.push(s), err: (s) => err.push(s), isTTY: false });
    return { code, out: out.join(""), err: err.join("") };
  };

  it("export keeps JSON as the default and offers md and html", () => {
    expect(JSON.parse(run(["export"]).out).project_id).toBe("demo");
    expect(run(["export", "--format", "md"]).out).toContain("```mermaid");
    expect(run(["export", "--format", "html"]).out).toContain("<!doctype html>");
    expect(run(["export", "--format", "md", "--no-content"]).out).not.toContain("+new");
  });

  it("rejects an unknown format", () => {
    const r = run(["export", "--format", "pdf"]);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--format must be json, md or html/);
  });

  it("--out writes the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-export-"));
    try {
      const f = join(dir, "r.html");
      expect(run(["export", "--format", "html", "--out", f]).code).toBe(0);
      expect(readFileSync(f, "utf8")).toContain("<!doctype html>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the bridge renders a report and refuses unknown formats", () => {
    const ok = runBridgeReport(repo, { op: "report", args: { format: "md", omitContent: true } });
    expect(ok).toMatchObject({ ok: true });
    expect((ok as { text: string }).text).toContain("Diffs and prompts omitted.");
    expect(runBridgeReport(repo, { op: "report", args: { format: "pdf" } })).toMatchObject({ ok: false, error: { code: "invalid_input" } });
  });
});
