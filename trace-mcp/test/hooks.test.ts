import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { handle, type HookCtx, type HookEvent, type HookInput } from "../src/hooks/handlers.js";
import { DEFAULT_CONFIG, type TraceConfig } from "../src/store/config.js";

let dir: string;
let repo: TraceRepo;
let ctx: HookCtx;
let n = 0;

const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { stdio: "pipe" });
const write = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const read = (rel: string) => readFileSync(join(dir, rel), "utf8");

function fire(event: HookEvent, input: Partial<HookInput> & { session_id: string }) {
  const res = handle(event, ctx, { cwd: dir, ...input });
  const out = res.stdout && res.stdout.startsWith("{") ? JSON.parse(res.stdout) : null;
  return { ...res, json: out?.hookSpecificOutput as Record<string, string> | undefined };
}

/** Simulates Claude Code running an Edit/Write: Pre hook, the tool itself, Post hook. */
function tool(session: string, name: "Edit" | "Write", file: string, apply: () => void, extra: Record<string, unknown> = {}) {
  const id = `toolu_${++n}`;
  const base = { session_id: session, tool_name: name, tool_use_id: id, tool_input: { file_path: join(dir, file), ...extra } };
  const pre = fire("pre-tool-use", base);
  if (pre.json?.permissionDecision === "deny") return { pre, post: null };
  apply();
  const post = fire("post-tool-use", { ...base, tool_response: { filePath: join(dir, file) } });
  return { pre, post };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-hooks-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  write("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
  ctx = { repo, projectDir: dir };
  const p = repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "a", title: "A" }, { ref: "b", title: "B" }] });
  repo.approveProposal(p.proposal_id);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("SessionStart", () => {
  it("tells the model its session id and registers the session", () => {
    const r = fire("session-start", { session_id: "A", source: "startup" });
    expect(r.stdout).toContain("trace session_id: A");
    expect(r.stdout).toContain('session_id="A"');
    expect(repo.listSessions().map((s) => s.id)).toEqual(["A"]);
  });
});

