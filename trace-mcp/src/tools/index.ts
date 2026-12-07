import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { TraceError, unmetCriteria, type TraceRepo } from "../store/repo.js";
import { fileOverlaps } from "../overlap.js";
import { ModelSettableStatus, NodeStatus, ProposalInput, type GraphChange, type GraphNode } from "../schema.js";

/** Used when the caller does not pass a session id (the MCP server cannot see Claude Code's). */
export const DEFAULT_SESSION = "mcp-default";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (message: string) => ({ isError: true as const, content: [{ type: "text" as const, text: message }] });

/** Wraps a handler so domain errors become MCP tool errors the model can read and act on. */
function guard<A>(fn: (args: A) => unknown) {
  return (args: A) => {
    try {
      return json(fn(args));
    } catch (e) {
      if (e instanceof TraceError) return fail(`${e.code}: ${e.message}`);
      throw e;
    }
  };
}

const sessionId = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Your session id, announced at session start as "trace session_id: <id>" (or in the message of a blocked edit). ' +
      "Pass it on your first trace call; it is remembered for later calls. Hooks attribute edits per session.",
  );

const PROPOSAL_NOTE =
  "The result is a PENDING proposal. Nothing takes effect until the user approves it outside this conversation " +
  "(`trace approve <proposal_id>` or the UI). You cannot approve it. After proposing, stop and tell the user " +
  "which proposal awaits approval; do not edit code yet.";

function summarizeNode(n: GraphNode) {
  const pending = unmetCriteria(n);
  return {
    id: n.id, title: n.title, status: n.status, kind: n.kind, depends_on: n.depends_on, scope: n.scope,
    criteria: { met: n.acceptance.length - pending.length, total: n.acceptance.length },
    ...(pending.length ? { unmet_criteria: pending.map((p) => `[${p.n}] ${p.text}`) } : {}),
  };
}

function summarizeChange(c: GraphChange, includePatch: boolean) {
  const lines = c.patch.split("\n");
  const { patch, ...rest } = c;
  return {
    ...rest,
    added: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length,
    removed: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length,
    ...(includePatch ? { patch } : {}),
  };
}

/**
 * Adds to a new proposal's result the existing nodes its nodes would touch the files of without depending on them,
 * so the AI can tell the user (who can link them in the app before approving).
 */
function withOverlaps(repo: TraceRepo, result: { proposal_id: string; node_ids: Record<string, string> }) {
  const mine = new Set(Object.values(result.node_ids));
  const g = repo.exportGraph();
  const hits = fileOverlaps(g.nodes, g.changes).filter((o) => mine.has(o.to));
  if (!hits.length) return result;
  return {
    ...result,
    unlinked_overlaps: hits.map((o) => `${o.to} would change ${o.files.join(", ")}, already changed by ${o.from}, but does not depend on ${o.from}`),
    note:
      "If these new nodes build on or modify those existing ones, tell the user: they can link them in the Trace app before approving " +
      "(next time, put the existing id in depends_on, or use graph_amend to change the existing node).",
  };
}

/** How the tools reach an audit-mode session (see `audit.ts`), when the server runs one. */
export interface AuditHooks {
  /** The audit session id, once the client is known to be audited; null/undefined otherwise. */
  session?: () => string | null | undefined;
  /** Records the edits seen so far, right away (before the active node or a status changes). */
  flush?: () => void;
  /**
   * The agent passed `sessionId`. If its hooks registered that session (it is gated), audit mode ends and the
   * server follows that session from now on. Returns true when it switched.
   */
  promote?: (sessionId: string) => boolean;
  /** The agent passed `sessionId`: a server that does not know its project yet can look it up from the session. */
  locate?: (sessionId: string) => void;
}

const AUDIT_NOTE =
  "Audit mode: this agent has no trace hooks, so nothing blocks edits. Every file you change is recorded and attributed to " +
  "this node; changes made with no approved node active, or outside its scope, are flagged to the user. Keep to the rules anyway.";

