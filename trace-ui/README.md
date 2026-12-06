# trace-ui

Desktop app (Tauri 2 + React + TypeScript + React Flow) for the `trace-mcp` requirement graph:
the dependency graph of requirement nodes, the diff each node generated, the proposals waiting for
your approval, and the changes that no node justifies.

## Run

```bash
cd ../trace-mcp && npm run build      # the app talks to trace-mcp/dist/cli/bridge.js
cd ../trace-ui
npm run tauri dev                     # desktop app
npm run dev                           # browser, read-only demo data (http://localhost:1420)
```

Then "Open project…" and pick a folder that contains `.trace/graph.db` (run `trace init` there and start a
Claude Code session). From source it needs `node` on PATH (override with `TRACE_NODE`); `TRACE_MCP_DIST` overrides the
location of `trace-mcp/dist`.

## Installer

```bash
npm run tauri build        # runs `prepare:sidecar` first: bundles the bridge and a Node runtime
```

The installed app carries its own Node (`trace-node` sidecar) and the bridge (`bridge.mjs`), so Node need not be
installed. The Node binary is per platform: build each platform's installer on that platform. Why, and the
security review: [docs/decisions/0001-node-sidecar.md](../docs/decisions/0001-node-sidecar.md).

## How it works

- Rust (`src-tauri/src/lib.rs`) has three commands: `get_project`, `set_project`, `bridge`. `bridge` pipes one
  JSON request (`export | approve | reject | assign_change | change_content | review | review_node`) to `node dist/cli/bridge.js` on stdin, so the UI
  reuses `TraceRepo` and its approval rules instead of reimplementing them. No UI value reaches a shell.
- A thread polls `.trace/graph.db` and `graph.db-wal` and emits `trace-changed`; the UI refetches (debounced).
- `src/lib/types.ts` re-exports the zod schema from `trace-mcp/src/schema.ts`, so bridge responses are validated
  against the same definition the server uses.
- Approving or rejecting here is the human gate. The AI cannot reach this path: `trace approve` needs a TTY and
  the Bash hook denies approve/reject, `.trace/` and `cli/bridge`.

## Tests

`npm test` covers the diff parser and the graph/layout derivation. Typecheck: `npm run typecheck`.
