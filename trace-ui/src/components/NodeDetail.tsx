import type { GraphIndex } from "../lib/graph";
import type { GraphChange, GraphNode } from "../lib/types";
import { ChangeCard } from "./DiffView";
import { PromptQuote } from "./PromptQuote";
import { Button, Empty, KindTag, NodeChip, ReviewButton, Section, StatusBadge } from "./ui";

interface Props {
  node: GraphNode;
  index: GraphIndex;
  onSelect: (id: string) => void;
  onGoProposals: () => void;
  onOpenViewer: (changes: GraphChange[], changeId: string, title: string) => void;
  onReview: (changeId: string, reviewed: boolean) => Promise<string | null>;
  onReviewNode: (nodeId: string) => Promise<string | null>;
}

export function NodeDetail({ node, index, onSelect, onGoProposals, onOpenViewer, onReview, onReviewNode }: Props) {
  const changes = [...(index.changesByNode.get(node.id) ?? [])].reverse();
  const stats = index.statsByNode.get(node.id);
  const dependents = index.dependents.get(node.id) ?? [];
  const sessions = index.sessionsByNode.get(node.id) ?? [];
  const revisions = index.revisionsByNode.get(node.id) ?? [];
  const prompt = index.graph.prompts.find((p) => p.id === node.prompt_id);

  return (
    <div className="space-y-5">
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-bold text-zinc-500 dark:text-zinc-400">{node.id}</span>
          <StatusBadge status={node.status} />
          <KindTag kind={node.kind} />
          {sessions.length > 0 && <span className="text-xs text-indigo-600 dark:text-indigo-300">● sessão ativa</span>}
        </div>
        <h2 className="text-lg font-semibold leading-snug">{node.title}</h2>
        {node.status === "proposed" && (
          <div className="flex items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
            Aguardando sua aprovação. O código não pode ser escrito para este nó até lá.
            <Button onClick={onGoProposals} className="shrink-0 py-1 text-xs">Ver proposta</Button>
          </div>
        )}
      </header>

      <Section title={`Do pedido (${node.prompt_id})`}>
        <PromptQuote prompt={prompt} span={node.prompt_span} />
      </Section>

      {node.description && (
        <Section title="Descrição">
          <p className="whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-300">{node.description}</p>
        </Section>
      )}

      {node.acceptance.length > 0 && (
        <Section title="Critérios de aceite">
          <ul className="space-y-1 text-sm">
            {node.acceptance.map((a, i) => (
              <li key={i} className="flex gap-2"><span className="text-zinc-400">☐</span>{a}</li>
            ))}
          </ul>
        </Section>
      )}

      <Section title="Escopo de arquivos">
        {node.scope.length === 0 ? (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">Sem restrição: este requisito pode tocar em qualquer arquivo.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {node.scope.map((g) => (
              <li key={g} className="rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-800">{g}</li>
            ))}
          </ul>
        )}
        {stats && stats.outOfScope > 0 && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
            ⚠ {stats.outOfScope} mudança(s) abaixo estão fora deste escopo.
          </p>
        )}
      </Section>

      {(node.depends_on.length > 0 || dependents.length > 0) && (
        <Section title="Relações">
          <div className="space-y-1.5 text-xs">
            {node.depends_on.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">depende de</span>
                {node.depends_on.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
              </div>
            )}
            {dependents.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">bloqueia</span>
                {dependents.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
              </div>
            )}
            {node.superseded_by && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">substituído por</span>
                <NodeChip id={node.superseded_by} node={index.nodeById.get(node.superseded_by)} onClick={onSelect} />
              </div>
            )}
          </div>
        </Section>
      )}

      {revisions.length > 0 && (
        <Section title="Revisões">
          <ul className="space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
            {revisions.map((r) => (
              <li key={r.id}>
                <span className="font-mono">{r.proposal_id}</span> · {r.action === "drop" ? "remoção" : "alteração"} ·{" "}
                <span className={r.state === "pending" ? "text-amber-600 dark:text-amber-300" : ""}>{{ pending: "pendente", applied: "aplicada", rejected: "rejeitada" }[r.state]}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section
        title={`Mudanças geradas (${changes.length})`}
        aside={
          stats && (
            <span className="flex items-center gap-2 font-mono text-[11px] text-zinc-500">
              <span>{stats.files} arq. · +{stats.added} −{stats.removed}</span>
              {stats.changes > 0 && (
                <span className={stats.reviewed === stats.changes ? "text-emerald-600 dark:text-emerald-400" : "text-sky-700 dark:text-sky-300"}>
                  {stats.reviewed} de {stats.changes} revisados
                </span>
              )}
            </span>
          )
        }
      >
        {changes.length === 0 ? (
          <Empty>Este nó ainda não gerou nenhuma alteração de código.</Empty>
        ) : (
          <div className="space-y-2">
            {stats && stats.reviewed < stats.changes && (
              <div className="flex justify-end">
                <ReviewButton reviewed={false} labelOn={`Revisar tudo (${stats.changes - stats.reviewed})`} onToggle={() => onReviewNode(node.id)} />
              </div>
            )}
            {changes.map((c, i) => (
              <ChangeCard key={c.id} change={c} defaultOpen={i === 0} onReview={onReview} onOpenEditor={(id) => onOpenViewer(changes, id, `${node.id} · ${node.title}`)} />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
