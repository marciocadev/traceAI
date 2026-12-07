#!/usr/bin/env node
// One version for the whole project, kept in every file that carries it.
//   node scripts/bump-version.mjs patch|minor|major     -> prints the new version
//   node scripts/bump-version.mjs --set 1.2.3
// The plugin manifest is the source of truth: Claude Code refetches the plugin only when it changes.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const P = (...p) => join(root, ...p);
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

const current = JSON.parse(readFileSync(P("plugin", ".claude-plugin", "plugin.json"), "utf8")).version;
const [, maj, min, pat] = SEMVER.exec(current)?.map(Number) ?? (() => { throw new Error(`bad version in plugin.json: ${current}`); })();

const [arg, value] = process.argv.slice(2);
let next;
if (arg === "--set" && SEMVER.test(value ?? "")) next = value;
else if (arg === "major") next = `${maj + 1}.0.0`;
else if (arg === "minor") next = `${maj}.${min + 1}.0`;
else if (arg === "patch") next = `${maj}.${min}.${pat + 1}`;
else {
  console.error("usage: bump-version.mjs patch|minor|major | --set X.Y.Z");
  process.exit(2);
}

/** Replaces the first match of `re` (its group 1 is kept) in `file`; fails loudly if the file moved on. */
function put(file, re, label = file) {
  const text = readFileSync(P(file), "utf8");
  if (!re.test(text)) throw new Error(`version not found in ${label}`);
  writeFileSync(P(file), text.replace(re, (_m, head) => `${head}${next}"`));
}

const jsonVersion = /^(\s*"version":\s*")[^"]*"/m;
put("plugin/.claude-plugin/plugin.json", jsonVersion);
put("plugin/.cursor-plugin/plugin.json", jsonVersion);
put("plugin/.bundle-hash.json", jsonVersion); // the bundle is unchanged; only its stamp follows the version
put("trace-mcp/package.json", jsonVersion);
put("trace-ui/package.json", jsonVersion);
put("trace-ui/src-tauri/tauri.conf.json", jsonVersion);
put("trace-ui/src-tauri/Cargo.toml", /^(version = ")[^"]*"/m);
put("trace-ui/src-tauri/Cargo.lock", /(name = "trace-ui"\nversion = ")[^"]*"/, "Cargo.lock (trace-ui entry)");
for (const lock of ["trace-mcp/package-lock.json", "trace-ui/package-lock.json"]) {
  // npm lockfiles repeat the version at the top and in packages[""]
  const text = readFileSync(P(lock), "utf8");
  const json = JSON.parse(text);
  json.version = next;
  if (json.packages?.[""]) json.packages[""].version = next;
  writeFileSync(P(lock), JSON.stringify(json, null, 2) + "\n");
}
console.log(next);
