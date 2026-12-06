import { beforeEach, describe, expect, it } from "vitest";
import { handle } from "../src/hooks/handlers.js";
import { DEFAULT_CONFIG, loadConfig } from "../src/store/config.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";
import { waitForDecision, type WaitDeps } from "../src/hooks/wait.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let repo: TraceRepo;
let clock: number;
let polls: number;
/** A fake clock; `onPoll` is what the user does while the hook waits. */
const deps = (onPoll: (n: number) => void = () => {}): WaitDeps => ({
  now: () => clock,
  sleep: (ms) => {
    clock += ms;
    onPoll(++polls);
  },
});
const propose = (session: string, ...titles: string[]) =>
  repo.createProposal({ prompt_text: "p", session_id: session, new_nodes: titles.map((t, i) => ({ ref: `n${i}`, title: t, scope: ["src/**"] })) }).proposal_id;

beforeEach(() => {
  repo = new TraceRepo(openDb(":memory:"), { projectId: "p" });
  clock = 0;
  polls = 0;
});

describe("waitForDecision", () => {
  it("returns at once when nothing of this session is pending, or waiting is off", () => {
    expect(waitForDecision(repo, "A", 600, deps())).toBeNull();
    propose("A", "x");
    expect(waitForDecision(repo, "A", 0, deps())).toBeNull();
    expect(waitForDecision(repo, "B", 600, deps())).toBeNull(); // someone else's proposal
    expect(polls).toBe(0);
  });

  it("keeps polling until the user approves, then tells the AI what to do next", () => {
    const pr = propose("A", "Login", "Docs");
    const msg = waitForDecision(repo, "A", 600, deps((n) => n === 3 && repo.approveProposal(pr)))!;
    expect(polls).toBe(3);
    expect(msg).toContain(`Approved ${pr}: R1 "Login" (scope src/**); R2 "Docs"`);
    expect(msg).toContain('node_activate with session_id="A"');
    expect(msg).not.toContain("criteria the user kept"); // none were proposed here
    expect(msg).toContain("without waiting for another message");
  });

  it("lists only the criteria the user left ticked", () => {
    const pr = repo.createProposal({ prompt_text: "p", session_id: "A", new_nodes: [{ ref: "a", title: "A", acceptance: ["keep me", "drop me"] }] }).proposal_id;
    const msg = waitForDecision(repo, "A", 600, deps(() => repo.approveProposal(pr, { dropCriteria: { R1: [1] } })))!;
    expect(msg).toContain("[criteria the user kept: keep me]");
    expect(msg).toContain("criterion_verify"); // the AI checks the criteria itself after implementing
    expect(msg).not.toContain("drop me");
  });

  it("a rejection says not to implement and asks the user what to change", () => {
    const pr = propose("A", "x");
    const msg = waitForDecision(repo, "A", 600, deps((n) => n === 1 && repo.rejectProposal(pr)))!;
    expect(msg).toContain(`Rejected ${pr}: do not implement it`);
    expect(msg).not.toContain("Continue now");
  });

  it("mentions proposals still waiting when only some were decided", () => {
    const a = propose("A", "x");
    propose("A", "y");
    const msg = waitForDecision(repo, "A", 600, deps(() => repo.approveProposal(a)))!;
    expect(msg).toContain("1 other proposal(s) still await approval");
  });

  it("gives up after the configured time, and never waits past the hard cap", () => {
    propose("A", "x");
    expect(waitForDecision(repo, "A", 5, deps())).toBeNull();
    expect(clock).toBe(5000);
    clock = 0;
    expect(waitForDecision(repo, "A", 99_999, deps())).toBeNull();
    expect(clock).toBe(840_000);
  });
});

