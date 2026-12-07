import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

/**
 * Which project a session works in, written by the session-start hook for the MCP server to read.
 *
 * Some agents start a plugin's MCP server in the plugin's folder and tell it nothing about the project (GitHub
 * Copilot CLI: no project env, no MCP roots; seen in a real session), while its hooks do know it. The server finds
 * the project from the session id the agent passes to its first trace tool call.
 */
const KEEP_MS = 7 * 24 * 3600_000;

export const pointerDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env["TRACE_SESSION_POINTERS"] || process.env["TRACE_SESSION_POINTERS"] || join(homedir(), ".cache", "trace", "sessions");

const fileOf = (dir: string, sessionId: string) => join(dir, `${Buffer.from(sessionId).toString("base64url").slice(0, 200)}.json`);

export function writeSessionPointer(sessionId: string, projectDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const dir = pointerDir(env);
  mkdirSync(dir, { recursive: true });
  writeFileSync(fileOf(dir, sessionId), JSON.stringify({ session_id: sessionId, project_dir: projectDir }));
  const now = Date.now();
  for (const f of readdirSync(dir)) {
    try {
      if (now - statSync(join(dir, f)).mtimeMs > KEEP_MS) rmSync(join(dir, f), { force: true });
    } catch { /* another process pruned it */ }
  }
}

/** Agents pass MCP servers only part of their environment (HOME included or not): look where either side may have written. */
export function readSessionPointer(sessionId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const dirs = [pointerDir(env)];
  try {
    dirs.push(join(userInfo().homedir, ".cache", "trace", "sessions"));
  } catch { /* no passwd entry */ }
  for (const dir of new Set(dirs)) {
    try {
      const p = JSON.parse(readFileSync(fileOf(dir, sessionId), "utf8")) as { session_id?: unknown; project_dir?: unknown };
      if (p.session_id === sessionId && typeof p.project_dir === "string") return p.project_dir;
    } catch { /* not there */ }
  }
  return null;
}
