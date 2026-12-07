import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditWatcher, auditSessionId, auditWanted, isClaudeCode } from "../src/audit.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

let dir: string;
let repo: TraceRepo;
const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });
/** Writes a file and backdates it, so the watcher's "still being written" grace period does not hide it. */
const write = (rel: string, text: string, ageMs = 5_000) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(join(dir, rel), t, t);
};
const SESSION = "codex-mcp-client-1a2b3c4d";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-audit-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  // Older than later edits: git trusts an unchanged size + mtime, so the commit's files must not share the edits' mtime.
  write("src/a.ts", "export const a = 1;\n", 120_000);
  write("README.md", "hello\n", 120_000);
  git("add", "-A");
  git("commit", "-qm", "init");
  repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
  repo.touchSession(SESSION, { mode: "audit", agent: "codex-mcp-client 0.98.0" });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const watcher = (ignore: string[] = []) => {
  const w = new AuditWatcher(repo, dir, SESSION, ignore);
  expect(w.start()).toBe(true);
  return w;
};
const approved = (scope: string[] = []) => {
  const p = repo.createProposal({ prompt_text: "x", session_id: SESSION, new_nodes: [{ ref: "a", title: "A", scope }] });
  repo.approveProposal(p.proposal_id);
  return p.node_ids["a"]!;
};

describe("who is audited", () => {
  it("audits every client but Claude Code under auto, everyone under on, nobody under off", () => {
    expect(isClaudeCode("claude-code")).toBe(true);
    expect(auditWanted("auto", "claude-code")).toBe(false);
    expect(auditWanted("auto", "codex-mcp-client")).toBe(true);
    expect(auditWanted("auto", "gemini-cli-mcp-client")).toBe(true);
    expect(auditWanted("auto", undefined)).toBe(false);
    expect(auditWanted("on", "claude-code")).toBe(true);
    expect(auditWanted("off", "codex-mcp-client")).toBe(false);
  });

  it("names the session after the agent", () => {
    expect(auditSessionId("Codex MCP Client")).toMatch(/^codex-mcp-client-[0-9a-f]{8}$/);
    expect(auditSessionId(undefined)).toMatch(/^agent-[0-9a-f]{8}$/);
    expect(auditSessionId("Codex MCP Client")).not.toBe(auditSessionId("Codex MCP Client"));
  });

  it("stores the session as audit, with its agent; hook sessions stay gated", () => {
    repo.touchSession("claude-1");
    repo.touchSession(SESSION); // a later plain touch does not turn it back into gated
    const byId = Object.fromEntries(repo.listSessions().map((s) => [s.id, s]));
    expect(byId[SESSION]).toMatchObject({ mode: "audit", agent: "codex-mcp-client 0.98.0" });
    expect(byId["claude-1"]).toMatchObject({ mode: "gated", agent: null });
    expect(repo.exportGraph().sessions.find((s) => s.id === SESSION)?.mode).toBe("audit");
  });
});

describe("forgetting an empty audit session", () => {
  it("removes a session that left nothing, keeps one that did", () => {
    expect(repo.forgetEmptySession(SESSION)).toBe(true);
    expect(repo.listSessions()).toEqual([]);
    expect(repo.exportGraph().events).toEqual([]);
    repo.touchSession("busy", { mode: "audit" });
    repo.createProposal({ prompt_text: "x", session_id: "busy", new_nodes: [{ ref: "a", title: "A" }] });
    expect(repo.forgetEmptySession("busy")).toBe(false);
    expect(repo.listSessions().map((s) => s.id)).toEqual(["busy"]);
  });
});

