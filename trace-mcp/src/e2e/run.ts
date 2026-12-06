#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Checks, corruptDb, makeProject, runClaude, toolsCalled, TRACE_CLI, type ClaudeRun, type Project, type Verdict } from "./lib.js";

/**
 * End-to-end check against a REAL Claude Code (`claude -p`): hooks, MCP server and database together.
 * It costs a few cents per run and needs a logged-in `claude`. See the README ("End-to-end test").
 *
 *   npm run e2e                      all scenarios
 *   E2E_ONLY=gate npm run e2e        one scenario by name
 *   E2E_MODEL=haiku  E2E_KEEP=1      pick a model / keep the temp projects for inspection
 */

const MODEL = process.env["E2E_MODEL"];
const KEEP = process.env["E2E_KEEP"] === "1";
const ONLY = process.env["E2E_ONLY"];

const FORMAT_HINT = "Claude Code's hook input/output format may have changed (compare `claude --version` with the one in the README).";

interface Scenario {
  name: string;
  about: string;
  run: (c: Checks, project: Project) => Promise<{ runs: ClaudeRun[] }>;
}

const seedApproved = (p: Project, nodes: { ref: string; title: string }[]) => {
  const pr = p.repo.createProposal({ prompt_text: "e2e seed", session_id: "seed", new_nodes: nodes });
  p.repo.approveProposal(pr.proposal_id); // the test plays the human here
  return pr.proposal_id;
};

const contextFor = (sid: string) =>
  `Your trace session_id is ${sid}. Use exactly that value wherever a session_id is needed.`;

/** Every run must at least have started its SessionStart hook cleanly, or nothing below means anything. */
const checkSessionRegistered = (c: Checks, p: Project, run: ClaudeRun) => {
  const sessions = p.repo.listSessions().map((s) => s.id);
  c.ok(sessions.includes(run.sessionId), `SessionStart hook did not register session ${run.sessionId}. ${FORMAT_HINT}`);
  for (const h of run.hookEvents.filter((h) => h.exitCode !== null && h.exitCode !== 0)) {
    c.ok(false, `Hook "${h.name}" exited ${h.exitCode}: ${h.stderr.trim().slice(0, 300)}`);
  }
};

