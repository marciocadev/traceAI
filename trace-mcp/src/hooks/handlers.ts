import { readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CLAUDE_MD_BEGIN, RULES_TEXT } from "../cli/init.js";
import { matchesScope } from "../scope.js";
import { WORKABLE_STATUSES } from "../schema.js";
import { DEFAULT_CONFIG, type TraceConfig } from "../store/config.js";
import type { TraceRepo } from "../store/repo.js";
import { captureBaseline, reconcile } from "./reconcile.js";
import { announce, realDeps, waitForDecision, type WaitDeps } from "./wait.js";
import { describeChange, unifiedDiff } from "./diff.js";
import { readState, saveSnapshot, takeSnapshot, toSide } from "./snapshot.js";

export interface HookInput {
  session_id: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  tool_use_id?: string;
  stop_hook_active?: boolean;
  agent_id?: string;
  /** The coding agent when it is not Claude Code (set by the Grok Build adapters), shown with the session. */
  agent?: string;
  /**
   * Pairs PreToolUse's snapshot with PostToolUse when the agent gives no tool_use_id (Copilot CLI): keyed by session and
   * file, so it is not used as the change's id (that would merge separate edits of one file).
   */
  snapshot_key?: string;
  /** Files of a multi-file edit (an apply_patch text); each one is handled as its own edit. */
  patch_files?: string[];
}

export interface HookResult {
  stdout?: string;
  stderr?: string;
  exitCode: number;
}

export interface HookCtx {
  repo: TraceRepo;
  projectDir: string;
  /** Project settings (`.trace/config.json`); defaults apply when omitted. */
  config?: TraceConfig;
  /** Clock and sleep for the approval wait (tests replace them). */
  wait?: WaitDeps;
}

const OK: HookResult = { exitCode: 0 };

export const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

const deny = (reason: string): HookResult => ({
  exitCode: 0,
  stdout: JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  }),
});

const context = (event: string, text: string): HookResult => ({
  exitCode: 0,
  stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }),
});

function targetOf(ctx: HookCtx, input: HookInput): { abs: string; rel: string } | null {
  const ti = input.tool_input ?? {};
  const raw = (ti["file_path"] ?? ti["notebook_path"]) as unknown;
  if (typeof raw !== "string" || !raw) return null;
  const abs = isAbsolute(raw) ? raw : resolve(input.cwd ?? ctx.projectDir, raw);
  const rel = relative(ctx.projectDir, abs);
  return { abs, rel: rel.startsWith("..") || isAbsolute(rel) ? abs : rel.split(sep).join("/") };
}