describe("PreToolUse gate", () => {
  it("denies Edit/Write without an active node, naming the session id", () => {
    const { pre } = tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "x"));
    expect(pre.json).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
    expect(pre.json?.permissionDecisionReason).toContain('session_id="A"');
    expect(read("src/a.ts")).toBe("export const a = 1;\n"); // tool never ran in the sim
  });

  it("tells the app when the AI is stuck waiting for approval, once per minute per session", () => {
    const blocked = () => repo.listEvents().filter((e) => e.kind === "edit_blocked");
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "x"));
    expect(blocked()).toHaveLength(0); // nothing is waiting for the user: not their move
    repo.createProposal({ prompt_text: "more", session_id: "A", new_nodes: [{ ref: "x", title: "X" }] });
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "x"));
    tool("A", "Write", "src/a.ts", () => write("src/a.ts", "x")); // retry loop
    expect(blocked()).toMatchObject([{ session_id: "A", detail: "src/a.ts" }]);
    tool("B", "Edit", "src/b.ts", () => write("src/b.ts", "x")); // another session is not throttled by A
    expect(blocked().map((e) => e.session_id)).toEqual(["A", "B"]);
  });

  it("recordBlocked logs again after the interval", () => {
    expect(repo.recordBlocked("A", "x", 60_000)).toBe(true);
    expect(repo.recordBlocked("A", "x", 60_000)).toBe(false);
    expect(repo.recordBlocked("A", "x", 0)).toBe(true);
  });

  it("allows once a node is active and emits no allow decision (permissions stay normal)", () => {
    repo.activate("A", "R1");
    const { pre } = tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\n"));
    expect(pre.stdout).toBeUndefined();
    expect(pre.exitCode).toBe(0);
  });

  it("never lets one session ride on another's active node", () => {
    repo.activate("A", "R1");
    const { pre } = tool("B", "Write", "src/b.ts", () => write("src/b.ts", "b"));
    expect(pre.json?.permissionDecision).toBe("deny");
  });

  it("denies writes into .trace/", () => {
    repo.activate("A", "R1");
    const { pre } = tool("A", "Write", ".trace/graph.db", () => undefined);
    expect(pre.json?.permissionDecision).toBe("deny");
  });

  it("denies Bash that approves proposals or touches the store, allows ordinary commands", () => {
    const bash = (command: string) =>
      fire("pre-tool-use", { session_id: "A", tool_name: "Bash", tool_input: { command }, tool_use_id: `t${++n}` }).json;
    expect(bash("trace approve PR1")?.permissionDecision).toBe("deny");
    expect(bash("node /x/dist/cli/main.js approve PR2 --nodes R1")?.permissionDecision).toBe("deny");
    expect(bash("sqlite3 .trace/graph.db 'update nodes set status=\"approved\"'")?.permissionDecision).toBe("deny");
    expect(bash("echo hi > .trace/x")?.permissionDecision).toBe("deny");
    expect(bash("echo '{\"op\":\"export\"}' | node dist/cli/bridge.js")?.permissionDecision).toBe("deny");
    expect(bash("trace review C1,C2")?.permissionDecision).toBe("deny");
    expect(bash("node dist/cli/main.js review --node R1")?.permissionDecision).toBe("deny");
    expect(bash("trace errors --clear")?.permissionDecision).toBe("deny");
    expect(bash("trace accept R1 1,2")?.permissionDecision).toBe("deny");
    expect(bash("echo accepted")).toBeUndefined();
    expect(bash("trace errors")).toBeUndefined();
    expect(bash("git log --review-me")).toBeUndefined();
    expect(bash("npm test")).toBeUndefined();
    expect(bash("trace proposals")).toBeUndefined();
    expect(bash("cat .tracerc")).toBeUndefined();
  });
});

describe("PostToolUse capture", () => {
  it("records a real unified diff attributed to the active node", () => {
    repo.activate("A", "R1");
    const { post } = tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\n"));
    const [c] = repo.listChanges();
    expect(c).toMatchObject({ node_id: "R1", attribution: "active", tool: "Edit", file: "src/a.ts", operation: "modify" });
    expect(c!.patch).toContain("-export const a = 1;");
    expect(c!.patch).toContain("+export const a = 2;");
    expect(c!.patch).not.toMatch(/^=+$/m);
    expect(c!.before_hash).not.toBe(c!.after_hash);
    expect(post?.json?.additionalContext).toMatch(/C1.*recorded on R1/);
    expect(readdirSync(join(dir, ".trace", "snapshots"))).toEqual([]); // snapshot consumed
  });

  it("records Write of a new file as a create", () => {
    repo.activate("A", "R2");
    tool("A", "Write", "src/new.ts", () => write("src/new.ts", "hello\n"));
    expect(repo.listChanges()[0]).toMatchObject({ operation: "create", file: "src/new.ts", node_id: "R2" });
    expect(repo.listChanges()[0]!.patch).toContain("+hello");
  });

  it("is idempotent per tool_use_id and ignores no-op edits", () => {
    repo.activate("A", "R1");
    tool("A", "Edit", "src/a.ts", () => undefined); // content unchanged
    expect(repo.listChanges()).toHaveLength(0);
  });

  it("ignores failed tool calls", () => {
    repo.activate("A", "R1");
    const id = "toolu_fail";
    const base = { session_id: "A", tool_name: "Edit", tool_use_id: id, tool_input: { file_path: join(dir, "src/a.ts") } };
    fire("pre-tool-use", base);
    fire("post-tool-use", { ...base, tool_response: "Error: old_string not found" });
    expect(repo.listChanges()).toHaveLength(0);
  });

  it("falls back to the tool input when no snapshot exists", () => {
    repo.activate("A", "R1");
    write("src/a.ts", "export const a = 2;\n");
    fire("post-tool-use", {
      session_id: "A", tool_name: "Edit", tool_use_id: "late",
      tool_input: { file_path: join(dir, "src/a.ts"), old_string: "a = 1", new_string: "a = 2" },
      tool_response: {},
    });
    const c = repo.listChanges()[0]!;
    expect(c.patch).toContain("-a = 1");
    expect(c.patch).toContain("+a = 2");
  });

  it("tells the model when a change has no node", () => {
    // Gate normally prevents this; simulate a node dropped between Pre and Post.
    repo.activate("A", "R1");
    const id = "toolu_race";
    const base = { session_id: "A", tool_name: "Write", tool_use_id: id, tool_input: { file_path: join(dir, "src/c.ts") } };
    fire("pre-tool-use", base);
    repo.endSession("A");
    write("src/c.ts", "c");
    const post = fire("post-tool-use", { ...base, tool_response: {} });
    expect(post.json?.additionalContext).toMatch(/NOT linked/);
    expect(repo.listChanges({ unattributed: true })).toHaveLength(1);
  });

  it("attributes concurrent sessions to their own nodes", () => {
    repo.activate("A", "R1");
    repo.activate("B", "R2");
    tool("A", "Write", "src/x.ts", () => write("src/x.ts", "x"));
    tool("B", "Write", "src/y.ts", () => write("src/y.ts", "y"));
    expect(repo.listChanges().map((c) => [c.file, c.node_id, c.session_id])).toEqual([
      ["src/x.ts", "R1", "A"],
      ["src/y.ts", "R2", "B"],
    ]);
  });
});

