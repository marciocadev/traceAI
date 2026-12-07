import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CriteriaVerifier } from "./store/config.js";
import type { TraceRepo } from "./store/repo.js";
import { registerTools, type AuditHooks } from "./tools/index.js";

/**
 * `criteriaVerifier` is passed in, not read from `repo`: as a plugin the repo is opened lazily, and reading it while
 * registering tools would turn tracing on in every project the server merely starts in.
 */
export function createServer(repo: TraceRepo, opts: { criteriaVerifier?: CriteriaVerifier; permissionWaitMs?: number; audit?: AuditHooks } = {}): McpServer {
  const server = new McpServer(
    { name: "trace-mcp", version: "0.1.0" },
    {
      instructions:
        "Requirement traceability. Use these tools only in a project that is traced (it has a .trace folder, and the session start " +
        "message says so) or when the user asks you to trace their work: the first call then turns tracing on. In a traced project, " +
        "propose requirements with graph_create BEFORE editing and wait for the user's approval; you cannot approve.",
    },
  );
  registerTools(server, repo, opts.criteriaVerifier ?? "ai", opts.permissionWaitMs, opts.audit);
  return server;
}
