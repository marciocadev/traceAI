import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { grokTarget, runGrokHook, undoEdits, type GrokEvent } from "../src/hooks/grok.js";
import { normalizeInput, runHook } from "../src/hooks/run.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

// Payloads shaped as https://docs.grok.com/build/agents-window/hooks documents them.
const CONV = "668320d2-2fd8-4888-b33c-2a466fec86e7";
let dir: string;
let env: NodeJS.ProcessEnv;
const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });
const write = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const repo = () => new TraceRepo(openDb(join(dir, ".trace", "graph.db")), { projectId: "p" });
const base = () => ({
  conversation_id: CONV,
  generation_id: "gen-1",
  model: "grok-code",
  hook_event_name: "x",
  cursor_version: "3.1.0",
  workspace_roots: [dir],
  user_email: null,
  transcript_path: null,
});
const hook = (event: GrokEvent, payload: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) => {
  const r = runGrokHook(event, JSON.stringify({ ...base(), hook_event_name: event, ...payload }), { ...env, ...extraEnv });
  return { ...r, json: r.stdout ? (JSON.parse(r.stdout) as Record<string, unknown>) : null };
};
/** An approved node, active for the Grok conversation. */
const working = (scope: string[] = []) => {
  const r = repo();
  const p = r.createProposal({ prompt_text: "x", session_id: CONV, new_nodes: [{ ref: "a", title: "A", scope }] });
  r.approveProposal(p.proposal_id);
  r.activate(CONV, p.node_ids["a"]!);
  return p.node_ids["a"]!;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-grok-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  write("src/a.ts", "export const a = 1;\nexport const b = 2;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  mkdirSync(join(dir, ".trace"));
  // Grok Build sets these for every hook (CLAUDE_PROJECT_DIR as an alias, for Claude compatibility).
  env = { CURSOR_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: dir, CURSOR_VERSION: "3.1.0", TRACE_APPROVAL_WAIT: "0" };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Grok Build hooks (Agents Window)", () => {
  it("sessionStart registers a gated session and hands the id over as additional_context", () => {
    const r = hook("sessionStart", { session_id: CONV, is_background_agent: false, composer_mode: "agent" });
    expect(r.exitCode).toBe(0);
    expect(String(r.json?.["additional_context"])).toContain(`trace session_id: ${CONV}`);
    expect(repo().listSessions()).toMatchObject([{ id: CONV, mode: "gated", agent: "grok-build 3.1.0" }]);
  });

  it("preToolUse denies a Write while no approved node is active, telling the agent its session id", () => {
    const r = hook("preToolUse", { tool_name: "Write", tool_input: { file_path: "src/a.ts" }, tool_use_id: "t1", cwd: dir });
    expect(r.exitCode).toBe(0);
    expect(r.json).toMatchObject({ permission: "deny" });
    expect(String(r.json?.["agent_message"])).toContain(`session_id="${CONV}"`);
  });

  it("preToolUse denies even when the Write's input has no path it can read", () => {
    expect(hook("preToolUse", { tool_name: "Delete", tool_input: { something: 1 } }).json).toMatchObject({ permission: "deny" });
  });

  it("allows edits once a node is active, and records them with the real diff (snapshot from preToolUse)", () => {
    const node = working();
    expect(hook("preToolUse", { tool_name: "Write", tool_input: { file_path: "src/a.ts" }, cwd: dir }).json).toEqual({ permission: "allow" });
    write("src/a.ts", "export const a = 10;\nexport const b = 2;\n");
    const r = hook("afterFileEdit", { file_path: join(dir, "src/a.ts"), edits: [{ old_string: "a = 1;", new_string: "a = 10;" }] });
    expect(r.json).toEqual({});
    const [c] = repo().listChanges({});
    expect(c).toMatchObject({ file: "src/a.ts", node_id: node, attribution: "active", session_id: CONV, operation: "modify" });
    expect(c!.patch).toContain("-export const a = 1;");
    expect(c!.patch).toContain("+export const a = 10;");
  });

  it("without a snapshot, rebuilds the file before the edits by undoing them", () => {
    working();
    write("src/a.ts", "export const a = 10;\nexport const b = 20;\n");
    hook("afterFileEdit", { file_path: join(dir, "src/a.ts"), edits: [{ old_string: "a = 1;", new_string: "a = 10;" }, { old_string: "b = 2;", new_string: "b = 20;" }] });
    hook("afterFileEdit", { file_path: join(dir, "src/a.ts"), edits: [] }); // nothing to rebuild: still recorded, but no stored "before"
    const r = repo();
    const [c] = r.listChanges({});
    expect(r.getChangeContents([c!.id])[c!.id]).toMatchObject({ before: { text: "export const a = 1;\nexport const b = 2;\n" } });
  });

  it("records a new file as created", () => {
    working();
    write("src/new.ts", "export const n = 1;\n");
    hook("afterFileEdit", { file_path: join(dir, "src/new.ts"), edits: [{ old_string: "", new_string: "export const n = 1;\n" }] });
    expect(repo().listChanges({})).toMatchObject([{ file: "src/new.ts", operation: "create" }]);
  });

  it("beforeShellExecution blocks self-approval and the store, and lets ordinary commands run", () => {
    expect(hook("beforeShellExecution", { command: "trace approve PR1", cwd: dir, sandbox: false }).json).toMatchObject({ permission: "deny" });
    expect(hook("beforeShellExecution", { command: "sqlite3 .trace/graph.db 'select 1'", cwd: dir }).json).toMatchObject({ permission: "deny" });
    expect(hook("beforeShellExecution", { command: "npm test", cwd: dir }).json).toEqual({ permission: "allow" });
  });

  it("stop resumes the agent with followup_message once the user decided", () => {
    const r = repo();
    const p = r.createProposal({ prompt_text: "x", session_id: CONV, new_nodes: [{ ref: "a", title: "A" }] });
    r.approveProposal(p.proposal_id);
    const out = hook("stop", { status: "completed", loop_count: 0 });
    expect(String(out.json?.["followup_message"])).toContain("Approved");
    expect(hook("stop", { status: "completed", loop_count: 1 }).json).toEqual({}); // told once
  });

  it("sessionEnd closes the session", () => {
    hook("sessionStart", { session_id: CONV });
    hook("sessionEnd", { session_id: CONV, reason: "completed", duration_ms: 10 });
    expect(repo().listSessions()[0]!.ended_at).not.toBeNull();
  });

  it("stays out of projects that are not traced, and answers with valid JSON when it fails", () => {
    rmSync(join(dir, ".trace"), { recursive: true });
    expect(hook("preToolUse", { tool_name: "Write", tool_input: { file_path: "x" } }).json).toEqual({ permission: "allow" });
    expect(existsSync(join(dir, ".trace"))).toBe(false);
    mkdirSync(join(dir, ".trace"));
    const broken = runGrokHook("preToolUse", "not json", env);
    expect(JSON.parse(broken.stdout!)).toEqual({ permission: "allow" }); // fail open, but parseable (Grok blocks on bad JSON)
    expect(repo().exportGraph().hook_errors).toHaveLength(1);
  });

  it("is a no-op under the Terminal UI, which runs .claude/settings.json instead", () => {
    expect(hook("preToolUse", { tool_name: "Write", tool_input: {} }, { GROK_HOOK_EVENT: "PreToolUse" }).json).toEqual({ permission: "allow" });
  });

  it("finds the target path under the usual names, and undoes edits only when it can place them", () => {
    expect(grokTarget({ path: "a" })).toBe("a");
    expect(grokTarget({ target_file: "b" })).toBe("b");
    expect(grokTarget({})).toBeNull();
    write("x.txt", "new text\n");
    expect(undoEdits(join(dir, "x.txt"), [{ old_string: "old", new_string: "missing" }])).toBeNull();
    expect(undoEdits(join(dir, "x.txt"), [{ old_string: "old", new_string: "new" }])?.text).toBe("old text\n");
  });
});