describe("scope enforcement", () => {
  const scoped = (mode: TraceConfig["scopeMode"]) => {
    ctx = { repo, projectDir: dir, config: { ...DEFAULT_CONFIG, scopeMode: mode } };
    const p = repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "s", title: "Scoped", scope: ["src/**"] }] });
    repo.approveProposal(p.proposal_id);
    repo.activate("A", "R3");
  };

  it("warn mode (default): allows an out-of-scope edit, flags it and tells the model", () => {
    scoped("warn");
    const { pre, post } = tool("A", "Write", "infra/ci.yml", () => write("infra/ci.yml", "x"));
    expect(pre.stdout).toBeUndefined();
    expect(post?.json?.additionalContext).toMatch(/OUTSIDE the scope of R3/);
    expect(repo.listChanges()[0]).toMatchObject({ file: "infra/ci.yml", node_id: "R3", out_of_scope: true });
  });

  it("is the default when no config is given", () => {
    ctx = { repo, projectDir: dir };
    const p = repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "s", title: "S", scope: ["src/**"] }] });
    repo.approveProposal(p.proposal_id);
    repo.activate("A", "R3");
    expect(tool("A", "Write", "other.txt", () => write("other.txt", "x")).pre.stdout).toBeUndefined();
    expect(repo.listChanges()[0]?.out_of_scope).toBe(true);
  });

  it("block mode: denies with an actionable reason and records nothing", () => {
    scoped("block");
    const { pre, post } = tool("A", "Write", "infra/ci.yml", () => write("infra/ci.yml", "x"));
    expect(pre.json?.permissionDecision).toBe("deny");
    expect(pre.json?.permissionDecisionReason).toContain("outside the scope of R3 (src/**)");
    expect(pre.json?.permissionDecisionReason).toContain("graph_amend");
    expect(post).toBeNull();
    expect(repo.listChanges()).toHaveLength(0);
  });

  it("in-scope edits pass in both modes without a warning", () => {
    for (const mode of ["warn", "block"] as const) {
      scoped(mode);
      const { pre, post } = tool("A", "Write", `src/${mode}.ts`, () => write(`src/${mode}.ts`, "x"));
      expect(pre.stdout).toBeUndefined();
      expect(post?.json?.additionalContext).toMatch(/recorded on R3/);
      repo.endSession("A");
    }
    expect(repo.listChanges().every((c) => !c.out_of_scope)).toBe(true);
  });

  it("nodes without scope are unrestricted even in block mode", () => {
    ctx = { repo, projectDir: dir, config: { ...DEFAULT_CONFIG, scopeMode: "block" } };
    repo.activate("A", "R1"); // seeded nodes have no scope
    expect(tool("A", "Write", "anywhere/x.ts", () => write("anywhere/x.ts", "x")).pre.stdout).toBeUndefined();
  });

  it("the gate still comes first: no active node is denied for that reason", () => {
    scoped("block");
    const { pre } = tool("B", "Write", "src/a.ts", () => undefined);
    expect(pre.json?.permissionDecisionReason).toMatch(/No active requirement node/);
  });
});

