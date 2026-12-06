import { describe, expect, it } from "vitest";
import { exitItem, reduceChat, toolLabel, toolSummary, type ChatState } from "./chat";

const run = (events: unknown[], start: ChatState = { items: [], sessionId: null }) => events.reduce<ChatState>(reduceChat, start);

describe("chat transcript from stream-json", () => {
  const sid = "1330e740-2fa0-4c5f-bee9-4a47f01d6859";
  const events = [
    { type: "system", subtype: "init", session_id: sid, model: "x" },
    { type: "assistant", message: { content: [{ type: "text", text: "Proposing the requirements first." }, { type: "tool_use", id: "t1", name: "mcp__plugin_trace_trace__graph_create", input: { prompt_text: "Add login" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: '{"proposal_id":"PR1"}' }] }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "denied", is_error: true }] } },
    { type: "assistant", message: { content: [{ type: "thinking", thinking: "…" }, { type: "text", text: "  " }] } },
    { type: "result", subtype: "success", is_error: false, result: "done", total_cost_usd: 0.0123, session_id: sid },
  ];

  it("keeps the session id, texts, tool calls with their results, and the end", () => {
    const s = run(events);
    expect(s.sessionId).toBe(sid);
    expect(s.items).toEqual([
      { kind: "assistant", text: "Proposing the requirements first." },
      { kind: "tool", id: "t1", name: "trace · graph_create", summary: "Add login", result: '{"proposal_id":"PR1"}', error: false },
      { kind: "tool", id: "t2", name: "Bash", summary: "npm test", result: "denied", error: true },
      { kind: "result", ok: true, text: "", costUsd: 0.0123 },
    ]);
  });

  it("reports a failed run with its message", () => {
    const s = run([{ type: "result", subtype: "error_max_turns", is_error: true, result: "" }]);
    expect(s.items).toEqual([{ kind: "result", ok: false, text: "error_max_turns" }]);
  });

  it("ignores lines it does not know", () => {
    const start = { items: [], sessionId: "a" };
    expect(run([{ type: "system", subtype: "hook_response" }, null, "x", { type: "stream_event" }], start)).toBe(start);
  });

  it("explains an exit without a result", () => {
    expect(exitItem(127, "bash: line 1: claude: command not found\n", false)).toEqual({ kind: "error", text: "bash: line 1: claude: command not found" });
    expect(exitItem(null, "", false)).toEqual({ kind: "error", text: "Stopped." });
    expect(exitItem(1, "", false)).toEqual({ kind: "error", text: "Claude Code exited with code 1." });
    expect(exitItem(0, "", true)).toBeNull();
  });

  it("names tools briefly", () => {
    expect(toolLabel("mcp__plugin_trace_trace__node_activate")).toBe("trace · node_activate");
    expect(toolLabel("mcp__trace__graph_get")).toBe("trace · graph_get");
    expect(toolLabel("Edit")).toBe("Edit");
    expect(toolSummary("Edit", { file_path: "src/a.ts", old_string: "x" })).toBe("src/a.ts");
    expect(toolSummary("X", { a: "y".repeat(300) })).toHaveLength(158);
  });
});
