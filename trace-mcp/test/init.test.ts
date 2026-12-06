import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_MD_BEGIN, mergeClaudeMd, mergeGitignore, runInit } from "../src/cli/init.js";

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
});
