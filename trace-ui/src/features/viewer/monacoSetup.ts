import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import editorWorker from "monaco-editor/editor/editor.worker?worker";

// Bundle Monaco (no CDN: the CSP and offline use forbid it) and run everything on the base worker.
// Language services (TS/JSON/CSS/HTML workers) are switched off below: this is a read-only viewer
// for code that is out of its project context, so diagnostics would only produce false errors.
self.MonacoEnvironment = { getWorker: () => new editorWorker() };

type Configurable = { setModeConfiguration?: (c: Record<string, boolean>) => void };
const OFF = {
  completionItems: false, hovers: false, documentSymbols: false, definitions: false, references: false,
  documentHighlights: false, rename: false, diagnostics: false, documentRangeFormattingEdits: false,
  signatureHelp: false, onTypeFormattingEdits: false, codeActions: false, inlayHints: false,
  documentFormattingEdits: false, colors: false, foldingRanges: false, selectionRanges: false, links: false,
};
const langs = monaco as unknown as Record<string, Record<string, Configurable>>;
for (const [ns, key] of [
  ["typescript", "typescriptDefaults"], ["typescript", "javascriptDefaults"],
  ["json", "jsonDefaults"], ["css", "cssDefaults"], ["css", "scssDefaults"], ["css", "lessDefaults"],
  ["html", "htmlDefaults"], ["html", "handlebarDefaults"], ["html", "razorDefaults"],
] as const) {
  langs[ns]?.[key]?.setModeConfiguration?.(OFF);
}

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
