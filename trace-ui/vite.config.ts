import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

// The graph schema is shared with the MCP server so both sides validate the same shape.
const traceSrc = fileURLToPath(new URL("../trace-mcp/src", import.meta.url));

/**
 * The viewer is read-only and shows code out of its project context, so Monaco's language *services*
 * (TypeScript, CSS, HTML, JSON: completion, diagnostics, ...) would only add false errors. They are also
 * most of the bundle (the TypeScript worker alone is ~7 MB). Their registration modules are replaced by
 * an empty one; syntax highlighting comes from the separate monarch definitions and is untouched.
 */
const MONACO_SERVICES = /languages\/features\/(css|html|json|typescript)\/register\.js$/;
const EMPTY = "\0monaco-language-services-off";
const slimMonaco = (): Plugin => ({
  name: "slim-monaco",
  enforce: "pre",
  resolveId: (source, importer) => (importer?.includes("monaco-editor") && MONACO_SERVICES.test(source) ? EMPTY : null),
  load: (id) => (id === EMPTY ? "export {};" : null),
});

export default defineConfig({
  plugins: [slimMonaco(), react(), tailwindcss()],
  resolve: { alias: { "@trace": traceSrc } },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    fs: { allow: [".", traceSrc] },
    watch: { ignored: ["**/src-tauri/**"] },
  },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
