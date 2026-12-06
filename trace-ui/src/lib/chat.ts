/**
 * Turns Claude Code's `--output-format stream-json` lines into a transcript the app can show.
 * Pure: the hook feeds it events; tests feed it recorded lines.
 */
export type ChatItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string }
  | { kind: "tool"; id: string; name: string; summary: string; result?: string; error?: boolean }
  | { kind: "result"; ok: boolean; text: string; costUsd?: number }
  | { kind: "error"; text: string };

export interface ChatState {
  items: ChatItem[];
  sessionId: string | null;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** `mcp__plugin_trace_trace__graph_create` -> `trace · graph_create`. */
export function toolLabel(name: string): string {
  const m = /^mcp__(?:plugin_[^_]+_)?([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (!m) return name;
  const server = m[1]!.replace(/^trace_trace$/, "trace");
  return `${server} · ${m[2]}`;
}

/** One line saying what a tool call does: the command, the file, or a short JSON. */
export function toolSummary(name: string, input: unknown): string {
  const i = obj(input);
  const pick = str(i["command"]) || str(i["file_path"]) || str(i["path"]) || str(i["url"]) || str(i["pattern"]) || str(i["prompt_text"]) || str(i["node_id"]);
  const text = pick || JSON.stringify(i);
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c) => str(obj(c)["text"])).filter(Boolean).join("\n");
  return "";
}

export function reduceChat(state: ChatState, event: unknown): ChatState {
  const e = obj(event);
  const type = e["type"];
  if (type === "system" && e["subtype"] === "init") {
    return { ...state, sessionId: str(e["session_id"]) || state.sessionId };
  }
  if (type === "assistant") {
    const add: ChatItem[] = [];
    for (const block of (obj(e["message"])["content"] as unknown[]) ?? []) {
      const b = obj(block);
      if (b["type"] === "text" && str(b["text"]).trim()) add.push({ kind: "assistant", text: str(b["text"]) });
      if (b["type"] === "tool_use") add.push({ kind: "tool", id: str(b["id"]), name: toolLabel(str(b["name"])), summary: toolSummary(str(b["name"]), b["input"]) });
    }
    return add.length ? { ...state, items: [...state.items, ...add] } : state;
  }
  if (type === "user") {
    let items = state.items;
    for (const block of (obj(e["message"])["content"] as unknown[]) ?? []) {
      const b = obj(block);
      if (b["type"] !== "tool_result") continue;
      const id = str(b["tool_use_id"]);
      items = items.map((it) =>
        it.kind === "tool" && it.id === id ? { ...it, result: resultText(b["content"]).slice(0, 4000), error: b["is_error"] === true } : it,
      );
    }
    return items === state.items ? state : { ...state, items };
  }
  if (type === "result") {
    const ok = e["is_error"] !== true && e["subtype"] === "success";
    const cost = typeof e["total_cost_usd"] === "number" ? (e["total_cost_usd"] as number) : undefined;
    return {
      sessionId: str(e["session_id"]) || state.sessionId,
      items: [...state.items, { kind: "result", ok, text: ok ? "" : str(e["result"]) || str(e["subtype"]), ...(cost !== undefined ? { costUsd: cost } : {}) }],
    };
  }
  return state;
}

/** The process ended without a result line (crashed, not found, cancelled): say why. */
export function exitItem(code: number | null, stderr: string, sawResult: boolean): ChatItem | null {
  if (sawResult) return null;
  const tail = stderr.trim().split("\n").slice(-6).join("\n");
  if (code === null) return { kind: "error", text: "Stopped." };
  return { kind: "error", text: tail || `Claude Code exited with code ${code}.` };
}
