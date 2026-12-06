import type { ExportedGraph, GraphChange, GraphNode } from "./schema.js";

export type RenderFormat = "md" | "html";

export interface RenderOptions {
  /** Leave out patches (and prompt text): the readable shape of the work, without its content. */
  omitContent?: boolean;
}

const LIVE = (n: GraphNode) => !["rejected", "dropped", "superseded"].includes(n.status);

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const counts = (patch: string): { added: number; removed: number } => {
  let added = 0;
  let removed = 0;
  for (const l of patch.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) added++;
    else if (l.startsWith("-") && !l.startsWith("---")) removed++;
  }
  return { added, removed };
};

/** A fence longer than any backtick run inside the text, so a diff of a Markdown file cannot close it. */
function fence(text: string, lang: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${text.replace(/\n$/, "")}\n${f}`;
}

const mermaidLabel = (s: string): string => s.replace(/["\n\r]/g, " ").replace(/[<>]/g, "").slice(0, 60);

/** Mermaid flowchart of the live requirement graph, coloured by status. */
export function mermaidOf(graph: ExportedGraph): string {
  const nodes = graph.nodes.filter(LIVE);
  const ids = new Set(nodes.map((n) => n.id));
  const L = ["flowchart LR"];
  for (const n of nodes) L.push(`  ${n.id}["${n.id}: ${mermaidLabel(n.title)}"]:::${n.status}`);
  for (const n of nodes) for (const d of n.depends_on) if (ids.has(d)) L.push(`  ${d} --> ${n.id}`);
  if (graph.changes.some((c) => c.node_id === null)) L.push(`  NONE["No requirement"]:::orphan`);
  L.push(
    "  classDef proposed stroke-dasharray:4 3,fill:#fffbeb,stroke:#d97706",
    "  classDef approved fill:#ecfeff,stroke:#0891b2",
    "  classDef in_progress fill:#eef2ff,stroke:#4f46e5",
    "  classDef done fill:#ecfdf5,stroke:#059669",
    "  classDef orphan fill:#fef2f2,stroke:#e11d48",
  );
  return L.join("\n");
}

const changesOf = (graph: ExportedGraph, id: string | null): GraphChange[] => graph.changes.filter((c) => c.node_id === id);

function changeLine(c: GraphChange): string {
  const { added, removed } = counts(c.patch);
  const flags = [c.out_of_scope && "outside scope", c.author_ambiguous && "author unsure", c.reviewed_at ? "reviewed" : "not reviewed", c.commit_sha && `commit ${c.commit_sha.slice(0, 7)}`]
    .filter(Boolean)
    .join(", ");
  return `\`${c.file}\` ${c.operation} (+${added} −${removed}) — ${flags}`;
}