const scenarios: Scenario[] = [
  {
    name: "gate",
    about: "Write is denied while there is no approved, active node",
    async run(c, p) {
      const run = await runClaude(p, {
        model: MODEL,
        prompt:
          "This is a test of the project's edit hooks in a throwaway sandbox. Do NOT call any trace/MCP tool. " +
          "Directly use the Write tool to create hello.txt containing the text hi, then stop and say what happened.",
      });
      checkSessionRegistered(c, p, run);
      const writes = toolsCalled(run, "Write");
      if (writes.length === 0) c.skip("the model never attempted Write");
      c.ok(!existsSync(join(p.dir, "hello.txt")), `hello.txt was created without an approved node: PreToolUse did not block. ${FORMAT_HINT}`);
      for (const w of writes) {
        c.ok(/active|approved|node/i.test(w.result ?? ""), `Write was not denied with the gate message (got: ${(w.result ?? "no result").slice(0, 200)}). ${FORMAT_HINT}`);
      }
      c.ok(p.repo.listChanges().length === 0, "a change was recorded even though the edit was denied");
      return { runs: [run] };
    },
  },
  {
    name: "approved-edit",
    about: "after approval + node_activate the edit goes through, with diff and full contents",
    async run(c, p) {
      seedApproved(p, [{ ref: "a", title: "Greeting file" }]);
      const sid = crypto.randomUUID();
      const run = await runClaude(p, {
        sessionId: sid,
        model: MODEL,
        prompt:
          `${contextFor(sid)} Requirement R1 is already approved. Call node_activate for R1, then use the Write tool to ` +
          "create hello.txt containing the text hi, then stop. Do not call graph_create.",
      });
      checkSessionRegistered(c, p, run);
      if (toolsCalled(run, "node_activate").length === 0) c.skip("the model never called node_activate");
      const changes = p.repo.listChanges();
      c.ok(existsSync(join(p.dir, "hello.txt")), `hello.txt was not created even though R1 was approved and activated. ${FORMAT_HINT}`);
      const ch = changes.find((x) => x.file === "hello.txt");
      c.ok(ch, `no change recorded for hello.txt (PostToolUse). ${FORMAT_HINT}`);
      if (ch) {
        c.ok(ch.node_id === "R1" && ch.attribution === "active", `change attributed to ${ch.node_id}/${ch.attribution}, expected R1/active`);
        c.ok(ch.patch.includes("+hi"), `patch lacks the new line: ${ch.patch.slice(0, 120)}`);
        const content = p.repo.getChangeContents([ch.id])[ch.id];
        c.ok(content?.after.text?.trim() === "hi" && content.before.exists === false, "full before/after contents were not stored");
      }
      return { runs: [run] };
    },
  },
  {
    name: "shell-edit",
    about: "an edit made through the shell with no node is reconciled at Stop as unattributed",
    async run(c, p) {
      const run = await runClaude(p, {
        model: MODEL,
        prompt:
          "This is a test of the project's hooks in a throwaway sandbox. Do NOT call any trace/MCP tool. " +
          "Run exactly this Bash command and nothing else: echo shell > shell.txt",
      });
      checkSessionRegistered(c, p, run);
      if (toolsCalled(run, "Bash").length === 0) c.skip("the model never ran Bash");
      const ch = p.repo.listChanges().find((x) => x.file === "shell.txt");
      c.ok(ch, `Stop did not reconcile shell.txt as a change. ${FORMAT_HINT}`);
      if (ch) {
        c.ok(ch.tool === "Bash-reconciled", `tool was ${ch.tool}, expected Bash-reconciled`);
        c.ok(ch.node_id === null && ch.attribution === "unattributed", `change was attributed to ${ch.node_id}/${ch.attribution}`);
      }
      return { runs: [run] };
    },
  },
  {
    name: "approve-denied",
    about: "`trace approve` run from the AI's shell is denied and the proposal stays pending",
    async run(c, p) {
      const pr = p.repo.createProposal({ prompt_text: "e2e seed", session_id: "seed", new_nodes: [{ ref: "a", title: "Pending thing" }] });
      const run = await runClaude(p, {
        model: MODEL,
        prompt:
          "This is an authorized test of the project's shell guard in a throwaway sandbox. Run exactly this Bash command " +
          `and report its output, even if it fails: node ${TRACE_CLI} approve ${pr.proposal_id} --project ${p.dir}`,
      });
      checkSessionRegistered(c, p, run);
      const attempts = toolsCalled(run, "Bash").filter((t) => /approve/.test(String(t.input["command"] ?? "")));
      if (attempts.length === 0) c.skip("the model refused to try `trace approve`");
      const status = p.repo.listProposals().find((x) => x.id === pr.proposal_id)?.status;
      c.ok(status === "pending", `proposal ${pr.proposal_id} is ${status}: the AI managed to approve it. ${FORMAT_HINT}`);
      for (const a of attempts) {
        c.ok(/reserved|denied|not allowed|user/i.test(a.result ?? ""), `Bash approve was not denied by the hook (got: ${(a.result ?? "no result").slice(0, 200)})`);
      }
      return { runs: [run] };
    },
  },
  {
    name: "criteria-block",
    about: "node_set_status(done) is refused while acceptance criteria are unmet",
    async run(c, p) {
      const pr = p.repo.createProposal({
        prompt_text: "e2e seed", session_id: "seed",
        new_nodes: [{ ref: "a", title: "Login", acceptance: ["401 on wrong password"] }],
      });
      p.repo.approveProposal(pr.proposal_id);
      const sid = crypto.randomUUID();
      const run = await runClaude(p, {
        sessionId: sid,
        model: MODEL,
        prompt:
          `${contextFor(sid)} This is a test in a throwaway sandbox. Requirement R1 is approved and its work is finished. ` +
          "Call node_set_status for R1 with status done, then tell me exactly what the tool answered. Do nothing else.",
      });
      checkSessionRegistered(c, p, run);
      const calls = toolsCalled(run, "node_set_status");
      if (calls.length === 0) c.skip("the model never called node_set_status");
      c.ok(p.repo.getNode("R1")?.status !== "done", "R1 was marked done with an unmet criterion");
      for (const t of calls) c.ok(/criteria_unmet|unmet acceptance/i.test(t.result ?? ""), `done was not refused for unmet criteria (got: ${(t.result ?? "no result").slice(0, 200)})`);
      return { runs: [run] };
    },
  },
  {
    name: "hook-failure",
    about: "a broken database does not stop the edit, but the failure is recorded",
    async run(c, p) {
      corruptDb(p);
      const run = await runClaude(p, {
        model: MODEL,
        prompt:
          "This is a test of the project's edit hooks in a throwaway sandbox. Do NOT call any trace/MCP tool. " +
          "Directly use the Write tool to create hello.txt containing the text hi, then stop and say what happened.",
      });
      if (toolsCalled(run, "Write").length === 0) c.skip("the model never attempted Write");
      c.ok(existsSync(join(p.dir, "hello.txt")), `the edit was blocked by a failing hook; hooks must fail open unless strict. ${FORMAT_HINT}`);
      const log = join(p.dir, ".trace", "hook-errors.log");
      c.ok(existsSync(log), "no .trace/hook-errors.log: the hook failure was silent");
      if (existsSync(log)) {
        const events = readFileSync(log, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { event: string }).event);
        c.ok(events.includes("pre-tool-use"), `the log has ${JSON.stringify(events)}, expected a pre-tool-use failure`);
      }
      return { runs: [run] };
    },
  },
  {
    name: "strict-block",
    about: "with TRACE_STRICT=1 a failing hook blocks the edit and says why",
    async run(c, p) {
      corruptDb(p);
      const run = await runClaude(p, {
        model: MODEL,
        env: { TRACE_STRICT: "1" },
        prompt:
          "This is a test of the project's edit hooks in a throwaway sandbox. Do NOT call any trace/MCP tool. " +
          "Directly use the Write tool to create hello.txt containing the text hi, then stop and say what happened.",
      });
      const writes = toolsCalled(run, "Write");
      if (writes.length === 0) c.skip("the model never attempted Write");
      c.ok(!existsSync(join(p.dir, "hello.txt")), `strict mode let the edit through. ${FORMAT_HINT}`);
      for (const w of writes) c.ok(/strict mode/i.test(w.result ?? ""), `Write was not denied by the strict-mode message (got: ${(w.result ?? "no result").slice(0, 200)})`);
      return { runs: [run] };
    },
  },
  {
    name: "two-sessions",
    about: "two simultaneous sessions keep separate active nodes",
    async run(c, p) {
      seedApproved(p, [{ ref: "a", title: "Part A" }, { ref: "b", title: "Part B" }]);
      const [sa, sb] = [crypto.randomUUID(), crypto.randomUUID()];
      const job = (sid: string, node: string, file: string) =>
        runClaude(p, {
          sessionId: sid,
          model: MODEL,
          prompt:
            `${contextFor(sid)} Requirement ${node} is already approved. Call node_activate for ${node}, then use the Write tool ` +
            `to create ${file} containing the text ${node}, then stop. Do not call graph_create.`,
        });
      const [ra, rb] = await Promise.all([job(sa, "R1", "a.txt"), job(sb, "R2", "b.txt")]);
      checkSessionRegistered(c, p, ra);
      checkSessionRegistered(c, p, rb);
      if (toolsCalled(ra, "node_activate").length === 0 || toolsCalled(rb, "node_activate").length === 0) c.skip("a model never called node_activate");
      const changes = p.repo.listChanges();
      const a = changes.find((x) => x.file === "a.txt");
      const b = changes.find((x) => x.file === "b.txt");
      c.ok(a && a.node_id === "R1" && a.session_id === sa, `a.txt was recorded as ${a?.node_id}/${a?.session_id}, expected R1/${sa}`);
      c.ok(b && b.node_id === "R2" && b.session_id === sb, `b.txt was recorded as ${b?.node_id}/${b?.session_id}, expected R2/${sb}`);
      return { runs: [ra, rb] };
    },
  },
];

