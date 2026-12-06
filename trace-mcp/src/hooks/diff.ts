import { createTwoFilesPatch } from "diff";
import type { Snapshot } from "./snapshot.js";

/** Unified diff between two text states of `file` (path as stored in the graph). */
export function unifiedDiff(file: string, before: string | null, after: string | null): string {
  const a = before === null ? "/dev/null" : `a/${file}`;
  const b = after === null ? "/dev/null" : `b/${file}`;
  const patch = createTwoFilesPatch(a, b, before ?? "", after ?? "", "", "", { context: 3 });
  return patch.replace(/^=+\n/, "");
}

const SKIP_NOTE = {
  binary: "binary file; content not diffed",
  too_large: "large file; content not diffed",
  sensitive: "sensitive file; content not stored",
} as const;

/** Patch text for a change, with a readable placeholder when the content cannot (or must not) be diffed. */
export function describeChange(file: string, before: Snapshot, after: Snapshot): string {
  const skipped = before.skipped ?? after.skipped;
  if (skipped) return `(${SKIP_NOTE[skipped]})\n--- a/${file}\n+++ b/${file}\n`;
  return unifiedDiff(file, before.existed ? before.text : null, after.existed ? after.text : null);
}