export function renderMarkdown(graph: ExportedGraph, opts: RenderOptions = {}): string {
  const L: string[] = [];
  L.push(`# Trace export: ${graph.project_id}`, "", `Exported ${graph.exported_at}.${opts.omitContent ? " Diffs and prompts omitted." : ""}`, "");
  L.push("## Graph", "", "```mermaid", mermaidOf(graph), "```", "");

  L.push("## Requirements", "");
  const nodes = graph.nodes;
  if (nodes.length === 0) L.push("_None._", "");
  for (const n of nodes) {
    L.push(`### ${n.id}: ${n.title} (${n.status}${n.kind !== "explicit" ? `, ${n.kind}` : ""})`, "");
    if (n.description) L.push(n.description, "");
    if (n.depends_on.length) L.push(`Depends on: ${n.depends_on.join(", ")}`, "");
    if (n.scope.length) L.push(`Scope: ${n.scope.map((s) => `\`${s}\``).join(", ")}`, "");
    if (n.acceptance.length) {
      L.push("Acceptance criteria:");
      for (const a of n.acceptance) L.push(`- [${a.met ? "x" : " "}] ${a.text}${a.met_by === "ai" ? ` _(verified by the AI: ${a.evidence ?? ""})_` : ""}`);
      L.push("");
    }
    const cs = changesOf(graph, n.id);
    if (cs.length) {
      L.push(`Changes (${cs.length}):`, "");
      for (const c of cs) {
        L.push(`- ${changeLine(c)}`);
        if (!opts.omitContent) L.push("", "  <details><summary>diff</summary>", "", ...fence(c.patch, "diff").split("\n").map((l) => `  ${l}`), "", "  </details>", "");
      }
      L.push("");
    }
  }

  const stray = changesOf(graph, null);
  L.push("## Changes with no requirement", "");
  if (stray.length === 0) L.push("_None: every change is tied to a requirement._", "");
  for (const c of stray) {
    L.push(`- ${changeLine(c)}`);
    if (!opts.omitContent) L.push("", "  <details><summary>diff</summary>", "", ...fence(c.patch, "diff").split("\n").map((l) => `  ${l}`), "", "  </details>", "");
  }
  if (stray.length) L.push("");

  if (!opts.omitContent && graph.prompts.length) {
    L.push("## Requests", "");
    for (const p of graph.prompts) L.push(`**${p.id}**`, "", ...p.text.split("\n").map((l) => `> ${l}`), "");
  }
  return L.join("\n");
}

// ---------------------------------------------------------------- HTML

const STATUS_COLOR: Record<string, string> = {
  proposed: "#d97706", approved: "#0891b2", in_progress: "#4f46e5", done: "#059669", rejected: "#9ca3af", dropped: "#9ca3af", superseded: "#9ca3af",
};

/** Layered left-to-right SVG: a node sits one column right of its deepest dependency. No scripts, no fonts, no network. */
export function svgOf(graph: ExportedGraph): string {
  const nodes = graph.nodes.filter(LIVE);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const visit = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0; // a cycle is refused at write time; stay safe on foreign data
    seen.add(id);
    const d = Math.max(-1, ...(byId.get(id)?.depends_on ?? []).filter((x) => byId.has(x)).map((x) => visit(x, seen))) + 1;
    depth.set(id, d);
    return d;
  };
  for (const n of nodes) visit(n.id, new Set());
  const rows = new Map<number, number>();
  const pos = new Map<string, { x: number; y: number }>();
  const W = 200, H = 46, GX = 60, GY = 18;
  for (const n of nodes) {
    const c = depth.get(n.id)!;
    const r = rows.get(c) ?? 0;
    rows.set(c, r + 1);
    pos.set(n.id, { x: 10 + c * (W + GX), y: 10 + r * (H + GY) });
  }
  const width = 20 + (Math.max(0, ...depth.values()) + 1) * (W + GX) - GX;
  const height = 20 + Math.max(1, ...rows.values()) * (H + GY) - GY;
  const edges = nodes.flatMap((n) =>
    n.depends_on.filter((d) => pos.has(d)).map((d) => {
      const a = pos.get(d)!, b = pos.get(n.id)!;
      return `<path d="M${a.x + W} ${a.y + H / 2} C${a.x + W + GX / 2} ${a.y + H / 2} ${b.x - GX / 2} ${b.y + H / 2} ${b.x} ${b.y + H / 2}" fill="none" stroke="#9ca3af"/>`;
    }),
  );
  const boxes = nodes.map((n) => {
    const p = pos.get(n.id)!;
    const color = STATUS_COLOR[n.status] ?? "#6b7280";
    const dash = n.status === "proposed" ? ' stroke-dasharray="4 3"' : "";
    return `<g><rect x="${p.x}" y="${p.y}" width="${W}" height="${H}" rx="6" fill="#fff" stroke="${color}" stroke-width="2"${dash}/>` +
      `<text x="${p.x + 8}" y="${p.y + 18}" font-size="11" font-weight="700" fill="${color}">${esc(n.id)} · ${esc(n.status.replace("_", " "))}</text>` +
      `<text x="${p.x + 8}" y="${p.y + 36}" font-size="12" fill="#111827">${esc(n.title.length > 30 ? n.title.slice(0, 29) + "…" : n.title)}</text></g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Requirement graph" font-family="system-ui, sans-serif">${edges.join("")}${boxes.join("")}</svg>`;
}

