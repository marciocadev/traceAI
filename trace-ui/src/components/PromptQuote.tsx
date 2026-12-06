import type { GraphPrompt } from "../lib/types";

/** Shows the prompt that originated a node, highlighting the phrase that justified it. */
export function PromptQuote({ prompt, span }: { prompt: GraphPrompt | undefined; span: [number, number] | null }) {
  if (!prompt) return null;
  const ok = span && span[1] <= prompt.text.length && span[0] < span[1];
  return (
    <blockquote className="max-h-40 overflow-auto whitespace-pre-wrap rounded-md border-l-4 border-indigo-300 bg-zinc-100 px-3 py-2 text-xs leading-5 text-zinc-700 dark:border-indigo-500/60 dark:bg-zinc-900 dark:text-zinc-300">
      {ok ? (
        <>
          {prompt.text.slice(0, span[0])}
          <mark className="rounded bg-amber-200 px-0.5 text-zinc-900 dark:bg-amber-400/30 dark:text-amber-100">{prompt.text.slice(span[0], span[1])}</mark>
          {prompt.text.slice(span[1])}
        </>
      ) : (
        prompt.text
      )}
    </blockquote>
  );
}
