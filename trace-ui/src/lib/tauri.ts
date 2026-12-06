import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { z } from "zod";
import { demoContents, demoGraph } from "./demo";
import { ChangeContent, ExportedGraph } from "./types";

export class BridgeError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

const BridgeResponse = z.union([
  z.object({ ok: z.literal(true), data: ExportedGraph }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);

const ContentResponse = z.union([
  z.object({ ok: z.literal(true), contents: z.record(z.string(), ChangeContent) }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);

type Request =
  | { op: "export" }
  | { op: "approve"; args: { proposalId: string; nodeIds?: string[]; dropCriteria?: Record<string, number[]> } }
  | { op: "reject"; args: { proposalId: string; nodeIds?: string[] } }
  | { op: "assign_change"; args: { changeId: string; nodeId: string; rationale?: string } }
  | { op: "criterion"; args: { nodeId: string; index: number; met: boolean } }
  | { op: "review"; args: { changeIds: string[]; reviewed: boolean } }
  | { op: "review_node"; args: { nodeId: string } }
  | { op: "link"; args: { nodeId: string; dependsOn: string } }
  | { op: "permission"; args: { id: number; allow: boolean; message?: string } };

async function call(request: Request): Promise<ExportedGraph> {
  if (!isTauri()) {
    if (request.op === "export") return demoGraph;
    throw new BridgeError("demo", "Demo mode: open the desktop app to approve, reject or assign.");
  }
  const res = BridgeResponse.parse(await invoke<unknown>("bridge", { request }));
  if (!res.ok) throw new BridgeError(res.error.code, res.error.message);
  return res.data;
}

/** Whole-file before/after text, fetched on demand because it is heavy. */
async function callContents(changeIds: string[]): Promise<Record<string, ChangeContent>> {
  if (!isTauri()) return Object.fromEntries(changeIds.flatMap((id) => (demoContents[id] ? [[id, demoContents[id]]] : [])));
  const res = ContentResponse.parse(await invoke<unknown>("bridge", { request: { op: "change_content", args: { changeIds } } }));
  if (!res.ok) throw new BridgeError(res.error.code, res.error.message);
  return res.contents;
}

export const LAST_PROJECT_KEY = "trace.project";

export const api = {
  isDemo: () => !isTauri(),

  /** Answers Claude's request to use a tool (asked through trace's permission_prompt). */
  answerPermission: (id: number, allow: boolean, message?: string) => call({ op: "permission", args: { id, allow, message } }),
  /** Runs Claude Code on a prompt in the project; output comes back as `claude-event`s, then `claude-exit`. */
  sendPrompt: (prompt: string, sessionId: string | null) => invoke<void>("send_prompt", { prompt, sessionId }),
  cancelPrompt: () => invoke<boolean>("cancel_prompt"),
  onClaudeEvent: (cb: (e: unknown) => void): Promise<UnlistenFn> => listen<unknown>("claude-event", (e) => cb(e.payload)),
  onClaudeExit: (cb: (e: { code: number | null; stderr: string }) => void): Promise<UnlistenFn> =>
    listen<{ code: number | null; stderr: string }>("claude-exit", (e) => cb(e.payload)),

  /** Folder picker (desktop only). */
  async pickProject(): Promise<string | null> {
    const dir = await open({ directory: true, multiple: false, title: "Choose the project (folder with .trace/)" });
    return typeof dir === "string" ? dir : null;
  },

  async setProject(dir: string): Promise<string> {
    const resolved = await invoke<string>("set_project", { dir });
    localStorage.setItem(LAST_PROJECT_KEY, resolved);
    return resolved;
  },

  exportGraph: () => call({ op: "export" }),
  approve: (proposalId: string, nodeIds?: string[], dropCriteria?: Record<string, number[]>) => call({ op: "approve", args: { proposalId, nodeIds, dropCriteria } }),
  reject: (proposalId: string, nodeIds?: string[]) => call({ op: "reject", args: { proposalId, nodeIds } }),
  changeContents: callContents,
  setCriterion: (nodeId: string, index: number, met: boolean) => call({ op: "criterion", args: { nodeId, index, met } }),
  review: (changeIds: string[], reviewed: boolean) => call({ op: "review", args: { changeIds, reviewed } }),
  reviewNode: (nodeId: string) => call({ op: "review_node", args: { nodeId } }),
  /** Before approving: makes a proposed node depend on an existing one. */
  link: (nodeId: string, dependsOn: string) => call({ op: "link", args: { nodeId, dependsOn } }),
  assignChange: (changeId: string, nodeId: string) => call({ op: "assign_change", args: { changeId, nodeId } }),

  /** Saves the graph as a report where the user picks (the save dialog is opened by Rust). Returns the path, or null if cancelled. */
  async exportReport(format: "md" | "html", omitContent: boolean): Promise<string | null> {
    if (!isTauri()) throw new BridgeError("demo", "Demo mode: open the desktop app to export.");
    return invoke<string | null>("export_report", { format, omitContent });
  },

  /** Desktop notification. Asks for permission once; returns false when it was not shown (demo, or denied). */
  async notify(title: string, body: string): Promise<boolean> {
    if (!isTauri()) return false;
    const { isPermissionGranted, requestPermission, sendNotification } = await import("@tauri-apps/plugin-notification");
    const granted = (await isPermissionGranted()) || (await requestPermission()) === "granted";
    if (!granted) return false;
    sendNotification({ title, body });
    return true;
  },

  /** Fires when the database changes on disk (the Rust side polls the SQLite files). */
  async onChanged(cb: () => void): Promise<UnlistenFn> {
    if (!isTauri()) return () => undefined;
    return listen("trace-changed", cb);
  },
};
