import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pluginHooks, RULES_TEXT } from "../src/cli/init.js";
import { ensureEnabled, isEnabled } from "../src/enable.js";
import { runHook } from "../src/hooks/run.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-enable-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const hookInput = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "S", cwd: dir, tool_name: "Write", tool_use_id: "t1", tool_input: { file_path: join(dir, "a.txt") }, ...extra });
const envOf = () => ({ CLAUDE_PROJECT_DIR: dir });

describe("enabling a project", () => {
  it("is off until .trace exists; turning it on is idempotent and writes the config", () => {
    expect(isEnabled(dir)).toBe(false);
    expect(ensureEnabled(dir)).toBe(true);
    expect(isEnabled(dir)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, ".trace", "config.json"), "utf8"))).toMatchObject({ scopeMode: "warn" });
    writeFileSync(join(dir, ".trace", "config.json"), '{"scopeMode":"block"}');
    expect(ensureEnabled(dir)).toBe(false);
    expect(readFileSync(join(dir, ".trace", "config.json"), "utf8")).toContain("block"); // never overwritten
  });

  it("adds .trace/ to .gitignore only inside a git repository", () => {
    ensureEnabled(dir);
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
    const repo = mkdtempSync(join(tmpdir(), "trace-enable-git-"));
    try {
      execFileSync("git", ["-C", repo, "init", "-q"]);
      writeFileSync(join(repo, ".gitignore"), "node_modules\n");
      ensureEnabled(repo);
      expect(readFileSync(join(repo, ".gitignore"), "utf8")).toBe("node_modules\n.trace/\n");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("hooks in a project that is not traced", () => {
  it("do nothing, for every event, and leave no trace on disk", () => {
    for (const ev of ["session-start", "pre-tool-use", "post-tool-use", "stop", "session-end"] as const) {
      expect(runHook(ev, hookInput(), envOf())).toEqual({ exitCode: 0 });
    }
    expect(runHook("pre-tool-use", "{not json", envOf())).toEqual({ exitCode: 0 });
    expect(existsSync(join(dir, ".trace"))).toBe(false);
  });

  it("gate edits as soon as the project is enabled", () => {
    ensureEnabled(dir);
    const res = runHook("pre-tool-use", hookInput(), envOf());
    expect(JSON.parse(res.stdout!).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("session start hands the rules to the model when CLAUDE.md does not carry them", () => {
    ensureEnabled(dir);
    const out = runHook("session-start", hookInput(), envOf()).stdout!;
    expect(out).toContain("trace session_id: S");
    expect(out).toContain(RULES_TEXT.split("\n")[0]);
    writeFileSync(join(dir, "CLAUDE.md"), "<!-- trace:begin -->\nrules\n<!-- trace:end -->\n");
    expect(runHook("session-start", hookInput({ session_id: "S2" }), envOf()).stdout).not.toContain("Requirement traceability (trace)");
  });
});

describe("plugin manifest", () => {
  it("declares every hook against the plugin's own bundle", () => {
    const hooks = (pluginHooks() as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> }).hooks;
    expect(Object.keys(hooks).sort()).toEqual(["PostToolUse", "PreToolUse", "SessionEnd", "SessionStart", "Stop", "UserPromptSubmit"]);
    for (const groups of Object.values(hooks)) for (const g of groups) expect(g.hooks[0]!.command).toMatch(/^node "\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/hook\.mjs" [a-z-]+$/);
    expect(hooks["PreToolUse"]![0]!.matcher).toContain("Bash");
  });

  it("the committed bundle is the one stamped with the current plugin version (so `plugin update` delivers it)", async () => {
    const pluginDir = join(__dirname, "..", "..", "plugin");
    // @ts-expect-error plain .mjs helper shared with the build script
    const { bundleHash } = (await import("../scripts/plugin-hash.mjs")) as { bundleHash: (d: string) => string };
    const stamp = JSON.parse(readFileSync(join(pluginDir, ".bundle-hash.json"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"));
    expect(stamp.hash, "plugin/ changed without `npm run build:plugin`").toBe(bundleHash(pluginDir));
    expect(stamp.version, "rebuild after bumping plugin.json").toBe(manifest.version);
  });

  it("the committed plugin files match what the build would write", () => {
    const committed = JSON.parse(readFileSync(join(__dirname, "..", "..", "plugin", "hooks", "hooks.json"), "utf8"));
    expect(committed).toEqual(pluginHooks());
  });
});