describe("Grok Build Terminal UI (through .claude/settings.json)", () => {
  it("reads its camelCase payload and denies in its own format", () => {
    const r = runHook(
      "pre-tool-use",
      JSON.stringify({ hookEventName: "PreToolUse", sessionId: "tui-1", cwd: dir, workspaceRoot: dir, toolName: "Write", toolInput: { file_path: join(dir, "src/a.ts") } }),
      { ...env, GROK_HOOK_EVENT: "PreToolUse", GROK_SESSION_ID: "tui-1" },
    );
    expect(r.exitCode).toBe(2);
    expect(JSON.parse(r.stdout!)).toMatchObject({ decision: "deny" });
    expect(r.stderr).toContain("No active requirement node for session tui-1");
  });

  it("maps its field and tool names; Claude Code's input is untouched", () => {
    expect(normalizeInput({ sessionId: "s", toolName: "Shell", toolInput: { command: "ls" }, workspaceRoot: "/w" })).toMatchObject({
      session_id: "s", tool_name: "Bash", tool_input: { command: "ls" }, cwd: "/w",
    });
    const claude = { session_id: "c", tool_name: "Edit", cwd: "/x" };
    expect(normalizeInput(claude)).toBe(claude);
  });

  it("an ordinary command runs", () => {
    const r = runHook("pre-tool-use", JSON.stringify({ sessionId: "tui-1", cwd: dir, toolName: "Bash", toolInput: { command: "ls" } }), { ...env, GROK_HOOK_EVENT: "PreToolUse" });
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(dir, "src/a.ts"), "utf8")).toContain("a = 1");
  });
});
