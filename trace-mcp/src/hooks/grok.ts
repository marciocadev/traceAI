import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { isEnabled } from "../enable.js";
import { resolveProject } from "../store/project.js";
import type { HookResult } from "./handlers.js";
import { runHook } from "./run.js";
import { classify, putSnapshot, sha256, takeSnapshot, type Snapshot } from "./snapshot.js";

/**
 * Grok Build (formerly Cursor), Agents Window: its hooks (`.cursor/hooks.json`) translated to trace's Claude Code
 * handlers, so the same gate applies. https://docs.grok.com/build/agents-window/hooks
 *
 * - preToolUse (Write|Delete) and beforeShellExecution answer `{ permission: "allow" | "deny" }`. They always print
 *   valid JSON: Grok Build blocks a permission hook whose output does not parse, so a tracer failure stays fail-open.
 * - afterFileEdit records the diff. Its input is documented (file path + old/new strings); Write's tool_input is not,
 *   so preToolUse snapshots the file when it can find a path, and afterFileEdit otherwise rebuilds the "before"
 *   side by undoing the edits.
 * - stop reconciles shell edits and, once the user decides on a pending proposal, resumes the agent with
 *   `followup_message`.
 * - The Terminal UI reads `.claude/settings.json` itself (see `normalizeInput` in run.ts), so here it is a no-op.
 */
export const GROK_EVENTS = ["sessionStart", "sessionEnd", "preToolUse", "beforeShellExecution", "afterFileEdit", "stop"] as const;
export type GrokEvent = (typeof GROK_EVENTS)[number];

type Json = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

/** The conversation is the session (`session_id` equals `conversation_id` where both are given). */
export const grokSession = (p: Json): string => str(p["session_id"]) || str(p["conversation_id"]) || "grok-unknown-session";

function grokCwd(p: Json, env: NodeJS.ProcessEnv): string | undefined {
  const roots = Array.isArray(p["workspace_roots"]) ? (p["workspace_roots"] as unknown[]) : [];
  return str(p["cwd"]) || str(roots[0]) || env["CURSOR_PROJECT_DIR"] || undefined;
}

/** Write's tool_input is undocumented: accept the usual spellings of the target path. */
export function grokTarget(toolInput: unknown): string | null {
  const i = obj(toolInput);
  for (const k of ["file_path", "path", "target_file", "filePath", "file"]) if (str(i[k])) return str(i[k]);
  return null;
}

/** preToolUse and afterFileEdit share no id: the snapshot is keyed by session + file. */
const snapshotKey = (session: string, abs: string) => `grok-${sha256(session).slice(0, 12)}-${sha256(abs).slice(0, 16)}`;

/** The file before an edit, from its current text with each `new_string` put back to its `old_string`. */
export function undoEdits(abs: string, edits: unknown): Snapshot | null {
  const list = Array.isArray(edits) ? edits.map(obj) : [];
  if (!list.length || !existsSync(abs)) return null;
  let text = readFileSync(abs, "utf8");
  // A single edit from nothing is a new file.
  if (list.length === 1 && str(list[0]!["old_string"]) === "" && text === str(list[0]!["new_string"])) return classify(null, abs);
  for (const e of [...list].reverse()) {
    const next = str(e["new_string"]);
    const prev = str(e["old_string"]);
    if (next === "" || !text.includes(next)) return null; // cannot place it: better no "before" than a wrong one
    text = text.replace(next, () => prev);
  }
  return classify(Buffer.from(text), abs);
}

function allow(r?: HookResult): HookResult {
  return { exitCode: 0, stdout: JSON.stringify({ permission: "allow" }), stderr: r?.stderr };
}

/** A Claude-format PreToolUse result as Grok Build's permission answer. */
function permission(r: HookResult): HookResult {
  try {
    const out = r.stdout ? (JSON.parse(r.stdout) as Json) : {};
    const hso = obj(out["hookSpecificOutput"]);
    if (hso["permissionDecision"] === "deny") {
      const reason = str(hso["permissionDecisionReason"]);
      return { exitCode: 0, stdout: JSON.stringify({ permission: "deny", agent_message: reason, user_message: `trace: ${reason}` }), stderr: r.stderr };
    }
  } catch {
    // not JSON: nothing was denied
  }
  return allow(r);
}

