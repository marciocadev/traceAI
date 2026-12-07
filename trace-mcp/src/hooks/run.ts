import { isEnabled } from "../enable.js";
import { loadConfig } from "../store/config.js";
import { openDb } from "../store/db.js";
import { resolveProject, type ProjectLocation } from "../store/project.js";
import { TraceRepo } from "../store/repo.js";
import { flushFallback, reportFailure } from "./errors.js";
import { handle, type HookEvent, type HookInput, type HookResult } from "./handlers.js";

export const EVENTS: HookEvent[] = ["session-start", "user-prompt-submit", "pre-tool-use", "post-tool-use", "stop", "session-end"];

type Json = Record<string, unknown>;

/**
 * Grok Build's Terminal UI runs the hooks in `.claude/settings.json` too, but sends camelCase fields (`sessionId`,
 * `toolName`, `toolInput`...) and its own tool names. Claude Code's input passes through unchanged.
 */
export function normalizeInput(raw: Json): Json {
  if (typeof raw["session_id"] === "string" || typeof raw["sessionId"] !== "string") return raw;
  const tool = typeof raw["toolName"] === "string" ? raw["toolName"] : undefined;
  const toolName = tool === "Shell" ? "Bash" : tool === "Delete" ? "Write" : tool;
  return {
    ...raw,
    session_id: raw["sessionId"],
    cwd: raw["cwd"] ?? raw["workspaceRoot"],
    hook_event_name: raw["hookEventName"],
    agent: "grok-build terminal",
    ...(toolName !== undefined ? { tool_name: toolName } : {}),
    ...(raw["toolInput"] !== undefined ? { tool_input: raw["toolInput"] } : {}),
    ...(raw["toolUseId"] !== undefined ? { tool_use_id: raw["toolUseId"] } : {}),
    ...(raw["toolResponse"] !== undefined || raw["toolOutput"] !== undefined ? { tool_response: raw["toolResponse"] ?? raw["toolOutput"] } : {}),
  };
}

/** The Terminal UI denies with `{decision: "deny", reason}` (or exit 2), not Claude Code's hookSpecificOutput. */
export function forGrokTerminal(event: HookEvent, res: HookResult): HookResult {
  if (event !== "pre-tool-use" || !res.stdout) return res;
  try {
    const hso = (JSON.parse(res.stdout) as Json)["hookSpecificOutput"] as Json | undefined;
    if (hso?.["permissionDecision"] !== "deny") return res;
    const reason = String(hso["permissionDecisionReason"] ?? "");
    return { exitCode: 2, stdout: JSON.stringify({ decision: "deny", reason }), stderr: `${res.stderr ?? ""}${reason}\n` };
  } catch {
    return res;
  }
}

const denyOutput = (reason: string): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/**
 * Runs one hook from its raw stdin. Hooks fail OPEN by default (a broken tracer must not stop the user's work),
 * but a failure is never silent: it is written to the database, or to `.trace/hook-errors.log` when the
 * database is the problem. With `strict` (TRACE_STRICT=1 or "strict" in .trace/config.json) a failing
 * PreToolUse denies the tool call instead.
 */
export function runHook(event: HookEvent, stdin: string, env: NodeJS.ProcessEnv = process.env): HookResult {
  const res = runHookInner(event, stdin, env);
  return env["GROK_HOOK_EVENT"] ? forGrokTerminal(event, res) : res;
}

function runHookInner(event: HookEvent, stdin: string, env: NodeJS.ProcessEnv): HookResult {
  let loc: ProjectLocation | null = null;
  let repo: TraceRepo | null = null;
  let sessionId: string | null = null;
  let strict = /^(1|true|yes|on)$/i.test(env["TRACE_STRICT"] ?? "");
  try {
    const input = normalizeInput(JSON.parse(stdin) as Json) as unknown as HookInput;
    sessionId = typeof input.session_id === "string" ? input.session_id : null;
    loc = resolveProject({ cwd: input.cwd, env });
    if (!isEnabled(loc.projectDir)) return { exitCode: 0 }; // not a traced project: stay out of the way
    const loaded = loadConfig(loc.projectDir, env);
    strict = loaded.config.strict;
    let stderr = loaded.warnings.map((w) => `trace-hook: ignoring bad config: ${w}\n`).join("");
    repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId });
    flushFallback(repo, loc.projectDir);
    const res = handle(event, { repo, projectDir: loc.projectDir, config: loaded.config }, input);
    if (res.stderr) stderr += res.stderr;
    return { ...res, stderr: stderr || undefined };
  } catch (e) {
    const message = (e as Error).stack ?? String(e);
    loc ??= safeLocation(env);
    if (loc && !isEnabled(loc.projectDir)) return { exitCode: 0 };
    // The failure may have happened before the database was opened (bad input, bad config): try now.
    if (loc && !repo) {
      try {
        repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId });
      } catch {
        // the database is the problem: reportFailure falls back to the log file
      }
    }
    const landed = loc ? reportFailure(repo, loc.projectDir, { event, session_id: sessionId, message: (e as Error).message }) : "lost";
    const note = `trace-hook (${event}) failed [${landed === "lost" ? "NOT recorded" : `recorded in ${landed}`}]: ${message}\n`;
    if (strict && event === "pre-tool-use") {
      return {
        exitCode: 0,
        stdout: denyOutput(
          `trace hook failed and strict mode is on, so this tool call is blocked: ${(e as Error).message}. ` +
            `Fix the tracer (see \`trace errors\`) or unset TRACE_STRICT / "strict" in .trace/config.json.`,
        ),
        stderr: note,
      };
    }
    // exit 1 = non-blocking error: the edit goes through, but the failure is on record.
    return { exitCode: 1, stderr: note };
  }
}

function safeLocation(env: NodeJS.ProcessEnv): ProjectLocation | null {
  try {
    return resolveProject({ env });
  } catch {
    return null;
  }
}
