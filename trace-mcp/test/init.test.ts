import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_MD_BEGIN, mergeClaudeMd, mergeCodexToml, mergeGeminiSettings, mergeGitignore, runInit } from "../src/cli/init.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "trace-init-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const json = (rel: string) => JSON.parse(readFileSync(join(dir, rel), "utf8"));

describe("trace init", () => {
  it("wires hooks, MCP server, CLAUDE.md and .gitignore", () => {
    runInit(dir, "/opt/trace/dist");
    const s = json(".claude/settings.json");
    expect(Object.keys(s.hooks).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
    expect(s.hooks.PreToolUse[0].matcher).toContain("Bash");
    expect(s.hooks.PreToolUse[0].hooks[0].command).toBe('node "/opt/trace/dist/hooks/main.js" pre-tool-use');
    expect(json(".mcp.json").mcpServers.trace).toEqual({ command: "node", args: ["/opt/trace/dist/index.js"] });
    const md0 = readFileSync(join(dir, "CLAUDE.md"), "utf8");
    expect(md0).toContain("graph_create");
    expect(md0).toContain("scope");
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe(".trace/\n");
  });

  it("creates .trace/config.json once and never overwrites the user's edits", () => {
    runInit(dir, "/opt/trace/dist");
    expect(json(".trace/config.json")).toEqual({ scopeMode: "warn", ignore: [], ignoreDefaults: true });
    writeFileSync(join(dir, ".trace/config.json"), '{"scopeMode":"block","ignore":["dist/**"]}');
    runInit(dir, "/opt/trace/dist");
    expect(json(".trace/config.json")).toEqual({ scopeMode: "block", ignore: ["dist/**"] });
  });

  it("is idempotent and preserves unrelated settings, hooks, servers and docs", () => {
    mkdirSync(join(dir, ".claude"));
    writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({
      permissions: { allow: ["Bash(ls)"] },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "my-linter" }] }] },
    }));
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    writeFileSync(join(dir, "CLAUDE.md"), "# Mine\n\nKeep this.\n");
    writeFileSync(join(dir, ".gitignore"), "node_modules");

    runInit(dir, "/opt/trace/dist");
    runInit(dir, "/opt/trace/dist2"); // re-run with a moved install

    const s = json(".claude/settings.json");
    expect(s.permissions).toEqual({ allow: ["Bash(ls)"] });
    const pre = s.hooks.PreToolUse;
    expect(pre).toHaveLength(2);
    expect(pre[0].hooks[0].command).toBe("my-linter");
    expect(pre[1].hooks[0].command).toContain("/opt/trace/dist2/");
    expect(Object.keys(json(".mcp.json").mcpServers).sort()).toEqual(["other", "trace"]);
    const md = readFileSync(join(dir, "CLAUDE.md"), "utf8");
    expect(md).toContain("Keep this.");
    expect(md.split(CLAUDE_MD_BEGIN)).toHaveLength(2);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("node_modules\n.trace/\n");
  });

  it("merge helpers are stable", () => {
    expect(mergeClaudeMd(mergeClaudeMd("hi"))).toBe(mergeClaudeMd("hi"));
    expect(mergeGitignore(".trace/\n")).toBe(".trace/\n");
  });

  it("--agents wires AGENTS.md and the MCP server for Codex, Gemini CLI and Grok Build, keeping what was there", () => {
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex/config.toml"), 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "x"\n');
    mkdirSync(join(dir, ".gemini"), { recursive: true });
    writeFileSync(join(dir, ".gemini/settings.json"), '{"theme":"dark","context":{"fileName":"CONTEXT.md"}}');
    writeFileSync(join(dir, "AGENTS.md"), "# Team notes\n");
    runInit(dir, "/opt/trace/dist", { agents: true });
    runInit(dir, "/opt/trace/dist", { agents: true }); // idempotent

    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(agents.startsWith("# Team notes\n")).toBe(true);
    expect(agents.split(CLAUDE_MD_BEGIN)).toHaveLength(2);
    expect(agents).toContain("node_activate");
    expect(agents).toContain("otherwise you need none"); // audited agents have no session id to pass

    const toml = readFileSync(join(dir, ".codex/config.toml"), "utf8");
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("[mcp_servers.other]");
    expect(toml.match(/\[mcp_servers\.trace\]/g)).toHaveLength(1);
    expect(toml).toContain('args = ["/opt/trace/dist/index.js"]');
    expect(toml).toContain(`env = { TRACE_PROJECT_DIR = ${JSON.stringify(dir)} }`);

    const gemini = json(".gemini/settings.json");
    expect(gemini.theme).toBe("dark");
    expect(gemini.mcpServers.trace).toEqual({ command: "node", args: ["/opt/trace/dist/index.js"], env: { TRACE_PROJECT_DIR: dir } });
    expect(gemini.context.fileName).toEqual(["AGENTS.md", "CONTEXT.md"]);

    expect(json(".cursor/mcp.json").mcpServers.trace.env).toEqual({ TRACE_PROJECT_DIR: dir });
    const grok = json(".cursor/hooks.json");
    expect(grok.version).toBe(1);
    expect(Object.keys(grok.hooks).sort()).toEqual(["afterFileEdit", "beforeShellExecution", "preToolUse", "sessionEnd", "sessionStart", "stop"]);
    expect(grok.hooks.preToolUse).toEqual([{ command: 'node "/opt/trace/dist/hooks/grok-main.js" preToolUse', matcher: "Write|Delete", timeout: 30 }]);
    expect(grok.hooks.stop[0]).toMatchObject({ timeout: 900, loop_limit: null });
    expect(readFileSync(join(dir, "CLAUDE.md"), "utf8")).toContain("graph_create"); // Claude Code stays wired too
  });

  it("keeps the user's own Grok Build hooks", () => {
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    writeFileSync(join(dir, ".cursor/hooks.json"), '{"version":1,"hooks":{"afterFileEdit":[{"command":".cursor/hooks/format.sh"}]}}');
    runInit(dir, "/opt/trace/dist", { agents: true });
    runInit(dir, "/opt/trace/dist", { agents: true });
    const after = json(".cursor/hooks.json").hooks.afterFileEdit;
    expect(after).toHaveLength(2);
    expect(after[0]).toEqual({ command: ".cursor/hooks/format.sh" });
  });

  it("without --agents, leaves other agents' files alone", () => {
    runInit(dir, "/opt/trace/dist");
    expect(() => readFileSync(join(dir, "AGENTS.md"))).toThrow();
    expect(() => readFileSync(join(dir, ".codex/config.toml"))).toThrow();
  });

  it("quotes Windows paths for TOML and replaces an earlier trace table with its sub-tables", () => {
    const old = '[mcp_servers.trace]\ncommand = "old"\n[mcp_servers.trace.env]\nA = "1"\n\n[profiles.x]\nmodel = "m"\n';
    const out = mergeCodexToml(old, "C:\\trace\\dist", "C:\\work\\app");
    expect(out).not.toContain('"old"');
    expect(out).not.toContain("[mcp_servers.trace.env]");
    expect(out).toContain("[profiles.x]");
    expect(out).toContain(`args = [${JSON.stringify(join("C:\\trace\\dist", "index.js"))}]`); // backslashes escaped, as TOML needs
    expect(out).toContain('TRACE_PROJECT_DIR = "C:\\\\work\\\\app"');
    expect(mergeGeminiSettings({}, "/d", "/p")["context"]).toEqual({ fileName: ["AGENTS.md", "GEMINI.md"] });
  });
});
