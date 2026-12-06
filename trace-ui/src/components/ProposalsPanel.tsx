import { useState } from "react";
import type { GraphIndex } from "../lib/graph";
import type { GraphProposal, GraphRevision } from "../lib/types";
import { timeAgo } from "../lib/util";
import { PromptQuote } from "./PromptQuote";
import { Button, Empty, ErrorNote, KindTag, NodeChip } from "./ui";

/** `dropCriteria`: per node, the (0-based) acceptance criteria the user unticked. Only meaningful when approving. */
export type Decide = (proposalId: string, nodeIds: string[] | undefined, dropCriteria?: Record<string, number[]>) => Promise<string | null>;

interface CardProps {
  proposal: GraphProposal;
  index: GraphIndex;
  onSelect: (id: string) => void;
  onApprove: Decide;
  onReject: Decide;
  /** Makes a proposed node depend on an existing one before approval. */
  onLink: (nodeId: string, dependsOn: string) => Promise<string | null>;
}

function RevisionBody({ rev, index }: { rev: GraphRevision; index: GraphIndex }) {
  const cur = index.nodeById.get(rev.node_id);
  if (rev.action === "drop") {
    return (
      <p className="text-xs text-zinc-600 dark:text-zinc-300">
        <b className="text-rose-600 dark:text-rose-300">Remove</b> “{cur?.title}”{rev.reason ? ` — ${rev.reason}` : ""}
        {rev.superseded_by && <> · superseded by <span className="font-mono">{rev.superseded_by}</span></>}
      </p>
    );
  }
  return (
    <div className="space-y-0.5 text-xs text-zinc-600 dark:text-zinc-300">
      <b className="text-sky-700 dark:text-sky-300">Update</b> “{cur?.title}”
      {rev.title !== null && <p>title: <s className="opacity-60">{cur?.title}</s> → {rev.title}</p>}
      {rev.description !== null && <p>description: <s className="opacity-60">{cur?.description || "(empty)"}</s> → {rev.description}</p>}
      {rev.acceptance && <p>criteria: {rev.acceptance.join("; ") || "(none)"}</p>}
      {rev.depends_on && <p>depends on: [{cur?.depends_on.join(", ")}] → [{rev.depends_on.join(", ")}]</p>}
      {rev.scope && <p>scope: [{cur?.scope.join(", ") || "free"}] → [{rev.scope.join(", ") || "free"}]</p>}
    </div>
  );
}

