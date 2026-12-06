import type { ChangeContent, GraphChange } from "./types";

/** One selectable entry in the code viewer: a single change, or everything a node did to a file. */
export interface ViewItem {
  key: string;
  kind: "change" | "accumulated";
  file: string;
  /** `change`: one id. `accumulated`: [first, last] by creation order. */
  changeIds: string[];
  /** Every change id the entry covers (review marks apply to all of them). */
  allIds: string[];
  count: number;
  /** Whole-file text was stored for every change this item needs. */
  available: boolean;
  /** Accumulated only: other changes touched the file between the first and last one. */
  interleaved: boolean;
}

export interface ViewGroup {
  file: string;
  items: ViewItem[];
}

const seq = (id: string): number => Number(id.slice(1));

/**
 * Groups changes by file (chronological). A file edited more than once also gets an "accumulated" entry
 * (first "before" → last "after"), flagged when changes outside the set landed in between.
 */
export function buildViewItems(changes: GraphChange[], all: GraphChange[]): ViewGroup[] {
  const ordered = [...changes].sort((a, b) => seq(a.id) - seq(b.id));
  const inSet = new Set(ordered.map((c) => c.id));
  const byFile = new Map<string, GraphChange[]>();
  for (const c of ordered) (byFile.get(c.file) ?? byFile.set(c.file, []).get(c.file)!).push(c);

  return [...byFile].map(([file, list]) => {
    const items: ViewItem[] = [];
    if (list.length > 1) {
      const first = list[0]!;
      const last = list.at(-1)!;
      items.push({
        key: `acc:${file}`,
        kind: "accumulated",
        file,
        changeIds: [first.id, last.id],
        allIds: list.map((c) => c.id),
        count: list.length,
        available: first.has_content && last.has_content,
        interleaved: all.some((c) => c.file === file && !inSet.has(c.id) && seq(c.id) > seq(first.id) && seq(c.id) < seq(last.id)),
      });
    }
    for (const c of list) {
      items.push({ key: c.id, kind: "change", file, changeIds: [c.id], allIds: [c.id], count: 1, available: c.has_content, interleaved: false });
    }
    return { file, items };
  });
}

/** Text for the editor's two panes, or null while the needed contents are not loaded yet. */
export function resolveSides(item: ViewItem, contents: Record<string, ChangeContent>): { original: string; modified: string } | null {
  const first = contents[item.changeIds[0]!];
  const last = contents[item.changeIds.at(-1)!];
  if (!first || !last) return null;
  return { original: first.before.text ?? "", modified: last.after.text ?? "" };
}