const insideTraceDir = (ctx: HookCtx, abs: string) => {
  const rel = relative(resolve(ctx.projectDir, ".trace"), abs);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** Commands through which the model could approve its own graph or tamper with the store. */
export function bashViolation(command: string): string | null {
  if (/\b(approve|reject)\s+PR\d+/i.test(command)) {
    return "Approving or rejecting proposals is reserved for the user. Ask them to run `trace approve` in their own terminal.";
  }
  if (/\breview\s+(--node\b|C\d)/i.test(command)) {
    return "Marking diffs as reviewed is reserved for the user. Ask them to run `trace review` in their own terminal or use the UI.";
  }
  if (/\baccept\s+R\d/i.test(command)) {
    return "Marking acceptance criteria as met is reserved for the user. Ask them to run `trace accept` in their own terminal or use the app.";
  }
  if (/\berrors\s+--clear\b/i.test(command)) {
    return "Clearing the recorded hook failures is reserved for the user. Ask them to run `trace errors --clear` in their own terminal.";
  }
  if (/cli[\\/]bridge(\.js)?\b/.test(command)) {
    return "The desktop bridge is the user's approval channel; it is not available from the AI's shell.";
  }
  if (/(^|[^\w])\.trace(?![\w-])|graph\.db/.test(command)) {
    return "The .trace/ store is managed by the trace tools and hooks. Use the trace MCP tools (graph_get, changes_list) instead of touching it from the shell.";
  }
  return null;
}

// ------------------------------------------------------------------ events

const projectHasRules = (dir: string): boolean => {
  try {
    return readFileSync(join(dir, "CLAUDE.md"), "utf8").includes(CLAUDE_MD_BEGIN);
  } catch {
    return false;
  }
};

export function sessionStart(ctx: HookCtx, input: HookInput): HookResult {
  const { repo } = ctx;
  repo.touchSession(input.session_id, { cwd: input.cwd ?? null, agent: input.agent ?? null });
  captureBaseline(ctx.projectDir, input.session_id);
  const pending = repo.listProposals("pending").length;
  const ready = repo.listNodes({ status: [...WORKABLE_STATUSES.filter((s) => s !== "done")] }).length;
  return {
    exitCode: 0,
    stdout:
      `trace session_id: ${input.session_id}\n` +
      `This project traces code back to requirements (MCP server "trace"). Pass session_id="${input.session_id}" in your first trace tool call. ` +
      `Edit/Write are blocked until a user-approved node is active (node_activate). ` +
      `State: ${ready} approved/in-progress node(s), ${pending} proposal(s) awaiting the user's approval.\n` +
      // Installed as a plugin there is no CLAUDE.md block, so the rules travel with the session instead.
      (projectHasRules(ctx.projectDir) ? "" : `\n${RULES_TEXT}\n`),
  };
}

export function preToolUse(ctx: HookCtx, input: HookInput): HookResult {
  const tool = input.tool_name ?? "";

  if (tool === "Bash") {
    const cmd = input.tool_input?.["command"];
    const why = typeof cmd === "string" ? bashViolation(cmd) : null;
    return why ? deny(why) : OK;
  }
  if (!EDIT_TOOLS.includes(tool)) return OK;

  const target = targetOf(ctx, input);
  if (target && insideTraceDir(ctx, target.abs)) {
    return deny("The .trace/ directory is managed by the trace tools; do not edit it.");
  }

  ctx.repo.touchSession(input.session_id, { cwd: input.cwd ?? null, agent: input.agent ?? null });
  const gate = ctx.repo.checkGate(input.session_id);
  if (!gate.ok) {
    // Waiting on the user: leave a trace so the app can tell them. Best effort; never changes the verdict.
    if (gate.code === "no_active_node" && ctx.repo.listProposals("pending").length > 0) {
      try {
        ctx.repo.recordBlocked(input.session_id, target?.rel ?? tool);
      } catch { /* the deny below is what matters */ }
    }
    return deny(gate.message);
  }

  // Scope: the node is approved, but is this file one it was approved to touch?
  if (target && !matchesScope(gate.node.scope, target.rel) && (ctx.config ?? DEFAULT_CONFIG).scopeMode === "block") {
    const n = gate.node;
    return deny(
      `${target.rel} is outside the scope of ${n.id} (${n.scope.join(", ")}). ` +
        `If it belongs to another requirement, activate that node (node_activate). ` +
        `If ${n.id} really needs this file, propose widening its scope with graph_amend (updates[].scope) and wait for the user's approval.`,
    );
  }

  const snapId = input.snapshot_key ?? input.tool_use_id;
  if (target && snapId) {
    try {
      saveSnapshot(ctx.projectDir, snapId, target.abs);
    } catch (e) {
      // A missing snapshot only degrades the diff; never block work for it.
      return { exitCode: 0, stderr: `trace: could not snapshot ${target.rel}: ${(e as Error).message}\n` };
    }
  }
  return OK;
}

export function postToolUse(ctx: HookCtx, input: HookInput): HookResult {
  const tool = input.tool_name ?? "";
  if (!EDIT_TOOLS.includes(tool)) return OK;
  const target = targetOf(ctx, input);
  if (!target) return OK;
  const id = input.tool_use_id ?? null;
  const snapId = input.snapshot_key ?? id;
  const snap = snapId ? takeSnapshot(ctx.projectDir, snapId) : null;

  // A failed tool call reports its error as a string and changed nothing.
  if (typeof input.tool_response === "string") return OK;

  const after = readState(target.abs);
  let patch: string;
  let before = snap;
  if (snap) {
    if (snap.hash === after.hash) return OK; // no-op edit
    patch = describeChange(target.rel, snap, after);
  } else {
    // No snapshot (hook installed mid-session): rebuild what we can from the tool input.
    const ti = input.tool_input ?? {};
    const oldS = typeof ti["old_string"] === "string" ? ti["old_string"] : null;
    const newS = typeof ti["new_string"] === "string" ? ti["new_string"] : null;
    patch =
      oldS !== null && newS !== null
        ? unifiedDiff(target.rel, oldS, newS).replace(/^(--- ).*$/m, `$1a/${target.rel}`)
        : unifiedDiff(target.rel, null, after.text);
    before = null;
  }

  const change = ctx.repo.recordChange({
    sessionId: input.session_id,
    tool: tool === "Write" ? "Write" : "Edit",
    file: target.rel,
    operation: before && !before.existed ? "create" : tool === "Write" && !before ? "create" : "modify",
    patch,
    beforeHash: before?.hash ?? null,
    afterHash: after.hash,
    toolUseId: id,
    // Only with a real snapshot: without one the "before" side is unknown and a guess would mislead.
    contents: snap
      ? { before: toSide(snap), after: toSide(after) }
      : undefined,
  });

  const note = change.out_of_scope
    ? `trace: ⚠ ${change.id} (${target.rel}) is OUTSIDE the scope of ${change.node_id}; it was recorded and flagged for the user. Activate the right node or propose widening this node's scope (graph_amend).`
    : change.attribution === "unattributed"
      ? `trace: ${change.id} (${target.rel}) is NOT linked to any requirement node. Activate a node (node_activate) or propose one (graph_amend) and claim it with change_annotate.`
      : `trace: ${change.id} (${target.rel}) recorded on ${change.node_id} (${change.attribution}).`;
  return context("PostToolUse", note);
}

export function stop(ctx: HookCtx, input: HookInput): HookResult {
  // Never block the turn from here; only record edits that bypassed Edit/Write.
  try {
    reconcile(ctx, input.session_id);
  } catch (e) {
    const message = `reconcile failed: ${(e as Error).message}`;
    try {
      ctx.repo.recordHookError("stop", input.session_id, message);
    } catch {
      // the failure above is already on stderr; never let reporting break the turn
    }
    return { exitCode: 0, stderr: `trace: ${message}\n` };
  }
  // Waiting on the user? Stay open until they decide, then tell the AI to carry on by itself.
  try {
    const seconds = (ctx.config ?? DEFAULT_CONFIG).waitForApproval;
    const next = waitForDecision(ctx.repo, input.session_id, seconds, ctx.wait ?? realDeps);
    if (next) return { exitCode: 0, stdout: JSON.stringify({ decision: "block", reason: next }) };
  } catch (e) {
    return { exitCode: 0, stderr: `trace: approval wait failed: ${(e as Error).message}\n` };
  }
  return OK;
}

/**
 * Safety net for when no Stop hook was waiting (it timed out, or was off): the user's next message, whatever
 * it says, carries the decision so the AI picks up from it.
 */
export function userPromptSubmit(ctx: HookCtx, input: HookInput): HookResult {
  const next = announce(ctx.repo, input.session_id);
  return next ? context("UserPromptSubmit", next) : OK;
}

export function sessionEnd(ctx: HookCtx, input: HookInput): HookResult {
  ctx.repo.endSession(input.session_id);
  return OK;
}

export type HookEvent = "session-start" | "user-prompt-submit" | "pre-tool-use" | "post-tool-use" | "stop" | "session-end";

export function handle(event: HookEvent, ctx: HookCtx, input: HookInput): HookResult {
  switch (event) {
    case "session-start": return sessionStart(ctx, input);
    case "pre-tool-use": return preToolUse(ctx, input);
    case "post-tool-use": return postToolUse(ctx, input);
    case "stop": return stop(ctx, input);
    case "user-prompt-submit": return userPromptSubmit(ctx, input);
    case "session-end": return sessionEnd(ctx, input);
  }
}