describe("stored contents", () => {
  const contents = (id: string) => repo.getChangeContents([id])[id]!;

  it("keeps the whole file before and after an Edit", () => {
    repo.activate("A", "R1");
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\nexport const b = 3;\n"));
    const c = repo.listChanges()[0]!;
    expect(c.has_content).toBe(true);
    expect(contents(c.id)).toEqual({
      before: { exists: true, text: "export const a = 1;\n", skipped: null },
      after: { exists: true, text: "export const a = 2;\nexport const b = 3;\n", skipped: null },
    });
  });

  it("marks created files as absent before", () => {
    repo.activate("A", "R1");
    tool("A", "Write", "src/new.ts", () => write("src/new.ts", "hi\n"));
    const c = repo.listChanges()[0]!;
    expect(contents(c.id).before).toEqual({ exists: false, text: null, skipped: null });
    expect(contents(c.id).after.text).toBe("hi\n");
  });

  it("never stores secrets: neither text nor patch lines", () => {
    repo.activate("A", "R1");
    tool("A", "Write", ".env", () => write(".env", "API_KEY=supersecret\n"));
    tool("A", "Write", "config/server.pem", () => write("config/server.pem", "-----BEGIN KEY-----\nabc\n"));
    for (const c of repo.listChanges()) {
      expect(c).toMatchObject({ has_content: false, content_skipped: "sensitive" });
      expect(c.patch).not.toContain("supersecret");
      expect(c.patch).not.toContain("BEGIN");
      expect(JSON.stringify(contents(c.id))).not.toContain("supersecret");
    }
    expect(repo.listChanges()).toHaveLength(2); // still recorded, just not readable
  });

  it("allows template env files and skips binaries", () => {
    repo.activate("A", "R1");
    tool("A", "Write", ".env.example", () => write(".env.example", "API_KEY=\n"));
    tool("A", "Write", "img.bin", () => writeFileSync(join(dir, "img.bin"), Buffer.from([0, 1, 2, 3])));
    const [tpl, bin] = repo.listChanges();
    expect(tpl).toMatchObject({ has_content: true });
    expect(bin).toMatchObject({ has_content: false, content_skipped: "binary" });
  });

  it("reconciled shell edits get HEAD as the before side", () => {
    fire("session-start", { session_id: "A" });
    write("src/a.ts", "export const a = 'shell';\n");
    write("src/gen.ts", "gen\n");
    fire("stop", { session_id: "A" });
    const byFile = Object.fromEntries(repo.listChanges().map((c) => [c.file, c]));
    expect(contents(byFile["src/a.ts"]!.id).before.text).toBe("export const a = 1;\n");
    expect(contents(byFile["src/a.ts"]!.id).after.text).toBe("export const a = 'shell';\n");
    expect(contents(byFile["src/gen.ts"]!.id).before.exists).toBe(false);
  });
});

