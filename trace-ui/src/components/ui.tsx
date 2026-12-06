import { useState, type ReactNode } from "react";
import { KIND_LABEL, STATUS } from "../lib/status";
import type { GraphNode } from "../lib/types";
import { cx } from "../lib/util";

export function StatusBadge({ status }: { status: GraphNode["status"] }) {
  const s = STATUS[status];
  return <span className={cx("inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium", s.badge)}>{s.label}</span>;
}

export function KindTag({ kind }: { kind: GraphNode["kind"] }) {
  if (kind === "explicit") return null;
  return (
    <span className="rounded border border-zinc-300 px-1.5 py-px text-[10px] uppercase tracking-wide text-zinc-500 dark:border-zinc-600 dark:text-zinc-400">
      {KIND_LABEL[kind]}
    </span>
  );
}

export function NodeChip({ id, node, onClick }: { id: string; node?: GraphNode; onClick?: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onClick?.(id)}
      title={node?.title}
      className="inline-flex max-w-full items-center gap-1 rounded-md border border-zinc-200 bg-white px-1.5 py-0.5 text-xs hover:border-indigo-400 dark:border-zinc-700 dark:bg-zinc-900 dark:hover:border-indigo-400"
    >
      <span className="font-mono font-semibold">{id}</span>
      {node && <span className="truncate text-zinc-500 dark:text-zinc-400">{node.title}</span>}
    </button>
  );
}

export function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between">
        <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-center text-sm text-zinc-500 dark:border-zinc-700 dark:text-zinc-400">{children}</p>;
}

export function Button({
  tone = "neutral",
  className,
  ...props
}: React.ComponentProps<"button"> & { tone?: "neutral" | "approve" | "reject" }) {
  const tones = {
    neutral: "border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800",
    approve: "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700 dark:border-emerald-500 dark:bg-emerald-600",
    reject: "border-rose-300 bg-white text-rose-700 hover:bg-rose-50 dark:border-rose-500/50 dark:bg-transparent dark:text-rose-300 dark:hover:bg-rose-500/10",
  } as const;
  return (
    <button
      type="button"
      {...props}
      className={cx(
        "rounded-md border px-3 py-1.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        tones[tone],
        className,
      )}
    />
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-500/40 dark:bg-rose-500/10 dark:text-rose-200">
      {children}
    </p>
  );
}

/** Toggles a review mark. `onToggle` resolves to an error message, or null on success. */
export function ReviewButton({
  reviewed,
  onToggle,
  labelOn = "Marcar revisado",
  labelOff = "✓ Revisado",
  className,
}: {
  reviewed: boolean;
  onToggle: () => Promise<string | null>;
  labelOn?: string;
  labelOff?: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-1.5">
      {error && <span role="alert" className="text-[11px] text-rose-600 dark:text-rose-300" title={error}>falhou</span>}
      <button
        type="button"
        disabled={busy}
        aria-pressed={reviewed}
        title={reviewed ? "Clique para desfazer a revisão" : "Marcar este diff como revisado por você"}
        onClick={async () => {
          setBusy(true);
          setError(await onToggle());
          setBusy(false);
        }}
        className={cx(
          "shrink-0 rounded-md border px-2 py-0.5 text-xs font-medium disabled:opacity-50",
          reviewed
            ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 dark:border-emerald-500/40 dark:bg-emerald-500/10 dark:text-emerald-300"
            : "border-zinc-300 hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800",
          className,
        )}
      >
        {reviewed ? labelOff : labelOn}
      </button>
    </span>
  );
}
