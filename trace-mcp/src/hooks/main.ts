#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { loadConfig } from "../store/config.js";
import { openDb } from "../store/db.js";
import { resolveProject } from "../store/project.js";
import { TraceRepo } from "../store/repo.js";
import { handle, type HookEvent, type HookInput } from "./handlers.js";

const EVENTS: HookEvent[] = ["session-start", "pre-tool-use", "post-tool-use", "stop", "session-end"];
const event = process.argv[2] as HookEvent;

if (!EVENTS.includes(event)) {
  process.stderr.write(`trace-hook: unknown event '${process.argv[2]}'\n`);
  process.exit(1);
}

try {
  const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
  const loc = resolveProject({ cwd: input.cwd });
  const repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId });
  const { config, warnings } = loadConfig(loc.projectDir);
  for (const w of warnings) process.stderr.write(`trace-hook: ignoring bad config: ${w}\n`);
  const res = handle(event, { repo, projectDir: loc.projectDir, config }, input);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
} catch (e) {
  // Fail open: a broken tracer must not stop the user's work (exit 1 = non-blocking error).
  process.stderr.write(`trace-hook (${event}) failed: ${(e as Error).stack ?? String(e)}\n`);
  process.exitCode = 1;
}
