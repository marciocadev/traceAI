#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { GROK_EVENTS, runGrokHook, type GrokEvent } from "./grok.js";

// Grok Build (Agents Window) hook entry: `node hooks/grok-main.js <event>`, wired by `trace init --agents`.
const event = process.argv[2] as GrokEvent;
if (!GROK_EVENTS.includes(event)) {
  process.stderr.write(`trace-grok-hook: unknown event '${process.argv[2]}'\n`);
  process.exit(1);
}
let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // handled (and recorded) as invalid input
}
const res = runGrokHook(event, stdin);
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exitCode = res.exitCode;
