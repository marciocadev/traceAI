import type { ExportedGraph } from "./types";

export type AlertKind = "proposal" | "blocked";

export interface Alert {
  kind: AlertKind;
  title: string;
  body: string;
}

const pendingIds = (g: ExportedGraph): Set<string> => new Set(g.proposals.filter((p) => p.status === "pending").map((p) => p.id));
const maxEventId = (g: ExportedGraph): number => g.events.reduce((m, e) => Math.max(m, e.id), 0);

/**
 * What deserves a desktop notification between two snapshots of the graph: proposals that just started
 * waiting for you, and the AI trying to edit while it waits. The first snapshot raises nothing, so opening
 * the app on an old backlog does not spam; the Proposals tab already shows it.
 */
export function detectAlerts(prev: ExportedGraph | null, next: ExportedGraph): Alert[] {
  if (!prev) return [];
  const alerts: Alert[] = [];

  const before = pendingIds(prev);
  const fresh = next.proposals.filter((p) => p.status === "pending" && !before.has(p.id));
  if (fresh.length) {
    const first = next.prompts.find((p) => p.id === fresh[0]!.prompt_id);
    alerts.push({
      kind: "proposal",
      title: fresh.length === 1 ? `Proposal ${fresh[0]!.id} needs your approval` : `${fresh.length} proposals need your approval`,
      body: first ? first.text.slice(0, 140) : "Open the Proposals tab to review.",
    });
  }

  const seen = maxEventId(prev);
  const blocked = next.events.filter((e) => e.kind === "edit_blocked" && e.id > seen);
  if (blocked.length) {
    alerts.push({
      kind: "blocked",
      title: "The AI is waiting for you",
      body: `It tried to edit${blocked[0]!.detail ? ` ${blocked[0]!.detail}` : ""} but no proposal is approved yet.`,
    });
  }
  return alerts;
}

export const NOTIFY_KEY = "trace.notify";

/** On unless the user turned it off. Tolerates storage being unavailable. */
export function notifyEnabled(storage: Pick<Storage, "getItem"> | undefined = typeof localStorage === "undefined" ? undefined : localStorage): boolean {
  try {
    return storage?.getItem(NOTIFY_KEY) !== "off";
  } catch {
    return true;
  }
}
