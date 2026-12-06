import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addTrailer, installGitHooks, linkHead, stagedFiles } from "../src/commits.js";
import { runCommand } from "../src/cli/index.js";
import { buildReport } from "../src/report.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

let dir: string;
let repo: TraceRepo;
const git = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const write = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const change = (file: string, nodeId: string | null, patch = "--- a\n+++ b\n@@ -1 +1 @@\n-a\n+b\n") =>
  repo.recordChange({ sessionId: "S", tool: "Edit", file, operation: "modify", patch, nodeId, attribute: false });
const msgFile = () => {
  const f = join(dir, ".git", "COMMIT_EDITMSG");
  writeFileSync(f, "add things\n");
  return f;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-commits-"));
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  write("README.md", "# x\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
  repo.approveProposal(
    repo.createProposal({ prompt_text: "x", session_id: "S", new_nodes: [{ ref: "a", title: "Login" }, { ref: "b", title: "Docs" }] }).proposal_id,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("Trace-Node trailer", () => {
  it("names only the nodes behind the STAGED files (partial commit)", () => {
    write("src/login.ts", "x\n");
    write("docs/guide.md", "y\n");
    change("src/login.ts", "R1");
    change("docs/guide.md", "R2");
    git("add", "src/login.ts"); // docs/guide.md stays unstaged
    expect(stagedFiles(dir)).toEqual(["src/login.ts"]);
    const f = msgFile();
    expect(addTrailer(repo, dir, f)).toEqual(["R1"]);
    expect(readFileSync(f, "utf8")).toBe("add things\n\nTrace-Node: R1\n");
  });

  it("lists several nodes sorted, and keeps existing trailers intact", () => {
    write("a.ts", "1\n");
    write("b.ts", "2\n");
    change("b.ts", "R2");
    change("a.ts", "R1");
    git("add", "-A");
    const f = msgFile();
    writeFileSync(f, "msg\n\nSigned-off-by: T <t@t>\n");
    addTrailer(repo, dir, f);
    expect(readFileSync(f, "utf8")).toContain("Signed-off-by: T <t@t>\nTrace-Node: R1, R2");
  });

  it("adds nothing for unattributed changes, unknown files, or when the trailer is already there", () => {
    write("a.ts", "1\n");
    change("a.ts", null);
    git("add", "-A");
    const f = msgFile();
    expect(addTrailer(repo, dir, f)).toEqual([]);
    expect(readFileSync(f, "utf8")).toBe("add things\n");
    change("a.ts", "R1");
    writeFileSync(f, "msg\n\nTrace-Node: R1\n");
    addTrailer(repo, dir, f);
    expect(readFileSync(f, "utf8").match(/Trace-Node/g)).toHaveLength(1);
  });

  it("never throws, even without a repository or a message file", () => {
    expect(addTrailer(repo, join(dir, "nope"), join(dir, "missing.txt"))).toEqual([]);
  });
});

describe("linking commits", () => {
  it("links only the changes of files the commit contains", () => {
    write("src/login.ts", "x\n");
    write("docs/guide.md", "y\n");
    const c1 = change("src/login.ts", "R1");
    const c2 = change("docs/guide.md", "R2");
    git("add", "src/login.ts");
    git("commit", "-qm", "login");
    const { sha, linked } = linkHead(repo, dir);
    expect(linked).toBe(1);
    const byId = Object.fromEntries(repo.listChanges().map((c) => [c.id, c.commit_sha]));
    expect(byId[c1.id]).toBe(sha);
    expect(byId[c2.id]).toBeNull();
    git("add", "-A");
    git("commit", "-qm", "docs");
    expect(linkHead(repo, dir).linked).toBe(1);
    expect(repo.listChanges().find((c) => c.id === c2.id)!.commit_sha).not.toBe(sha);
  });

  it("does not steal a change that already belongs to an earlier commit", () => {
    write("a.ts", "1\n");
    const first = change("a.ts", "R1");
    git("add", "-A");
    git("commit", "-qm", "one");
    const { sha } = linkHead(repo, dir);
    write("a.ts", "2\n");
    const second = change("a.ts", "R1");
    git("add", "-A");
    git("commit", "-qm", "two");
    const next = linkHead(repo, dir);
    const all = repo.listChanges();
    expect(all.find((c) => c.id === first.id)!.commit_sha).toBe(sha);
    expect(all.find((c) => c.id === second.id)!.commit_sha).toBe(next.sha);
    expect(next.sha).not.toBe(sha);
  });

  it("reports nothing to link outside a repository", () => {
    expect(linkHead(repo, join(dir, "nope"))).toEqual({ sha: null, linked: 0 });
  });
});

describe("installGitHooks", () => {
  it("installs executable, fail-safe hooks, idempotently, and keeps an existing hook", () => {
    const hooks = join(dir, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "post-commit"), "#!/bin/sh\necho mine\n");
    const written = installGitHooks(dir, "/opt/trace/dist")!;
    installGitHooks(dir, "/opt/trace/dist");
    expect(written.map((w) => w.split("/").at(-1)).sort()).toEqual(["post-commit", "prepare-commit-msg"]);
    const post = readFileSync(join(hooks, "post-commit"), "utf8");
    expect(post).toContain("echo mine");
    expect(post.match(/# trace:begin/g)).toHaveLength(1);
    expect(post).toContain('node "/opt/trace/dist/cli/main.js" --project "$(git rev-parse --show-toplevel)" link-commit');
    expect(post).toContain("|| true");
    expect(readFileSync(join(hooks, "prepare-commit-msg"), "utf8")).toContain('trailer "$1" "$2"');
    expect(statSync(join(hooks, "post-commit")).mode & 0o111).not.toBe(0);
    for (const f of ["post-commit", "prepare-commit-msg"]) execFileSync("sh", ["-n", join(hooks, f)]); // valid shell
  });

  it("updates the block when the install path changes instead of duplicating it", () => {
    installGitHooks(dir, "/old/dist");
    installGitHooks(dir, "/new/dist");
    const post = readFileSync(join(dir, ".git", "hooks", "post-commit"), "utf8");
    expect(post).toContain("/new/dist");
    expect(post).not.toContain("/old/dist");
  });

  it("returns null outside a git repository", () => {
    const plain = mkdtempSync(join(tmpdir(), "trace-nogit-"));
    try {
      expect(installGitHooks(plain, "/x")).toBeNull();
      expect(existsSync(join(plain, ".git"))).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe("report", () => {
  it("groups by requirement, flags off-the-plan files and requirements without code", () => {
    repo.approveProposal(repo.createProposal({ prompt_text: "y", session_id: "S", new_nodes: [{ ref: "c", title: "Idle", acceptance: ["works"] }] }).proposal_id);
    change("src/login.ts", "R1");
    change("src/login.ts", "R1");
    change("stray.ts", null);
    const md = buildReport(repo.exportGraph());
    expect(md).toContain("### R1: Login (approved)");
    expect(md).toContain("- `src/login.ts` (+2 −2, 2 changes)");
    expect(md).toContain("## Off the plan (no requirement)\n\n- `stray.ts`");
    expect(md).toMatch(/## Requirements without code\n\n- R2: Docs \(approved\)\n- R3: Idle/);
  });

  it("an all-clear report says so", () => {
    change("src/login.ts", "R1");
    expect(buildReport(repo.exportGraph())).toContain("_Nothing: every change is tied to a requirement._");
  });

  it("--since keeps only changes carried by commits after the ref, plus uncommitted ones", () => {
    write("old.ts", "1\n");
    change("old.ts", "R1");
    git("add", "-A");
    git("commit", "-qm", "old");
    linkHead(repo, dir);
    const base = git("rev-parse", "HEAD").trim();
    write("new.ts", "2\n");
    change("new.ts", "R2");
    git("add", "-A");
    git("commit", "-qm", "new");
    linkHead(repo, dir);
    write("wip.ts", "3\n");
    change("wip.ts", "R2");
    const lines: string[] = [];
    expect(runCommand(["report", "--since", base], repo, { out: (s) => lines.push(s), err: () => {}, isTTY: true, projectDir: dir })).toBe(0);
    const md = lines.join("");
    expect(md).toContain("`new.ts`");
    expect(md).toContain("`wip.ts`");
    expect(md).not.toContain("`old.ts`");
    expect(md).toContain("1 change(s) not committed yet");
    const err: string[] = [];
    expect(runCommand(["report", "--since", "nope"], repo, { out: () => {}, err: (s) => err.push(s), isTTY: true, projectDir: dir })).toBe(2);
  });
});
