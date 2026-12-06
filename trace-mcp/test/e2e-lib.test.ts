import { describe, expect, it } from "vitest";
import { Checks, parseStream } from "../src/e2e/lib.js";

const line = (o: unknown) => JSON.stringify(o);

describe("parseStream", () => {
  const stream = [
    "Warning: no stdin data received in 3s",
    line({ type: "system", subtype: "hook_response", hook_name: "SessionStart:startup", outcome: "success", exit_code: 0, stderr: "" }),
    line({ type: "system", subtype: "hook_response", hook_name: "PostToolUse:Write", outcome: "error", exit_code: 1, stderr: "boom" }),
    line({ type: "assistant", message: { content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "t1", name: "Write", input: { file_path: "/x/hello.txt" } }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "denied: no active node" }] } }),
    line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "mcp__trace__node_activate", input: { node_id: "R1" } }] } }),
    line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "activated" }] }] } }),
    line({ type: "result", subtype: "success", total_cost_usd: 0.07 }),
  ].join("\n");

  it("pairs tool calls with their results, reads hook outcomes and cost, and keeps non-JSON lines", () => {
    const r = parseStream(stream);
    expect(r.toolUses.map((t) => [t.name, t.result])).toEqual([
      ["Write", "denied: no active node"],
      ["mcp__trace__node_activate", "activated"],
    ]);
    expect(r.toolUses[0]!.input).toEqual({ file_path: "/x/hello.txt" });
    expect(r.hookEvents).toEqual([
      { name: "SessionStart:startup", outcome: "success", exitCode: 0, stderr: "" },
      { name: "PostToolUse:Write", outcome: "error", exitCode: 1, stderr: "boom" },
    ]);
    expect(r.costUsd).toBe(0.07);
    expect(r.rawLines).toEqual(["Warning: no stdin data received in 3s"]);
  });

  it("leaves result null when the run ended before one arrived", () => {
    const r = parseStream(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "t9", name: "Bash", input: {} }] } }));
    expect(r.toolUses[0]!.result).toBeNull();
  });
});

describe("Checks", () => {
  it("fail beats inconclusive beats pass", () => {
    const pass = new Checks();
    pass.ok(true, "x");
    expect(pass.verdict()).toBe("pass");
    const unclear = new Checks();
    unclear.skip("model never tried");
    expect(unclear.verdict()).toBe("inconclusive");
    unclear.ok(false, "real failure");
    expect(unclear.verdict()).toBe("fail");
  });
});
