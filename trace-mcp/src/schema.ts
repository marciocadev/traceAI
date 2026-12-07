import { z } from "zod";
import { validateGlob } from "./scope.js";

export const SCHEMA_VERSION = 1;

export const NodeKind = z.enum(["explicit", "implicit", "constraint"]);
export type NodeKind = z.infer<typeof NodeKind>;

export const NodeStatus = z.enum([
  "proposed",
  "approved",
  "in_progress",
  "done",
  "dropped",
  "superseded",
  "rejected",
]);
export type NodeStatus = z.infer<typeof NodeStatus>;

/** Statuses the model itself may set. `approved`/`rejected` are human-only. */
export const ModelSettableStatus = z.enum(["in_progress", "done"]);
export type ModelSettableStatus = z.infer<typeof ModelSettableStatus>;

/** Nodes on which code may be written. */
export const WORKABLE_STATUSES: readonly NodeStatus[] = ["approved", "in_progress", "done"];
/** Statuses that count as "approved or beyond" when checking dependencies. */
export const APPROVED_OR_BEYOND: readonly NodeStatus[] = ["approved", "in_progress", "done"];

export const ProposalStatus = z.enum(["pending", "approved", "rejected"]);
export type ProposalStatus = z.infer<typeof ProposalStatus>;

export const Attribution = z.enum(["declared", "active", "unattributed"]);
export type Attribution = z.infer<typeof Attribution>;

/** `Observed`: seen in the working tree by an audit-mode session (an agent without trace hooks). */
export const ChangeTool = z.enum(["Edit", "Write", "Bash-reconciled", "Observed"]);
export type ChangeTool = z.infer<typeof ChangeTool>;

/** Why the full text of a file was not kept for a change. */
export const ContentSkipped = z.enum(["binary", "too_large", "sensitive"]);
export type ContentSkipped = z.infer<typeof ContentSkipped>;

/** One side (before or after) of a change: the whole file as text. */
export const ContentSide = z.object({
  exists: z.boolean(),
  text: z.string().nullable(),
  skipped: ContentSkipped.nullable(),
});
export type ContentSide = z.infer<typeof ContentSide>;

export const ChangeContent = z.object({ before: ContentSide, after: ContentSide });
export type ChangeContent = z.infer<typeof ChangeContent>;

export const ChangeOperation = z.enum(["create", "modify", "delete"]);
export type ChangeOperation = z.infer<typeof ChangeOperation>;

const Title = z.string().trim().min(1).max(120);
const Description = z.string().trim().max(4000);
const Scope = z
  .array(z.string().trim())
  .max(30)
  .superRefine((globs, ctx) => {
    globs.forEach((g, i) => {
      const err = validateGlob(g);
      if (err) ctx.addIssue({ code: "custom", message: err, path: [i] });
    });
  });
const Acceptance = z.array(z.string().trim().min(1).max(500)).max(20);
const PromptSpan = z.tuple([z.number().int().min(0), z.number().int().min(0)]).refine(([a, b]) => a <= b, {
  message: "prompt_span must be [start, end] with start <= end",
});

/**
 * A node proposed by the model. `ref` is a local key valid only inside the proposal;
 * `depends_on` entries may be either another `ref` of the same proposal or an existing node id.
 */
export const NewNodeInput = z.object({
  ref: z.string().trim().min(1).max(40),
  title: Title,
  description: Description.default(""),
  kind: NodeKind.default("explicit"),
  depends_on: z.array(z.string().trim().min(1)).default([]),
  acceptance: Acceptance.default([]),
  /** Files this node may touch (globs, project-relative). Empty = unrestricted. */
  scope: Scope.default([]),
  prompt_span: PromptSpan.optional(),
});
export type NewNodeInput = z.infer<typeof NewNodeInput>;

/** Edit of an existing node. Takes effect only once the proposal is approved. */
export const UpdateNodeInput = z.object({
  node_id: z.string().trim().min(1),
  title: Title.optional(),
  description: Description.optional(),
  depends_on: z.array(z.string().trim().min(1)).optional(),
  acceptance: Acceptance.optional(),
  scope: Scope.optional(),
});
export type UpdateNodeInput = z.infer<typeof UpdateNodeInput>;

export const DropNodeInput = z.object({
  node_id: z.string().trim().min(1),
  reason: z.string().trim().max(500).default(""),
  /** Optional: id (or ref) of the node that replaces this one -> status becomes `superseded`. */
  superseded_by: z.string().trim().min(1).optional(),
});
export type DropNodeInput = z.infer<typeof DropNodeInput>;

export const ProposalInput = z.object({
  prompt_text: z.string().min(1),
  session_id: z.string().min(1),
  new_nodes: z.array(NewNodeInput).default([]),
  updates: z.array(UpdateNodeInput).default([]),
  drops: z.array(DropNodeInput).default([]),
});
export type ProposalInput = z.input<typeof ProposalInput>;

// ---- Persisted / exported shapes ----

/**
 * One acceptance criterion. The model proposes the text; it is marked met by the user, or by the AI after it
 * checked it (with `evidence` of how), unless the project reserves that to the user (`criteriaVerifier`).
 */
export const Criterion = z.object({
  text: z.string(),
  met: z.boolean(),
  met_at: z.string().nullable(),
  /** Who marked it met: the user, or the AI after verifying it. Null while unmet (and for old data). */
  met_by: z.enum(["user", "ai"]).nullable().optional(),
  /** How the AI checked it (command run, test, observation). Only for `met_by: "ai"`. */
  evidence: z.string().nullable().optional(),
});
export type Criterion = z.infer<typeof Criterion>;