function ProposalCard({ proposal, index, onSelect, onApprove, onReject, onLink }: CardProps) {
  const prompt = index.graph.prompts.find((p) => p.id === proposal.prompt_id);
  const newNodes = index.graph.nodes.filter((n) => n.proposal_id === proposal.id && n.status === "proposed");
  const revisions = index.graph.revisions.filter((r) => r.proposal_id === proposal.id && r.state === "pending");
  const items = [...newNodes.map((n) => n.id), ...revisions.map((r) => r.node_id)];

  // Track what the user UNchecked, so items that show up later default to selected.
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  // Criteria start ticked ("these bind the node"); what the user unticks is removed on approval.
  const [offCrit, setOffCrit] = useState<ReadonlySet<string>>(new Set());
  const toggleCrit = (key: string) =>
    setOffCrit((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = items.filter((id) => !off.has(id));
  const all = chosen.length === items.length;

  const toggle = (id: string) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const decide = async (fn: Decide, withCriteria = false) => {
    setBusy(true);
    const drop: Record<string, number[]> = {};
    if (withCriteria) {
      for (const n of newNodes) {
        const idxs = n.acceptance.flatMap((_, i) => (offCrit.has(`${n.id}:${i}`) ? [i] : []));
        if (idxs.length && !off.has(n.id)) drop[n.id] = idxs;
      }
    }
    setError(await fn(proposal.id, all ? undefined : chosen, Object.keys(drop).length ? drop : undefined));
    setBusy(false);
  };

  const Check = ({ id }: { id: string }) => (
    <input type="checkbox" checked={!off.has(id)} onChange={() => toggle(id)} aria-label={`Select ${id}`} className="mt-1" />
  );

  return (
    <article className="space-y-3 rounded-xl border border-amber-300 bg-white p-3 dark:border-amber-500/40 dark:bg-zinc-900">
      <header className="flex items-center justify-between text-xs text-zinc-500">
        <span><span className="font-mono font-bold text-zinc-800 dark:text-zinc-100">{proposal.id}</span> · {timeAgo(proposal.created_at)}</span>
        <span className="font-mono" title="Session that proposed it">{prompt?.session_id.slice(0, 12)}</span>
      </header>
      <PromptQuote prompt={prompt} span={null} />

      <ul className="space-y-2">
        {newNodes.map((n) => (
          <li key={n.id} className="flex gap-2 rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
            <Check id={n.id} />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={() => onSelect(n.id)} className="font-mono text-xs font-bold hover:underline">{n.id}</button>
                <KindTag kind={n.kind} />
                <span className="text-sm font-medium">{n.title}</span>
              </div>
              {n.description && <p className="text-xs text-zinc-600 dark:text-zinc-300">{n.description}</p>}
              {n.acceptance.length > 0 && (
                <div className="space-y-0.5">
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">Acceptance criteria (untick to drop)</p>
                  {n.acceptance.map((a, i) => (
                    <label key={i} className={`flex cursor-pointer items-start gap-1.5 text-xs ${offCrit.has(`${n.id}:${i}`) ? "text-zinc-400 line-through" : "text-zinc-600 dark:text-zinc-300"}`}>
                      <input type="checkbox" className="mt-0.5" checked={!offCrit.has(`${n.id}:${i}`)} onChange={() => toggleCrit(`${n.id}:${i}`)} aria-label={`Criterion ${i + 1} of ${n.id}`} />
                      {a.text}
                    </label>
                  ))}
                </div>
              )}
              <p className="text-xs text-zinc-500">
                scope:{" "}
                {n.scope.length === 0 ? (
                  <span className="text-amber-700 dark:text-amber-300" title="With no scope, nothing stops the node from touching any file">free (no restriction)</span>
                ) : (
                  n.scope.map((g) => <code key={g} className="mr-1 rounded bg-zinc-200 px-1 font-mono dark:bg-zinc-700">{g}</code>)
                )}
              </p>
              {index.overlaps
                .filter((o) => o.to === n.id)
                .map((o) => (
                  <div key={o.from} className="flex flex-wrap items-center gap-1.5 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
                    <span>
                      ⚠ touches files of <NodeChip id={o.from} node={index.nodeById.get(o.from)} onClick={onSelect} /> (
                      <span className="font-mono">{o.files.join(", ")}</span>) but does not depend on it
                    </span>
                    <Button
                      disabled={busy}
                      onClick={async () => {
                        setBusy(true);
                        setError(await onLink(n.id, o.from));
                        setBusy(false);
                      }}
                    >
                      Link to {o.from}
                    </Button>
                  </div>
                ))}
              {n.depends_on.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-xs text-zinc-500">
                  depends on {n.depends_on.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
                </div>
              )}
            </div>
          </li>
        ))}
        {revisions.map((r) => (
          <li key={r.id} className="flex gap-2 rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
            <Check id={r.node_id} />
            <div className="min-w-0 flex-1">
              <button type="button" onClick={() => onSelect(r.node_id)} className="font-mono text-xs font-bold hover:underline">{r.node_id}</button>
              <RevisionBody rev={r} index={index} />
            </div>
          </li>
        ))}
      </ul>

      {error && <ErrorNote>{error}</ErrorNote>}

      <footer className="flex items-center justify-between gap-2">
        <span className="text-xs text-zinc-500">{chosen.length} of {items.length} selected</span>
        <div className="flex gap-2">
          <Button tone="reject" disabled={busy || chosen.length === 0} onClick={() => decide(onReject)}>Reject</Button>
          <Button tone="approve" disabled={busy || chosen.length === 0} onClick={() => decide(onApprove, true)}>
            Approve{all ? " all" : ` (${chosen.length})`}
          </Button>
        </div>
      </footer>
    </article>
  );
}

export function ProposalsPanel(props: Omit<CardProps, "proposal">) {
  const { pendingProposals } = props.index;
  return (
    <div className="space-y-3">
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Approving lets the AI write code for these requirements. Dependencies must be approved first or together.
      </p>
      {pendingProposals.length === 0 ? (
        <Empty>No proposals waiting for approval.</Empty>
      ) : (
        pendingProposals.map((p) => <ProposalCard key={p.id} proposal={p} {...props} />)
      )}
    </div>
  );
}

