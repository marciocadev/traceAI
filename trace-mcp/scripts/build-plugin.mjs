#!/usr/bin/env node
// Builds the self-contained Claude Code plugin in ../plugin: one file per entry point (dependencies inlined,
// because an installed plugin has no node_modules) and hooks/hooks.json from the same spec `trace init` uses.
// The output is committed: installing from git runs no build step.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "..", "plugin");
const entries = { server: "src/index.ts", hook: "src/hooks/main.ts", cli: "src/cli/main.ts" };

mkdirSync(join(plugin, "dist"), { recursive: true });
for (const [name, src] of Object.entries(entries)) {
  execFileSync(
    join(root, "node_modules", ".bin", "rolldown"),
    [join(root, src), "--file", join(plugin, "dist", `${name}.mjs`), "--format", "esm", "--platform", "node", "--minify"],
    { stdio: "inherit" },
  );
}
const { pluginHooks } = await import(join(root, "dist", "cli", "init.js"));
mkdirSync(join(plugin, "hooks"), { recursive: true });
writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify(pluginHooks(), null, 2) + "\n");

// Claude Code only fetches a plugin again when its version changes: a new bundle under an old version never
// reaches users (`plugin update` says "already at the latest version"). Refuse that here.
const { bundleHash } = await import(join(root, "scripts", "plugin-hash.mjs"));
const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
const stampFile = join(plugin, ".bundle-hash.json");
const stamp = existsSync(stampFile) ? JSON.parse(readFileSync(stampFile, "utf8")) : null;
const hash = bundleHash(plugin);
if (stamp && stamp.hash !== hash && stamp.version === manifest.version) {
  console.error(`The plugin bundle changed but plugin.json is still ${manifest.version}. Bump "version" in plugin/.claude-plugin/plugin.json, then build again.`);
  process.exit(1);
}
writeFileSync(stampFile, JSON.stringify({ version: manifest.version, hash }, null, 2) + "\n");
console.log("plugin built in", plugin, `(v${manifest.version})`);
