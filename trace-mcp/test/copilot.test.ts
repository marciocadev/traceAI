import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCopilot, normalizeInput, patchFiles, runHook } from "../src/hooks/run.js";
import { readSessionPointer } from "../src/session-pointer.js";
import type { HookEvent } from "../src/hooks/handlers.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

// GitHub Copilot CLI running the hooks of .claude/settings.json: its "VS Code-compatible" payload (snake_case, Claude
// Code tool names, an ISO timestamp, no tool_use_id). https://docs.github.com/en/copilot/reference/hooks-reference
const SID = "0f1e2d3c-4b5a-6978-8091-a2b3c4d5e6f7";
let dir: string;
let env: NodeJS.ProcessEnv;
const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });
const write = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const repo = () => new TraceRepo(openDb(join(dir, ".trace", "graph.db")), { projectId: "p" });
const fire = (event: HookEvent, name: string, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) => {
  const r = runHook(event, JSON.stringify({ hook_event_name: name, session_id: SID, timestamp: new Date().toISOString(), cwd: dir, ...payload }), { ...env, ...extraEnv });
  return { ...r, json: r.stdout ? (JSON.parse(r.stdout) as Record<string, unknown>) : null };
};
const working = () => {
  const r = repo();
  const p = r.createProposal({ prompt_text: "x", session_id: SID, new_nodes: [{ ref: "a", title: "A" }] });
  r.approveProposal(p.proposal_id);
  r.activate(SID, p.node_ids["a"]!);
  return p.node_ids["a"]!;
};
/** Copilot's edit tool: PreToolUse, the edit itself, PostToolUse. */
const edit = (tool: "Edit" | "Write", path: string, apply: () => void, args: Record<string, unknown> = {}) => {
  const pre = fire("pre-tool-use", "PreToolUse", { tool_name: tool, tool_input: { path, ...args } });
  if (pre.json?.["permissionDecision"] === "deny") return pre;
  apply();
  fire("post-tool-use", "PostToolUse", { tool_name: tool, tool_input: { path, ...args }, tool_result: { result_type: "success", text_result_for_llm: "ok" } });
  return pre;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-copilot-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  write("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  mkdirSync(join(dir, ".trace"));
  env = { TRACE_PROJECT_DIR: dir, TRACE_APPROVAL_WAIT: "0" };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("GitHub Copilot CLI (through .claude/settings.json)", () => {
  it("is told apart from Claude Code by its timestamp", () => {
    expect(isCopilot({ session_id: "s", timestamp: "2026-12-07T10:00:00Z" })).toBe(true);
    // Fields of a real Claude Code PreToolUse payload: no timestamp.
    expect(isCopilot({ session_id: "s", transcript_path: "/t", cwd: "/c", permission_mode: "default", tool_use_id: "t", tool_name: "Edit", tool_input: {} })).toBe(false);
    expect(normalizeInput({ session_id: "s", timestamp: "x", cwd: "/w", tool_input: { path: "a.ts", old_str: "1", new_str: "2" } })).toMatchObject({
      agent: "copilot-cli",
      tool_input: { file_path: "a.ts", old_string: "1", new_string: "2" },
      snapshot_key: expect.stringMatching(/^copilot-/),
    });
  });

  it("SessionStart registers a gated session and hands over its id as additionalContext", () => {
    const r = fire("session-start", "SessionStart", { source: "startup" });
    expect(String(r.json?.["additionalContext"])).toContain(`trace session_id: ${SID}`);
    expect(repo().listSessions()).toMatchObject([{ id: SID, mode: "gated", agent: "copilot-cli" }]);
  });

  it("denies an edit while no approved node is active, in Copilot's format", () => {
    const r = edit("Edit", "src/a.ts", () => undefined, { old_str: "1", new_str: "2" });
    expect(r.exitCode).toBe(0);
    expect(r.json).toMatchObject({ permissionDecision: "deny" });
    expect(String(r.json?.["permissionDecisionReason"])).toContain(`session_id="${SID}"`);
  });

  it("allows edits on an active node and records each one with its real diff", () => {
    const node = working();
    expect(edit("Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\n"), { old_str: "a = 1", new_str: "a = 2" }).json).toEqual({ permissionDecision: "allow" });
    edit("Edit", "src/a.ts", () => write("src/a.ts", "export const a = 3;\n"), { old_str: "a = 2", new_str: "a = 3" });
    edit("Write", "src/new.ts", () => write("src/new.ts", "export const n = 1;\n"), { file_text: "export const n = 1;\n" });
    const changes = repo().listChanges({});
    expect(changes).toMatchObject([
      { file: "src/a.ts", node_id: node, attribution: "active", operation: "modify", session_id: SID },
      { file: "src/a.ts", operation: "modify" }, // a second edit of the same file is its own change
      { file: "src/new.ts", operation: "create" },
    ]);
    expect(changes[1]!.patch).toContain("-export const a = 2;");
    expect(changes[1]!.patch).toContain("+export const a = 3;");
  });

  it("tells the model where an edit was recorded (additionalContext)", () => {
    working();
    fire("pre-tool-use", "PreToolUse", { tool_name: "Edit", tool_input: { path: "src/a.ts" } });
    write("src/a.ts", "export const a = 5;\n");
    const post = fire("post-tool-use", "PostToolUse", { tool_name: "Edit", tool_input: { path: "src/a.ts" }, tool_result: { result_type: "success", text_result_for_llm: "ok" } });
    expect(String(post.json?.["additionalContext"])).toMatch(/recorded on R\d/);
  });

  it("denies self-approval from the shell and lets ordinary commands run", () => {
    expect(fire("pre-tool-use", "PreToolUse", { tool_name: "Bash", tool_input: { command: "trace approve PR1" } }).json).toMatchObject({ permissionDecision: "deny" });
    expect(fire("pre-tool-use", "PreToolUse", { tool_name: "Bash", tool_input: { command: "npm test" } }).json).toEqual({ permissionDecision: "allow" });
  });

  it("Stop resumes the agent once the user decided (same format as Claude Code)", () => {
    const r = repo();
    const p = r.createProposal({ prompt_text: "x", session_id: SID, new_nodes: [{ ref: "a", title: "A" }] });
    r.approveProposal(p.proposal_id);
    const out = fire("stop", "Stop", { transcript_path: "/t", stop_reason: "end_turn", stop_hook_active: false });
    expect(out.json).toMatchObject({ decision: "block" });
    expect(String(out.json?.["reason"])).toContain("Approved");
  });

  it("fails open when the tracer breaks (Copilot denies on any non-zero exit), and closed under strict", () => {
    rmSync(join(dir, ".trace"), { recursive: true });
    mkdirSync(join(dir, ".trace", "graph.db"), { recursive: true }); // the database cannot open
    const open = fire("pre-tool-use", "PreToolUse", { tool_name: "Edit", tool_input: { path: "src/a.ts" } });
    expect(open.exitCode).toBe(0);
    expect(open.json).toEqual({ permissionDecision: "allow" });
    const strict = fire("pre-tool-use", "PreToolUse", { tool_name: "Edit", tool_input: { path: "src/a.ts" } }, { TRACE_STRICT: "1" });
    expect(strict.json).toMatchObject({ permissionDecision: "deny" });
  });

  it("reads the files of an apply_patch text", () => {
    expect(patchFiles("*** Begin Patch\n*** Add File: n.ts\n+x\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-1\n+2\n*** Delete File: d.ts\n*** End Patch\n")).toEqual(["n.ts", "a.ts", "b.ts", "d.ts"]);
  });

  it("gates and records an edit sent as an apply_patch text (its edit tool, seen in a real session), one change per file", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-export const a = 1;\n+export const a = 2;\n*** Add File: src/n.ts\n+export const n = 1;\n*** End Patch\n";
    const call = (event: HookEvent, name: string) => fire(event, name, { tool_name: "Edit", tool_input: patch, tool_use_id: "custom_call_1" });
    expect(call("pre-tool-use", "PreToolUse").json).toMatchObject({ permissionDecision: "deny" });
    const node = working();
    expect(call("pre-tool-use", "PreToolUse").json).toEqual({ permissionDecision: "allow" });
    write("src/a.ts", "export const a = 2;\n");
    write("src/n.ts", "export const n = 1;\n");
    const post = call("post-tool-use", "PostToolUse");
    expect(String(post.json?.["additionalContext"])).toMatch(/src\/a\.ts\) recorded on R\d[\s\S]*src\/n\.ts\) recorded on R\d/);
    const changes = repo().listChanges({});
    expect(changes).toMatchObject([
      { file: "src/a.ts", node_id: node, operation: "modify" },
      { file: "src/n.ts", node_id: node, operation: "create" },
    ]);
    expect(changes[0]!.patch).toContain("+export const a = 2;");
    call("post-tool-use", "PostToolUse"); // the same call again: recorded once (idempotent on the per-file id)
    expect(repo().listChanges({})).toHaveLength(2);
  });

  it("an apply_patch touching .trace/ is denied", () => {
    working();
    const r = fire("pre-tool-use", "PreToolUse", { tool_name: "Edit", tool_input: "*** Begin Patch\n*** Add File: .trace/x\n+1\n*** End Patch\n", tool_use_id: "c2" });
    expect(r.json).toMatchObject({ permissionDecision: "deny" });
  });

  it("session start notes the session's project for a plugin MCP server that cannot see it", () => {
    fire("session-start", "SessionStart", { source: "startup" });
    expect(readSessionPointer(SID)).toBe(dir);
  });

  it("leaves Claude Code's own output untouched", () => {
    const r = runHook(
      "pre-tool-use",
      JSON.stringify({ session_id: "claude-1", transcript_path: "/t", cwd: dir, permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "src/a.ts") }, tool_use_id: "toolu_1" }),
      env,
    );
    expect(JSON.parse(r.stdout!)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  });
});
