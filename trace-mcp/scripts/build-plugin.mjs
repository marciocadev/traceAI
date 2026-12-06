#!/usr/bin/env node
// Builds the self-contained Claude Code plugin in ../plugin: one file per entry point (dependencies inlined,
// because an installed plugin has no node_modules) and hooks/hooks.json from the same spec `trace init` uses.
// The output is committed: installing from git runs no build step.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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
console.log("plugin built in", plugin);
