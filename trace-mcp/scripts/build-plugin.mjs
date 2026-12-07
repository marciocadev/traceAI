#!/usr/bin/env node
// Builds the self-contained plugin in ../plugin, for Claude Code (.claude-plugin/) and Grok Build (.cursor-plugin/):
// one file per entry point (dependencies inlined, because an installed plugin has no node_modules), and
// hooks/hooks.json + hooks/grok-hooks.json from the same specs `trace init` uses.
// The output is committed: installing from git runs no build step.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugin = join(root, "..", "plugin");
const entries = { server: "src/index.ts", hook: "src/hooks/main.ts", cli: "src/cli/main.ts", grok: "src/hooks/grok-main.ts" };

mkdirSync(join(plugin, "dist"), { recursive: true });
for (const [name, src] of Object.entries(entries)) {
  execFileSync(
    join(root, "node_modules", ".bin", "rolldown"),
    [join(root, src), "--file", join(plugin, "dist", `${name}.mjs`), "--format", "esm", "--platform", "node", "--minify"],
    { stdio: "inherit" },
  );
}
const { pluginHooks, pluginGrokHooks } = await import(join(root, "dist", "cli", "init.js"));
mkdirSync(join(plugin, "hooks"), { recursive: true });
writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify(pluginHooks(), null, 2) + "\n");
writeFileSync(join(plugin, "hooks", "grok-hooks.json"), JSON.stringify(pluginGrokHooks(), null, 2) + "\n");

// The stamp lets a test prove the committed bundle was built from the committed source. The version itself is
// bumped by the release workflow on every merge (scripts/bump-version.mjs), which is what makes
// `claude plugin update` fetch the new bundle.
const { bundleHash } = await import(join(root, "scripts", "plugin-hash.mjs"));
const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
const stampFile = join(plugin, ".bundle-hash.json");
const hash = bundleHash(plugin);
writeFileSync(stampFile, JSON.stringify({ version: manifest.version, hash }, null, 2) + "\n");
console.log("plugin built in", plugin, `(v${manifest.version})`);
