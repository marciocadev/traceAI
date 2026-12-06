import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/tauri";
import type { ExportedGraph } from "../lib/types";
import { errorMessage } from "../lib/util";

/** Loads the graph and keeps it fresh: refetches whenever the Rust watcher reports a DB change. */
export function useTraceGraph(enabled: boolean) {
  const [graph, setGraph] = useState<ExportedGraph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const ticket = ++latest.current;
    try {
      const g = await api.exportGraph();
      if (ticket === latest.current) {
        setGraph(g);
        setError(null);
      }
    } catch (e) {
      if (ticket === latest.current) setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setGraph(null);
      return;
    }
    void refresh();
  }, [enabled, refresh]);

  // StrictMode-safe subscription: `listen` is async, so honour cleanup that runs before it resolves.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api
      .onChanged(() => {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh(), 150);
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });
    return () => {
      cancelled = true;
      unlisten?.();
      clearTimeout(timer);
    };
  }, [enabled, refresh]);

  /** Mutations return the fresh graph; adopt it immediately instead of waiting for the watcher. */
  const adopt = useCallback((g: ExportedGraph) => {
    latest.current++;
    setGraph(g);
    setError(null);
  }, []);

  return { graph, error, refresh, adopt };
}
