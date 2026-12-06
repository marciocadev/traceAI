import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TraceRepo } from "./store/repo.js";
import { registerTools } from "./tools/index.js";

export function createServer(repo: TraceRepo): McpServer {
  const server = new McpServer({ name: "trace-mcp", version: "0.1.0" });
  registerTools(server, repo);
  return server;
}
