import { describe, expect, it } from "vitest";
import { buildViewItems, resolveSides } from "./viewer";
import type { ChangeContent, GraphChange } from "./types";

const ch = (id: string, file: string, has_content = true): GraphChange => ({
  id, node_id: "R1", attribution: "active", session_id: "S", tool: "Edit", file, operation: "modify", patch: "",
  before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts: "2026-12-06T10:00:00Z",
  has_content, content_skipped: has_content ? null : "binary", out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false,
});
const side = (text: string | null) => ({ exists: text !== null, text, skipped: null });

describe("buildViewItems", () => {
  it("groups by file in creation order and adds an accumulated entry only for repeated files", () => {
    const set = [ch("C10", "b.ts"), ch("C2", "a.ts"), ch("C5", "a.ts")];
    const groups = buildViewItems(set, set);
    expect(groups.map((g) => g.file)).toEqual(["a.ts", "b.ts"]);
    expect(groups[0]!.items.map((i) => i.key)).toEqual(["acc:a.ts", "C2", "C5"]);
    expect(groups[0]!.items[0]).toMatchObject({ kind: "accumulated", changeIds: ["C2", "C5"], allIds: ["C2", "C5"], count: 2, interleaved: false });
    expect(groups[1]!.items.map((i) => i.key)).toEqual(["C10"]);
  });

  it("flags accumulated views that other changes landed inside", () => {
    const mine = [ch("C1", "a.ts"), ch("C9", "a.ts")];
    const all = [...mine, ch("C4", "a.ts"), ch("C5", "z.ts")];
    expect(buildViewItems(mine, all)[0]!.items[0]!.interleaved).toBe(true);
    expect(buildViewItems(mine, mine)[0]!.items[0]!.interleaved).toBe(false);
  });

  it("marks entries unavailable when content was not stored", () => {
    const set = [ch("C1", "a.ts"), ch("C2", "a.ts", false)];
    const [acc, c1, c2] = buildViewItems(set, set)[0]!.items;
    expect([acc!.available, c1!.available, c2!.available]).toEqual([false, true, false]);
  });
});

describe("resolveSides", () => {
  const contents: Record<string, ChangeContent> = {
    C1: { before: side("v0"), after: side("v1") },
    C2: { before: side("v1"), after: side("v2") },
    C3: { before: side(null), after: side("new") },
  };
  const [acc, c1] = buildViewItems([ch("C1", "a.ts"), ch("C2", "a.ts")], []).flatMap((g) => g.items);

  it("single change: its own before/after", () => {
    expect(resolveSides(c1!, contents)).toEqual({ original: "v0", modified: "v1" });
  });
  it("accumulated: first before to last after", () => {
    expect(resolveSides(acc!, contents)).toEqual({ original: "v0", modified: "v2" });
  });
  it("absent side becomes empty text; unloaded content yields null", () => {
    const [created] = buildViewItems([ch("C3", "n.ts")], []).flatMap((g) => g.items);
    expect(resolveSides(created!, contents)).toEqual({ original: "", modified: "new" });
    expect(resolveSides(acc!, { C1: contents["C1"]! })).toBeNull();
  });
});