export function registerTools(
  server: McpServer,
  repo: TraceRepo,
  criteriaVerifier: "ai" | "user" = "ai",
  permissionWaitMs = 10 * 60_000,
  audit: AuditHooks = {},
): void {
  // One MCP process serves exactly one Claude Code session (and its subagents), so the first
  // explicit session id is bound to the process and used when later calls omit it.
  let bound: string | undefined;
  const resolve = (explicit?: string): string => {
    if (explicit) audit.locate?.(explicit);
    // Audit mode: the server is the session (the agent has no hooks to tell it one); ids it passes are ignored.
    const own = audit.session?.();
    if (own) {
      if (!explicit || explicit === own || !audit.promote?.(explicit)) return own;
      // An agent with trace hooks (e.g. Grok Build) runs the MCP server as any other client: its hooks gate it.
    }
    if (explicit) {
      bound = explicit;
      repo.touchSession(explicit);
    }
    return explicit ?? bound ?? DEFAULT_SESSION;
  };

  const proposalShape = ProposalInput.shape;

  server.registerTool(
    "graph_create",
    {
      title: "Propose requirement nodes from the user's prompt",
      description:
        "Decompose the user's request into a graph of requirement nodes BEFORE writing any code. " +
        "Pass the user's prompt verbatim in prompt_text. Each node needs a short title; list dependencies in " +
        "depends_on using another node's `ref` (same call) or an existing node id (e.g. R3). Read the graph first (graph_get): " +
        "when the request builds on or changes something already in it, put that node's id in depends_on (or use graph_amend " +
        "to change that node instead); never leave it as an unconnected island. Use kind=implicit for " +
        "things the request needs but does not say, and kind=constraint for non-functional limits. " +
        "Optionally give prompt_span=[start,end] character offsets of the phrase that justifies the node. " +
        "Give each node a `scope`: globs of the files it may touch (e.g. [\"src/auth/**\", \"test/auth/**\"]; a pattern " +
        "without a slash matches that file name anywhere). Edits outside the active node's scope are flagged to the user " +
        "(or blocked, depending on project settings). Leave scope empty only when the node genuinely has no file boundary. " +
        PROPOSAL_NOTE,
      inputSchema: {
        prompt_text: proposalShape.prompt_text,
        new_nodes: z.array(proposalShape.new_nodes.unwrap().element).min(1),
        session_id: sessionId,
      },
    },
    guard((a: { prompt_text: string; new_nodes: z.input<typeof proposalShape.new_nodes>; session_id?: string }) =>
      withOverlaps(repo, repo.createProposal({ prompt_text: a.prompt_text, new_nodes: a.new_nodes, session_id: resolve(a.session_id) })),
    ),
  );

  server.registerTool(
    "graph_amend",
    {
      title: "Propose changes to the existing graph",
      description:
        "Use when a new user request changes what was agreed: edit an existing node (title, description, " +
        "acceptance, depends_on, scope), drop one (optionally superseded_by a replacement), and/or add new nodes. " +
        "Also use it BEFORE editing when your work needs something outside the graph (add a kind=implicit node). " +
        PROPOSAL_NOTE,
      inputSchema: {
        prompt_text: proposalShape.prompt_text.describe("The user's message that motivates the amendment, verbatim"),
        new_nodes: proposalShape.new_nodes.optional(),
        updates: proposalShape.updates.optional(),
        drops: proposalShape.drops.optional(),
        session_id: sessionId,
      },
    },
    guard((a: Omit<z.input<typeof ProposalInput>, "session_id"> & { session_id?: string }) =>
      withOverlaps(repo, repo.createProposal({ ...a, session_id: resolve(a.session_id) })),
    ),
  );

  server.registerTool(
    "node_activate",
    {
      title: "Set the requirement node you are working on",
      description:
        "Call before each group of edits. Every file change is attributed to the active node, and edits are " +
        "blocked if no approved node is active. Only approved nodes can be activated.",
      inputSchema: { node_id: z.string().min(1), session_id: sessionId },
    },
    guard((a: { node_id: string; session_id?: string }) => {
      const session = resolve(a.session_id);
      audit.flush?.(); // edits made so far belong to the node that was active while they were made
      const node = summarizeNode(repo.activate(session, a.node_id));
      if (audit.session?.()) return { ...node, session_id: session, note: AUDIT_NOTE };
      return session === DEFAULT_SESSION
        ? {
            ...node,
            warning:
              "No session_id known: the activation was stored under a generic session and edit hooks will not see it. " +
              'Call node_activate again with session_id from "trace session_id: <id>".',
          }
        : { ...node, session_id: session };
    }),
  );

  server.registerTool(
    "node_set_status",
    {
      title: "Mark progress on a node",
      description:
        "Set an approved node to `in_progress` or `done`. `done` is refused while acceptance criteria are unmet (the result lists them): " +
        (criteriaVerifier === "ai"
          ? "check each one yourself and record it with `criterion_verify` first. "
          : "only the user can mark criteria as met, so tell them what to check. ") +
        "You cannot approve or reject nodes; that is the user's call.",
      inputSchema: { node_id: z.string().min(1), status: ModelSettableStatus, session_id: sessionId },
    },
    guard((a: { node_id: string; status: ModelSettableStatus; session_id?: string }) => {
      audit.flush?.();
      return summarizeNode(repo.setStatus(a.node_id, a.status, resolve(a.session_id)));
    }),
  );

  // Wired as `--permission-prompt-tool` when the Trace app runs Claude: instead of a terminal prompt, the
  // question shows up in the app and this call waits for the user's answer.
  server.registerTool(
    "permission_prompt",
    {
      title: "Ask the user, in the Trace app, to allow a tool call",
      description:
        "Used by Claude Code itself (as its permission prompt tool) when the session was started from the Trace app. " +
        "Do not call it yourself.",
      inputSchema: {
        tool_name: z.string().min(1),
        input: z.record(z.string(), z.unknown()).default({}),
        tool_use_id: z.string().optional(),
      },
    },
    async (a: { tool_name: string; input: Record<string, unknown> }) => {
      // trace's own tools need no question: none of them can approve anything, that stays in the app.
      if (/^mcp__(?:plugin_trace_)?trace__/.test(a.tool_name)) {
        return { content: [{ type: "text" as const, text: JSON.stringify({ behavior: "allow", updatedInput: a.input }) }] };
      }
      const req = repo.requestPermission(bound ?? null, a.tool_name, a.input);
      const deadline = Date.now() + permissionWaitMs;
      for (;;) {
        const p = repo.getPermission(req.id);
        if (p && p.status !== "pending") {
          const answer =
            p.status === "allowed"
              ? { behavior: "allow", updatedInput: a.input }
              : { behavior: "deny", message: p.message ?? "The user denied this in the Trace app." };
          return { content: [{ type: "text" as const, text: JSON.stringify(answer) }] };
        }
        if (Date.now() >= deadline) {
          repo.expirePermission(req.id);
          return {
            content: [{ type: "text" as const, text: JSON.stringify({ behavior: "deny", message: "Nobody answered in the Trace app in time." }) }],
          };
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    },
  );

  if (criteriaVerifier === "ai") {
    server.registerTool(
      "criterion_verify",
      {
        title: "Record that an acceptance criterion is met",
        description:
          "After implementing a node, check each of its acceptance criteria yourself (run the tests, commands or requests that " +
          "prove it) and call this once per criterion that holds, with `evidence`: what you ran and what you saw. Never mark a " +
          "criterion you did not actually check; if it fails, fix the code first. The user sees the evidence and can untick it.",
        inputSchema: {
          node_id: z.string().min(1),
          criterion: z.number().int().min(1).describe("1-based number of the criterion, as listed in unmet_criteria"),
          evidence: z.string().min(1).max(2000).describe("How you checked it: command or test run and its outcome"),
          session_id: sessionId,
        },
      },
      guard((a: { node_id: string; criterion: number; evidence: string; session_id?: string }) =>
        summarizeNode(repo.verifyCriterion(a.node_id, a.criterion - 1, a.evidence, resolve(a.session_id))),
      ),
    );
  }

  server.registerTool(
    "change_annotate",
    {
      title: "Claim a captured change for a node",
      description:
        "Edits are captured automatically by a hook. Use this to link a captured change (by id) to the node that " +
        "justifies it and optionally say why. Changes left without a node are reported to the user as unrequested.",
      inputSchema: { change_id: z.string().min(1), node_id: z.string().min(1), rationale: z.string().max(1000).optional() },
    },
    guard((a: { change_id: string; node_id: string; rationale?: string }) =>
      summarizeChange(repo.annotateChange(a.change_id, a.node_id, a.rationale), false),
    ),
  );

  server.registerTool(
    "graph_get",
    {
      title: "Read the requirement graph",
      description:
        "Returns nodes (id, title, status, depends_on), pending proposals and the active node. " +
        "With node_id, returns that node in full, its dependency closure and its changes.",
      inputSchema: {
        node_id: z.string().optional(),
        status: z.array(NodeStatus).optional().describe("Only nodes with these statuses"),
        session_id: sessionId,
      },
    },
    guard((a: { node_id?: string; status?: NodeStatus[]; session_id?: string }) => {
      const active = repo.getActive(resolve(a.session_id));
      if (a.node_id) {
        const node = repo.getNode(a.node_id);
        if (!node) throw new TraceError("not_found", `Node ${a.node_id} does not exist`);
        const closure = new Map<string, GraphNode>();
        const walk = (n: GraphNode) => {
          for (const d of n.depends_on) {
            if (closure.has(d)) continue;
            const dn = repo.getNode(d);
            if (dn) { closure.set(d, dn); walk(dn); }
          }
        };
        walk(node);
        return {
          node,
          dependencies: [...closure.values()].map(summarizeNode),
          changes: repo.listChanges({ nodeId: node.id }).map((c) => summarizeChange(c, false)),
        };
      }
      return {
        active_node: active ? summarizeNode(active) : null,
        pending_proposals: repo.listProposals("pending"),
        nodes: repo.listNodes(a.status ? { status: a.status } : {}).map(summarizeNode),
      };
    }),
  );

  server.registerTool(
    "changes_list",
    {
      title: "List captured code changes",
      description:
        "Lists changes recorded by the hook. unattributed=true shows edits not justified by any node. " +
        "Patches are omitted unless include_patch is true.",
      inputSchema: {
        node_id: z.string().optional(),
        unattributed: z.boolean().optional(),
        file: z.string().optional(),
        include_patch: z.boolean().optional(),
      },
    },
    guard((a: { node_id?: string; unattributed?: boolean; file?: string; include_patch?: boolean }) =>
      repo
        .listChanges({ nodeId: a.node_id, unattributed: a.unattributed, file: a.file })
        .map((c) => summarizeChange(c, a.include_patch ?? false)),
    ),
  );

  server.registerResource(
    "graph",
    "graph://current",
    { title: "Requirement graph (full export)", mimeType: "application/json" },
    (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(repo.exportGraph(), null, 2) }] }),
  );
}
