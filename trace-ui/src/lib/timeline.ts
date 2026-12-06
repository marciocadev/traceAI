import type { ExportedGraph, GraphEvent } from "./types";
import { ORPHAN_ID } from "./graph";

export type EntryKind = GraphEvent["kind"] | "change" | "hook_error";

export interface TimelineEntry {
  key: string;
  ts: string;
  sessionId: string | null;
  kind: EntryKind;
  /** One line, ready to show. */
  text: string;
  /** What a click should open: a node id or ORPHAN_ID. Null when there is nothing to open. */
  target: string | null;
  /** True for the user's own acts (approve, review...): they belong to no session. */
  human: boolean;
}

const HUMAN: ReadonlySet<EntryKind> = new Set(["proposal_approved", "proposal_rejected", "criterion_marked", "reviewed", "permission_decided"]);

function eventText(e: GraphEvent): string {
  const ref = e.ref ?? "";
  switch (e.kind) {
    case "session_start": return e.detail === "resumed" ? "Session resumed" : "Session started";
    case "session_end": return "Session ended";
    case "proposal_created": return `Proposed ${ref}${e.detail ? `: “${e.detail}”` : ""}`;
    case "proposal_approved": return `You approved ${ref}${e.detail ? ` (${e.detail})` : ""}`;
    case "proposal_rejected": return `You rejected ${ref}${e.detail ? ` (${e.detail})` : ""}`;
    case "edit_blocked": return `Blocked from editing${e.detail ? ` ${e.detail}` : ""}: waiting for your approval`;
    case "ai_resumed": return `The AI was told about ${ref} and carried on`;
    case "node_activated": return `Started working on ${ref}`;
    case "node_status": return `Marked ${ref} ${e.detail === "done" ? "done" : (e.detail ?? "").replace("_", " ")}`;
    case "criterion_verified": return `The AI verified a criterion of ${ref}${e.detail ? `: ${e.detail}` : ""}`;
    case "permission_requested": return `Claude asked to use ${e.detail ?? "a tool"}`;
    case "permission_decided": return `You ${e.detail ?? "answered a permission request"}`;
    case "criterion_marked": return `You marked a criterion of ${ref} ${e.detail ?? ""}`.trim();
    case "reviewed": return `You ${e.detail?.startsWith("unreviewed") ? "un-reviewed" : "reviewed"} diffs${ref ? ` of ${ref}` : ""}`;
  }
}

/**
 * Everything that happened, oldest first: recorded events, the edits (from `changes`) and hook failures.
 * Ties keep the order events were recorded in; changes and errors follow events at the same instant.
 */
export function buildTimeline(graph: ExportedGraph): TimelineEntry[] {
  const out: (TimelineEntry & { order: number })[] = [];
  graph.events.forEach((e) =>
    out.push({
      key: `e${e.id}`, ts: e.ts, sessionId: e.session_id, kind: e.kind, text: eventText(e), order: e.id,
      target: e.ref && !e.ref.startsWith("PR") ? e.ref : null, human: HUMAN.has(e.kind),
    }),
  );
  graph.changes.forEach((c, i) =>
    out.push({
      key: `c${c.id}`, ts: c.ts, sessionId: c.session_id, kind: "change", order: 1e9 + i, human: false,
      text: `${c.operation === "create" ? "Created" : c.operation === "delete" ? "Deleted" : "Edited"} ${c.file}${c.node_id ? ` for ${c.node_id}` : " (no requirement)"}`,
      target: c.node_id ?? ORPHAN_ID,
    }),
  );
  graph.hook_errors.forEach((h, i) =>
    out.push({ key: `h${h.id}`, ts: h.ts, sessionId: h.session_id, kind: "hook_error", order: 2e9 + i, human: false, text: `Hook ${h.event} failed: ${h.message.split("\n")[0]}`, target: null }),
  );
  return out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.order - b.order)).map(({ order: _o, ...e }) => e);
}

/**
 * Entries of one session. The user's own acts have no session, so they are kept when they concern
 * a proposal the session made or a node it worked on.
 */
export function filterBySession(graph: ExportedGraph, entries: TimelineEntry[], sessionId: string): TimelineEntry[] {
  if (!sessionId) return entries;
  const proposals = new Set(graph.events.filter((e) => e.session_id === sessionId && e.kind === "proposal_created" && e.ref).map((e) => e.ref!));
  const nodes = new Set<string>();
  for (const e of graph.events) if (e.session_id === sessionId && e.ref && !e.ref.startsWith("PR")) nodes.add(e.ref);
  for (const c of graph.changes) if (c.session_id === sessionId && c.node_id) nodes.add(c.node_id);
  for (const n of graph.nodes) if (n.proposal_id && proposals.has(n.proposal_id)) nodes.add(n.id);
  const proposalOf = (e: GraphEvent) => (e.ref?.startsWith("PR") ? e.ref : null);
  const humanRefs = new Map(graph.events.map((e) => [`e${e.id}`, e]));
  return entries.filter((en) => {
    if (en.sessionId === sessionId) return true;
    if (!en.human) return false;
    const ev = humanRefs.get(en.key);
    if (!ev) return false;
    const p = proposalOf(ev);
    return p ? proposals.has(p) : ev.ref !== null && nodes.has(ev.ref);
  });
}
