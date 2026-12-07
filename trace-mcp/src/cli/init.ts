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

/**
 * The same rules for agents other than Claude Code (AGENTS.md). They run trace's MCP server without trace's hooks, so
 * there is no session id to pass and nothing blocks an edit: the server records and flags edits instead (audit mode).
 */
export const AGENTS_RULES_TEXT = `## Requirement traceability (trace)

This project ties every code change to the requirement that justifies it, through the \`trace\` MCP server. Rules:

1. **Before editing any file**, read the graph (\`graph_get\`) and break the user's request down with \`graph_create\`
   (pass the literal prompt in \`prompt_text\`; one node per requirement, with \`depends_on\` and \`scope\`, the globs of the
   files it may touch). If the request changes something already agreed, use \`graph_amend\`. When new work builds on an
   existing node, list that node's id in \`depends_on\`.
2. The result is a **pending proposal**. Stop, tell the user which proposal awaits approval and **do not edit anything**.
   Only the user approves (in the Trace app, or \`trace approve PRn\` in their own terminal). You cannot and must not try to approve.
3. With the node approved, call \`node_activate\` before each group of edits. If trace gave you a session id (at session start,
   or in the message of a blocked edit), pass it as \`session_id\`; otherwise you need none: the server is your session.
4. Depending on the agent, edits without an approved, active node are blocked, or recorded and flagged to the user as work
   nobody asked for. Either way every file you change is shown next to the requirement that was active, and edits outside
   the node's scope are flagged.
5. If the work needs something outside the graph, propose a \`kind: "implicit"\` node via \`graph_amend\` **before** editing.
6. When a node is implemented, check each acceptance criterion yourself (run what proves it) and record each one that holds
   with \`criterion_verify\`, saying what you ran and saw. Then call \`node_set_status\` with \`done\`.
7. Never touch \`.trace/\` and never approve, reject or review anything from the shell.`;

export const AGENTS_MD_BLOCK = `${CLAUDE_MD_BEGIN}
${AGENTS_RULES_TEXT}
${CLAUDE_MD_END}
`;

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

function mergeBlock(existing: string, block: string): string {
  const b = existing.indexOf(CLAUDE_MD_BEGIN);
  const e = existing.indexOf(CLAUDE_MD_END);
  if (b >= 0 && e > b) return existing.slice(0, b) + block.trimEnd() + existing.slice(e + CLAUDE_MD_END.length);
  return existing ? existing.replace(/\n*$/, "\n\n") + block : block;
}

export const mergeClaudeMd = (existing: string): string => mergeBlock(existing, CLAUDE_MD_BLOCK);
export const mergeAgentsMd = (existing: string): string => mergeBlock(existing, AGENTS_MD_BLOCK);

/** The server entry for other agents. The project dir is explicit: not every agent starts MCP servers in it. */
const serverSpec = (distDir: string, projectDir: string) => ({
  command: "node",
  args: [join(distDir, "index.js")],
  env: { TRACE_PROJECT_DIR: projectDir },
});

/** Codex: `[mcp_servers.trace]` in the project's `.codex/config.toml` (used once the project is trusted). */
export function mergeCodexToml(existing: string, distDir: string, projectDir: string): string {
  const spec = serverSpec(distDir, projectDir);
  // TOML basic strings take JSON's escapes, so JSON.stringify quotes paths safely (Windows backslashes included).
  const block =
    `[mcp_servers.trace]\ncommand = ${JSON.stringify(spec.command)}\nargs = [${spec.args.map((a) => JSON.stringify(a)).join(", ")}]\n` +
    `env = { TRACE_PROJECT_DIR = ${JSON.stringify(projectDir)} }\n`;
  // Drop an earlier [mcp_servers.trace] (and its sub-tables) up to the next unrelated table header.
  const kept: string[] = [];
  let skipping = false;
  for (const line of existing.split("\n")) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) skipping = header[1] === "mcp_servers.trace" || header[1]!.startsWith("mcp_servers.trace.");
    if (!skipping) kept.push(line);
  }
  const rest = kept.join("\n").replace(/\n*$/, "");
  return rest ? `${rest}\n\n${block}` : block;
}

/** Gemini CLI: `mcpServers.trace` in `.gemini/settings.json`, and AGENTS.md added to the context files it reads. */
export function mergeGeminiSettings(settings: Json, distDir: string, projectDir: string): Json {
  const servers = { ...((settings["mcpServers"] as Json | undefined) ?? {}), trace: serverSpec(distDir, projectDir) };
  const context = { ...((settings["context"] as Json | undefined) ?? {}) };
  const current = context["fileName"];
  const names = current === undefined ? ["GEMINI.md"] : Array.isArray(current) ? (current as string[]) : [String(current)];
  context["fileName"] = names.includes("AGENTS.md") ? names : ["AGENTS.md", ...names];
  return { ...settings, mcpServers: servers, context };
}

