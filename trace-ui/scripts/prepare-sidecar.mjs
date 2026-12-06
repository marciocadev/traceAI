#!/usr/bin/env node
// Prepares what the installer ships so the app runs WITHOUT Node installed:
//   src-tauri/resources/bridge.mjs        trace-mcp's bridge, bundled into one file (zod etc. inlined)
//   src-tauri/binaries/trace-node-<triple>      the Node runtime used as the sidecar (Tauri's externalBin naming)
// Run it on the machine that builds the installer: the Node binary is platform-specific, so each
// platform's installer is built on that platform (or pass --node <path to that platform's node>).
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ui = join(here, "..");
const tauri = join(ui, "src-tauri");
const mcp = join(ui, "..", "trace-mcp");

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

const triple =
  arg("--target") ??
  execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1];
if (!triple) throw new Error("Could not determine the target triple (pass --target)");

const nodePath = arg("--node") ?? process.execPath;
const [major, minor] = execFileSync(nodePath, ["-p", "process.versions.node"], { encoding: "utf8" }).trim().split(".").map(Number);
if (major < 22 || (major === 22 && minor < 5)) throw new Error(`${nodePath} is Node ${major}.${minor}; node:sqlite needs >= 22.5`);

// 1. The bridge as a single file. node:* modules stay external (they ship inside the Node binary).
// Run rolldown's JS entry with this Node: `.bin/rolldown` is a shell shim that Windows cannot exec directly.
execFileSync(process.execPath, [
  join(ui, "node_modules", "rolldown", "bin", "cli.mjs"),
  join(mcp, "src", "cli", "bridge.ts"), "--file", join(tauri, "resources", "bridge.mjs"),
  "--format", "esm", "--platform", "node", "--minify",
], { stdio: "inherit" });

// 2. The Node runtime, named the way Tauri expects: binaries/trace-node-<triple>[.exe]
const exe = triple.includes("windows") ? ".exe" : "";
const dest = join(tauri, "binaries", `trace-node-${triple}${exe}`);
mkdirSync(dirname(dest), { recursive: true });
rmSync(dest, { force: true });
copyFileSync(nodePath, dest);
chmodSync(dest, 0o755);
// Debug symbols are most of a distro-built Node's size; harmless to drop on Linux.
if (triple.includes("linux")) {
  try { execFileSync("strip", [dest]); } catch { console.warn("strip not available; shipping the binary as is"); }
}
console.log(`bridge.mjs + ${dest}`);