const none = (r?: HookResult): HookResult => ({ exitCode: 0, stdout: "{}", stderr: r?.stderr });

export function runGrokHook(event: GrokEvent, stdin: string, env: NodeJS.ProcessEnv = process.env): HookResult {
  const isPermission = event === "preToolUse" || event === "beforeShellExecution";
  // The Terminal UI also reads .cursor/hooks.json; it is handled through .claude/settings.json instead.
  if (env["GROK_HOOK_EVENT"]) return isPermission ? allow() : none();

  let p: Json = {};
  let parsed = false;
  try {
    p = obj(JSON.parse(stdin));
    parsed = true;
  } catch {
    // passed through as is: runHook records the bad input and fails open
  }
  const session = grokSession(p);
  const cwd = grokCwd(p, env);
  const version = str(p["cursor_version"]) || env["CURSOR_VERSION"] || "";
  const base = { session_id: session, agent: `grok-build${version ? ` ${version}` : ""}`, ...(cwd ? { cwd } : {}) };
  const run = (e: Parameters<typeof runHook>[0], input: Json) => runHook(e, parsed ? JSON.stringify({ ...base, ...input }) : stdin, env);

  switch (event) {
    case "sessionStart": {
      const r = run("session-start", {});
      const text = r.stdout?.trim();
      return { exitCode: 0, stdout: JSON.stringify(text ? { additional_context: text } : {}), stderr: r.stderr };
    }
    case "sessionEnd":
      return none(run("session-end", {}));
    case "preToolUse": {
      const target = grokTarget(p["tool_input"]);
      const abs = target && cwd ? (isAbsolute(target) ? target : resolve(cwd, target)) : target;
      return permission(
        run("pre-tool-use", {
          tool_name: "Write",
          tool_input: abs ? { file_path: abs } : {},
          ...(abs ? { tool_use_id: snapshotKey(session, abs) } : {}),
        }),
      );
    }
    case "beforeShellExecution":
      return permission(run("pre-tool-use", { tool_name: "Bash", tool_input: { command: str(p["command"]) } }));
    case "afterFileEdit": {
      const file = str(p["file_path"]);
      if (!file) return none();
      const abs = isAbsolute(file) ? file : resolve(cwd ?? process.cwd(), file);
      const loc = resolveProject({ cwd, env });
      if (!isEnabled(loc.projectDir)) return none();
      const snap = takeSnapshot(loc.projectDir, snapshotKey(session, abs)) ?? undoEdits(abs, p["edits"]);
      // A fresh id per edit: changes are idempotent on it, and the same file is edited many times.
      const id = `grok-${randomUUID()}`;
      if (snap) putSnapshot(loc.projectDir, id, snap);
      const edits = Array.isArray(p["edits"]) ? (p["edits"] as unknown[]).map(obj) : [];
      return none(
        run("post-tool-use", {
          tool_name: snap && !snap.existed ? "Write" : "Edit",
          tool_use_id: id,
          tool_input: {
            file_path: abs,
            // Without a snapshot the handler rebuilds the diff from these (one edit only).
            ...(edits.length === 1 ? { old_string: str(edits[0]!["old_string"]), new_string: str(edits[0]!["new_string"]) } : {}),
          },
          tool_response: { filePath: abs },
        }),
      );
    }
    case "stop": {
      const r = run("stop", {});
      try {
        const out = r.stdout ? (JSON.parse(r.stdout) as Json) : {};
        if (out["decision"] === "block" && str(out["reason"])) {
          return { exitCode: 0, stdout: JSON.stringify({ followup_message: str(out["reason"]) }), stderr: r.stderr };
        }
      } catch {
        // nothing to resume with
      }
      return none(r);
    }
  }
}
