#!/usr/bin/env node
import { installGitHooks } from "../commits.js";
import { runInit } from "./init.js";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../store/db.js";
import { resolveProject } from "../store/project.js";
import { TraceRepo } from "../store/repo.js";
import { flushFallback } from "../hooks/errors.js";
import { runCommand } from "./index.js";

// --project <dir> is global, so peel it off before the command parser.
const argv = process.argv.slice(2);
let dir: string | undefined;
const i = argv.findIndex((a) => a === "--project" || a.startsWith("--project="));
if (i >= 0) {
  const a = argv[i]!;
  if (a.includes("=")) {
    dir = a.slice(a.indexOf("=") + 1);
    argv.splice(i, 1);
  } else {
    dir = argv[i + 1];
    argv.splice(i, 2);
  }
}

if (argv[0] === "init") {
  const target = resolveProject({ dir }).projectDir;
  const distDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const agents = argv.includes("--agents");
  const { written } = runInit(target, distDir, { agents });
  if (argv.includes("--git-hook")) {
    const hooks = installGitHooks(target, distDir);
    if (hooks) written.push(...hooks);
    else process.stderr.write("trace: --git-hook skipped: this folder is not a git repository.\n");
  }
  process.stdout.write(`trace initialised in ${target}\n${written.map((w) => `  wrote ${w}`).join("\n")}\n` +
    `Restart Claude Code, then approve the "trace" MCP server when prompted.\n` +
    (agents ? `Codex, Gemini CLI and Grok Build pick up the server once you trust this folder in them. Grok Build is gated by its hooks ` +
      `(.cursor/hooks.json); Codex and Gemini CLI run in audit mode (edits recorded and flagged, not blocked).\n` : ""));
  process.exit(0);
}

const loc = resolveProject({ dir });
const repo = new TraceRepo(openDb(loc.dbPath), { projectId: loc.projectId });
// Failures parked in the fallback log while the database was unreachable come back into view here.
flushFallback(repo, loc.projectDir);
process.exitCode = runCommand(argv, repo, {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  projectDir: loc.projectDir,
});
