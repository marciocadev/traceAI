import { useCallback, useEffect, useState } from "react";
import { api, LAST_PROJECT_KEY } from "../lib/tauri";
import { errorMessage } from "../lib/util";

/** The project folder whose `.trace/graph.db` is shown. Restores the last one on startup. */
export function useProject() {
  const demo = api.isDemo();
  const [project, setProject] = useState<string | null>(demo ? "demo" : null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!demo);

  const select = useCallback(async (dir: string) => {
    setError(null);
    try {
      setProject(await api.setProject(dir));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    if (demo) return;
    const last = localStorage.getItem(LAST_PROJECT_KEY);
    if (!last) {
      setLoading(false);
      return;
    }
    void select(last).finally(() => setLoading(false));
  }, [demo, select]);

  const pick = useCallback(async () => {
    try {
      const dir = await api.pickProject();
      if (dir) await select(dir);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [select]);

  return { project, error, loading, pick };
}
