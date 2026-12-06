/** Where the user dragged nodes, per project, so a hand-arranged graph survives refreshes and restarts. */
export type Positions = Record<string, { x: number; y: number }>;

export const layoutKey = (projectId: string) => `trace.layout.${projectId}`;

export function loadPositions(projectId: string): Positions {
  try {
    const raw = JSON.parse(localStorage.getItem(layoutKey(projectId)) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Positions = {};
    for (const [id, p] of Object.entries(raw as Record<string, unknown>)) {
      const { x, y } = (p ?? {}) as { x?: unknown; y?: unknown };
      if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) out[id] = { x, y };
    }
    return out;
  } catch {
    return {};
  }
}

export function savePositions(projectId: string, positions: Positions) {
  if (Object.keys(positions).length) localStorage.setItem(layoutKey(projectId), JSON.stringify(positions));
  else localStorage.removeItem(layoutKey(projectId));
}

/** Automatic layout, except where the user placed a node by hand. New nodes keep their computed place. */
export function withPositions<T extends { id: string; position: { x: number; y: number } }>(nodes: T[], positions: Positions): T[] {
  return nodes.map((n) => (positions[n.id] ? { ...n, position: positions[n.id]! } : n));
}
