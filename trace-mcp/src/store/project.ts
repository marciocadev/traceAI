import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface ProjectLocation {
  projectDir: string;
  dbPath: string;
  projectId: string;
}

/**
 * Where the project's graph lives. Shared by the MCP server, hooks and CLI so they always agree.
 * Order: explicit dir > TRACE_PROJECT_DIR > CLAUDE_PROJECT_DIR (set by Claude Code) > nearest ancestor holding `.trace/graph.db` > cwd.
 * TRACE_DB overrides the database path only.
 */
export function resolveProject(
  opts: { dir?: string; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): ProjectLocation {
  const env = opts.env ?? process.env;
  const cwd = resolve(opts.cwd ?? process.cwd());
  let projectDir: string | undefined = opts.dir ? resolve(cwd, opts.dir) : undefined;
  if (!projectDir && env["TRACE_PROJECT_DIR"]) projectDir = resolve(cwd, env["TRACE_PROJECT_DIR"]);
  if (!projectDir && env["CLAUDE_PROJECT_DIR"]) projectDir = resolve(cwd, env["CLAUDE_PROJECT_DIR"]);
  if (!projectDir) {
    for (let d = cwd; ; d = dirname(d)) {
      if (existsSync(join(d, ".trace", "graph.db"))) {
        projectDir = d;
        break;
      }
      if (dirname(d) === d) break;
    }
  }
  projectDir ??= cwd;
  return {
    projectDir,
    dbPath: env["TRACE_DB"] ?? join(projectDir, ".trace", "graph.db"),
    projectId: basename(projectDir),
  };
}