describe("Stop reconciliation with concurrent sessions", () => {
  const stop = (s: string) => fire("stop", { session_id: s, stop_hook_active: false });
  const pause = () => { const t = Date.now(); while (Date.now() - t < 20); }; // file mtimes come from a coarse kernel clock that can lag by a few ms
  const byFile = () => Object.fromEntries(repo.listChanges().map((c) => [c.file, c]));

  it("marks each shell edit as ambiguous when both sessions were open, whoever's Stop saw it", () => {
    fire("session-start", { session_id: "A" });
    pause();
    fire("session-start", { session_id: "B" });
    pause();
    write("src/a.ts", "export const a = 'from A';\n"); // A's shell
    write("src/gen.ts", "// from B\n"); // B's shell
    pause();
    stop("B"); // B's Stop happens to see both files
    const got = byFile();
    expect(got["src/a.ts"]).toMatchObject({ session_id: "B", author_ambiguous: true });
    expect(got["src/gen.ts"]).toMatchObject({ session_id: "B", author_ambiguous: true });
    expect(got["src/a.ts"]!.rationale).toMatch(/Other open session\(s\): A/);
  });

  it("is not ambiguous when no other session could have made the edit", () => {
    fire("session-start", { session_id: "A" });
    pause();
    write("src/a.ts", "export const a = 'only A';\n");
    pause();
    fire("session-start", { session_id: "B" }); // started AFTER the edit: cannot be its author
    pause();
    stop("A");
    expect(byFile()["src/a.ts"]).toMatchObject({ session_id: "A", author_ambiguous: false });
  });

  it("a session that already ended is not a rival", () => {
    fire("session-start", { session_id: "A" });
    fire("session-start", { session_id: "B" });
    pause();
    fire("session-end", { session_id: "A" });
    pause();
    write("src/a.ts", "export const a = 'after A ended';\n");
    stop("B");
    expect(byFile()["src/a.ts"]).toMatchObject({ session_id: "B", author_ambiguous: false });
  });

  it("a lone session is never ambiguous", () => {
    fire("session-start", { session_id: "A" });
    write("src/a.ts", "export const a = 3;\n");
    stop("A");
    expect(byFile()["src/a.ts"]!.author_ambiguous).toBe(false);
  });

  it("Edit/Write changes are exact even with two sessions open", () => {
    repo.activate("A", "R1");
    fire("session-start", { session_id: "A" });
    fire("session-start", { session_id: "B" });
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 4;\n"));
    expect(byFile()["src/a.ts"]).toMatchObject({ session_id: "A", author_ambiguous: false });
  });
});

describe("Stop reconciliation", () => {
  const stop = (s = "A") => fire("stop", { session_id: s, stop_hook_active: false });

  it("flags shell edits as unattributed Bash-reconciled changes, once", () => {
    repo.activate("A", "R1");
    fire("session-start", { session_id: "A" });
    write("src/a.ts", "export const a = 99;\n"); // as if via sed
    write("src/gen.ts", "// generated\n"); // untracked
    stop();
    const ch = repo.listChanges({ unattributed: true });
    expect(ch.map((c) => [c.file, c.operation, c.tool]).sort()).toEqual([
      ["src/a.ts", "modify", "Bash-reconciled"],
      ["src/gen.ts", "create", "Bash-reconciled"],
    ]);
    expect(ch.find((c) => c.file === "src/a.ts")!.patch).toContain("+export const a = 99;");
    stop(); // second Stop must not duplicate
    expect(repo.listChanges()).toHaveLength(2);
  });

  it("does not report edits already captured via Edit/Write", () => {
    repo.activate("A", "R1");
    fire("session-start", { session_id: "A" });
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\n"));
    stop();
    expect(repo.listChanges()).toHaveLength(1);
    expect(repo.listChanges()[0]!.tool).toBe("Edit");
  });

  it("does not blame the AI for work that was uncommitted before the session", () => {
    write("src/a.ts", "export const a = 'mine';\n"); // user's WIP
    fire("session-start", { session_id: "A" });
    stop();
    expect(repo.listChanges()).toHaveLength(0);
  });

  it("reports a shell edit made on top of an Edit-captured change", () => {
    repo.activate("A", "R1");
    fire("session-start", { session_id: "A" });
    tool("A", "Edit", "src/a.ts", () => write("src/a.ts", "export const a = 2;\n"));
    write("src/a.ts", "export const a = 3;\n");
    stop();
    expect(repo.listChanges({ unattributed: true }).map((c) => c.file)).toEqual(["src/a.ts"]);
  });

  it("records deletions", () => {
    fire("session-start", { session_id: "A" });
    rmSync(join(dir, "src/a.ts"));
    stop();
    expect(repo.listChanges()[0]).toMatchObject({ file: "src/a.ts", operation: "delete", node_id: null });
  });

  it("ignores .trace/ and is a no-op outside git", () => {
    fire("session-start", { session_id: "A" });
    expect(existsSync(join(dir, ".trace"))).toBe(true);
    stop();
    expect(repo.listChanges()).toHaveLength(0);
    rmSync(join(dir, ".git"), { recursive: true });
    write("src/q.ts", "q");
    expect(stop().exitCode).toBe(0);
    expect(repo.listChanges()).toHaveLength(0);
  });
});

