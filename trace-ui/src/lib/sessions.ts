import type { GraphSession } from "./types";

/** "codex-mcp-client 0.98.0" -> "codex-mcp-client"; a hook session with no agent recorded is Claude Code. */
export const agentOf = (s: GraphSession): string => s.agent?.split(" ")[0] ?? (s.mode === "audit" ? "unknown agent" : "Claude Code");

export const GATED_HELP = "Gated: trace's hooks block edits until a user-approved requirement is active.";
export const AUDIT_HELP =
  "Audit only: this agent has no trace hooks, so nothing blocks its edits. trace watches the working tree, records every change and flags " +
  "the ones made with no approved requirement active or outside its scope.";

/** Label for a session in a picker: short id plus "(audit)" when nothing gated it. */
export const sessionOption = (s: GraphSession): string => `${s.id.slice(0, 12)}${s.mode === "audit" ? ` · ${agentOf(s)} (audit)` : ""}`;