interface GrokHookSpec {
  event: string;
  matcher?: string;
  timeout: number;
  extra?: Json;
}

/** Grok Build's Agents Window events trace gates with (see hooks/grok.ts). */
const GROK_HOOKS: GrokHookSpec[] = [
  { event: "sessionStart", timeout: 30 },
  { event: "preToolUse", matcher: "Write|Delete", timeout: 30 },
  { event: "beforeShellExecution", timeout: 30 },
  { event: "afterFileEdit", timeout: 30 },
  // Waits for the user's decision on a pending proposal (like Claude Code's Stop); no cap on how often it resumes.
  { event: "stop", timeout: 900, extra: { loop_limit: null } },
  { event: "sessionEnd", timeout: 10 },
];

const isOurGrokHook = (h: unknown): boolean => String(obj(h)["command"] ?? "").includes("grok-main.js");
function obj(v: unknown): Json {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}

/**
 * The hooks as the Grok Build plugin declares them (`plugin/hooks/grok-hooks.json`). Plugin hooks run from the
 * plugin's install directory, so the bundle is addressed relative to it.
 */
export function pluginGrokHooks(): Json {
  const hooks: Json = {};
  for (const spec of GROK_HOOKS) {
    hooks[spec.event] = [
      { command: `node ./dist/grok.mjs ${spec.event}`, ...(spec.matcher ? { matcher: spec.matcher } : {}), timeout: spec.timeout, ...(spec.extra ?? {}) },
    ];
  }
  return { version: 1, hooks };
}

/** Grok Build: trace's hooks in `.cursor/hooks.json`, replacing earlier trace entries and keeping everything else. */
export function mergeGrokHooks(file: Json, distDir: string): Json {
  const hooks = { ...obj(file["hooks"]) };
  for (const spec of GROK_HOOKS) {
    const kept = ((hooks[spec.event] as unknown[] | undefined) ?? []).filter((h) => !isOurGrokHook(h));
    kept.push({
      command: `node "${join(distDir, "hooks", "grok-main.js")}" ${spec.event}`,
      ...(spec.matcher ? { matcher: spec.matcher } : {}),
      timeout: spec.timeout,
      ...(spec.extra ?? {}),
    });
    hooks[spec.event] = kept;
  }
  return { ...file, version: typeof file["version"] === "number" ? file["version"] : 1, hooks };
}

/** Grok Build (formerly Cursor): `mcpServers.trace` in `.cursor/mcp.json`. */
export function mergeCursorMcp(mcp: Json, distDir: string, projectDir: string): Json {
  return { ...mcp, mcpServers: { ...((mcp["mcpServers"] as Json | undefined) ?? {}), trace: serverSpec(distDir, projectDir) } };
}

export function mergeGitignore(existing: string): string {
  if (existing.split("\n").some((l) => l.trim() === ".trace/" || l.trim() === ".trace")) return existing;
  return existing.replace(/\n*$/, existing ? "\n" : "") + ".trace/\n";
}

export interface InitResult {
  written: string[];
}


const json = (merge: (j: Json) => Json) => (old: string) => JSON.stringify(merge(old.trim() ? (JSON.parse(old) as Json) : {}), null, 2) + "\n";

/**
 * Idempotently wires the project: hooks, MCP server, CLAUDE.md rules and .gitignore. With `agents`, also AGENTS.md and
 * the MCP server for Codex, Gemini CLI and Grok Build, which run in audit mode (see `audit.ts`).
 */
export function runInit(projectDir: string, distDir: string, opts: { agents?: boolean } = {}): InitResult {
  const files: [string, (old: string) => string][] = [
    [join(projectDir, ".claude", "settings.json"), json((j) => mergeSettings(j, distDir))],
    [join(projectDir, ".mcp.json"), json((j) => mergeMcp(j, distDir))],
    [join(projectDir, "CLAUDE.md"), mergeClaudeMd],
    [join(projectDir, ".gitignore"), mergeGitignore],
  ];
  if (opts.agents) {
    files.push(
      [join(projectDir, "AGENTS.md"), mergeAgentsMd],
      [join(projectDir, ".codex", "config.toml"), (old) => mergeCodexToml(old, distDir, projectDir)],
      [join(projectDir, ".gemini", "settings.json"), json((j) => mergeGeminiSettings(j, distDir, projectDir))],
      [join(projectDir, ".cursor", "mcp.json"), json((j) => mergeCursorMcp(j, distDir, projectDir))],
      [join(projectDir, ".cursor", "hooks.json"), json((j) => mergeGrokHooks(j, distDir))],
    );
  }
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
