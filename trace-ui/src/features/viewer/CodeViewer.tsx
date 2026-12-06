import { DiffEditor } from "@monaco-editor/react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DiffView } from "../../components/DiffView";
import { Button, ReviewButton } from "../../components/ui";
import { countDiff } from "../../lib/diff";
import type { ChangeContent, GraphChange } from "../../lib/types";
import { buildViewItems, resolveSides, type ViewItem } from "../../lib/viewer";
import { cx, errorMessage, timeAgo } from "../../lib/util";
import { languageOf } from "./monacoSetup";

export interface CodeViewerProps {
  title: string;
  /** Changes to browse (e.g. everything one node generated). */
  changes: GraphChange[];
  /** Every change in the graph, to detect edits from other nodes between a node's own. */
  allChanges: GraphChange[];
  initialChangeId: string;
  loadContents: (ids: string[]) => Promise<Record<string, ChangeContent>>;
  /** Marks/unmarks diffs as reviewed; resolves to an error message or null. */
  onReview: (ids: string[], reviewed: boolean) => Promise<string | null>;
  onClose: () => void;
}

const dark = window.matchMedia("(prefers-color-scheme: dark)");
const useDarkTheme = () =>
  useSyncExternalStore(
    (cb) => {
      dark.addEventListener("change", cb);
      return () => dark.removeEventListener("change", cb);
    },
    () => dark.matches,
  );

const SKIP_REASON = {
  binary: "arquivo binário",
  too_large: "arquivo grande demais (mais de 2 MB)",
  sensitive: "arquivo sensível (credenciais ou chaves): o conteúdo nunca é guardado",
} as const;

