import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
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
  if (isCopilot(raw)) return copilotInput(raw);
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

/**
 * GitHub Copilot CLI runs the hooks in `.claude/settings.json` in its "VS Code-compatible" form: snake_case fields and
 * Claude Code tool names, plus an ISO `timestamp` Claude Code never sends (checked against real Claude Code payloads).
 * https://docs.github.com/en/copilot/reference/hooks-reference
 */
export const isCopilot = (raw: Json): boolean => typeof raw["timestamp"] === "string" && typeof raw["session_id"] === "string";

const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function copilotInput(raw: Json): Json {
  const ti = (raw["tool_input"] && typeof raw["tool_input"] === "object" ? raw["tool_input"] : {}) as Json;
  // Its edit tools name the file `path` and the strings old_str/new_str: give them the names the handlers read.
  const path = typeof ti["file_path"] === "string" ? ti["file_path"] : typeof ti["path"] === "string" ? ti["path"] : undefined;
  const toolInput: Json = {
    ...ti,
    ...(path !== undefined ? { file_path: path } : {}),
    ...(typeof ti["old_str"] === "string" && ti["old_string"] === undefined ? { old_string: ti["old_str"] } : {}),
    ...(typeof ti["new_str"] === "string" && ti["new_string"] === undefined ? { new_string: ti["new_str"] } : {}),
  };
  const session = String(raw["session_id"]);
  const cwd = typeof raw["cwd"] === "string" ? raw["cwd"] : process.cwd();
  return {
    ...raw,
    agent: "copilot-cli",
    ...(raw["tool_input"] !== undefined ? { tool_input: toolInput } : {}),
    // No tool_use_id: pair the PreToolUse snapshot with PostToolUse by session + file.
    ...(path !== undefined && raw["tool_use_id"] === undefined
      ? { snapshot_key: `copilot-${hash(session)}-${hash(isAbsolute(path) ? path : resolve(cwd, path))}` }
      : {}),
  };
}

/**
 * Copilot CLI reads top-level `permissionDecision` / `additionalContext`, and its PreToolUse is fail-closed: any
 * non-zero exit denies. trace fails open unless strict, so a failed PreToolUse exits 0 there.
 */
export function forCopilot(event: HookEvent, res: HookResult): HookResult {
  const parse = (): Json => {
    try {
      return res.stdout ? (JSON.parse(res.stdout) as Json) : {};
    } catch {
      return {};
    }
  };
  if (event === "pre-tool-use") {
    const hso = parse()["hookSpecificOutput"] as Json | undefined;
    if (hso?.["permissionDecision"] === "deny") {
      return { exitCode: 0, stdout: JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: String(hso["permissionDecisionReason"] ?? "") }), stderr: res.stderr };
    }
    return { exitCode: 0, stdout: JSON.stringify({ permissionDecision: "allow" }), stderr: res.stderr };
  }
  if (event === "post-tool-use") {
    const ctx = (parse()["hookSpecificOutput"] as Json | undefined)?.["additionalContext"];
    return { ...res, stdout: typeof ctx === "string" ? JSON.stringify({ additionalContext: ctx }) : undefined };
  }
  if (event === "session-start") {
    const text = res.stdout?.trim();
    return { ...res, stdout: text ? JSON.stringify({ additionalContext: text }) : undefined };
  }
  return res; // stop: { decision: "block", reason } is the same in both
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
  if (env["GROK_HOOK_EVENT"]) return forGrokTerminal(event, res);
  let raw: Json = {};
  try {
    raw = JSON.parse(stdin) as Json;
  } catch {
    // not JSON: already reported by runHookInner
  }
  return isCopilot(raw) ? forCopilot(event, res) : res;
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
