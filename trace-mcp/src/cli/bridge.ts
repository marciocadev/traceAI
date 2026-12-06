#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { openDb } from "../store/db.js";
import { resolveProject } from "../store/project.js";
import { TraceRepo } from "../store/repo.js";
import { isContentRequest, isReportRequest, runBridge, runBridgeContent, runBridgeReport } from "./bridge-core.js";

// Reads one JSON request on stdin, writes one JSON response on stdout. Never creates a database.
let response;
try {
  const loc = resolveProject();
  if (!existsSync(loc.dbPath)) {
    response = { ok: false, error: { code: "no_database", message: `No trace database at ${loc.dbPath}` } };
  } else {
    const repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId });
    const request: unknown = JSON.parse(readFileSync(0, "utf8"));
    response = isContentRequest(request) ? runBridgeContent(repo, request) : isReportRequest(request) ? runBridgeReport(repo, request) : runBridge(repo, request);
  }
} catch (e) {
  response = { ok: false, error: { code: "internal", message: e instanceof Error ? e.message : String(e) } };
}
process.stdout.write(JSON.stringify(response));
