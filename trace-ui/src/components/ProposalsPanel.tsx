import { useState } from "react";
import type { GraphIndex } from "../lib/graph";
import type { GraphProposal, GraphRevision } from "../lib/types";
import { timeAgo } from "../lib/util";
import { PromptQuote } from "./PromptQuote";
import { Button, Empty, ErrorNote, KindTag, NodeChip } from "./ui";

export type Decide = (proposalId: string, nodeIds: string[] | undefined) => Promise<string | null>;

interface CardProps {
  proposal: GraphProposal;
  index: GraphIndex;
  onSelect: (id: string) => void;
  onApprove: Decide;
  onReject: Decide;
}

function RevisionBody({ rev, index }: { rev: GraphRevision; index: GraphIndex }) {
  const cur = index.nodeById.get(rev.node_id);
  if (rev.action === "drop") {
    return (
      <p className="text-xs text-zinc-600 dark:text-zinc-300">
        <b className="text-rose-600 dark:text-rose-300">Remover</b> “{cur?.title}”{rev.reason ? ` — ${rev.reason}` : ""}
        {rev.superseded_by && <> · substituído por <span className="font-mono">{rev.superseded_by}</span></>}
      </p>
    );
  }
  return (
    <div className="space-y-0.5 text-xs text-zinc-600 dark:text-zinc-300">
      <b className="text-sky-700 dark:text-sky-300">Alterar</b> “{cur?.title}”
      {rev.title !== null && <p>título: <s className="opacity-60">{cur?.title}</s> → {rev.title}</p>}
      {rev.description !== null && <p>descrição: <s className="opacity-60">{cur?.description || "(vazia)"}</s> → {rev.description}</p>}
      {rev.acceptance && <p>critérios: {rev.acceptance.join("; ") || "(nenhum)"}</p>}
      {rev.depends_on && <p>depende de: [{cur?.depends_on.join(", ")}] → [{rev.depends_on.join(", ")}]</p>}
      {rev.scope && <p>escopo: [{cur?.scope.join(", ") || "livre"}] → [{rev.scope.join(", ") || "livre"}]</p>}
    </div>
  );
}

function ProposalCard({ proposal, index, onSelect, onApprove, onReject }: CardProps) {
  const prompt = index.graph.prompts.find((p) => p.id === proposal.prompt_id);
  const newNodes = index.graph.nodes.filter((n) => n.proposal_id === proposal.id && n.status === "proposed");
  const revisions = index.graph.revisions.filter((r) => r.proposal_id === proposal.id && r.state === "pending");
  const items = [...newNodes.map((n) => n.id), ...revisions.map((r) => r.node_id)];

  // Track what the user UNchecked, so items that show up later default to selected.
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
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

  const decide = async (fn: Decide) => {
    setBusy(true);
    setError(await fn(proposal.id, all ? undefined : chosen));
    setBusy(false);
  };

  const Check = ({ id }: { id: string }) => (
    <input type="checkbox" checked={!off.has(id)} onChange={() => toggle(id)} aria-label={`Selecionar ${id}`} className="mt-1" />
  );

  return (
    <article className="space-y-3 rounded-xl border border-amber-300 bg-white p-3 dark:border-amber-500/40 dark:bg-zinc-900">
      <header className="flex items-center justify-between text-xs text-zinc-500">
        <span><span className="font-mono font-bold text-zinc-800 dark:text-zinc-100">{proposal.id}</span> · {timeAgo(proposal.created_at)}</span>
        <span className="font-mono" title="Sessão que propôs">{prompt?.session_id.slice(0, 12)}</span>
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
              {n.acceptance.map((a, i) => <p key={i} className="text-xs text-zinc-500">✓ {a}</p>)}
              <p className="text-xs text-zinc-500">
                escopo:{" "}
                {n.scope.length === 0 ? (
                  <span className="text-amber-700 dark:text-amber-300" title="Sem escopo, nada impede o nó de tocar em qualquer arquivo">livre (sem restrição)</span>
                ) : (
                  n.scope.map((g) => <code key={g} className="mr-1 rounded bg-zinc-200 px-1 font-mono dark:bg-zinc-700">{g}</code>)
                )}
              </p>
              {n.depends_on.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-xs text-zinc-500">
                  depende de {n.depends_on.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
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
        <span className="text-xs text-zinc-500">{chosen.length} de {items.length} selecionado(s)</span>
        <div className="flex gap-2">
          <Button tone="reject" disabled={busy || chosen.length === 0} onClick={() => decide(onReject)}>Rejeitar</Button>
          <Button tone="approve" disabled={busy || chosen.length === 0} onClick={() => decide(onApprove)}>
            Aprovar{all ? " tudo" : ` (${chosen.length})`}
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
        Aprovar libera a IA para escrever código nestes requisitos. Dependências precisam estar aprovadas antes ou junto.
      </p>
      {pendingProposals.length === 0 ? (
        <Empty>Nenhuma proposta aguardando aprovação.</Empty>
      ) : (
        pendingProposals.map((p) => <ProposalCard key={p.id} proposal={p} {...props} />)
      )}
    </div>
  );
}