describe("audit watcher", () => {
  it("records an edit made with no approved node active as work nobody asked for", () => {
    const w = watcher();
    write("src/new.ts", "export const n = 2;\n");
    const [c] = w.scan();
    expect(c).toMatchObject({ tool: "Observed", file: "src/new.ts", operation: "create", attribution: "unattributed", node_id: null, session_id: SESSION });
    expect(c!.patch).toContain("+export const n = 2;");
    expect(w.scan()).toEqual([]); // nothing new
  });

  it("attributes edits to the active node and flags the ones outside its scope", () => {
    const node = approved(["src/**"]);
    repo.activate(SESSION, node);
    const w = watcher();
    write("src/a.ts", "export const a = 2;\n");
    write("README.md", "hello, world\n");
    const byFile = Object.fromEntries(w.scan().map((c) => [c.file, c]));
    expect(byFile["src/a.ts"]).toMatchObject({ node_id: node, attribution: "active", out_of_scope: false, operation: "modify" });
    expect(byFile["src/a.ts"]!.patch).toContain("-export const a = 1;");
    expect(byFile["README.md"]).toMatchObject({ node_id: node, out_of_scope: true });
  });

  it("diffs each edit against the previous one, not against HEAD", () => {
    const w = watcher();
    write("src/a.ts", "export const a = 2;\n");
    w.scan();
    write("src/a.ts", "export const a = 3;\n");
    const [c] = w.scan();
    expect(c!.patch).toContain("-export const a = 2;");
    expect(c!.patch).toContain("+export const a = 3;");
    expect(repo.getChangeContents([c!.id])[c!.id]).toMatchObject({ before: { text: "export const a = 2;\n" }, after: { text: "export const a = 3;\n" } });
  });

  it("does not report what was already uncommitted when the session began, only what changed after", () => {
    write("README.md", "local work\n");
    const w = watcher();
    expect(w.scan()).toEqual([]);
    write("README.md", "local work, then the agent\n");
    const [c] = w.scan();
    expect(c!.patch).toContain("-local work\n");
  });

  it("records reverts and deletions", () => {
    const w = watcher();
    write("src/a.ts", "export const a = 2;\n");
    w.scan();
    git("checkout", "--", "src/a.ts");
    const t = (Date.now() - 5_000) / 1000;
    utimesSync(join(dir, "src/a.ts"), t, t);
    expect(w.scan()).toMatchObject([{ file: "src/a.ts", operation: "modify" }]);
    unlinkSync(join(dir, "README.md"));
    expect(w.scan()).toMatchObject([{ file: "README.md", operation: "delete" }]);
  });

  it("waits for a file that was just written, unless told to flush", () => {
    const w = watcher();
    write("src/a.ts", "export const a = 2;\n", 0);
    expect(w.scan()).toEqual([]);
    expect(w.scan({ settle: false })).toHaveLength(1);
  });

  it("skips a change another session already recorded in the same state", () => {
    const w = watcher();
    write("src/a.ts", "export const a = 2;\n");
    const other = new AuditWatcher(repo, dir, "gemini-cli-1", []);
    other.start();
    // started after the edit: for "other" it is baseline. Make a fresh edit both can see.
    write("src/a.ts", "export const a = 3;\n");
    expect(other.scan()).toHaveLength(1);
    expect(w.scan()).toEqual([]);
    expect(repo.listChanges({ file: "src/a.ts" })).toHaveLength(1);
  });

  it("counts ignored files instead of recording them", () => {
    const w = watcher(["*.lock"]);
    write("deps.lock", "x\n");
    expect(w.scan()).toEqual([]);
    expect(repo.exportGraph().changes).toEqual([]);
  });

  it("needs git", () => {
    const plain = mkdtempSync(join(tmpdir(), "trace-audit-nogit-"));
    try {
      expect(new AuditWatcher(repo, plain, SESSION, []).start()).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("migration v13", () => {
  it("rebuilds changes keeping every row and its stored content, and accepts Observed", () => {
    const file = join(dir, "graph.db");
    const r1 = new TraceRepo(openDb(file), { projectId: "p" });
    const c = r1.recordChange({
      sessionId: "A", tool: "Edit", file: "src/a.ts", operation: "modify", patch: "p", beforeHash: "h1", afterHash: "h2",
      contents: { before: { exists: true, text: "a", skipped: null }, after: { exists: true, text: "b", skipped: null } },
    });
    r1.setReviewed([c.id], true);
    // Back to v12 by hand, then reopen so v13 runs on a populated store.
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE sessions DROP COLUMN mode; ALTER TABLE sessions DROP COLUMN agent; PRAGMA user_version = 12");
    raw.close();
    const r2 = new TraceRepo(openDb(file), { projectId: "p" });
    const [kept] = r2.listChanges({});
    expect(kept).toMatchObject({ id: c.id, tool: "Edit", file: "src/a.ts" });
    expect(kept!.reviewed_at).not.toBeNull();
    expect(r2.getChangeContents([c.id])[c.id]).toMatchObject({ before: { text: "a" }, after: { text: "b" } });
    const check = new DatabaseSync(file);
    expect(check.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: 13 });
    check.close();
    expect(r2.recordChange({ sessionId: "B", tool: "Observed", file: "x", operation: "create", patch: "p" }).tool).toBe("Observed");
  });
});