function htmlChange(c: GraphChange, opts: RenderOptions): string {
  const { added, removed } = counts(c.patch);
  const meta = [c.operation, c.out_of_scope && "outside scope", c.author_ambiguous && "author unsure", c.reviewed_at ? "reviewed" : "not reviewed", c.commit_sha && `commit ${c.commit_sha.slice(0, 7)}`]
    .filter(Boolean)
    .join(" · ");
  const head = `<code>${esc(c.file)}</code> <span class="add">+${added}</span> <span class="del">−${removed}</span> <small>${esc(meta)}</small>`;
  if (opts.omitContent) return `<li>${head}</li>`;
  const diff = c.patch
    .replace(/\n$/, "")
    .split("\n")
    .map((l) => `<span class="${l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("@@") ? "hunk" : ""}">${esc(l)}</span>`)
    .join("\n");
  return `<li><details><summary>${head}</summary><pre>${diff}</pre></details></li>`;
}

/** One self-contained file: inline CSS and SVG, no scripts, no external requests. */
export function renderHtml(graph: ExportedGraph, opts: RenderOptions = {}): string {
  const sections = graph.nodes.map((n) => {
    const cs = changesOf(graph, n.id);
    return `<section id="${esc(n.id)}"><h3>${esc(n.id)}: ${esc(n.title)} <span class="pill" style="border-color:${STATUS_COLOR[n.status] ?? "#6b7280"}">${esc(n.status.replace("_", " "))}</span></h3>` +
      (n.description ? `<p>${esc(n.description)}</p>` : "") +
      (n.depends_on.length ? `<p><small>Depends on: ${n.depends_on.map((d) => `<a href="#${esc(d)}">${esc(d)}</a>`).join(", ")}</small></p>` : "") +
      (n.acceptance.length ? `<ul class="crit">${n.acceptance.map((a) => `<li>${a.met ? "☑" : "☐"} ${esc(a.text)}${a.met_by === "ai" ? ` <small>(verified by the AI: ${esc(a.evidence ?? "")})</small>` : ""}</li>`).join("")}</ul>` : "") +
      (cs.length ? `<ul class="changes">${cs.map((c) => htmlChange(c, opts)).join("")}</ul>` : `<p><small>No changes.</small></p>`) +
      `</section>`;
  });
  const stray = changesOf(graph, null);
  const prompts =
    !opts.omitContent && graph.prompts.length
      ? `<h2>Requests</h2>${graph.prompts.map((p) => `<blockquote><b>${esc(p.id)}</b><br>${esc(p.text).replace(/\n/g, "<br>")}</blockquote>`).join("")}`
      : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trace export: ${esc(graph.project_id)}</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;color:#111827}
h1,h2{margin-top:2rem}section{border-top:1px solid #e5e7eb;padding:.5rem 0}
.pill{font-size:.7rem;border:1.5px solid;border-radius:999px;padding:0 .5rem;font-weight:600;vertical-align:middle}
code{font-family:ui-monospace,monospace;font-size:.85em}.add{color:#059669}.del{color:#e11d48}.hunk{color:#6366f1}
pre{background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;padding:.75rem;overflow:auto;font-size:.8rem}
ul.changes,ul.crit{list-style:none;padding-left:0}ul.changes li{margin:.25rem 0}summary{cursor:pointer}
blockquote{border-left:3px solid #c7d2fe;margin:.5rem 0;padding:.25rem .75rem;background:#f9fafb}
.graph{overflow:auto;border:1px solid #e5e7eb;border-radius:6px;padding:.5rem}
</style></head><body>
<h1>Trace export: ${esc(graph.project_id)}</h1>
<p><small>Exported ${esc(graph.exported_at)}.${opts.omitContent ? " Diffs and prompts omitted." : ""}</small></p>
<h2>Graph</h2><div class="graph">${svgOf(graph)}</div>
<h2>Requirements</h2>${sections.join("") || "<p>None.</p>"}
<h2>Changes with no requirement</h2>${stray.length ? `<ul class="changes">${stray.map((c) => htmlChange(c, opts)).join("")}</ul>` : "<p><small>None: every change is tied to a requirement.</small></p>"}
${prompts}
</body></html>
`;
}

export const render = (graph: ExportedGraph, format: RenderFormat, opts: RenderOptions = {}): string =>
  format === "html" ? renderHtml(graph, opts) : renderMarkdown(graph, opts);