export default function CodeViewer({ title, changes, allChanges, initialChangeId, loadContents, onReview, onClose }: CodeViewerProps) {
  const groups = useMemo(() => buildViewItems(changes, allChanges), [changes, allChanges]);
  const items = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const byId = useMemo(() => new Map(changes.map((c) => [c.id, c])), [changes]);

  const [key, setKey] = useState(() => items.find((i) => i.key === initialChangeId)?.key ?? items[0]?.key ?? "");
  const [inline, setInline] = useState(false);
  const [cache, setCache] = useState<Record<string, ChangeContent>>({});
  const [error, setError] = useState<string | null>(null);
  const isDark = useDarkTheme();
  const closeRef = useRef<HTMLButtonElement>(null);

  const item = items.find((i) => i.key === key);

  useEffect(() => closeRef.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Load the whole-file text the selected entry needs (first+last for an accumulated view).
  const missing = item?.available ? item.changeIds.filter((id) => !cache[id]) : [];
  useEffect(() => {
    if (missing.length === 0) return;
    let cancelled = false;
    loadContents(missing)
      .then((got) => !cancelled && setCache((c) => ({ ...c, ...got })))
      .catch((e) => !cancelled && setError(errorMessage(e)));
    return () => {
      cancelled = true;
    };
    // `missing` is derived from key+cache; depending on its joined ids avoids refetch loops.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [missing.join(","), loadContents]);

  const sides = item?.available ? resolveSides(item, cache) : null;
  const single = item?.kind === "change" ? byId.get(item.key) : undefined;

  // An accumulated entry covers several diffs: it counts as reviewed only when all of them are.
  const isReviewed = useCallback((i: ViewItem) => i.allIds.every((id) => byId.get(id)?.reviewed_at), [byId]);

  const label = useCallback((i: ViewItem) => {
    if (i.kind === "accumulated") return `Tudo neste arquivo (${i.count} mudanças)`;
    const c = byId.get(i.key)!;
    const { added, removed } = countDiff(c.patch);
    return `${c.id} · +${added} −${removed} · ${timeAgo(c.ts)}`;
  }, [byId]);

  return (
    <div role="dialog" aria-modal="true" aria-label={`Código: ${title}`} className="fixed inset-0 z-50 flex flex-col bg-white dark:bg-zinc-950">
      <header className="flex h-12 shrink-0 items-center gap-3 border-b border-zinc-200 px-4 dark:border-zinc-800">
        <h2 className="truncate text-sm font-semibold">{title}</h2>
        {item && <span className="truncate font-mono text-xs text-zinc-500" title={item.file}>{item.file}</span>}
        <div className="ml-auto flex items-center gap-2">
          {item && (
            <ReviewButton
              key={item.key}
              reviewed={!!isReviewed(item)}
              labelOn={item.kind === "accumulated" ? `Marcar ${item.count} como revisados` : "Marcar como revisado"}
              onToggle={() => onReview(item.allIds, !isReviewed(item))}
            />
          )}
          <Button onClick={() => setInline((v) => !v)} className="py-1 text-xs">{inline ? "Lado a lado" : "Em linha"}</Button>
          <Button ref={closeRef} onClick={onClose} className="py-1 text-xs" aria-label="Fechar visualizador">Fechar (Esc)</Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="Mudanças" className="w-72 shrink-0 overflow-y-auto border-r border-zinc-200 p-2 text-xs dark:border-zinc-800">
          {groups.map((g) => (
            <div key={g.file} className="mb-3">
              <p className="truncate px-2 py-1 font-mono font-semibold text-zinc-600 dark:text-zinc-300" title={g.file}>{g.file}</p>
              {g.items.map((i) => (
                <button
                  key={i.key}
                  type="button"
                  onClick={() => setKey(i.key)}
                  aria-current={i.key === key}
                  className={cx(
                    "block w-full rounded-md px-2 py-1.5 text-left",
                    i.key === key ? "bg-indigo-100 text-indigo-900 dark:bg-indigo-500/20 dark:text-indigo-100" : "hover:bg-zinc-100 dark:hover:bg-zinc-900",
                    !i.available && "opacity-60",
                  )}
                >
                  {isReviewed(i) && <span className="mr-1 text-emerald-600 dark:text-emerald-400" title="Revisado">✓</span>}
                  {label(i)}
                  {!i.available && <span className="ml-1" title="Conteúdo completo não guardado">·</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <section className="flex min-w-0 flex-1 flex-col">
          {item?.interleaved && (
            <p className="border-b border-amber-300 bg-amber-50 px-4 py-1.5 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-400/10 dark:text-amber-200">
              Outras mudanças (de outros requisitos) caíram neste arquivo entre a primeira e a última deste nó; o diff abaixo as inclui.
            </p>
          )}
          {single?.rationale && <p className="border-b border-zinc-200 px-4 py-1.5 text-xs text-zinc-600 dark:border-zinc-800 dark:text-zinc-300">“{single.rationale}”</p>}
          {error && <p role="alert" className="px-4 py-2 text-xs text-rose-700 dark:text-rose-300">{error}</p>}

          <div className="min-h-0 flex-1">
            {!item ? (
              <p className="p-6 text-sm text-zinc-500">Nada para mostrar.</p>
            ) : !item.available ? (
              <div className="space-y-3 overflow-auto p-4">
                <p className="text-sm text-zinc-600 dark:text-zinc-300">
                  O arquivo completo não está disponível
                  {single?.content_skipped ? `: ${SKIP_REASON[single.content_skipped]}` : " (mudança anterior ao armazenamento de conteúdo, ou registrada sem snapshot)"}.
                  {single ? " Veja o patch registrado:" : ""}
                </p>
                {single && <DiffView patch={single.patch} />}
              </div>
            ) : !sides ? (
              <p className="p-6 text-sm text-zinc-500">Carregando…</p>
            ) : (
              <DiffEditor
                language={languageOf(item.file)}
                original={sides.original}
                modified={sides.modified}
                originalModelPath={`inmemory://trace/${item.key}/original/${item.file}`}
                modifiedModelPath={`inmemory://trace/${item.key}/modified/${item.file}`}
                theme={isDark ? "vs-dark" : "vs"}
                options={{
                  readOnly: true,
                  originalEditable: false,
                  renderSideBySide: !inline,
                  automaticLayout: true,
                  minimap: { enabled: false },
                  scrollBeyondLastLine: false,
                  fontSize: 12.5,
                  hideUnchangedRegions: { enabled: true, contextLineCount: 4, minimumLineCount: 3, revealLineCount: 20 },
                  ignoreTrimWhitespace: false,
                }}
              />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
