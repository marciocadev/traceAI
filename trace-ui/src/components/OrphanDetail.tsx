import { useState } from "react";
import { STATUS } from "../lib/status";
import type { GraphIndex } from "../lib/graph";
import type { GraphChange } from "../lib/types";
import { ChangeCard } from "./DiffView";
import { Button, Empty, ErrorNote } from "./ui";

interface Props {
  onReview: (changeId: string, reviewed: boolean) => Promise<string | null>;
  index: GraphIndex;
  onAssign: (changeId: string, nodeId: string) => Promise<string | null>;
  onOpenViewer: (changes: GraphChange[], changeId: string, title: string) => void;
}

function AssignRow({ change, index, onAssign }: { change: GraphChange; index: GraphIndex; onAssign: Props["onAssign"] }) {
  const options = index.graph.nodes.filter((n) => !STATUS[n.status].inactive);
  const [nodeId, setNodeId] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <select
          value={nodeId}
          onChange={(e) => setNodeId(e.target.value)}
          aria-label={`Requirement for ${change.file}`}
          className="min-w-0 flex-1 rounded-md border border-zinc-300 bg-white px-2 py-1.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        >
          <option value="">This was requested by…</option>
          {options.map((n) => <option key={n.id} value={n.id}>{n.id} — {n.title}</option>)}
        </select>
        <Button
          disabled={!nodeId || busy}
          className="py-1 text-xs"
          onClick={async () => {
            setBusy(true);
            setErr(await onAssign(change.id, nodeId));
            setBusy(false);
          }}
        >
          Assign
        </Button>
      </div>
      {err && <ErrorNote>{err}</ErrorNote>}
    </div>
  );
}

export function OrphanDetail({ index, onAssign, onOpenViewer, onReview }: Props) {
  const changes = [...index.orphanChanges].reverse();
  return (
    <div className="space-y-4">
      <header className="space-y-1">
        <h2 className="text-lg font-semibold">Changes with no requirement</h2>
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          Changes that no approved node justifies: the AI did something you did not ask for, or the request is missing from the graph. If it is legitimate, assign it to the right requirement.
        </p>
      </header>
      {changes.length === 0 ? (
        <Empty>None. Everything that changed is tied to a requirement.</Empty>
      ) : (
        <div className="space-y-2">
          {changes.map((c, i) => (
            <ChangeCard
              key={c.id}
              change={c}
              defaultOpen={i === 0}
              onReview={onReview}
              onOpenEditor={(id) => onOpenViewer(changes, id, "Changes with no requirement")}
              footer={<AssignRow change={c} index={index} onAssign={onAssign} />}
            />
          ))}
        </div>
      )}
    </div>
  );
}
