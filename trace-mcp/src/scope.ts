/**
 * File scopes for requirement nodes: a small gitignore-like glob dialect, no dependencies.
 *
 *  - `*` any run of characters inside one path segment, `?` one character, `**` any depth,
 *    `{a,b}` alternatives.
 *  - A pattern without `/` matches the file name at any depth (`*.md`, `Dockerfile`).
 *  - A pattern with `/` is anchored at the project root (`src/auth/**`).
 *  - A trailing `/` means "everything below" (`src/auth/` = `src/auth/**`).
 *
 * An empty scope means "unrestricted".
 */

const normalizePath = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");

/** Returns an error message when `glob` is unusable as a project-relative scope, else null. */
export function validateGlob(glob: string): string | null {
  const g = glob.trim();
  if (!g) return "scope pattern is empty";
  if (g.startsWith("/") || /^[A-Za-z]:[\\/]/.test(g)) return `scope pattern "${glob}" must be relative to the project root`;
  if (g.split(/[\\/]/).includes("..")) return `scope pattern "${glob}" must not contain ".."`;
  let depth = 0;
  for (const ch of g) {
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (depth < 0) break;
  }
  if (depth !== 0) return `scope pattern "${glob}" has unbalanced braces`;
  return null;
}

function translate(g: string): string {
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i]!;
    if (ch === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      while (j < g.length && depth > 0) {
        if (g[j] === "{") depth++;
        else if (g[j] === "}") depth--;
        j++;
      }
      const inner = g.slice(i + 1, j - 1);
      const alts: string[] = [];
      let level = 0;
      let cur = "";
      for (const c of inner) {
        if (c === "{") level++;
        if (c === "}") level--;
        if (c === "," && level === 0) {
          alts.push(cur);
          cur = "";
        } else cur += c;
      }
      alts.push(cur);
      out += `(?:${alts.map(translate).join("|")})`;
      i = j - 1;
    } else out += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return out;
}

const cache = new Map<string, RegExp>();

function toRegExp(glob: string): RegExp {
  let re = cache.get(glob);
  if (!re) {
    let g = normalizePath(glob.trim());
    if (g.endsWith("/")) g += "**";
    const body = translate(g);
    re = new RegExp(g.includes("/") ? `^${body}$` : `^(?:.*/)?${body}$`);
    cache.set(glob, re);
  }
  return re;
}

/** True when `relPath` (project-relative) falls inside `scope`. An empty scope allows everything. */
export function matchesScope(scope: readonly string[], relPath: string): boolean {
  if (scope.length === 0) return true;
  const p = normalizePath(relPath);
  return scope.some((g) => toRegExp(g).test(p));
}

/** True when `relPath` matches at least one pattern. Unlike `matchesScope`, an empty list matches nothing. */
export function matchesAny(patterns: readonly string[], relPath: string): boolean {
  return patterns.length > 0 && matchesScope(patterns, relPath);
}
