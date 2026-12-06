import type { GraphChange, GraphNode } from "./schema.js";
import { matchesScope } from "./scope.js";

/**
 * Two requirements working on the same files with no dependency between them, in either direction. Usually the
 * later one builds on the earlier (a handler created by R2, changed by R6) and the link was simply not declared.
 * Pure: shared by the MCP server (warning on a new proposal) and the app (dashed "same files" edges, link button).
 */
export interface Overlap {
  /** The earlier node, whose changes touched the files. */
  from: string;
  /** The node that touches them too: by its own changes, or (still proposed) by its scope. */
  to: string;
  files: string[];
}

const INACTIVE: ReadonlySet<string> = new Set(["dropped", "superseded", "rejected"]);
const num = (id: string) => Number(id.replace(/^\D+/, "")) || 0;

export function fileOverlaps(
  nodes: readonly Pick<GraphNode, "id" | "status" | "scope" | "depends_on">[],
  changes: readonly Pick<GraphChange, "node_id" | "file">[],
): Overlap[] {
  const live = nodes.filter((n) => !INACTIVE.has(n.status));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const files = new Map<string, Set<string>>();
  for (const c of changes) if (c.node_id) (files.get(c.node_id) ?? files.set(c.node_id, new Set()).get(c.node_id)!).add(c.file);

  const ancestors = new Map<string, Set<string>>();
  const ancestorsOf = (id: string): Set<string> => {
    const known = ancestors.get(id);
    if (known) return known;
    const out = new Set<string>();
    ancestors.set(id, out); // set first: tolerates a cycle in bad data
    for (const d of byId.get(id)?.depends_on ?? []) {
      out.add(d);
      for (const a of ancestorsOf(d)) out.add(a);
    }
    return out;
  };
  const linked = (a: string, b: string) => ancestorsOf(a).has(b) || ancestorsOf(b).has(a);

  const out: Overlap[] = [];
  for (const b of live) {
    const own = files.get(b.id);
    for (const a of live) {
      if (a.id === b.id || a.status === "proposed") continue;
      const theirs = files.get(a.id);
      if (!theirs?.size) continue;
      let shared: string[];
      if (own?.size) {
        if (num(a.id) > num(b.id)) continue; // each pair once, earlier -> later
        shared = [...theirs].filter((f) => own.has(f));
      } else if (b.status === "proposed" && b.scope.length) {
        shared = [...theirs].filter((f) => matchesScope(b.scope, f));
      } else continue;
      if (shared.length && !linked(a.id, b.id)) out.push({ from: a.id, to: b.id, files: shared.sort() });
    }
  }
  return out.sort((x, y) => num(x.to) - num(y.to) || num(x.from) - num(y.from));
}