describe("Stop hook", () => {
  const ctx = (config = DEFAULT_CONFIG, d = deps()) => ({ repo, projectDir: mkdtempSync(join(tmpdir(), "trace-wait-")), config, wait: d });

  it("resumes the AI (decision: block) once the user approves", () => {
    const pr = propose("A", "x");
    const res = handle("stop", ctx(DEFAULT_CONFIG, deps((n) => n === 2 && repo.approveProposal(pr))), { session_id: "A" });
    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout!);
    expect(out.decision).toBe("block");
    expect(out.reason).toContain("Approved");
  });

  it("lets the turn end normally on timeout, with waiting off, or with nothing pending", () => {
    propose("A", "x");
    expect(handle("stop", ctx({ ...DEFAULT_CONFIG, waitForApproval: 3 }), { session_id: "A" }).stdout).toBeUndefined();
    expect(handle("stop", ctx({ ...DEFAULT_CONFIG, waitForApproval: 0 }), { session_id: "A" }).stdout).toBeUndefined();
    expect(handle("stop", ctx(), { session_id: "Z" }).stdout).toBeUndefined();
  });

  it("a second wait works after the AI continued (no loop guard on stop_hook_active)", () => {
    const a = propose("A", "x");
    handle("stop", ctx(DEFAULT_CONFIG, deps(() => repo.approveProposal(a))), { session_id: "A" });
    const b = propose("A", "y");
    const res = handle("stop", ctx(DEFAULT_CONFIG, deps(() => repo.approveProposal(b))), { session_id: "A", stop_hook_active: true });
    expect(JSON.parse(res.stdout!).reason).toContain(`Approved ${b}`);
  });
});

describe("config", () => {
  const d = () => mkdtempSync(join(tmpdir(), "trace-cfg-"));
  it("TRACE_APPROVAL_WAIT overrides the default; garbage warns", () => {
    expect(loadConfig(d(), {}).config.waitForApproval).toBe(600);
    expect(loadConfig(d(), { TRACE_APPROVAL_WAIT: "0" }).config.waitForApproval).toBe(0);
    expect(loadConfig(d(), { TRACE_APPROVAL_WAIT: "abc" }).warnings[0]).toMatch(/TRACE_APPROVAL_WAIT/);
  });
});

describe("resuming reliably", () => {
  const ctxOf = (d = deps()) => ({ repo, projectDir: mkdtempSync(join(tmpdir(), "trace-wait-")), config: DEFAULT_CONFIG, wait: d });

  it("owns a proposal made without a session id after the session started (the model forgot session_id)", () => {
    repo.touchSession("A");
    const pr = propose("mcp-default", "x");
    const msg = waitForDecision(repo, "A", 600, deps(() => repo.approveProposal(pr)));
    expect(msg).toContain(`Approved ${pr}`);
  });

  it("does not own a forgotten-id proposal made before the session started", () => {
    let t = Date.UTC(2026, 0, 1);
    const r = new TraceRepo(openDb(":memory:"), { projectId: "p", now: () => new Date(t).toISOString() });
    r.createProposal({ prompt_text: "p", session_id: "mcp-default", new_nodes: [{ ref: "a", title: "old" }] });
    t += 60_000;
    r.touchSession("A");
    expect(r.pendingProposalsOf("A")).toEqual([]);
    r.createProposal({ prompt_text: "p", session_id: "mcp-default", new_nodes: [{ ref: "b", title: "new" }] });
    expect(r.pendingProposalsOf("A")).toEqual(["PR2"]);
  });

  it("an approval that landed before the turn ended resumes at once, without waiting", () => {
    const pr = propose("A", "x");
    repo.approveProposal(pr);
    const msg = waitForDecision(repo, "A", 600, deps());
    expect(msg).toContain(`Approved ${pr}`);
    expect(polls).toBe(0);
  });

  it("tells the AI once: the next Stop lets the turn end", () => {
    const pr = propose("A", "x");
    repo.approveProposal(pr);
    expect(waitForDecision(repo, "A", 600, deps())).not.toBeNull();
    expect(waitForDecision(repo, "A", 1, deps())).toBeNull();
    expect(repo.listEvents().filter((e) => e.kind === "ai_resumed").map((e) => e.ref)).toEqual([pr]);
  });

  it("does not restart work already under way from an old approval", () => {
    const a = propose("A", "old");
    repo.approveProposal(a);
    repo.activate("A", "R1"); // started
    propose("A", "new"); // a newer, still pending proposal
    expect(repo.unannouncedDecisions("A")).toEqual([]);
  });

  it("the user's next message carries an unannounced decision (safety net)", () => {
    const pr = propose("A", "x");
    repo.approveProposal(pr);
    const res = handle("user-prompt-submit", ctxOf(), { session_id: "A" });
    const out = JSON.parse(res.stdout!);
    expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
    expect(out.hookSpecificOutput.additionalContext).toContain(`Approved ${pr}`);
    expect(handle("user-prompt-submit", ctxOf(), { session_id: "A" }).stdout).toBeUndefined(); // told once
  });
});
