#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./store/config.js";
import { openDb } from "./store/db.js";
import { resolveProject } from "./store/project.js";
import { TraceRepo } from "./store/repo.js";
import { createServer } from "./server.js";

// stdout is the MCP channel: log to stderr only.
const loc = resolveProject();
const { config, warnings } = loadConfig(loc.projectDir);
for (const w of warnings) console.error(`trace-mcp: ignoring bad config: ${w}`);
const repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId, criteriaMode: config.criteriaMode });
await createServer(repo).connect(new StdioServerTransport());
console.error(`trace-mcp ready (db: ${loc.dbPath})`);
