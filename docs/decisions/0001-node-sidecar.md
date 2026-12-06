# 0001: ship Node as a sidecar (issue #14)

**Status:** accepted.

## Context
The app talks to the database through `trace-mcp`'s bridge (Node, `node:sqlite`). It needed `node` on the
PATH and `trace-mcp/dist` next to it, so it could not be distributed as an installer.

## Decision
Bundle a Node runtime as a Tauri sidecar (`bundle.externalBin`) plus the bridge as one file
(`bridge.mjs`, built with rolldown, zod inlined) as a resource. Rust prefers, in order: `TRACE_NODE`, the
`trace-node` binary next to the executable, `node` on the PATH; and `TRACE_MCP_DIST`, the bundled
`bridge.mjs`, the sibling `trace-mcp/dist`. Development is unchanged.

## Why not reading SQLite from Rust
`exportGraph` and every write rules (approval, attribution, criteria, events) live in `TraceRepo`.
A Rust reader would duplicate the read format and still need Node for writes, so the app would have two
implementations to keep in sync, for a saving the bridge call (~50 ms) does not make felt.

## Consequences
- Installer grows by a Node binary (~117 MB stripped on Linux; the `.deb` is 47.6 MiB compressed).
- The Node binary is per platform: build each platform's installer on that platform
  (`npm run tauri build`; `prepare:sidecar` runs first), or run `node scripts/prepare-sidecar.mjs --target <triple> --node <that platform's node>`.
- The sidecar is named `trace-node`, not `node`, so it cannot collide with a system `nodejs` package.
- Node must be >= 22.5 (`node:sqlite`); the script refuses older ones.

## Security review of the packaged app
- CSP unchanged: `default-src 'self'`, `connect-src ipc:` only. No remote content, no shell plugin.
- The process is started from Rust (`std::process::Command`), never from the page; the page can only send
  whitelisted `ALLOWED_OPS` as JSON on stdin. `export_report` opens its own save dialog.
- Capabilities stay minimal: `core:default`, `dialog:allow-open`, three notification permissions.
  No `shell:*` and no `fs:*` permission is needed or granted.
