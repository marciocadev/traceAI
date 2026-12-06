import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { matchesScope, validateGlob } from "../src/scope.js";
import { loadConfig } from "../src/store/config.js";

describe("matchesScope", () => {
  it("empty scope is unrestricted", () => {
    expect(matchesScope([], "anything/at/all.ts")).toBe(true);
  });

  it("anchors patterns with a slash at the project root", () => {
    const s = ["src/auth/**"];
    expect(matchesScope(s, "src/auth/login.ts")).toBe(true);
    expect(matchesScope(s, "src/auth/deep/er/x.ts")).toBe(true);
    expect(matchesScope(s, "src/authors/x.ts")).toBe(false);
    expect(matchesScope(s, "lib/src/auth/x.ts")).toBe(false);
    expect(matchesScope(s, "src/other.ts")).toBe(false);
  });

  it("matches slash-less patterns by file name at any depth", () => {
    expect(matchesScope(["*.md"], "README.md")).toBe(true);
    expect(matchesScope(["*.md"], "docs/a/b.md")).toBe(true);
    expect(matchesScope(["*.md"], "docs/a/b.mdx")).toBe(false);
    expect(matchesScope(["Dockerfile"], "services/api/Dockerfile")).toBe(true);
  });

  it("* stays inside a segment, ** crosses them", () => {
    expect(matchesScope(["src/*.ts"], "src/a.ts")).toBe(true);
    expect(matchesScope(["src/*.ts"], "src/x/a.ts")).toBe(false);
    expect(matchesScope(["src/**/a.ts"], "src/a.ts")).toBe(true);
    expect(matchesScope(["src/**/a.ts"], "src/x/y/a.ts")).toBe(true);
    expect(matchesScope(["src/?.ts"], "src/a.ts")).toBe(true);
    expect(matchesScope(["src/?.ts"], "src/ab.ts")).toBe(false);
  });

  it("supports alternatives, trailing-slash directories and treats dots literally", () => {
    expect(matchesScope(["src/**/*.{ts,tsx}"], "src/ui/App.tsx")).toBe(true);
    expect(matchesScope(["src/**/*.{ts,tsx}"], "src/ui/App.js")).toBe(false);
    expect(matchesScope(["test/auth/"], "test/auth/login.test.ts")).toBe(true);
    expect(matchesScope(["a.b"], "aXb")).toBe(false);
  });

  it("accepts any of several patterns and normalizes ./ and backslashes", () => {
    const s = ["src/auth/**", "docs/*.md"];
    expect(matchesScope(s, "docs/api.md")).toBe(true);
    expect(matchesScope(s, "./src/auth/x.ts")).toBe(true);
    expect(matchesScope(s, "src\\auth\\x.ts")).toBe(true);
    expect(matchesScope(s, "package.json")).toBe(false);
  });

  it("paths outside the project (absolute) never match a restrictive scope", () => {
    expect(matchesScope(["src/**"], "/etc/passwd")).toBe(false);
  });
});

describe("validateGlob", () => {
  it("rejects absolute paths, parent traversal, empty and unbalanced patterns", () => {
    expect(validateGlob("src/**")).toBeNull();
    expect(validateGlob("*.md")).toBeNull();
    for (const bad of ["", "  ", "/etc/**", "C:\\x\\**", "../x/**", "a/../b", "src/{a,b"]) {
      expect(validateGlob(bad), bad).not.toBeNull();
    }
  });
});

describe("loadConfig", () => {
  let dir: string;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
  const project = (config?: string) => {
    dir = mkdtempSync(join(tmpdir(), "trace-cfg-"));
    if (config !== undefined) {
      mkdirSync(join(dir, ".trace"));
      writeFileSync(join(dir, ".trace", "config.json"), config);
    }
    return dir;
  };

  it("defaults to warn", () => {
    expect(loadConfig(project(), {})).toEqual({ config: { scopeMode: "warn" }, warnings: [] });
  });

  it("reads the file; the environment overrides it", () => {
    const d = project('{"scopeMode":"block"}');
    expect(loadConfig(d, {}).config.scopeMode).toBe("block");
    expect(loadConfig(d, { TRACE_SCOPE_MODE: "warn" }).config.scopeMode).toBe("warn");
  });

  it("never throws on bad input: falls back and reports", () => {
    const broken = loadConfig(project("{nope"), {});
    expect(broken.config.scopeMode).toBe("warn");
    expect(broken.warnings).toHaveLength(1);
    expect(loadConfig(project('{"scopeMode":"explode"}'), {}).warnings).toHaveLength(1);
    expect(loadConfig(project(), { TRACE_SCOPE_MODE: "nope" }).warnings[0]).toMatch(/TRACE_SCOPE_MODE/);
  });
});
