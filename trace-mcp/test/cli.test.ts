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
    prompt_text: "login com JWT",
    session_id: "A",
    new_nodes: [
      { ref: "a", title: "Modelo de usuário" },
      { ref: "b", title: "Endpoint de login", depends_on: ["a"], acceptance: ["401 com senha errada"] },
    ],
  });
});

describe("trace CLI", () => {
  it("lists pending proposals and shows one in detail", () => {
    expect(trace(["proposals"])).toBe(0);
    expect(out).toMatch(/PR1\s+pending\s+2 node\(s\)/);
    expect(trace(["show", "PR1"])).toBe(0);
    expect(out).toContain("login com JWT");
    expect(out).toContain("R2 [proposed] (explicit) Endpoint de login  <- R1");
    expect(out).toContain("✓ 401 com senha errada");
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
    expect(out).toContain("escopo: src/auth/**");
    trace(["approve", "PR1"]);
    trace(["approve", "PR2"]);
    repo.activate("A", "R3");
    repo.recordChange({ sessionId: "A", tool: "Edit", file: "infra/ci.yml", operation: "modify", patch: "x" });
    repo.recordChange({ sessionId: "A", tool: "Edit", file: "src/auth/a.ts", operation: "modify", patch: "x" });
    trace(["changes"]);
    const lines = out.trim().split("\n");
    expect(lines.find((l) => l.includes("infra/ci.yml"))).toContain("fora do escopo");
    expect(lines.find((l) => l.includes("src/auth/a.ts"))).not.toContain("fora do escopo");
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
      expect(out.split("\n").find((l) => l.includes("b.ts"))).toContain("✓ revisada");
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
