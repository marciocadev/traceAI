import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TraceRepo } from "./store/repo.js";
import { registerTools } from "./tools/index.js";

export function createServer(repo: TraceRepo): McpServer {
  const server = new McpServer(
    { name: "trace-mcp", version: "0.1.0" },
    {
      instructions:
        "Requirement traceability. Use these tools only in a project that is traced (it has a .trace folder, and the session start " +
        "message says so) or when the user asks you to trace their work: the first call then turns tracing on. In a traced project, " +
        "propose requirements with graph_create BEFORE editing and wait for the user's approval; you cannot approve.",
    },
  );
  registerTools(server, repo);
  return server;
}
