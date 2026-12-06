import { useState } from "react";
import { SUSPECT_LABEL, suspectsOf, type GraphIndex } from "../lib/graph";
import type { Criterion, GraphChange, GraphNode } from "../lib/types";
import { STATUS } from "../lib/status";
import { cx } from "../lib/util";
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
  onCriterion: (nodeId: string, index: number, met: boolean) => Promise<string | null>;
}

function CriterionRow({ criterion, disabled, onToggle }: { criterion: Criterion; disabled: boolean; onToggle: (met: boolean) => Promise<string | null> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <li>
      <label className={cx("flex items-start gap-2", disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer")}>
        <input
          type="checkbox"
          className="mt-1"
          checked={criterion.met}
          disabled={disabled || busy}
          onChange={async () => {
            setBusy(true);
            setError(await onToggle(!criterion.met));
            setBusy(false);
          }}
        />
        <span className={criterion.met ? "text-zinc-500 line-through dark:text-zinc-400" : ""}>{criterion.text}</span>
        {criterion.met && criterion.met_by === "ai" && (
          <span
            className="ml-auto shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300"
            title="The AI checked this itself. Untick it if you disagree."
          >
            verified by AI
          </span>
        )}
      </label>
      {criterion.met && criterion.met_by === "ai" && criterion.evidence && (
        <p className="ml-6 whitespace-pre-wrap font-mono text-[11px] text-zinc-500 dark:text-zinc-400">{criterion.evidence}</p>
      )}
      {error && <p role="alert" className="ml-6 text-[11px] text-rose-600 dark:text-rose-300">{error}</p>}
    </li>
  );
}

export function NodeDetail({ node, index, onSelect, onGoProposals, onOpenViewer, onReview, onReviewNode, onCriterion }: Props) {
  const changes = [...(index.changesByNode.get(node.id) ?? [])].reverse();
  const stats = index.statsByNode.get(node.id);
  const suspects = suspectsOf(node, stats ?? { changes: changes.length });
  const commits = [...new Set(changes.flatMap((c) => (c.commit_sha ? [c.commit_sha] : [])))];
  const metCount = node.acceptance.filter((c) => c.met).length;
  // Proposed nodes are not approved yet and finished-with nodes are frozen: the server refuses both.
  const locked = node.status === "proposed" || STATUS[node.status].inactive;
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
          {sessions.length > 0 && <span className="text-xs text-indigo-600 dark:text-indigo-300">● active session</span>}
        </div>
        <h2 className="text-lg font-semibold leading-snug">{node.title}</h2>
        {suspects.length > 0 && (
          <div role="note" className="space-y-0.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
            <p className="font-semibold">Marked done, but nothing backs it up:</p>
            <ul className="list-disc pl-4">
              {suspects.map((s) => <li key={s}>{SUSPECT_LABEL[s]}</li>)}
            </ul>
          </div>
        )}
        {node.status === "proposed" && (
          <div className="flex items-center justify-between gap-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
            Waiting for your approval. No code can be written for this node until then.
            <Button onClick={onGoProposals} className="shrink-0 py-1 text-xs">View proposal</Button>
          </div>
        )}
      </header>

      <Section title={`From the request (${node.prompt_id})`}>
        <PromptQuote prompt={prompt} span={node.prompt_span} />
      </Section>

      {node.description && (
        <Section title="Description">
          <p className="whitespace-pre-wrap text-sm text-zinc-700 dark:text-zinc-300">{node.description}</p>
        </Section>
      )}

      {node.acceptance.length > 0 && (
        <Section
          title="Acceptance criteria"
          aside={
            <span
              className={cx("font-mono text-[11px]", metCount === node.acceptance.length ? "text-emerald-600 dark:text-emerald-400" : "text-zinc-500")}
              title="The AI checks these itself and shows its evidence; untick any you disagree with"
            >
              {metCount} of {node.acceptance.length} met
            </span>
          }
        >
          <ul className="space-y-1 text-sm">
            {node.acceptance.map((a, i) => (
              <CriterionRow key={`${i}:${a.text}`} criterion={a} disabled={locked} onToggle={(met) => onCriterion(node.id, i, met)} />
            ))}
          </ul>
        </Section>
      )}

      <Section title="File scope">
        {node.scope.length === 0 ? (
          <p className="text-xs text-zinc-500 dark:text-zinc-400">No restriction: this requirement may touch any file.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {node.scope.map((g) => (
              <li key={g} className="rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs dark:border-zinc-700 dark:bg-zinc-800">{g}</li>
            ))}
          </ul>
        )}
        {stats && stats.outOfScope > 0 && (
          <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
            ⚠ {stats.outOfScope} change(s) below are outside this scope.
          </p>
        )}
      </Section>

      {(node.depends_on.length > 0 || dependents.length > 0) && (
        <Section title="Relations">
          <div className="space-y-1.5 text-xs">
            {node.depends_on.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">depends on</span>
                {node.depends_on.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
              </div>
            )}
            {dependents.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">blocks</span>
                {dependents.map((d) => <NodeChip key={d} id={d} node={index.nodeById.get(d)} onClick={onSelect} />)}
              </div>
            )}
            {node.superseded_by && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="w-24 shrink-0 text-zinc-500">superseded by</span>
                <NodeChip id={node.superseded_by} node={index.nodeById.get(node.superseded_by)} onClick={onSelect} />
              </div>
            )}
          </div>
        </Section>
      )}

      {revisions.length > 0 && (
        <Section title="Revisions">
          <ul className="space-y-1 text-xs text-zinc-600 dark:text-zinc-300">
            {revisions.map((r) => (
              <li key={r.id}>
                <span className="font-mono">{r.proposal_id}</span> · {r.action === "drop" ? "removal" : "update"} ·{" "}
                <span className={r.state === "pending" ? "text-amber-600 dark:text-amber-300" : ""}>{{ pending: "pending", applied: "applied", rejected: "rejected" }[r.state]}</span>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {commits.length > 0 && (
        <Section title="Commits">
          <p className="flex flex-wrap gap-1.5">
            {commits.map((sha) => (
              <code key={sha} className="rounded-md border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-xs dark:border-zinc-700 dark:bg-zinc-800" title={sha}>{sha.slice(0, 7)}</code>
            ))}
          </p>
          {changes.some((c) => c.commit_sha === null) && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">{changes.filter((c) => c.commit_sha === null).length} change(s) not committed yet.</p>
          )}
        </Section>
      )}

      <Section
        title={`Generated changes (${changes.length})`}
        aside={
          stats && (
            <span className="flex items-center gap-2 font-mono text-[11px] text-zinc-500">
              <span>{stats.files} files · +{stats.added} −{stats.removed}</span>
              {stats.changes > 0 && (
                <span className={stats.reviewed === stats.changes ? "text-emerald-600 dark:text-emerald-400" : "text-sky-700 dark:text-sky-300"}>
                  {stats.reviewed} of {stats.changes} reviewed
                </span>
              )}
            </span>
          )
        }
      >
        {changes.length === 0 ? (
          <Empty>This node has not generated any code changes yet.</Empty>
        ) : (
          <div className="space-y-2">
            {stats && stats.reviewed < stats.changes && (
              <div className="flex justify-end">
                <ReviewButton reviewed={false} labelOn={`Review all (${stats.changes - stats.reviewed})`} onToggle={() => onReviewNode(node.id)} />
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
