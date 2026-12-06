import { useEffect, useRef } from "react";
import { detectAlerts } from "../lib/alerts";
import { api } from "../lib/tauri";
import type { ExportedGraph } from "../lib/types";

/**
 * Tells the user, while the app is in the background, that the AI is waiting for them.
 * Clicking a desktop notification cannot reach the app on every platform, so instead, when the window
 * is focused again after an alert, `onReturn` is called (the app uses it to open the Proposals tab).
 */
export function useAlerts(graph: ExportedGraph | null, enabled: boolean, onReturn: () => void): void {
  const prev = useRef<ExportedGraph | null>(null);
  const waiting = useRef(false);
  const back = useRef(onReturn);
  back.current = onReturn;

  useEffect(() => {
    const before = prev.current;
    prev.current = graph;
    if (!graph || !enabled || document.hasFocus()) return; // the user is looking at the app: no need
    for (const a of detectAlerts(before, graph)) {
      waiting.current = true;
      void api.notify(a.title, a.body).catch(() => undefined); // a missing notification daemon must not break the UI
    }
  }, [graph, enabled]);

  useEffect(() => {
    const onFocus = () => {
      if (!waiting.current) return;
      waiting.current = false;
      back.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
}
