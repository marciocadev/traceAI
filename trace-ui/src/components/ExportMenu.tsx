import { useState } from "react";
import { api } from "../lib/tauri";
import { errorMessage } from "../lib/util";
import { Button } from "./ui";

/** "Export": a readable report of the graph (Markdown with a mermaid diagram, or one self-contained HTML file). */
export function ExportMenu() {
  const [open, setOpen] = useState(false);
  const [omit, setOmit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const go = async (format: "md" | "html") => {
    setBusy(true);
    setNote(null);
    try {
      const path = await api.exportReport(format, omit);
      if (path) setNote({ ok: true, text: `Saved ${path}` });
      setOpen(false);
    } catch (e) {
      setNote({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <Button onClick={() => setOpen((v) => !v)} className="py-1 text-xs" aria-expanded={open} aria-haspopup="menu">Export…</Button>
      {open && (
        <div role="menu" className="absolute right-0 top-8 z-20 w-64 space-y-2 rounded-lg border border-zinc-200 bg-white p-3 text-xs shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
          <Button disabled={busy} onClick={() => void go("md")} className="w-full py-1 text-xs" role="menuitem">Markdown (with mermaid diagram)</Button>
          <Button disabled={busy} onClick={() => void go("html")} className="w-full py-1 text-xs" role="menuitem">HTML (one self-contained file)</Button>
          <label className="flex cursor-pointer items-center gap-1.5 text-zinc-600 dark:text-zinc-300">
            <input type="checkbox" checked={omit} onChange={(e) => setOmit(e.target.checked)} /> Leave out diffs and prompts
          </label>
        </div>
      )}
      {note && (
        <p role="status" className={`absolute right-0 top-8 z-10 w-72 rounded-md px-2 py-1 text-[11px] ${open ? "hidden" : ""} ${note.ok ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300" : "bg-rose-50 text-rose-800 dark:bg-rose-500/10 dark:text-rose-300"}`}>
          {note.text}
        </p>
      )}
    </div>
  );
}
