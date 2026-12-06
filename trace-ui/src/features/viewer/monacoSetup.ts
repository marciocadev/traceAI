import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker?worker";

// Bundle Monaco (no CDN: the CSP and offline use forbid it) and run everything on the base worker.
// The language services (TS/JSON/CSS/HTML completion, diagnostics...) are not bundled at all: see
// `slimMonaco` in vite.config.ts. This is a read-only viewer for code out of its project context, so they
// would only produce false errors. Syntax highlighting (monarch definitions) is unaffected.
self.MonacoEnvironment = { getWorker: () => new editorWorker() };

loader.config({ monaco });

/** Monaco language id for a file path (by extension or well-known filename), or plaintext. */
export function languageOf(file: string): string {
  const name = file.split("/").pop()!.toLowerCase();
  const ext = name.includes(".") ? `.${name.split(".").pop()}` : "";
  const langs = monaco.languages.getLanguages();
  return (
    langs.find((l) => l.filenames?.some((f) => f.toLowerCase() === name))?.id ??
    langs.find((l) => l.extensions?.some((e) => e.toLowerCase() === ext))?.id ??
    "plaintext"
  );
}