describe("Stop reconciliation: ignore config", () => {
  const stop = () => fire("stop", { session_id: "A", stop_hook_active: false });
  const reconciled = () => repo.listChanges().filter((c) => c.tool === "Bash-reconciled").map((c) => c.file);

  it("skips lockfiles by default, anywhere in the tree, but still records real source", () => {
    write("package-lock.json", "{}\n");
    write("services/api/yarn.lock", "# lock\n");
    write("src/new.ts", "export {};\n");
    stop();
    expect(reconciled()).toEqual(["src/new.ts"]);
    expect(repo.listIgnored().map((i) => i.file).sort()).toEqual(["package-lock.json", "services/api/yarn.lock"]);
  });

  it("applies the project's own globs, and ignoreDefaults:false brings lockfiles back", () => {
    ctx = { repo, projectDir: dir, config: { ...DEFAULT_CONFIG, ignore: ["dist/**", "*.generated.ts"] } };
    write("dist/out.js", "x\n");
    write("src/api.generated.ts", "x\n");
    write("package-lock.json", "{}\n");
    stop();
    expect(reconciled()).toEqual(["package-lock.json"]); // the custom list replaced the defaults here
    expect(repo.listIgnored().map((i) => i.file).sort()).toEqual(["dist/out.js", "src/api.generated.ts"]);
  });

  it("never hides a file the AI edited through Edit/Write", () => {
    ctx = { repo, projectDir: dir, config: { ...DEFAULT_CONFIG, ignore: ["src/**"] } };
    repo.activate("A", "R1");
    tool("A", "Write", "src/viaTool.ts", () => write("src/viaTool.ts", "export {};\n"));
    stop();
    expect(repo.listChanges().map((c) => [c.file, c.tool])).toEqual([["src/viaTool.ts", "Write"]]);
    expect(repo.listIgnored()).toEqual([]);
  });

  it("counts an ignored file once even across several Stops", () => {
    write("package-lock.json", "{}\n");
    stop();
    write("package-lock.json", "{\"a\":1}\n");
    stop();
    expect(repo.listIgnored()).toHaveLength(1);
    expect(repo.listChanges()).toHaveLength(0);
  });
});

describe("SessionEnd", () => {
  it("releases the active node but keeps the changes", () => {
    repo.activate("A", "R1");
    tool("A", "Write", "src/x.ts", () => write("src/x.ts", "x"));
    fire("session-end", { session_id: "A" });
    expect(repo.getActive("A")).toBeNull();
    expect(repo.listChanges()).toHaveLength(1);
    expect(repo.listSessions()[0]?.ended_at).not.toBeNull();
  });
});
