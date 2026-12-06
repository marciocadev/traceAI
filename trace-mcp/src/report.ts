import type { ExportedGraph, GraphChange, GraphNode } from "./schema.js";

export interface ReportOptions {
  /** Only changes carried by these commits (plus uncommitted ones) are reported. Undefined = everything. */
  commits?: ReadonlySet<string>;
  /** The ref the report was cut from, for the heading. */
  since?: string;
}

const counts = (c: GraphChange): { added: number; removed: number } => {
  let added = 0;
  let removed = 0;
  for (const l of c.patch.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) added++;
    else if (l.startsWith("-") && !l.startsWith("---")) removed++;
  }
  return { added, removed };
};

interface FileRow {
  file: string;
  changes: number;
  added: number;
  removed: number;
  outOfScope: boolean;
}

function byFile(changes: GraphChange[]): FileRow[] {
  const rows = new Map<string, FileRow>();
  for (const c of changes) {
    const { added, removed } = counts(c);
    const r = rows.get(c.file) ?? { file: c.file, changes: 0, added: 0, removed: 0, outOfScope: false };
    r.changes++;
    r.added += added;
    r.removed += removed;
    r.outOfScope ||= c.out_of_scope;
    rows.set(c.file, r);
  }
  return [...rows.values()].sort((a, b) => a.file.localeCompare(b.file));
}

const fileLine = (r: FileRow): string =>
  `- \`${r.file}\` (+${r.added} −${r.removed}${r.changes > 1 ? `, ${r.changes} changes` : ""})${r.outOfScope ? " ⚠ outside the node's scope" : ""}`;

const shas = (changes: GraphChange[]): string[] => [...new Set(changes.flatMap((c) => (c.commit_sha ? [c.commit_sha.slice(0, 7)] : [])))];

/** Markdown for a PR description: what was asked, what each request produced, and what nobody asked for. */
export function buildReport(graph: ExportedGraph, opts: ReportOptions = {}): string {
  const inScope = (c: GraphChange) => !opts.commits || c.commit_sha === null || opts.commits.has(c.commit_sha);
  const changes = graph.changes.filter(inScope);
  const orphans = changes.filter((c) => c.node_id === null);
  const live = (n: GraphNode) => !["rejected", "dropped", "superseded", "proposed"].includes(n.status);
  const nodes = graph.nodes.filter(live);
  const withCode = nodes.filter((n) => changes.some((c) => c.node_id === n.id));
  const withoutCode = nodes.filter((n) => !changes.some((c) => c.node_id === n.id));
  const uncommitted = changes.filter((c) => c.commit_sha === null).length;

  const L: string[] = [];
  L.push(`# Trace report${opts.since ? ` (since \`${opts.since}\`)` : ""}`, "");
  L.push(
    `${withCode.length} requirement(s) with code · ${orphans.length === 0 ? "nothing" : `**${new Set(orphans.map((c) => c.file)).size} file(s)**`} outside the plan · ` +
      `${withoutCode.length} requirement(s) without code${uncommitted ? ` · ${uncommitted} change(s) not committed yet` : ""}`,
    "",
  );

  L.push("## Requirements and what they produced", "");
  if (withCode.length === 0) L.push("_None._", "");
  for (const n of withCode) {
    const mine = changes.filter((c) => c.node_id === n.id);
    const reviewed = mine.filter((c) => c.reviewed_at).length;
    L.push(`### ${n.id}: ${n.title} (${n.status})`, "");
    if (n.description) L.push(n.description, "");
    if (n.acceptance.length) {
      L.push("Acceptance criteria:");
      for (const a of n.acceptance) L.push(`- [${a.met ? "x" : " "}] ${a.text}`);
      L.push("");
    }
    L.push(`Reviewed: ${reviewed} of ${mine.length} diff(s)${shas(mine).length ? ` · commits: ${shas(mine).map((s) => `\`${s}\``).join(", ")}` : ""}`, "");
    for (const r of byFile(mine)) L.push(fileLine(r));
    L.push("");
  }

  L.push("## Off the plan (no requirement)", "");
  if (orphans.length === 0) L.push("_Nothing: every change is tied to a requirement._", "");
  else {
    for (const r of byFile(orphans)) L.push(fileLine(r));
    L.push("");
  }

  L.push("## Requirements without code", "");
  if (withoutCode.length === 0) L.push("_None._", "");
  else {
    for (const n of withoutCode) L.push(`- ${n.id}: ${n.title} (${n.status})${n.status === "done" ? " ⚠ marked done with no changes" : ""}`);
    L.push("");
  }
  return L.join("\n");
}
