import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeSessionPointer } from "../src/session-pointer.js";

// The bundled server as the Grok Build plugin starts it (plugin/grok-mcp.json): in the plugin's folder (the docs do
// not say where), with ${workspaceFolder} possibly left unexpanded, finding the project through MCP roots.
const bundle = join(__dirname, "..", "..", "plugin", "dist", "server.mjs");
let plugin: string;
let project: string;
beforeEach(() => {
  plugin = mkdtempSync(join(tmpdir(), "trace-plugin-"));
  project = mkdtempSync(join(tmpdir(), "trace-proj-"));
  mkdirSync(join(plugin, "dist"));
  cpSync(bundle, join(plugin, "dist", "server.mjs"));
});
afterEach(() => {
  rmSync(plugin, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

async function connect(roots: string[] | null, env: Record<string, string>) {
  const client = new Client({ name: "grok-build", version: "3.1.0" }, { capabilities: roots ? { roots: {} } : {} });
  if (roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots.map((r) => ({ uri: pathToFileURL(r).href, name: "w" })) }));
  const { PATH = "", HOME = "" } = process.env;
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(plugin, "dist", "server.mjs")], cwd: plugin, env: { PATH, HOME, ...env }, stderr: "pipe" }));
  return client;
}
const graphGet = async (c: Client, session_id?: string) => {
  for (let i = 0; i < 50; i++) {
    const r = (await c.callTool({ name: "graph_get", arguments: session_id ? { session_id } : {} })) as { isError?: boolean; content: { text: string }[] };
    if (!r.content[0]?.text.includes("still asking")) return r;
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error("never located");
};

describe("the server installed as a Grok Build plugin", () => {
  it("takes the project from the client's workspace root, never the plugin folder", async () => {
    const c = await connect([project], { TRACE_PROJECT_DIR: "${workspaceFolder}", TRACE_PROJECT_FROM_ROOTS: "1" });
    try {
      expect((await graphGet(c)).isError).toBeFalsy();
      expect(existsSync(join(project, ".trace", "graph.db"))).toBe(true);
      expect(existsSync(join(plugin, ".trace"))).toBe(false);
    } finally {
      await c.close();
    }
  });

  it("with no root and no project env (GitHub Copilot CLI), finds the project from the session id its hooks noted", async () => {
    const pointers = mkdtempSync(join(tmpdir(), "trace-ptr-"));
    mkdirSync(join(project, ".trace"));
    writeSessionPointer("copilot-session-1", project, { TRACE_SESSION_POINTERS: pointers });
    const c = await connect(null, { TRACE_SESSION_POINTERS: pointers });
    try {
      const first = (await c.callTool({ name: "graph_get", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      expect(first.isError).toBe(true);
      expect(first.content[0]!.text).toContain("session_id");
      // `repo.getActive(resolve(id))`: the project must be found before the store is opened.
      expect((await graphGet(c, "copilot-session-1")).isError).toBeFalsy();
      expect(existsSync(join(project, ".trace", "graph.db"))).toBe(true);
      expect(existsSync(join(plugin, ".trace"))).toBe(false);
    } finally {
      await c.close();
      rmSync(pointers, { recursive: true, force: true });
    }
  });

  it("refuses, rather than tracing the plugin folder, when the client gives no root", async () => {
    const c = await connect(null, { TRACE_PROJECT_DIR: "${workspaceFolder}", TRACE_PROJECT_FROM_ROOTS: "1" });
    try {
      const r = await graphGet(c);
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toContain("does not know this session's project");
      expect(existsSync(join(plugin, ".trace"))).toBe(false);
    } finally {
      await c.close();
    }
  });
});