export const GraphNode = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  kind: NodeKind,
  status: NodeStatus,
  depends_on: z.array(z.string()),
  acceptance: z.array(Criterion),
  scope: z.array(z.string()),
  prompt_id: z.string(),
  proposal_id: z.string(),
  prompt_span: z.tuple([z.number(), z.number()]).nullable(),
  superseded_by: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type GraphNode = z.infer<typeof GraphNode>;

export const GraphChange = z.object({
  id: z.string(),
  node_id: z.string().nullable(),
  attribution: Attribution,
  session_id: z.string(),
  tool: ChangeTool,
  file: z.string(),
  operation: ChangeOperation,
  patch: z.string(),
  before_hash: z.string().nullable(),
  after_hash: z.string().nullable(),
  tool_use_id: z.string().nullable(),
  rationale: z.string().nullable(),
  ts: z.string(),
  /** Full before/after text is stored and can be fetched with `getChangeContents`. */
  has_content: z.boolean(),
  content_skipped: ContentSkipped.nullable(),
  /** The change's node has a scope and this file is outside it. */
  out_of_scope: z.boolean(),
  /** When the user marked this diff as reviewed; null = still to review. Only the UI/CLI can set it. */
  reviewed_at: z.string().nullable(),
  /** The git commit that carried this change; null until it is committed (needs `trace init --git-hook`). */
  commit_sha: z.string().nullable(),
  /** Found at Stop while another session could also have made it: the session_id is a best guess. */
  author_ambiguous: z.boolean(),
});
export type GraphChange = z.infer<typeof GraphChange>;

export const GraphPrompt = z.object({
  id: z.string(),
  text: z.string(),
  session_id: z.string(),
  created_at: z.string(),
});
export type GraphPrompt = z.infer<typeof GraphPrompt>;

export const GraphProposal = z.object({
  id: z.string(),
  prompt_id: z.string(),
  status: ProposalStatus,
  created_at: z.string(),
  decided_at: z.string().nullable(),
});
export type GraphProposal = z.infer<typeof GraphProposal>;

export const GraphRevision = z.object({
  id: z.string(),
  node_id: z.string(),
  proposal_id: z.string(),
  action: z.enum(["update", "drop"]),
  title: z.string().nullable(),
  description: z.string().nullable(),
  depends_on: z.array(z.string()).nullable(),
  acceptance: z.array(z.string()).nullable(),
  scope: z.array(z.string()).nullable(),
  reason: z.string().nullable(),
  superseded_by: z.string().nullable(),
  state: z.enum(["pending", "applied", "rejected"]),
  created_at: z.string(),
});
export type GraphRevision = z.infer<typeof GraphRevision>;

export const SessionMode = z.enum(["gated", "audit"]);
export type SessionMode = z.infer<typeof SessionMode>;

export const GraphSession = z.object({
  id: z.string(),
  cwd: z.string().nullable(),
  started_at: z.string(),
  last_seen_at: z.string(),
  ended_at: z.string().nullable(),
  active_node: z.string().nullable(),
  /** `gated`: hooks block edits without an approved node. `audit`: no hooks; edits are recorded and flagged, not blocked. */
  mode: SessionMode.default("gated"),
  /** The coding agent, as its MCP client names itself (e.g. "codex-mcp-client 0.98.0"); null for hook sessions. */
  agent: z.string().nullable().default(null),
});
export type GraphSession = z.infer<typeof GraphSession>;

/** A hook that crashed or could not finish. Hooks fail open, so this is the only trace of the lost tracking. */
export const GraphHookError = z.object({
  id: z.number().int(),
  event: z.string(),
  session_id: z.string().nullable(),
  message: z.string(),
  ts: z.string(),
});
export type GraphHookError = z.infer<typeof GraphHookError>;

export const EventKind = z.enum([
  "session_start",
  "session_end",
  "proposal_created",
  "proposal_approved",
  "proposal_rejected",
  "edit_blocked",
  "node_activated",
  "node_status",
  "criterion_marked",
  "reviewed",
  "ai_resumed",
  "criterion_verified",
  "permission_requested",
  "permission_decided",
]);
export type EventKind = z.infer<typeof EventKind>;

/** One step of "how the AI got here". Human acts (approve, review...) have no session. Edits live in `changes`. */
export const GraphEvent = z.object({
  id: z.number().int(),
  ts: z.string(),
  session_id: z.string().nullable(),
  kind: EventKind,
  /** The node (Rn) or proposal (PRn) concerned. */
  ref: z.string().nullable(),
  detail: z.string().nullable(),
});
export type GraphEvent = z.infer<typeof GraphEvent>;

/** Claude asking to use a tool (a shell command, a fetch...) in a session started from the app; the user answers there. */
export const GraphPermission = z.object({
  id: z.number().int(),
  session_id: z.string().nullable(),
  tool_name: z.string(),
  /** The tool's input as JSON text (e.g. {"command": "npm test"}). */
  input: z.string(),
  status: z.enum(["pending", "allowed", "denied", "expired"]),
  message: z.string().nullable(),
  created_at: z.string(),
  decided_at: z.string().nullable(),
});
export type GraphPermission = z.infer<typeof GraphPermission>;

export const ExportedGraph = z.object({
  schema_version: z.literal(SCHEMA_VERSION),
  project_id: z.string(),
  exported_at: z.string(),
  prompts: z.array(GraphPrompt),
  proposals: z.array(GraphProposal),
  nodes: z.array(GraphNode),
  revisions: z.array(GraphRevision),
  changes: z.array(GraphChange),
  sessions: z.array(GraphSession),
  active_nodes: z.record(z.string(), z.string()),
  hook_errors: z.array(GraphHookError),
  events: z.array(GraphEvent),
  /** Questions still waiting for the user (decided ones are in `events`). */
  permissions: z.array(GraphPermission).default([]),
});
export type ExportedGraph = z.infer<typeof ExportedGraph>;
