import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Hooks note each session's project for plugin MCP servers (src/session-pointer.ts): keep that out of ~/.cache.
    env: { TRACE_SESSION_POINTERS: mkdtempSync(join(tmpdir(), "trace-pointers-")) },
  },
});
