import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fallbackLog } from "../src/hooks/errors.js";
import { handle } from "../src/hooks/handlers.js";
import { runHook } from "../src/hooks/run.js";
import { DEFAULT_CONFIG, loadConfig } from "../src/store/config.js";
import { openDb } from "../src/store/db.js";
import { TraceRepo } from "../src/store/repo.js";

let dir: string;
const db = () => join(dir, ".trace", "graph.db");
const openRepo = () => new TraceRepo(openDb(db()), { projectId: "p" });
const env = (extra: Record<string, string> = {}) => ({ CLAUDE_PROJECT_DIR: dir, ...extra });
const input = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session_id: "S1", cwd: dir, tool_name: "Write", tool_use_id: "t1", tool_input: { file_path: join(dir, "a.txt") }, ...extra });
const corruptDb = () => {
  mkdirSync(join(dir, ".trace"), { recursive: true });
  writeFileSync(db(), "this is definitely not an sqlite database, just text ".repeat(50));
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-herr-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("hook error records", () => {
  it("records, lists, exports and clears", () => {
    const repo = openRepo();
    repo.recordHookError("post-tool-use", "S1", "boom");
    repo.recordHookError("stop", null, "bang");
    expect(repo.listHookErrors().map((e) => [e.event, e.session_id, e.message])).toEqual([
      ["post-tool-use", "S1", "boom"],
      ["stop", null, "bang"],
    ]);
    expect(repo.exportGraph().hook_errors).toHaveLength(2);
    expect(repo.clearHookErrors()).toBe(2);
    expect(repo.listHookErrors()).toEqual([]);
  });

  it("keeps only the newest rows and truncates huge messages", () => {
    const repo = openRepo();
    const cap = TraceRepo.MAX_HOOK_ERRORS;
    for (let i = 0; i < cap + 10; i++) repo.recordHookError("stop", null, `m${i}`);
    const list = repo.listHookErrors();
    expect(list).toHaveLength(cap);
    expect(list.at(-1)!.message).toBe(`m${cap + 9}`);
    repo.recordHookError("stop", null, "x".repeat(10_000));
    expect(repo.listHookErrors().at(-1)!.message).toHaveLength(2000);
  });
});

describe("a failing hook is never silent", () => {
  it("unreadable input is recorded in the database and does not block (exit 1)", () => {
    openRepo(); // project already has a working database
    const res = runHook("post-tool-use", "{not json", env());
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBeUndefined();
    expect(res.stderr).toMatch(/recorded in db/);
    expect(openRepo().listHookErrors().map((e) => e.event)).toEqual(["post-tool-use"]);
  });

  it("with an unreachable database it falls back to .trace/hook-errors.log", () => {
    corruptDb();
    const res = runHook("post-tool-use", input(), env());
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/recorded in file/);
    const lines = readFileSync(fallbackLog(dir), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ event: "post-tool-use", session_id: "S1" });
    expect(lines[0].message).toMatch(/database|malformed|not a database/i);
  });

  it("parked failures are imported into the database once it works again", () => {
    corruptDb();
    runHook("post-tool-use", input(), env());
    runHook("stop", input(), env());
    rmSync(db());
    rmSync(`${db()}-wal`, { force: true });
    rmSync(`${db()}-shm`, { force: true });
    const ok = runHook("session-start", input({ tool_name: undefined }), env());
    expect(ok.exitCode).toBe(0);
    expect(existsSync(fallbackLog(dir))).toBe(false);
    expect(openRepo().listHookErrors().map((e) => e.event)).toEqual(["post-tool-use", "stop"]);
  });

  it("a Stop reconciliation failure is recorded even though Stop never blocks", () => {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    writeFileSync(join(dir, "x.ts"), "export {};\n"); // dirty, so reconcile has work to do
    const repo = openRepo();
    repo.listChanges = () => {
      throw new Error("disk went away");
    };
    const res = handle("stop", { repo, projectDir: dir, config: DEFAULT_CONFIG }, { session_id: "S1", cwd: dir });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toMatch(/reconcile failed: disk went away/);
    expect(openRepo().listHookErrors()).toMatchObject([{ event: "stop", session_id: "S1", message: "reconcile failed: disk went away" }]);
  });
});

describe("strict mode", () => {
  it("TRACE_STRICT=1 turns a failing PreToolUse into a denial that explains itself", () => {
    corruptDb();
    const res = runHook("pre-tool-use", input(), env({ TRACE_STRICT: "1" }));
    expect(res.exitCode).toBe(0);
    const out = JSON.parse(res.stdout!).hookSpecificOutput;
    expect(out.permissionDecision).toBe("deny");
    expect(out.permissionDecisionReason).toMatch(/strict mode/);
    expect(out.permissionDecisionReason).toMatch(/trace errors/);
    expect(existsSync(fallbackLog(dir))).toBe(true); // still on record
  });

  it("can come from .trace/config.json", () => {
    corruptDb();
    writeFileSync(join(dir, ".trace", "config.json"), '{"strict":true}');
    expect(JSON.parse(runHook("pre-tool-use", input(), env()).stdout!).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("is off by default: the same failure lets the edit through", () => {
    corruptDb();
    const res = runHook("pre-tool-use", input(), env());
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBeUndefined();
  });

  it("only gates PreToolUse: other events keep failing open", () => {
    corruptDb();
    for (const ev of ["post-tool-use", "stop", "session-start", "session-end"] as const) {
      const res = runHook(ev, input(), env({ TRACE_STRICT: "1" }));
      expect(res.exitCode, ev).toBe(1);
      expect(res.stdout, ev).toBeUndefined();
    }
  });

  it("strict config: env overrides file, junk values mean off", () => {
    writeFileSync(join(dir, "c.json"), "");
    mkdirSync(join(dir, ".trace"), { recursive: true });
    writeFileSync(join(dir, ".trace", "config.json"), '{"strict":true}');
    expect(loadConfig(dir, {}).config.strict).toBe(true);
    expect(loadConfig(dir, { TRACE_STRICT: "0" }).config.strict).toBe(false);
    expect(loadConfig(dir, { TRACE_STRICT: "yes" }).config.strict).toBe(true);
    rmSync(join(dir, ".trace", "config.json"));
    expect(loadConfig(dir, {}).config.strict).toBe(false);
    expect(loadConfig(dir, { TRACE_STRICT: "banana" }).config.strict).toBe(false);
  });
});