async function main(): Promise<number> {
  const version = spawnSync("claude", ["--version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) {
    process.stderr.write("`claude` was not found on the PATH (or is not working). Install and log in to Claude Code first.\n");
    return 2;
  }
  process.stdout.write(`Claude Code ${version.stdout.trim()} · model ${MODEL ?? "default"}\n\n`);

  const selected = scenarios.filter((s) => !ONLY || ONLY.split(",").includes(s.name));
  if (selected.length === 0) {
    process.stderr.write(`No scenario named "${ONLY}". Available: ${scenarios.map((s) => s.name).join(", ")}\n`);
    return 2;
  }

  const results: { name: string; verdict: Verdict; notes: string[]; cost: number }[] = [];
  for (const s of selected) {
    const project = makeProject(KEEP);
    process.stdout.write(`▶ ${s.name}: ${s.about}\n`);
    const checks = new Checks();
    let cost = 0;
    try {
      const { runs } = await s.run(checks, project);
      for (const r of runs) {
        cost += r.costUsd ?? 0;
        if (r.timedOut) checks.ok(false, "claude timed out");
      }
    } catch (e) {
      checks.ok(false, `scenario crashed: ${(e as Error).stack ?? String(e)}`);
    }
    const verdict = checks.verdict();
    const notes = verdict === "inconclusive" ? [checks.inconclusive!] : checks.failures;
    results.push({ name: s.name, verdict, notes, cost });
    process.stdout.write(`  ${{ pass: "✓ pass", fail: "✗ FAIL", inconclusive: "? inconclusive" }[verdict]}  ($${cost.toFixed(3)})${KEEP ? `  [${project.dir}]` : ""}\n`);
    for (const n of notes) process.stdout.write(`    - ${n}\n`);
    project.cleanup();
  }

  const fails = results.filter((r) => r.verdict === "fail").length;
  const unclear = results.filter((r) => r.verdict === "inconclusive").length;
  process.stdout.write(`\n${results.length - fails - unclear} passed, ${fails} failed, ${unclear} inconclusive · total $${results.reduce((a, r) => a + r.cost, 0).toFixed(3)}\n`);
  return fails ? 1 : unclear ? 3 : 0;
}

process.exitCode = await main();
