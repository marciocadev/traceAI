#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { EVENTS, runHook } from "./run.js";
import type { HookEvent } from "./handlers.js";

const event = process.argv[2] as HookEvent;

if (!EVENTS.includes(event)) {
  process.stderr.write(`trace-hook: unknown event '${process.argv[2]}'\n`);
  process.exit(1);
}

let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // unreadable stdin is handled (and recorded) as invalid input by runHook
}
const res = runHook(event, stdin);
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exitCode = res.exitCode;
