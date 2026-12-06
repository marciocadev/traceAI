#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ensureEnabled } from "./enable.js";
import { loadConfig } from "./store/config.js";
import { openDb } from "./store/db.js";
import { resolveProject } from "./store/project.js";
import { TraceRepo } from "./store/repo.js";
import { createServer } from "./server.js";

// stdout is the MCP channel: log to stderr only.
const loc = resolveProject();
const { config, warnings } = loadConfig(loc.projectDir);
for (const w of warnings) console.error(`trace-mcp: ignoring bad config: ${w}`);

// The database is opened on first use, not at startup: as a plugin this server runs in every project, and
// merely starting it must not create `.trace/` in the ones nobody asked to trace. The first tool call does.
let opened: TraceRepo | null = null;
const open = (): TraceRepo => {
  if (!opened) {
    if (ensureEnabled(loc.projectDir)) console.error(`trace-mcp: tracing enabled in ${loc.projectDir}`);
    opened = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId, criteriaMode: config.criteriaMode, criteriaVerifier: config.criteriaVerifier });
  }
  return opened;
};
const repo = new Proxy({} as TraceRepo, {
  get: (_t, prop) => {
    const r = open();
    const v = Reflect.get(r, prop, r) as unknown;
    return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(r) : v;
  },
});
await createServer(repo, { criteriaVerifier: config.criteriaVerifier }).connect(new StdioServerTransport());
console.error(`trace-mcp ready (db: ${loc.dbPath})`);
