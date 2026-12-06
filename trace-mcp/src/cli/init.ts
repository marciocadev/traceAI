import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_CONFIG_FILE } from "../enable.js";

export const CLAUDE_MD_BEGIN = "<!-- trace:begin -->";
export const CLAUDE_MD_END = "<!-- trace:end -->";

/** The rules the model must follow. In CLAUDE.md (via `trace init`) or injected at session start (plugin). */
export const RULES_TEXT = `## Requirement traceability (trace)

This project ties every code change to the requirement that justifies it. Rules:

1. **Before editing any file**, break the user's request down by calling \`graph_create\` (the \`trace\` MCP server)
   (pass the literal prompt in \`prompt_text\`; one node per requirement, with \`depends_on\` and \`scope\`). If the
   request changes something already agreed, use \`graph_amend\`. Read the current graph first (\`graph_get\`): when new work
   builds on or modifies an existing node (e.g. changes a handler another node created), list that node's id in
   \`depends_on\`, or amend that node, so the graph shows the connection.
   \`scope\` lists, as globs, the files the node may touch (e.g. \`["src/auth/**", "test/auth/**"]\`). Editing
   outside it is flagged to the user (or blocked). If you need another file, activate the right node or propose
   widening the scope with \`graph_amend\` and wait for approval.
2. The result is a **pending proposal**. Stop, tell the user which proposal awaits approval and **do not edit
   anything**. Only the user approves (in the Trace app, or \`trace approve PRn\` in their own terminal). You cannot and must not try to approve.
3. With the node approved, call \`node_activate\` (with the \`session_id\` given at the start of the session) before each
   group of edits. Edit/Write are blocked without an active node.
4. If the work needs something outside the graph, propose a \`kind: "implicit"\` node via \`graph_amend\` **before** editing.
5. When a node is implemented, check each of its acceptance criteria yourself (run the tests or commands that prove it) and
   record each one that holds with \`criterion_verify\`, saying what you ran and saw. Fix the code when one fails; never mark one
   you did not check. Then call \`node_set_status\` with \`done\`. If \`criterion_verify\` is not available, the project leaves
   criteria to the user: tell them what to check. If a change ended up with no node, use \`change_annotate\`.
6. Do not use the shell to touch \`.trace/\` or to approve/reject proposals.`;

export const CLAUDE_MD_BLOCK = `${CLAUDE_MD_BEGIN}
${RULES_TEXT}
${CLAUDE_MD_END}
`;

type Json = Record<string, unknown>;

interface HookSpec {
  event: string;
  matcher?: string;
  arg: string;
  timeout: number;
}

const HOOKS: HookSpec[] = [
  { event: "SessionStart", arg: "session-start", timeout: 30 },
  { event: "UserPromptSubmit", arg: "user-prompt-submit", timeout: 10 },
  { event: "PreToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash", arg: "pre-tool-use", timeout: 30 },
  { event: "PostToolUse", matcher: "Edit|Write|MultiEdit|NotebookEdit", arg: "post-tool-use", timeout: 30 },
  // Long on purpose: Stop waits (up to waitForApproval, max 840 s) for the user to approve a pending proposal.
  { event: "Stop", arg: "stop", timeout: 900 },
  { event: "SessionEnd", arg: "session-end", timeout: 10 },
];

const isOurs = (h: unknown): boolean =>
  typeof h === "object" && h !== null && String((h as Json)["command"] ?? "").includes("hooks/main.js");

function readJson(path: string): Json {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  return text ? (JSON.parse(text) as Json) : {};
}

/** Merges the trace hooks into an existing settings object, replacing earlier trace entries only. */
export function mergeSettings(settings: Json, distDir: string): Json {
  const hooks = { ...((settings["hooks"] as Json | undefined) ?? {}) };
  for (const spec of HOOKS) {
    const groups = (((hooks[spec.event] as Json[] | undefined) ?? []) as Json[])
      .map((g) => ({ ...g, hooks: ((g["hooks"] as unknown[]) ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => (g["hooks"] as unknown[]).length > 0);
    groups.push({
      ...(spec.matcher ? { matcher: spec.matcher } : {}),
      hooks: [{ type: "command", command: `node "${join(distDir, "hooks", "main.js")}" ${spec.arg}`, timeout: spec.timeout }],
    });
    hooks[spec.event] = groups;
  }
  return { ...settings, hooks };
}

/** The hooks as a Claude Code plugin declares them (`hooks/hooks.json`), pointing at the plugin's own bundle. */
export function pluginHooks(): Json {
  const hooks: Json = {};
  for (const spec of HOOKS) {
    hooks[spec.event] = [
      {
        ...(spec.matcher ? { matcher: spec.matcher } : {}),
        hooks: [{ type: "command", command: `node "\${CLAUDE_PLUGIN_ROOT}/dist/hook.mjs" ${spec.arg}`, timeout: spec.timeout }],
      },
    ];
  }
  return { hooks };
}

export function mergeMcp(mcp: Json, distDir: string): Json {
  const servers = { ...((mcp["mcpServers"] as Json | undefined) ?? {}) };
  servers["trace"] = { command: "node", args: [join(distDir, "index.js")] };
  return { ...mcp, mcpServers: servers };
}

export function mergeClaudeMd(existing: string): string {
  const b = existing.indexOf(CLAUDE_MD_BEGIN);
  const e = existing.indexOf(CLAUDE_MD_END);
  if (b >= 0 && e > b) return existing.slice(0, b) + CLAUDE_MD_BLOCK.trimEnd() + existing.slice(e + CLAUDE_MD_END.length);
  return existing ? existing.replace(/\n*$/, "\n\n") + CLAUDE_MD_BLOCK : CLAUDE_MD_BLOCK;
}

export function mergeGitignore(existing: string): string {
  if (existing.split("\n").some((l) => l.trim() === ".trace/" || l.trim() === ".trace")) return existing;
  return existing.replace(/\n*$/, existing ? "\n" : "") + ".trace/\n";
}

export interface InitResult {
  written: string[];
}


/** Idempotently wires the project: hooks, MCP server, CLAUDE.md rules and .gitignore. */
export function runInit(projectDir: string, distDir: string): InitResult {
  const files: [string, (old: string) => string][] = [
    [join(projectDir, ".claude", "settings.json"), (old) => JSON.stringify(mergeSettings(old ? (JSON.parse(old) as Json) : {}, distDir), null, 2) + "\n"],
    [join(projectDir, ".mcp.json"), (old) => JSON.stringify(mergeMcp(old ? (JSON.parse(old) as Json) : {}, distDir), null, 2) + "\n"],
    [join(projectDir, "CLAUDE.md"), mergeClaudeMd],
    [join(projectDir, ".gitignore"), mergeGitignore],
  ];
  const written: string[] = [];
  for (const [path, merge] of files) {
    const old = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (path.endsWith(".json") && old.trim()) readJson(path); // fail early with a clear error on invalid JSON
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, merge(old));
    written.push(path);
  }
  // Project settings, created once and never overwritten: the user owns this file after init.
  const config = join(projectDir, ".trace", "config.json");
  if (!existsSync(config)) {
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, JSON.stringify(DEFAULT_CONFIG_FILE, null, 2) + "\n");
    written.push(config);
  }
  return { written };
}
