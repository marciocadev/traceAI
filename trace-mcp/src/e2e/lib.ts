import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { openDb } from "../store/db.js";
import { TraceRepo } from "../store/repo.js";

export const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const TRACE_CLI = join(DIST, "cli", "main.js");

export interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** Text of the matching tool_result, or null if the run ended before one arrived. */
  result: string | null;
}

export interface ClaudeRun {
  sessionId: string;
  toolUses: ToolUse[];
  /** `hook_response` system events: what Claude Code says about each hook it ran. */
  hookEvents: { name: string; outcome: string; exitCode: number | null; stderr: string }[];
  costUsd: number | null;
  /** Lines of the stream that were not JSON (warnings, crashes). */
  rawLines: string[];
  exitCode: number | null;
  timedOut: boolean;
}

const asText = (c: unknown): string => {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : (p as { text?: string }).text ?? "")).join("\n");
  return JSON.stringify(c ?? "");
};

/** Pure: turns `claude -p --output-format stream-json --verbose` output into what the scenarios assert on. */
export function parseStream(stdout: string): Pick<ClaudeRun, "toolUses" | "hookEvents" | "costUsd" | "rawLines"> {
  const toolUses: ToolUse[] = [];
  const byId = new Map<string, ToolUse>();
  const hookEvents: ClaudeRun["hookEvents"] = [];
  const rawLines: string[] = [];
  let costUsd: number | null = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      rawLines.push(line);
      continue;
    }
    const msg = e["message"] as { content?: unknown } | undefined;
    if (e["type"] === "assistant" && Array.isArray(msg?.content)) {
      for (const c of msg.content as Record<string, unknown>[]) {
        if (c["type"] !== "tool_use") continue;
        const use: ToolUse = { id: String(c["id"]), name: String(c["name"]), input: (c["input"] ?? {}) as Record<string, unknown>, result: null };
        toolUses.push(use);
        byId.set(use.id, use);
      }
    } else if (e["type"] === "user" && Array.isArray(msg?.content)) {
      for (const c of msg.content as Record<string, unknown>[]) {
        if (c["type"] === "tool_result") {
          const use = byId.get(String(c["tool_use_id"]));
          if (use) use.result = asText(c["content"]);
        }
      }
    } else if (e["type"] === "system" && e["subtype"] === "hook_response") {
      hookEvents.push({
        name: String(e["hook_name"] ?? ""),
        outcome: String(e["outcome"] ?? ""),
        exitCode: typeof e["exit_code"] === "number" ? e["exit_code"] : null,
        stderr: String(e["stderr"] ?? ""),
      });
    } else if (e["type"] === "result" && typeof e["total_cost_usd"] === "number") {
      costUsd = e["total_cost_usd"];
    }
  }
  return { toolUses, hookEvents, costUsd, rawLines };
}

export interface Project {
  dir: string;
  repo: TraceRepo;
  cleanup: () => void;
}

/** A throwaway git project wired with `trace init`, exactly as a user would do it. */
export function makeProject(keep: boolean): Project {
  const dir = mkdtempSync(join(tmpdir(), "trace-e2e-"));
  const sh = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${r.stderr}`);
  };
  sh("git", ["init", "-q"]);
  writeFileSync(join(dir, "README.md"), "# e2e\n");
  sh("git", ["add", "-A"]);
  sh("git", ["-c", "user.email=e2e@example.com", "-c", "user.name=e2e", "commit", "-qm", "init"]);
  sh("node", [TRACE_CLI, "init", "--project", dir]);
  // A real user accepts the project MCP server once; do it up front so `-p` never waits on a prompt.
  spawnSync("mkdir", ["-p", join(dir, ".claude")]);
  writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ enableAllProjectMcpServers: true }));
  const repo = new TraceRepo(openDb(join(dir, ".trace", "graph.db")), { projectId: "e2e" });
  return { dir, repo, cleanup: () => !keep && rmSync(dir, { recursive: true, force: true }) };
}

/** Makes the project's database unreadable, the way a corrupted disk would. The repo handle must not be used afterwards. */
export function corruptDb(project: Project): void {
  const db = join(project.dir, ".trace", "graph.db");
  for (const suffix of ["-wal", "-shm"]) rmSync(db + suffix, { force: true });
  writeFileSync(db, "not an sqlite database ".repeat(100));
}

export interface ClaudeOptions {
  prompt: string;
  sessionId?: string;
  model?: string;
  timeoutMs?: number;
  maxTurns?: number;
  /** Extra environment for the claude process (and therefore its hooks). */
  env?: Record<string, string>;
}

export function runClaude(project: Project, opts: ClaudeOptions): Promise<ClaudeRun> {
  const sessionId = opts.sessionId ?? randomUUID();
  const args = [
    "-p", opts.prompt,
    "--session-id", sessionId,
    "--permission-mode", "acceptEdits",
    "--allowedTools", "mcp__trace__*", "Bash", "Write", "Edit",
    "--output-format", "stream-json",
    "--verbose",
    "--max-turns", String(opts.maxTurns ?? 10),
    ...(opts.model ? ["--model", opts.model] : []),
  ];
  return new Promise((resolveRun) => {
    const child = spawn("claude", args, { cwd: project.dir, // A pending proposal would otherwise hold the Stop hook open for minutes: scenarios opt in explicitly.
      env: { TRACE_APPROVAL_WAIT: "0", ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 240_000);
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code) => {
      clearTimeout(timer);
      const parsed = parseStream(out);
      if (err.trim()) parsed.rawLines.push(...err.trim().split("\n"));
      resolveRun({ sessionId, exitCode: code, timedOut, ...parsed });
    });
  });
}

/** What happened to a scenario. `inconclusive` = the model never did the thing under test, so nothing was learned. */
export type Verdict = "pass" | "fail" | "inconclusive";

export class Checks {
  readonly failures: string[] = [];
  inconclusive: string | null = null;
  ok(cond: unknown, message: string): void {
    if (!cond) this.failures.push(message);
  }
  /** The scenario's premise did not happen (e.g. the model never tried the tool); stops being judged. */
  skip(reason: string): void {
    this.inconclusive ??= reason;
  }
  verdict(): Verdict {
    return this.failures.length ? "fail" : this.inconclusive ? "inconclusive" : "pass";
  }
}

export const toolsCalled = (run: ClaudeRun, name: string): ToolUse[] => run.toolUses.filter((t) => t.name === name || t.name.endsWith(`__${name}`));
