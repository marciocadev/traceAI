import { useEffect, useRef, useState } from "react";
import type { ChatItem } from "../lib/chat";
import type { GraphIndex } from "../lib/graph";
import type { GraphPermission } from "../lib/types";
import { cx } from "../lib/util";
import { Button, Empty, ErrorNote } from "./ui";

interface Props {
  index: GraphIndex;
  items: ChatItem[];
  sessionId: string | null;
  running: boolean;
  demo: boolean;
  onSend: (prompt: string) => void;
  onStop: () => void;
  onReset: () => void;
  onGoProposals: () => void;
  onAnswer: (id: number, allow: boolean, message?: string) => Promise<string | null>;
}

function Item({ item }: { item: ChatItem }) {
  switch (item.kind) {
    case "user":
      return <div className="ml-8 whitespace-pre-wrap rounded-lg bg-indigo-600 px-3 py-2 text-sm text-white">{item.text}</div>;
    case "assistant":
      return <div className="mr-8 whitespace-pre-wrap rounded-lg bg-zinc-100 px-3 py-2 text-sm dark:bg-zinc-800">{item.text}</div>;
    case "tool":
      return (
        <details className="mr-8 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700">
          <summary className="cursor-pointer select-none">
            <span className={cx("font-mono font-semibold", item.error ? "text-rose-600 dark:text-rose-300" : "text-zinc-600 dark:text-zinc-300")}>{item.name}</span>{" "}
            <span className="font-mono text-zinc-500">{item.summary}</span>
            {item.result === undefined && <span className="ml-1 text-zinc-400">…</span>}
          </summary>
          {item.result !== undefined && (
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap text-[11px] text-zinc-600 dark:text-zinc-300">{item.result || "(no output)"}</pre>
          )}
        </details>
      );
    case "result":
      return item.ok ? (
        <p className="text-center text-[11px] text-zinc-400">— done{item.costUsd !== undefined ? ` · $${item.costUsd.toFixed(4)}` : ""} —</p>
      ) : (
        <ErrorNote>Claude stopped: {item.text}</ErrorNote>
      );
    case "error":
      return <ErrorNote>{item.text}</ErrorNote>;
  }
}

function PermissionCard({ p, onAnswer }: { p: GraphPermission; onAnswer: Props["onAnswer"] }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  let input: Record<string, unknown> = {};
  try {
    input = JSON.parse(p.input) as Record<string, unknown>;
  } catch {
    // shown raw below
  }
  const main =
    typeof input["command"] === "string" ? (input["command"] as string) : typeof input["url"] === "string" ? (input["url"] as string) : p.input;
  const answer = async (allow: boolean) => {
    setBusy(true);
    setError(await onAnswer(p.id, allow, allow ? undefined : reason));
    setBusy(false);
  };
  return (
    <div
      role="alertdialog"
      aria-label={`Claude asks to use ${p.tool_name}`}
      className="space-y-2 rounded-lg border border-fuchsia-300 bg-fuchsia-50 p-3 dark:border-fuchsia-500/40 dark:bg-fuchsia-500/10"
    >
      <p className="text-xs font-semibold text-fuchsia-800 dark:text-fuchsia-200">Claude wants to use {p.tool_name}</p>
      {typeof input["description"] === "string" && <p className="text-xs text-zinc-600 dark:text-zinc-300">{input["description"] as string}</p>}
      <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-white p-2 font-mono text-xs dark:bg-zinc-900">{main}</pre>
      <input
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Reason, if you deny (Claude reads it)"
        className="w-full rounded border border-zinc-300 bg-white px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
      />
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex justify-end gap-2">
        <Button tone="reject" disabled={busy} onClick={() => answer(false)}>
          Deny
        </Button>
        <Button tone="approve" disabled={busy} onClick={() => answer(true)}>
          Allow
        </Button>
      </div>
    </div>
  );
}

/** Talk to Claude Code from the app: prompts go to a headless session in the project, questions come back here. */
export function ChatPanel({ index, items, sessionId, running, demo, onSend, onStop, onReset, onGoProposals, onAnswer }: Props) {
  const [draft, setDraft] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const permissions = index.graph.permissions.filter((p) => p.status === "pending");
  const pending = index.pendingProposals.length;
  useEffect(() => {
    // braces: scrollIntoView returns a Promise in recent browsers, and an effect must return nothing
    void end.current?.scrollIntoView({ block: "end" });
  }, [items.length, permissions.length, pending]);

  const submit = () => {
    if (!draft.trim() || running) return;
    onSend(draft);
    setDraft("");
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span title={sessionId ?? undefined}>{sessionId ? `Session ${sessionId.slice(0, 8)} · each prompt continues it` : "New conversation"}</span>
        <button
          type="button"
          disabled={running}
          onClick={onReset}
          className="font-medium text-sky-700 hover:underline disabled:opacity-40 dark:text-sky-300"
        >
          New conversation
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
        {items.length === 0 && (
          <Empty>
            {demo
              ? "Open the desktop app to talk to Claude from here."
              : "Describe what you want. Claude proposes requirements, you approve them in Proposals, and it implements them — all from here."}
          </Empty>
        )}
        {items.map((it, i) => (
          <Item key={i} item={it} />
        ))}
        {pending > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-200">
            <span>
              {pending} proposal{pending > 1 ? "s" : ""} waiting for your approval{running ? "; Claude continues as soon as you decide" : ""}.
            </span>
            <Button onClick={onGoProposals}>Review</Button>
          </div>
        )}
        {permissions.map((p) => (
          <PermissionCard key={p.id} p={p} onAnswer={onAnswer} />
        ))}
        {running && <p className="text-xs text-zinc-400">Claude is working…</p>}
        <div ref={end} />
      </div>

      <div className="space-y-2">
        <textarea
          value={draft}
          disabled={demo}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              submit();
            }
          }}
          rows={4}
          placeholder={running ? "Claude is working; you can write the next prompt" : "Prompt for Claude (Ctrl+Enter to send)"}
          className="w-full resize-y rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-900"
        />
        <div className="flex justify-end gap-2">
          {running && (
            <Button tone="reject" onClick={onStop}>
              Stop
            </Button>
          )}
          <Button tone="approve" disabled={demo || running || !draft.trim()} onClick={submit}>
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}
