import { beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { runCommand, type CliIo } from "../src/cli/index.js";

let repo: TraceRepo;
let out: string;
let err: string;
const io = (isTTY: boolean): CliIo => ({ out: (s) => (out += s), err: (s) => (err += s), isTTY });
const trace = (args: string[], tty = true) => {
  out = ""; err = "";
  return runCommand(args, repo, io(tty));
};

beforeEach(() => {
  repo = new TraceRepo(openDb(":memory:"), { projectId: "proj" });
  repo.createProposal({
    prompt_text: "JWT login",
    session_id: "A",
    new_nodes: [
      { ref: "a", title: "User model" },
      { ref: "b", title: "Login endpoint", depends_on: ["a"], acceptance: ["401 on wrong password"] },
    ],
  });
});

describe("trace CLI", () => {
  it("lists pending proposals and shows one in detail", () => {
    expect(trace(["proposals"])).toBe(0);
    expect(out).toMatch(/PR1\s+pending\s+2 node\(s\)/);
    expect(trace(["show", "PR1"])).toBe(0);
    expect(out).toContain("JWT login");
    expect(out).toContain("R2 [proposed] (explicit) Login endpoint  <- R1");
    expect(out).toContain("[ ] 1. 401 on wrong password");
  });

  it("approves from a terminal, and the model can then activate", () => {
    expect(trace(["approve", "PR1"])).toBe(0);
    expect(out).toContain("PR1 is now approved");
    expect(repo.activate("A", "R1").status).toBe("in_progress");
  });

  it("refuses to approve or reject without a TTY (the AI's shell has none)", () => {
    expect(trace(["approve", "PR1"], false)).toBe(3);
    expect(err).toMatch(/without a terminal/);
    expect(trace(["reject", "PR1"], false)).toBe(3);
    expect(repo.getNode("R1")?.status).toBe("proposed");
  });

  it("supports partial approval and rejection with --nodes", () => {
    expect(trace(["approve", "PR1", "--nodes", "R1"])).toBe(0);
    expect(repo.getNode("R1")?.status).toBe("approved");
    expect(trace(["reject", "PR1", "--nodes", "R2"])).toBe(0);
    expect(repo.getNode("R2")?.status).toBe("rejected");
  });

  it("reports domain errors with exit code 1 and bad usage with 2", () => {
    expect(trace(["approve", "PR1", "--nodes", "R2"])).toBe(1);
    expect(err).toMatch(/dependency_not_approved/);
    expect(trace(["approve", "PR9"])).toBe(1);
    expect(trace(["approve"])).toBe(2);
    expect(trace(["bogus"])).toBe(2);
    expect(trace(["nodes", "--status", "nope"])).toBe(2);
    expect(err).toMatch(/unknown status/);
  });

  it("shows scopes in proposals and flags out-of-scope changes", () => {
    repo.createProposal({ prompt_text: "x", session_id: "A", new_nodes: [{ ref: "s", title: "Scoped", scope: ["src/auth/**"] }] });
    trace(["show", "PR2"]);
    expect(out).toContain("scope: src/auth/**");
    trace(["approve", "PR1"]);
    trace(["approve", "PR2"]);
    repo.activate("A", "R3");
    repo.recordChange({ sessionId: "A", tool: "Edit", file: "infra/ci.yml", operation: "modify", patch: "x" });
    repo.recordChange({ sessionId: "A", tool: "Edit", file: "src/auth/a.ts", operation: "modify", patch: "x" });
    trace(["changes"]);
    const lines = out.trim().split("\n");
    expect(lines.find((l) => l.includes("infra/ci.yml"))).toContain("out of scope");
    expect(lines.find((l) => l.includes("src/auth/a.ts"))).not.toContain("out of scope");
  });

  describe("review", () => {
    beforeEach(() => {
      trace(["approve", "PR1"]);
      for (const f of ["a.ts", "b.ts", "c.ts"]) {
        repo.recordChange({ sessionId: "A", tool: "Edit", file: f, operation: "modify", patch: "x", nodeId: f === "c.ts" ? "R2" : "R1" });
      }
    });

    it("marks changes, accepts comma lists, and --undo clears", () => {
      expect(trace(["review", "C1,C2"])).toBe(0);
      expect(out).toContain("2 change(s) marked as reviewed");
      expect(repo.listChanges().map((c) => !!c.reviewed_at)).toEqual([true, true, false]);
      expect(trace(["review", "C1", "--undo"])).toBe(0);
      expect(repo.listChanges().map((c) => !!c.reviewed_at)).toEqual([false, true, false]);
      trace(["changes"]);
      expect(out.split("\n").find((l) => l.includes("b.ts"))).toContain("✓ reviewed");
    });

    it("reviews a whole node with --node", () => {
      expect(trace(["review", "--node", "R1"])).toBe(0);
      expect(repo.listChanges().map((c) => !!c.reviewed_at)).toEqual([true, true, false]);
    });

    it("refuses without a terminal (the AI's shell has none)", () => {
      expect(trace(["review", "C1"], false)).toBe(3);
      expect(err).toMatch(/without a terminal/);
      expect(repo.listChanges().some((c) => c.reviewed_at)).toBe(false);
    });

    it("reports bad usage and unknown ids", () => {
      expect(trace(["review"])).toBe(2);
      expect(trace(["review", "C99"])).toBe(1);
      expect(err).toMatch(/not_found/);
    });
  });

  it("reports files skipped by the ignore config instead of hiding them", () => {
    repo.recordIgnored("A", "package-lock.json");
    repo.recordIgnored("B", "package-lock.json"); // same file from another session still counts once
    repo.recordIgnored("A", "yarn.lock");
    trace(["changes"]);
    expect(out).toContain("(2 file(s) ignored by the config: ");
    expect(out).toContain("package-lock.json");
    expect(out).toContain("yarn.lock");
    expect(out).toContain('"ignore" in .trace/config.json');
    out = "";
    trace(["changes", "--node", "R1"]); // a node's own list has nothing to do with ignored files
    expect(out).not.toContain("ignored");
    out = "";
    trace(["changes", "--json"]);
    expect(() => JSON.parse(out)).not.toThrow(); // stays valid JSON
  });

  describe("accept", () => {
    beforeEach(() => {
      trace(["approve", "PR1"]);
      out = "";
    });

    it("marks criteria by 1-based number and shows the result", () => {
      expect(trace(["accept", "R2", "1"])).toBe(0);
      expect(out).toContain("[x] 1. 401 on wrong password");
      expect(repo.getNode("R2")!.acceptance[0]!.met).toBe(true);
      out = "";
      trace(["nodes"]);
      expect(out).toContain("(1/1 criteria)");
      expect(trace(["accept", "R2", "1", "--undo"])).toBe(0);
      expect(repo.getNode("R2")!.acceptance[0]!.met).toBe(false);
    });

    it("needs a terminal, valid numbers and a real criterion", () => {
      expect(trace(["accept", "R2", "1"], false)).toBe(3);
      expect(repo.getNode("R2")!.acceptance[0]!.met).toBe(false);
      expect(trace(["accept", "R2", "0"])).toBe(2);
      expect(trace(["accept", "R2", "x"])).toBe(2);
      expect(trace(["accept"])).toBe(2);
      expect(trace(["accept", "R2", "7"])).toBe(1);
      expect(err).toMatch(/invalid_input/);
    });
  });

  describe("errors", () => {
    it("lists recorded hook failures", () => {
      expect(trace(["errors"])).toBe(0);
      expect(out).toContain("No hook failures on record");
      out = "";
      repo.recordHookError("post-tool-use", "A", "boom\nsecond line");
      trace(["errors"]);
      expect(out).toContain("post-tool-use");
      expect(out).toContain("boom");
      expect(out).not.toContain("second line");
    });

    it("--clear needs a terminal (the AI's shell has none) and then forgets them", () => {
      repo.recordHookError("stop", "A", "x");
      expect(trace(["errors", "--clear"], false)).toBe(3);
      expect(repo.listHookErrors()).toHaveLength(1);
      expect(trace(["errors", "--clear"])).toBe(0);
      expect(out).toContain("1 hook error(s) cleared");
      expect(repo.listHookErrors()).toEqual([]);
    });
  });

  it("lists nodes, changes, sessions and exports JSON", () => {
    trace(["approve", "PR1"]);
    repo.activate("A", "R1");
    repo.recordChange({ sessionId: "A", tool: "Edit", file: "a.ts", operation: "modify", patch: "-a\n+b\n" });
    repo.recordChange({ sessionId: "B", tool: "Write", file: "z.ts", operation: "create", patch: "+z\n" });

    trace(["nodes", "--status", "in_progress"]);
    expect(out).toContain("R1");
    expect(out).not.toContain("R2");

    trace(["changes", "--unattributed"]);
    expect(out).toContain("z.ts");
    expect(out).not.toContain("a.ts");

    trace(["sessions"]);
    expect(out).toMatch(/A\s+open\s+active: R1/);
    expect(out).toMatch(/B\s+open\s+active: -/);

    trace(["export"]);
    expect(JSON.parse(out)).toMatchObject({ schema_version: 1, project_id: "proj" });
    trace(["nodes", "--json"]);
    expect(JSON.parse(out)).toHaveLength(2);
  });
});
