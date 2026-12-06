import { describe, expect, it } from "vitest";
import { detectAlerts, notifyEnabled, NOTIFY_KEY } from "./alerts";
import type { ExportedGraph, GraphEvent } from "./types";

const T = "2026-12-06T10:00:00Z";
const g = (over: Partial<ExportedGraph> = {}): ExportedGraph => ({
  schema_version: 1, project_id: "p", exported_at: T, prompts: [], proposals: [], nodes: [], revisions: [], changes: [], sessions: [],
  active_nodes: {}, hook_errors: [], events: [], permissions: [], ...over,
});
const proposal = (id: string, status: "pending" | "approved" | "rejected" = "pending") => ({ id, prompt_id: "P" + id.slice(2), status, created_at: T, decided_at: null });
const prompt = (id: string, text: string) => ({ id, text, session_id: "S", created_at: T });
const blocked = (id: number, detail: string | null = "src/a.ts"): GraphEvent => ({ id, ts: T, session_id: "S", kind: "edit_blocked", ref: null, detail });

describe("detectAlerts", () => {
  it("raises nothing for the first snapshot, even with a backlog of pending proposals", () => {
    expect(detectAlerts(null, g({ proposals: [proposal("PR1")] }))).toEqual([]);
  });

  it("raises nothing when nothing new happened", () => {
    const a = g({ proposals: [proposal("PR1")], events: [blocked(1)] });
    expect(detectAlerts(a, a)).toEqual([]);
  });

  it("announces a new pending proposal with its prompt", () => {
    const next = g({ proposals: [proposal("PR1")], prompts: [prompt("P1", "Add JWT login")] });
    expect(detectAlerts(g(), next)).toEqual([{ kind: "proposal", title: "Proposal PR1 needs your approval", body: "Add JWT login" }]);
  });

  it("groups several new proposals and truncates a long prompt", () => {
    const next = g({ proposals: [proposal("PR1"), proposal("PR2")], prompts: [prompt("P1", "x".repeat(500))] });
    const [a] = detectAlerts(g(), next);
    expect(a!.title).toBe("2 proposals need your approval");
    expect(a!.body).toHaveLength(140);
  });

  it("ignores proposals that were already pending, or that arrive already decided", () => {
    const before = g({ proposals: [proposal("PR1")] });
    expect(detectAlerts(before, g({ proposals: [proposal("PR1"), proposal("PR2", "approved")] }))).toEqual([]);
  });

  it("announces the AI being blocked while waiting, once per new event", () => {
    const before = g({ events: [blocked(1)] });
    expect(detectAlerts(before, g({ events: [blocked(1)] }))).toEqual([]);
    const [a] = detectAlerts(before, g({ events: [blocked(1), blocked(2, "src/b.ts"), blocked(3, "src/c.ts")] }));
    expect(a).toMatchObject({ kind: "blocked", title: "The AI is waiting for you" });
    expect(a!.body).toContain("src/b.ts");
  });

  it("a proposal and a block in the same refresh give two alerts", () => {
    const next = g({ proposals: [proposal("PR1")], events: [blocked(1)] });
    expect(detectAlerts(g(), next).map((a) => a.kind)).toEqual(["proposal", "blocked"]);
  });
});

describe("notifyEnabled", () => {
  const store = (v: string | null) => ({ getItem: (k: string) => (k === NOTIFY_KEY ? v : null) });
  it("is on by default and off only when the user said so", () => {
    expect(notifyEnabled(store(null))).toBe(true);
    expect(notifyEnabled(store("on"))).toBe(true);
    expect(notifyEnabled(store("off"))).toBe(false);
    expect(notifyEnabled(undefined)).toBe(true);
    expect(notifyEnabled({ getItem: () => { throw new Error("denied"); } })).toBe(true);
  });
});
