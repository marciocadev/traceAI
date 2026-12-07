#!/usr/bin/env node
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AuditWatcher, auditSessionId, auditWanted } from "./audit.js";
import { ensureEnabled } from "./enable.js";
import { loadConfig } from "./store/config.js";
import { openDb } from "./store/db.js";
import { resolveProject } from "./store/project.js";
import { TraceRepo } from "./store/repo.js";
import { createServer } from "./server.js";

// stdout is the MCP channel: log to stderr only.
let loc = resolveProject();
let config = loadConfig(loc.projectDir).config;

// Installed as a plugin, this file is <plugin>/dist/server.mjs. An agent that starts plugin servers in the plugin's
// folder (Grok Build does not document it) must not have that folder taken for the project.
const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isPluginRoot = (dir: string) => resolve(dir) === pluginRoot && existsSync(resolve(pluginRoot, "dist", "server.mjs"));
/** Set while the client is asked for its workspace roots; a tool call meanwhile fails with a retry message. */
let locating = false;
/** TRACE_PROJECT_FROM_ROOTS=1 (the Grok Build plugin) prefers the client's workspace root over env and cwd. */
const preferRoots = process.env["TRACE_PROJECT_FROM_ROOTS"] === "1";

for (const w of loadConfig(loc.projectDir).warnings) console.error(`trace-mcp: ignoring bad config: ${w}`);

function setProject(dir: string): void {
  loc = resolveProject({ dir });
  const loaded = loadConfig(loc.projectDir);
  config = loaded.config;
  for (const w of loaded.warnings) console.error(`trace-mcp: ignoring bad config: ${w}`);
  console.error(`trace-mcp: project ${loc.projectDir} (from the client's workspace roots)`);
}

// The database is opened on first use, not at startup: as a plugin this server runs in every project, and
// merely starting it must not create `.trace/` in the ones nobody asked to trace. The first tool call does.
let opened: TraceRepo | null = null;
const open = (): TraceRepo => {
  if (!opened) {
    if (locating) throw new Error("trace is still asking the agent which folder is the project; retry the call");
    if (isPluginRoot(loc.projectDir)) {
      throw new Error(
        "trace could not tell which folder is the project (the server runs in the plugin's folder and the agent gave no workspace root). Set TRACE_PROJECT_DIR for the trace MCP server.",
      );
    }
    if (ensureEnabled(loc.projectDir)) console.error(`trace-mcp: tracing enabled in ${loc.projectDir}`);
    opened = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId, criteriaMode: config.criteriaMode, criteriaVerifier: config.criteriaVerifier });
    startAudit();
  }
  return opened;
};

// ------------------------------------------------------------------ audit mode (agents without trace hooks)
let audit: { id: string; agent: string; watcher: AuditWatcher | null } | null = null;
let lastAuditError = "";

function auditScan(settle: boolean): void {
  if (!audit?.watcher) return;
  try {
    audit.watcher.scan({ settle });
  } catch (e) {
    const message = `audit scan failed: ${(e as Error).message}`;
    if (message === lastAuditError) return; // once per distinct failure, not every two seconds
    lastAuditError = message;
    console.error(`trace-mcp: ${message}`);
    try {
      opened?.recordHookError("audit", audit.id, message);
    } catch { /* stderr above is all we can do */ }
  }
}

/** Starts watching once the client is known to be audited AND the project is traced (never creates .trace/ itself). */
function startAudit(): void {
  if (!audit || audit.watcher || !opened) return;
  opened.touchSession(audit.id, { mode: "audit", agent: audit.agent, cwd: loc.projectDir });
  const w = new AuditWatcher(opened, loc.projectDir, audit.id, config.ignore);
  if (!w.start()) {
    opened.recordHookError("audit", audit.id, "audit mode needs a git repository to see changed files; this session's edits are not recorded");
    return;
  }
  audit.watcher = w;
  setInterval(() => auditScan(true), 2000).unref();
  console.error(`trace-mcp: audit mode for ${audit.agent} (session ${audit.id})`);
}

/** An id the agent passed belongs to a session its hooks registered: that session gates it, so stop auditing. */
function promote(sessionId: string): boolean {
  if (!audit || !opened) return false;
  const known = opened.listSessions().find((s) => s.id === sessionId);
  if (!known || known.mode !== "gated") return false;
  auditScan(false); // what was seen until now stays with the audit session
  try {
    if (!opened.forgetEmptySession(audit.id)) opened.endSession(audit.id);
  } catch { /* the switch matters more than closing the old session */ }
  console.error(`trace-mcp: ${audit.agent} has trace hooks (session ${sessionId}); audit mode off`);
  audit = null;
  return true;
}

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  if (audit?.watcher && opened) {
    auditScan(false);
    try {
      opened.endSession(audit.id);
    } catch { /* best effort on the way out */ }
  }
}
const repo = new Proxy({} as TraceRepo, {
  get: (_t, prop) => {
    const r = open();
    const v = Reflect.get(r, prop, r) as unknown;
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(r) : v;
  },
});
const server = createServer(repo, {
  criteriaVerifier: config.criteriaVerifier,
  audit: { session: () => audit?.id, flush: () => auditScan(false), promote },
});
/** The first file:// workspace root the client declares, or null. */
async function workspaceRoot(): Promise<string | null> {
  if (!server.server.getClientCapabilities()?.roots) return null;
  const { roots } = await server.server.listRoots(undefined, { timeout: 5000 });
  const first = roots.find((r) => r.uri.startsWith("file://"));
  return first ? fileURLToPath(first.uri) : null;
}

server.server.oninitialized = () => {
  if (preferRoots || isPluginRoot(loc.projectDir)) {
    locating = true;
    workspaceRoot()
      .then((dir) => {
        if (dir && !isPluginRoot(dir)) setProject(dir);
      })
      .catch((e: unknown) => console.error(`trace-mcp: could not read the client's workspace roots: ${(e as Error).message}`))
      .finally(() => {
        locating = false;
        afterInit();
      });
    return;
  }
  afterInit();
};

function afterInit(): void {
  const client = server.server.getClientVersion();
  if (!auditWanted(config.audit, client?.name)) return;
  audit = { id: auditSessionId(client?.name), agent: [client?.name ?? "unknown agent", client?.version].filter(Boolean).join(" "), watcher: null };
  if (existsSync(loc.dbPath)) open(); // already traced: watch from the first moment
}
server.server.onclose = shutdown;
process.on("SIGTERM", () => (shutdown(), process.exit(0)));
process.on("SIGINT", () => (shutdown(), process.exit(0)));
process.stdin.on("end", shutdown);
await server.connect(new StdioServerTransport());
console.error(`trace-mcp ready (db: ${loc.dbPath})`);
