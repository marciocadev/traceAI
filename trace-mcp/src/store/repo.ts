import { deflateSync, inflateSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { matchesScope } from "../scope.js";
import { tx } from "./db.js";
import {
  APPROVED_OR_BEYOND,
  SCHEMA_VERSION,
  WORKABLE_STATUSES,
  ProposalInput,
  type Attribution,
  type ChangeContent,
  type ChangeOperation,
  type ContentSide,
  type ContentSkipped,
  type ChangeTool,
  type ExportedGraph,
  type Criterion,
  type GraphChange,
  type GraphNode,
  type GraphPermission,
  type GraphProposal,
  type GraphEvent,
  type EventKind,
  type GraphHookError,
  type GraphSession,
  type SessionMode,
  type GraphPrompt,
  type GraphRevision,
  type ModelSettableStatus,
  type NodeStatus,
} from "../schema.js";

export type TraceErrorCode =
  | "invalid_input"
  | "not_found"
  | "invalid_state"
  | "cycle"
  | "dependency_not_approved"
  | "has_live_dependents"
  | "criteria_unmet"
  | "forbidden";

export class TraceError extends Error {
  constructor(
    public readonly code: TraceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TraceError";
  }
}

type Row = Record<string, unknown>;

const TERMINAL: readonly NodeStatus[] = ["dropped", "superseded", "rejected"];
const isTerminal = (s: NodeStatus) => TERMINAL.includes(s);

export type GateResult =
  | { ok: true; node: GraphNode }
  | { ok: false; code: "no_active_node" | "node_not_workable"; message: string };

const CHANGE_SELECT = `
  SELECT c.*,
         (cc.change_id IS NOT NULL AND cc.before_skipped IS NULL AND cc.after_skipped IS NULL) AS has_content,
         COALESCE(cc.after_skipped, cc.before_skipped) AS content_skipped
  FROM changes c LEFT JOIN change_contents cc ON cc.change_id = c.id`;

const pack = (text: string | null): Buffer | null => (text === null ? null : deflateSync(Buffer.from(text, "utf8")));
const unpack = (b: unknown): string | null => (b === null || b === undefined ? null : inflateSync(b as Uint8Array).toString("utf8"));

export interface RecordChangeInput {
  sessionId: string;
  tool: ChangeTool;
  file: string;
  operation: ChangeOperation;
  patch: string;
  beforeHash?: string | null;
  afterHash?: string | null;
  toolUseId?: string | null;
  /** Explicit node cited by the model -> attribution "declared". */
  nodeId?: string | null;
  rationale?: string | null;
  /** false: never fall back to the active node (used for changes whose origin is unknown). */
  attribute?: boolean;
  /** Whole-file text before and after, kept so the UI can open the change in a code editor. */
  contents?: ChangeContent;
  /** The session_id is only a guess (see `concurrentSessions`). */
  authorAmbiguous?: boolean;
}

export interface RepoOptions {
  projectId: string;
  /** What `setStatus(done)` does with unmet acceptance criteria. Default: block. */
  criteriaMode?: "block" | "warn";
  /** Who may mark criteria met. `ai` (default): the AI too, after checking them, with evidence. `user`: only the user. */
  criteriaVerifier?: "ai" | "user";
  now?: () => string;
}

const unmet = (text: string): Criterion => ({ text, met: false, met_at: null });

/** Tolerates the pre-v8 shape (plain strings) so a half-migrated database still reads. */
function parseCriteria(raw: string): Criterion[] {
  return (JSON.parse(raw) as unknown[]).map((c) =>
    typeof c === "string"
      ? unmet(c)
      : {
          text: String((c as Criterion).text),
          met: Boolean((c as Criterion).met),
          met_at: (c as Criterion).met_at ?? null,
          // who/how only once met (and older rows have neither)
          ...((c as Criterion).met_by ? { met_by: (c as Criterion).met_by } : {}),
          ...((c as Criterion).evidence ? { evidence: (c as Criterion).evidence } : {}),
        },
  );
}

/** A criteria edit keeps the met state of criteria whose text did not change. */
function mergeCriteria(current: Criterion[], texts: string[]): Criterion[] {
  const byText = new Map(current.map((c) => [c.text, c]));
  return texts.map((t) => byText.get(t) ?? unmet(t));
}

/** Unmet criteria with their 1-based number, as a person would count them. */
export function unmetCriteria(node: Pick<GraphNode, "acceptance">): { n: number; text: string }[] {
  return node.acceptance.flatMap((c, i) => (c.met ? [] : [{ n: i + 1, text: c.text }]));
}

export class TraceRepo {
  readonly projectId: string;
  private readonly criteriaMode: "block" | "warn";
  readonly criteriaVerifier: "ai" | "user";
  private readonly now: () => string;

  constructor(
    private readonly db: DatabaseSync,
    opts: RepoOptions,
  ) {
    this.projectId = opts.projectId;
    this.criteriaMode = opts.criteriaMode ?? "block";
    this.criteriaVerifier = opts.criteriaVerifier ?? "ai";
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  // ---------------------------------------------------------------- helpers

  private all(sql: string, ...params: (string | number | null)[]): Row[] {
    return this.db.prepare(sql).all(...params) as unknown as Row[];
  }
  private get(sql: string, ...params: (string | number | null)[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as unknown as Row | undefined;
  }
  private run(sql: string, ...params: (string | number | null)[]): void {
    this.db.prepare(sql).run(...params);
  }

  /** Must be called inside a transaction. */
  private nextId(key: string, prefix: string): string {
    const row = this.get("SELECT value FROM meta WHERE key = ?", key);
    const n = row ? Number(row["value"]) + 1 : 1;
    this.run("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(n));
    return `${prefix}${n}`;
  }

  private mapNode(r: Row): GraphNode {
    const id = r["id"] as string;
    const deps = this.all("SELECT depends_on_id FROM node_deps WHERE node_id = ? ORDER BY depends_on_id", id).map(
      (d) => d["depends_on_id"] as string,
    );
    const start = r["span_start"] as number | null;
    const end = r["span_end"] as number | null;
    return {
      id,
      title: r["title"] as string,
      description: r["description"] as string,
      kind: r["kind"] as GraphNode["kind"],
      status: r["status"] as NodeStatus,
      depends_on: deps,
      acceptance: parseCriteria(r["acceptance"] as string),
      scope: JSON.parse((r["scope"] as string | null) ?? "[]") as string[],
      prompt_id: r["prompt_id"] as string,
      proposal_id: r["proposal_id"] as string,
      prompt_span: start === null || end === null ? null : [start, end],
      superseded_by: (r["superseded_by"] as string | null) ?? null,
      created_at: r["created_at"] as string,
      updated_at: r["updated_at"] as string,
    };
  }

  private mapChange(r: Row): GraphChange {
    return {
      id: r["id"] as string,
      node_id: (r["node_id"] as string | null) ?? null,
      attribution: r["attribution"] as Attribution,
      session_id: r["session_id"] as string,
      tool: r["tool"] as ChangeTool,
      file: r["file"] as string,
      operation: r["operation"] as ChangeOperation,
      patch: r["patch"] as string,
      before_hash: (r["before_hash"] as string | null) ?? null,
      after_hash: (r["after_hash"] as string | null) ?? null,
      tool_use_id: (r["tool_use_id"] as string | null) ?? null,
      rationale: (r["rationale"] as string | null) ?? null,
      ts: r["ts"] as string,
      out_of_scope: Boolean(r["out_of_scope"]),
      reviewed_at: (r["reviewed_at"] as string | null) ?? null,
      commit_sha: (r["commit_sha"] as string | null) ?? null,
      author_ambiguous: Boolean(r["author_ambiguous"]),
      has_content: Boolean(r["has_content"]),
      content_skipped: ((r["content_skipped"] as string | null) ?? null) as ContentSkipped | null,
    };
  }

  private mapRevision(r: Row): GraphRevision {
    const j = (v: unknown) => (v === null || v === undefined ? null : (JSON.parse(v as string) as string[]));
    return {
      id: r["id"] as string,
      node_id: r["node_id"] as string,
      proposal_id: r["proposal_id"] as string,
      action: r["action"] as "update" | "drop",
      title: (r["title"] as string | null) ?? null,
      description: (r["description"] as string | null) ?? null,
      depends_on: j(r["depends_on"]),
      acceptance: j(r["acceptance"]),
      scope: j(r["scope"]),
      reason: (r["reason"] as string | null) ?? null,
      superseded_by: (r["superseded_by"] as string | null) ?? null,
      state: r["state"] as GraphRevision["state"],
      created_at: r["created_at"] as string,
    };
  }

  /** Throws TraceError("cycle") if `adj` (node -> dependencies) has a cycle. */
  private assertAcyclic(adj: Map<string, string[]>): void {
    const WHITE = 0, GREY = 1, BLACK = 2;
    const color = new Map<string, number>();
    const visit = (n: string, path: string[]): void => {
      color.set(n, GREY);
      for (const d of adj.get(n) ?? []) {
        const c = color.get(d) ?? WHITE;
        if (c === GREY) {
          const loop = [...path.slice(path.indexOf(d)), n, d].join(" -> ");
          throw new TraceError("cycle", `Dependency cycle: ${loop}`);
        }
        if (c === WHITE) visit(d, [...path, n]);
      }
      color.set(n, BLACK);
    };
    for (const n of adj.keys()) if ((color.get(n) ?? WHITE) === WHITE) visit(n, []);
  }

  private currentAdjacency(): Map<string, string[]> {
    const adj = new Map<string, string[]>();
    for (const n of this.all("SELECT id FROM nodes")) adj.set(n["id"] as string, []);
    for (const d of this.all("SELECT node_id, depends_on_id FROM node_deps")) {
      adj.get(d["node_id"] as string)!.push(d["depends_on_id"] as string);
    }
    return adj;
  }

  // ------------------------------------------------------------------ reads

  getNode(id: string): GraphNode | null {
    const r = this.get("SELECT * FROM nodes WHERE id = ?", id);
    return r ? this.mapNode(r) : null;
  }

  private requireNode(id: string): GraphNode {
    const n = this.getNode(id);
    if (!n) throw new TraceError("not_found", `Node ${id} does not exist`);
    return n;
  }

  listNodes(filter: { status?: NodeStatus[] } = {}): GraphNode[] {
    const rows = this.all("SELECT * FROM nodes ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)");
    const nodes = rows.map((r) => this.mapNode(r));
    return filter.status ? nodes.filter((n) => filter.status!.includes(n.status)) : nodes;
  }

  listProposals(status?: GraphProposal["status"]): GraphProposal[] {
    const rows = status
      ? this.all("SELECT * FROM proposals WHERE status = ? ORDER BY CAST(SUBSTR(id, 3) AS INTEGER)", status)
      : this.all("SELECT * FROM proposals ORDER BY CAST(SUBSTR(id, 3) AS INTEGER)");
    return rows.map((r) => ({
      id: r["id"] as string,
      prompt_id: r["prompt_id"] as string,
      status: r["status"] as GraphProposal["status"],
      created_at: r["created_at"] as string,
      decided_at: (r["decided_at"] as string | null) ?? null,
    }));
  }

  /** Everything a human needs to decide on a proposal. */
  getProposalDetail(proposalId: string): {
    proposal: GraphProposal;
    prompt: GraphPrompt;
    new_nodes: GraphNode[];
    revisions: (GraphRevision & { current: GraphNode | null })[];
  } {
    const proposal = this.listProposals().find((p) => p.id === proposalId);
    if (!proposal) throw new TraceError("not_found", `Proposal ${proposalId} does not exist`);
    const pr = this.get("SELECT * FROM prompts WHERE id = ?", proposal.prompt_id)!;
    return {
      proposal,
      prompt: {
        id: pr["id"] as string,
        text: pr["text"] as string,
        session_id: pr["session_id"] as string,
        created_at: pr["created_at"] as string,
      },
      new_nodes: this.all(
        "SELECT * FROM nodes WHERE proposal_id = ? ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)",
        proposalId,
      ).map((r) => this.mapNode(r)),
      revisions: this.all(
        "SELECT * FROM node_revisions WHERE proposal_id = ? ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)",
        proposalId,
      ).map((r) => {
        const rev = this.mapRevision(r);
        return { ...rev, current: this.getNode(rev.node_id) };
      }),
    };
  }

  listChanges(filter: { nodeId?: string; unattributed?: boolean; file?: string } = {}): GraphChange[] {
    const where: string[] = [];
    const params: string[] = [];
    if (filter.nodeId) { where.push("node_id = ?"); params.push(filter.nodeId); }
    if (filter.unattributed) where.push("node_id IS NULL");
    if (filter.file) { where.push("file = ?"); params.push(filter.file); }
    const sql = `${CHANGE_SELECT} ${where.length ? "WHERE " + where.map((w) => "c." + w).join(" AND ") : ""} ORDER BY CAST(SUBSTR(c.id, 2) AS INTEGER)`;
    return this.all(sql, ...params).map((r) => this.mapChange(r));
  }

  exportGraph(): ExportedGraph {
    const active: Record<string, string> = {};
    for (const r of this.all("SELECT session_id, node_id FROM active_node")) {
      active[r["session_id"] as string] = r["node_id"] as string;
    }
    return {
      schema_version: SCHEMA_VERSION,
      project_id: this.projectId,
      exported_at: this.now(),
      prompts: this.all("SELECT * FROM prompts ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)").map((r) => ({
        id: r["id"] as string,
        text: r["text"] as string,
        session_id: r["session_id"] as string,
        created_at: r["created_at"] as string,
      })),
      proposals: this.listProposals(),
      nodes: this.listNodes(),
      revisions: this.all("SELECT * FROM node_revisions ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)").map((r) =>
        this.mapRevision(r),
      ),
      changes: this.listChanges(),
      sessions: this.listSessions(),
      active_nodes: active,
      hook_errors: this.listHookErrors(),
      events: this.listEvents(),
      permissions: this.pendingPermissions(),
    };
  }

  // ------------------------------------------------------------ permissions

  private mapPermission(r: Row): GraphPermission {
    return {
      id: r["id"] as number,
      session_id: (r["session_id"] as string | null) ?? null,
      tool_name: r["tool_name"] as string,
      input: r["input"] as string,
      status: r["status"] as GraphPermission["status"],
      message: (r["message"] as string | null) ?? null,
      created_at: r["created_at"] as string,
      decided_at: (r["decided_at"] as string | null) ?? null,
    };
  }

  /** Claude wants to use a tool; the user answers in the app. Returns the request to poll. */
  requestPermission(sessionId: string | null, toolName: string, input: unknown): GraphPermission {
    return tx(this.db, () => {
      const r = this.db
        .prepare("INSERT INTO permission_requests(session_id, tool_name, input, created_at) VALUES(?,?,?,?) RETURNING *")
        .get(sessionId, toolName, JSON.stringify(input ?? {}), this.now()) as unknown as Row;
      this.logEvent("permission_requested", sessionId, null, toolName);
      return this.mapPermission(r);
    });
  }

  getPermission(id: number): GraphPermission | null {
    const r = this.get("SELECT * FROM permission_requests WHERE id = ?", id);
    return r ? this.mapPermission(r) : null;
  }

  pendingPermissions(): GraphPermission[] {
    return this.all("SELECT * FROM permission_requests WHERE status = 'pending' ORDER BY id").map((r) => this.mapPermission(r));
  }

  /** Human-only (the app). Answers once; a request that timed out cannot be answered any more. */
  decidePermission(id: number, allow: boolean, message?: string): GraphPermission {
    return tx(this.db, () => {
      const p = this.getPermission(id);
      if (!p) throw new TraceError("not_found", `Permission request ${id} does not exist`);
      if (p.status !== "pending") throw new TraceError("invalid_state", `Permission request ${id} is already ${p.status}`);
      this.run(
        "UPDATE permission_requests SET status = ?, message = ?, decided_at = ? WHERE id = ?",
        allow ? "allowed" : "denied", message?.trim() || null, this.now(), id,
      );
      this.logEvent("permission_decided", null, null, `${allow ? "allowed" : "denied"}: ${p.tool_name}`);
      return this.getPermission(id)!;
    });
  }

  /** Nobody answered in time: the request is closed so a late click does not pretend to matter. */
  expirePermission(id: number): void {
    this.run("UPDATE permission_requests SET status = 'expired', decided_at = ? WHERE id = ? AND status = 'pending'", this.now(), id);
  }

  // ------------------------------------------------------------------ events

  /** Appends to the timeline. Part of the caller's transaction, so an event exists iff its effect does. */
  private logEvent(kind: EventKind, sessionId: string | null, ref: string | null, detail: string | null = null): void {
    this.run("INSERT INTO events(ts, session_id, kind, ref, detail) VALUES(?,?,?,?,?)", this.now(), sessionId, kind, ref, detail);
  }

  /**
   * The AI tried to edit while waiting for the user's approval. Logged at most once per `everyMs` per session,
   * so a model that retries in a loop raises one alert, not hundreds. Returns whether it was logged.
   */
  recordBlocked(sessionId: string, detail: string, everyMs = 60_000): boolean {
    return tx(this.db, () => {
      const last = this.get("SELECT ts FROM events WHERE kind = 'edit_blocked' AND session_id = ? ORDER BY id DESC LIMIT 1", sessionId);
      if (last && Date.parse(this.now()) - Date.parse(last["ts"] as string) < everyMs) return false;
      this.logEvent("edit_blocked", sessionId, null, detail);
      return true;
    });
  }

  /**
   * Proposals that belong to `sessionId`: made with its id, or made with no session id ("mcp-default", when the
   * model forgot to pass it) after this session started. Without the second rule a forgotten id would mean the
   * session never learns its proposal was approved.
   */
  proposalsOwnedBy(sessionId: string): { id: string; status: string; decided_at: string | null }[] {
    const started = this.get("SELECT started_at FROM sessions WHERE id = ?", sessionId)?.["started_at"] as string | undefined;
    return this.all(
      `SELECT p.id, p.status, p.decided_at FROM proposals p JOIN prompts pr ON pr.id = p.prompt_id
       WHERE pr.session_id = ? OR (pr.session_id = 'mcp-default' AND ? IS NOT NULL AND pr.created_at >= ?)
       ORDER BY CAST(SUBSTR(p.id, 3) AS INTEGER)`,
      sessionId, started ?? null, started ?? "",
    ).map((r) => ({ id: r["id"] as string, status: r["status"] as string, decided_at: (r["decided_at"] as string | null) ?? null }));
  }

  /** Ids of this session's pending proposals. */
  pendingProposalsOf(sessionId: string): string[] {
    return this.proposalsOwnedBy(sessionId).filter((p) => p.status === "pending").map((p) => p.id);
  }

  /** Decisions on this session's proposals that the AI has not been told about yet. */
  unannouncedDecisions(sessionId: string): { id: string; status: string }[] {
    const told = new Set(
      this.all("SELECT ref FROM events WHERE kind = 'ai_resumed' AND session_id = ?", sessionId).map((r) => r["ref"] as string),
    );
    const owned = this.proposalsOwnedBy(sessionId);
    const latest = owned.at(-1)?.id;
    // Old decisions must not restart finished work (e.g. a resumed session from before this existed): only
    // announce an approval whose nodes have not been started yet, or the session's latest proposal.
    const notStarted = (id: string) => !!this.get("SELECT 1 FROM nodes WHERE proposal_id = ? AND status = 'approved'", id);
    return owned
      .filter((p) => p.status !== "pending" && !told.has(p.id))
      .filter((p) => p.id === latest || (p.status === "approved" && notStarted(p.id)))
      .map(({ id, status }) => ({ id, status }));
  }

  /** Records that the AI was told about these decisions, so it is told once. */
  markAnnounced(sessionId: string, proposalIds: string[]): void {
    tx(this.db, () => {
      for (const id of proposalIds) this.logEvent("ai_resumed", sessionId, id);
    });
  }

  proposalStatuses(ids: string[]): { id: string; status: string }[] {
    if (ids.length === 0) return [];
    return this.all(`SELECT id, status FROM proposals WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY CAST(SUBSTR(id, 3) AS INTEGER)`, ...ids).map((r) => ({
      id: r["id"] as string,
      status: r["status"] as string,
    }));
  }

  listEvents(): GraphEvent[] {
    return this.all("SELECT * FROM events ORDER BY id").map((r) => ({
      id: r["id"] as number,
      ts: r["ts"] as string,
      session_id: (r["session_id"] as string | null) ?? null,
      kind: r["kind"] as EventKind,
      ref: (r["ref"] as string | null) ?? null,
      detail: (r["detail"] as string | null) ?? null,
    }));
  }

  // -------------------------------------------------------------- proposals

  /**
   * Records a prompt and a pending proposal. New nodes are created as `proposed`;
   * updates and drops are stored as pending revisions. Nothing becomes effective
   * until a human approves the proposal (see `approveProposal`).
   */
  createProposal(rawInput: ProposalInput): {
    proposal_id: string;
    prompt_id: string;
    node_ids: Record<string, string>;
  } {
    const parsed = ProposalInput.safeParse(rawInput);
    if (!parsed.success) throw new TraceError("invalid_input", parsed.error.message);
    const input = parsed.data;
    if (!input.new_nodes.length && !input.updates.length && !input.drops.length) {
      throw new TraceError("invalid_input", "Proposal has no new_nodes, updates or drops");
    }

    return tx(this.db, () => {
      const ts = this.now();

      // Local refs must be unique and not collide with real ids.
      const refs = new Set<string>();
      for (const n of input.new_nodes) {
        if (refs.has(n.ref)) throw new TraceError("invalid_input", `Duplicate ref "${n.ref}"`);
        if (this.getNode(n.ref)) {
          throw new TraceError("invalid_input", `ref "${n.ref}" collides with an existing node id`);
        }
        refs.add(n.ref);
      }

      const promptId = this.nextId("next_prompt", "P");
      const proposalId = this.nextId("next_proposal", "PR");
      this.run("INSERT INTO prompts(id, text, session_id, created_at) VALUES(?,?,?,?)", promptId, input.prompt_text, input.session_id, ts);
      this.run("INSERT INTO proposals(id, prompt_id, status, created_at) VALUES(?,?,?,?)", proposalId, promptId, "pending", ts);
      this.logEvent("proposal_created", input.session_id, proposalId, input.prompt_text.slice(0, 200));

      // Allocate ids first so refs can point forwards and backwards.
      const refToId: Record<string, string> = {};
      for (const n of input.new_nodes) refToId[n.ref] = this.nextId("next_node", "R");

      const resolve = (ref: string, ctx: string): string => {
        const id = refToId[ref] ?? ref;
        if (refToId[ref]) return id;
        const existing = this.getNode(id);
        if (!existing) throw new TraceError("not_found", `${ctx}: unknown node or ref "${ref}"`);
        if (isTerminal(existing.status)) {
          throw new TraceError("invalid_state", `${ctx}: node ${id} is ${existing.status}`);
        }
        return id;
      };

      // Final dependency picture, for the cycle check.
      const adj = this.currentAdjacency();

      for (const n of input.new_nodes) {
        const id = refToId[n.ref]!;
        const deps = [...new Set(n.depends_on.map((d) => resolve(d, `node "${n.ref}"`)))];
        if (deps.includes(id)) throw new TraceError("cycle", `Node "${n.ref}" depends on itself`);
        adj.set(id, deps);
        this.run(
          `INSERT INTO nodes(id, title, description, kind, status, acceptance, scope, prompt_id, proposal_id,
                             span_start, span_end, created_at, updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          id, n.title, n.description, n.kind, "proposed", JSON.stringify(n.acceptance.map(unmet)), JSON.stringify(n.scope), promptId, proposalId,
          n.prompt_span?.[0] ?? null, n.prompt_span?.[1] ?? null, ts, ts,
        );
      }
      // Insert dep rows after all nodes exist (FK).
      for (const n of input.new_nodes) {
        const id = refToId[n.ref]!;
        for (const d of adj.get(id)!) this.run("INSERT INTO node_deps(node_id, depends_on_id) VALUES(?,?)", id, d);
      }

      for (const u of input.updates) {
        const target = this.requireNode(u.node_id);
        if (isTerminal(target.status)) {
          throw new TraceError("invalid_state", `Cannot update ${target.id}: it is ${target.status}`);
        }
        let deps: string[] | null = null;
        if (u.depends_on) {
          deps = [...new Set(u.depends_on.map((d) => resolve(d, `update of ${target.id}`)))];
          if (deps.includes(target.id)) throw new TraceError("cycle", `Node ${target.id} depends on itself`);
          adj.set(target.id, deps);
        }
        this.run(
          `INSERT INTO node_revisions(id, node_id, proposal_id, action, title, description, depends_on, acceptance, scope, state, created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          this.nextId("next_revision", "V"), target.id, proposalId, "update",
          u.title ?? null, u.description ?? null,
          deps ? JSON.stringify(deps) : null,
          u.acceptance ? JSON.stringify(u.acceptance) : null,
          u.scope ? JSON.stringify(u.scope) : null,
          "pending", ts,
        );
      }

      for (const d of input.drops) {
        const target = this.requireNode(d.node_id);
        if (isTerminal(target.status)) {
          throw new TraceError("invalid_state", `Cannot drop ${target.id}: it is ${target.status}`);
        }
        const by = d.superseded_by ? resolve(d.superseded_by, `drop of ${target.id}`) : null;
        if (by === target.id) throw new TraceError("invalid_input", `${target.id} cannot supersede itself`);
        this.run(
          `INSERT INTO node_revisions(id, node_id, proposal_id, action, reason, superseded_by, state, created_at)
           VALUES(?,?,?,?,?,?,?,?)`,
          this.nextId("next_revision", "V"), target.id, proposalId, "drop", d.reason, by, "pending", ts,
        );
      }

      this.assertAcyclic(adj);
      return { proposal_id: proposalId, prompt_id: promptId, node_ids: refToId };
    });
  }

  /**
   * Human-only. Adds a dependency to a node of a pending proposal before it is approved (e.g. the app's
   * "link to R2" on a proposal that changes R2's files without saying it builds on R2).
   */
  linkDependency(nodeId: string, dependsOn: string): GraphNode {
    return tx(this.db, () => {
      const node = this.requireNode(nodeId);
      if (node.status !== "proposed") throw new TraceError("invalid_state", `${nodeId} is ${node.status}; only a node awaiting approval can be linked here`);
      const dep = this.requireNode(dependsOn);
      if (isTerminal(dep.status)) throw new TraceError("invalid_state", `${dependsOn} is ${dep.status}`);
      if (nodeId === dependsOn) throw new TraceError("invalid_input", `${nodeId} cannot depend on itself`);
      if (node.depends_on.includes(dependsOn)) return node;
      const adj = this.currentAdjacency();
      adj.get(nodeId)!.push(dependsOn);
      this.assertAcyclic(adj);
      this.run("INSERT INTO node_deps(node_id, depends_on_id) VALUES(?,?)", nodeId, dependsOn);
      this.run("UPDATE nodes SET updated_at = ? WHERE id = ?", this.now(), nodeId);
      return this.requireNode(nodeId);
    });
  }

  private requirePendingProposal(id: string): void {
    const p = this.get("SELECT status FROM proposals WHERE id = ?", id);
    if (!p) throw new TraceError("not_found", `Proposal ${id} does not exist`);
    if (p["status"] !== "pending") {
      throw new TraceError("invalid_state", `Proposal ${id} is already ${p["status"] as string}`);
    }
  }

  /** Settles the proposal's status once it has no pending items left. */
  private settleProposal(proposalId: string): void {
    const pendingNodes = this.get(
      "SELECT COUNT(*) AS c FROM nodes WHERE proposal_id = ? AND status = 'proposed'",
      proposalId,
    )!["c"] as number;
    const pendingRevs = this.get(
      "SELECT COUNT(*) AS c FROM node_revisions WHERE proposal_id = ? AND state = 'pending'",
      proposalId,
    )!["c"] as number;
    if (pendingNodes + pendingRevs > 0) return;
    const accepted = this.get(
      `SELECT (SELECT COUNT(*) FROM nodes WHERE proposal_id = ? AND status <> 'rejected')
            + (SELECT COUNT(*) FROM node_revisions WHERE proposal_id = ? AND state = 'applied') AS c`,
      proposalId, proposalId,
    )!["c"] as number;
    this.run(
      "UPDATE proposals SET status = ?, decided_at = ? WHERE id = ?",
      accepted > 0 ? "approved" : "rejected", this.now(), proposalId,
    );
  }

  /**
   * Human-only. Approves the pending items of a proposal (all, or only `nodeIds`:
   * new nodes of this proposal and/or nodes targeted by its pending revisions).
   */
  /**
   * Human-only. `dropCriteria` maps a new node to the (0-based) acceptance criteria the user unticked:
   * they are removed from the node as it is approved, so the user decides which criteria bind it.
   */
  approveProposal(proposalId: string, opts: { nodeIds?: string[]; dropCriteria?: Record<string, number[]> } = {}): void {
    tx(this.db, () => {
      this.requirePendingProposal(proposalId);
      const dropped = Object.entries(opts.dropCriteria ?? {}).filter(([, v]) => v.length).map(([id, v]) => `${id}: ${v.length} criteri${v.length === 1 ? "on" : "a"} removed`);
      this.logEvent(
        "proposal_approved", null, proposalId,
        [opts.nodeIds?.length ? `only ${opts.nodeIds.join(", ")}` : "", ...dropped].filter(Boolean).join("; ") || null,
      );
      const ts = this.now();

      const newNodes = this.all("SELECT id FROM nodes WHERE proposal_id = ? AND status = 'proposed'", proposalId).map(
        (r) => r["id"] as string,
      );
      const revs = this.all(
        "SELECT * FROM node_revisions WHERE proposal_id = ? AND state = 'pending' ORDER BY CAST(SUBSTR(id, 2) AS INTEGER)",
        proposalId,
      ).map((r) => this.mapRevision(r));

      const known = new Set([...newNodes, ...revs.map((r) => r.node_id)]);
      const selection = new Set(opts.nodeIds ?? known);
      for (const id of selection) {
        if (!known.has(id)) throw new TraceError("not_found", `${id} has no pending item in proposal ${proposalId}`);
      }
      if (selection.size === 0) throw new TraceError("invalid_input", "Nothing selected to approve");

      // New nodes: every dependency must be approved-or-beyond or approved together.
      const selectedNew = newNodes.filter((id) => selection.has(id));
      for (const id of selectedNew) {
        for (const dep of this.requireNode(id).depends_on) {
          const d = this.requireNode(dep);
          if (!APPROVED_OR_BEYOND.includes(d.status) && !selectedNew.includes(dep)) {
            throw new TraceError(
              "dependency_not_approved",
              `${id} depends on ${dep} (${d.status}), which is not approved nor part of this approval`,
            );
          }
        }
      }
      const drop = opts.dropCriteria ?? {};
      for (const [id, idxs] of Object.entries(drop)) {
        if (!selectedNew.includes(id)) throw new TraceError("invalid_input", `Cannot drop criteria of ${id}: it is not a new node being approved in ${proposalId}`);
        const n = this.requireNode(id);
        const bad = idxs.find((i) => !Number.isInteger(i) || i < 0 || i >= n.acceptance.length);
        if (bad !== undefined) throw new TraceError("invalid_input", `Node ${id} has no criterion ${bad + 1} (it has ${n.acceptance.length})`);
      }
      for (const id of selectedNew) {
        const gone = new Set(drop[id] ?? []);
        if (gone.size) {
          const kept = this.requireNode(id).acceptance.filter((_, i) => !gone.has(i));
          this.run("UPDATE nodes SET acceptance = ? WHERE id = ?", JSON.stringify(kept), id);
        }
        this.run("UPDATE nodes SET status = 'approved', updated_at = ? WHERE id = ?", ts, id);
      }

      const selectedRevs = revs.filter((r) => selection.has(r.node_id));
      const dropping = new Set(selectedRevs.filter((r) => r.action === "drop").map((r) => r.node_id));

      for (const r of selectedRevs) {
        const target = this.requireNode(r.node_id);
        if (isTerminal(target.status)) {
          throw new TraceError("invalid_state", `Cannot apply revision ${r.id}: ${target.id} is ${target.status}`);
        }
        if (r.action === "update") {
          this.run(
            `UPDATE nodes SET title = COALESCE(?, title), description = COALESCE(?, description),
                              acceptance = COALESCE(?, acceptance), scope = COALESCE(?, scope), updated_at = ? WHERE id = ?`,
            r.title, r.description, r.acceptance ? JSON.stringify(mergeCriteria(target.acceptance, r.acceptance)) : null,
            r.scope ? JSON.stringify(r.scope) : null, ts, target.id,
          );
          if (r.depends_on) {
            this.run("DELETE FROM node_deps WHERE node_id = ?", target.id);
            for (const d of r.depends_on) {
              const dn = this.requireNode(d);
              if (isTerminal(dn.status) || dropping.has(d)) {
                throw new TraceError("invalid_state", `${target.id} would depend on ${d}, which is ${dn.status} or being dropped`);
              }
              this.run("INSERT INTO node_deps(node_id, depends_on_id) VALUES(?,?)", target.id, d);
            }
          }
        } else {
          const live = this.all(
            `SELECT n.id FROM node_deps d JOIN nodes n ON n.id = d.node_id
             WHERE d.depends_on_id = ? AND n.status NOT IN ('dropped','superseded','rejected')`,
            target.id,
          )
            .map((x) => x["id"] as string)
            .filter((id) => !dropping.has(id));
          if (live.length) {
            throw new TraceError(
              "has_live_dependents",
              `Cannot drop ${target.id}: still required by ${live.join(", ")}`,
            );
          }
          this.run(
            "UPDATE nodes SET status = ?, superseded_by = ?, updated_at = ? WHERE id = ?",
            r.superseded_by ? "superseded" : "dropped", r.superseded_by, ts, target.id,
          );
          this.run("DELETE FROM active_node WHERE node_id = ?", target.id);
        }
        this.run("UPDATE node_revisions SET state = 'applied' WHERE id = ?", r.id);
      }

      // Revisions may have rewired the graph: re-check the whole thing.
      const adj = this.currentAdjacency();
      this.assertAcyclic(adj);
      this.settleProposal(proposalId);
    });
  }

  /** Human-only. Rejects pending items (all, or `nodeIds` plus their pending dependents). */
  rejectProposal(proposalId: string, opts: { nodeIds?: string[] } = {}): void {
    tx(this.db, () => {
      this.requirePendingProposal(proposalId);
      this.logEvent("proposal_rejected", null, proposalId, opts.nodeIds?.length ? `only ${opts.nodeIds.join(", ")}` : null);
      const ts = this.now();

      const newNodes = this.all("SELECT id FROM nodes WHERE proposal_id = ? AND status = 'proposed'", proposalId).map(
        (r) => r["id"] as string,
      );
      const revs = this.all(
        "SELECT * FROM node_revisions WHERE proposal_id = ? AND state = 'pending'",
        proposalId,
      ).map((r) => this.mapRevision(r));
      const known = new Set([...newNodes, ...revs.map((r) => r.node_id)]);
      const selection = new Set(opts.nodeIds ?? known);
      for (const id of selection) {
        if (!known.has(id)) throw new TraceError("not_found", `${id} has no pending item in proposal ${proposalId}`);
      }

      // Cascade: a rejected new node takes its pending dependents with it.
      let grew = true;
      while (grew) {
        grew = false;
        for (const id of newNodes) {
          if (selection.has(id)) continue;
          if (this.requireNode(id).depends_on.some((d) => selection.has(d) && newNodes.includes(d))) {
            selection.add(id);
            grew = true;
          }
        }
      }

      for (const id of newNodes.filter((n) => selection.has(n))) {
        this.run("UPDATE nodes SET status = 'rejected', updated_at = ? WHERE id = ?", ts, id);
      }
      for (const r of revs.filter((x) => selection.has(x.node_id))) {
        this.run("UPDATE node_revisions SET state = 'rejected' WHERE id = ?", r.id);
      }
      this.settleProposal(proposalId);
    });
  }

  // ----------------------------------------------------- status / active node

  /** Model-allowed transitions only. `approved` and `rejected` are never reachable from here. */
  setStatus(nodeId: string, status: ModelSettableStatus, sessionId: string | null = null): GraphNode {
    return tx(this.db, () => {
      const node = this.requireNode(nodeId);
      if (!WORKABLE_STATUSES.includes(node.status)) {
        throw new TraceError(
          "invalid_state",
          `Node ${nodeId} is ${node.status}; only approved nodes can change status`,
        );
      }
      const pending = status === "done" ? unmetCriteria(node) : [];
      if (pending.length && this.criteriaMode === "block") {
        throw new TraceError(
          "criteria_unmet",
          `Node ${nodeId} has ${pending.length} unmet acceptance criteri${pending.length === 1 ? "on" : "a"}: ` +
            pending.map((p) => `[${p.n}] "${p.text}"`).join("; ") +
            (this.criteriaVerifier === "ai"
              ? `. Check each one yourself (run the tests or commands that prove it) and call criterion_verify with the evidence, then call node_set_status again. ` +
                `If one cannot be checked or fails, fix the code; if it truly cannot be met, tell the user.`
              : `. Only the user can mark criteria as met (in the app, or \`trace accept ${nodeId} ${pending.map((p) => p.n).join(",")}\` in their own terminal). ` +
                `Tell them what to check, then call node_set_status again.`),
        );
      }
      this.run("UPDATE nodes SET status = ?, updated_at = ? WHERE id = ?", status, this.now(), nodeId);
      this.logEvent("node_status", sessionId, nodeId, status);
      return this.requireNode(nodeId);
    });
  }

  /**
   * Human-only. Marks one acceptance criterion (0-based `index`) as met or not. Idempotent: marking an
   * already met criterion keeps its original timestamp.
   */
  setCriterion(nodeId: string, index: number, met: boolean): GraphNode {
    return tx(this.db, () => {
      const node = this.requireNode(nodeId);
      if (isTerminal(node.status)) throw new TraceError("invalid_state", `Node ${nodeId} is ${node.status}; its criteria are frozen`);
      const crit = node.acceptance[index];
      if (!Number.isInteger(index) || !crit) {
        throw new TraceError("invalid_input", `Node ${nodeId} has no criterion ${index + 1} (it has ${node.acceptance.length})`);
      }
      if (crit.met !== met) {
        const next = node.acceptance.map((c, i) =>
          i === index ? (met ? { text: c.text, met, met_at: this.now(), met_by: "user" as const } : unmet(c.text)) : c,
        );
        this.run("UPDATE nodes SET acceptance = ?, updated_at = ? WHERE id = ?", JSON.stringify(next), this.now(), nodeId);
        this.logEvent("criterion_marked", null, nodeId, `${met ? "met" : "unmet"}: ${crit.text}`);
      }
      return this.requireNode(nodeId);
    });
  }

  /**
   * The AI marks one criterion (0-based `index`) met after checking it, saying how (`evidence`). Only on a node
   * being worked on, and only when the project lets the AI verify. The user can still untick it.
   */
  verifyCriterion(nodeId: string, index: number, evidence: string, sessionId: string | null): GraphNode {
    return tx(this.db, () => {
      if (this.criteriaVerifier !== "ai") {
        throw new TraceError("forbidden", "This project lets only the user mark acceptance criteria; tell them what to check.");
      }
      const node = this.requireNode(nodeId);
      if (!WORKABLE_STATUSES.includes(node.status)) {
        throw new TraceError("invalid_state", `Node ${nodeId} is ${node.status}; only an approved node being worked on can have its criteria verified`);
      }
      const crit = node.acceptance[index];
      if (!Number.isInteger(index) || !crit) {
        throw new TraceError("invalid_input", `Node ${nodeId} has no criterion ${index + 1} (it has ${node.acceptance.length})`);
      }
      const why = evidence.trim();
      if (!why) throw new TraceError("invalid_input", "evidence is required: say how you checked the criterion");
      if (crit.met) return node; // already met (by the user or earlier): keep who and when
      const next = node.acceptance.map((c, i) => (i === index ? { ...c, met: true, met_at: this.now(), met_by: "ai" as const, evidence: why } : c));
      this.run("UPDATE nodes SET acceptance = ?, updated_at = ? WHERE id = ?", JSON.stringify(next), this.now(), nodeId);
      this.logEvent("criterion_verified", sessionId, nodeId, `${crit.text} — ${why}`);
      return this.requireNode(nodeId);
    });
  }

  /** Makes `nodeId` the node that subsequent edits of `sessionId` are attributed to. */
  activate(sessionId: string, nodeId: string): GraphNode {
    return tx(this.db, () => {
      const node = this.requireNode(nodeId);
      if (!WORKABLE_STATUSES.includes(node.status)) {
        throw new TraceError(
          "invalid_state",
          `Node ${nodeId} is ${node.status}. Only approved nodes can be activated; ask the user to approve the proposal.`,
        );
      }
      const ts = this.now();
      if (node.status !== "in_progress") {
        this.run("UPDATE nodes SET status = 'in_progress', updated_at = ? WHERE id = ?", ts, nodeId);
      }
      this.run(
        `INSERT INTO active_node(session_id, node_id, updated_at) VALUES(?,?,?)
         ON CONFLICT(session_id) DO UPDATE SET node_id = excluded.node_id, updated_at = excluded.updated_at`,
        sessionId, nodeId, ts,
      );
      this.logEvent("node_activated", sessionId, nodeId);
      return this.requireNode(nodeId);
    });
  }

  /** The node `sessionId` is working on. Strictly per session: sessions never see each other's node. */
  getActive(sessionId: string): GraphNode | null {
    const r = this.get("SELECT node_id FROM active_node WHERE session_id = ?", sessionId);
    return r ? this.getNode(r["node_id"] as string) : null;
  }

  // ---------------------------------------------------------------- sessions

  /** Registers a session or refreshes its heartbeat (a resumed session is reopened). */
  touchSession(sessionId: string, meta: { cwd?: string | null; mode?: SessionMode; agent?: string | null } = {}): void {
    const ts = this.now();
    const known = this.get("SELECT ended_at FROM sessions WHERE id = ?", sessionId);
    // New, or reopened after it ended (resume): both start a stretch of activity.
    if (!known || known["ended_at"] !== null) this.logEvent("session_start", sessionId, null, known ? "resumed" : null);
    this.run(
      `INSERT INTO sessions(id, cwd, started_at, last_seen_at, mode, agent) VALUES(?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET last_seen_at = excluded.last_seen_at, ended_at = NULL,
                                     cwd = COALESCE(excluded.cwd, sessions.cwd),
                                     agent = COALESCE(excluded.agent, sessions.agent)` +
        // The mode is fixed by whoever registers the session first; only an explicit one changes it.
        (meta.mode ? `, mode = excluded.mode` : ""),
      sessionId, meta.cwd ?? null, ts, ts, meta.mode ?? "gated", meta.agent ?? null,
    );
  }

  /** Marks the session finished and releases its active node. Its changes stay. */
  endSession(sessionId: string): void {
    tx(this.db, () => {
      this.touchSession(sessionId);
      this.run("UPDATE sessions SET ended_at = ? WHERE id = ?", this.now(), sessionId);
      this.logEvent("session_end", sessionId, null);
      this.run("DELETE FROM active_node WHERE session_id = ?", sessionId);
    });
  }

  /**
   * Removes a session that left nothing behind (no prompt, change, activation, question or failure), with its
   * start/end events. Returns whether it did. Used when an audited client turns out to have hooks: its placeholder
   * session would otherwise show up as an empty "audit only" one.
   */
  forgetEmptySession(sessionId: string): boolean {
    return tx(this.db, () => {
      const uses = [
        "SELECT 1 FROM prompts WHERE session_id = ?",
        "SELECT 1 FROM changes WHERE session_id = ?",
        "SELECT 1 FROM active_node WHERE session_id = ?",
        "SELECT 1 FROM permission_requests WHERE session_id = ?",
        "SELECT 1 FROM hook_errors WHERE session_id = ?",
        "SELECT 1 FROM ignored_files WHERE session_id = ?",
      ];
      if (uses.some((q) => this.get(q, sessionId))) return false;
      this.run("DELETE FROM events WHERE session_id = ?", sessionId);
      this.run("DELETE FROM sessions WHERE id = ?", sessionId);
      return true;
    });
  }

  listSessions(): GraphSession[] {
    return this.all(
      `SELECT s.*, a.node_id AS active_node FROM sessions s
       LEFT JOIN active_node a ON a.session_id = s.id ORDER BY s.started_at, s.rowid`,
    ).map((r) => ({
      id: r["id"] as string,
      cwd: (r["cwd"] as string | null) ?? null,
      started_at: r["started_at"] as string,
      last_seen_at: r["last_seen_at"] as string,
      ended_at: (r["ended_at"] as string | null) ?? null,
      active_node: (r["active_node"] as string | null) ?? null,
      mode: r["mode"] === "audit" ? "audit" : "gated",
      agent: (r["agent"] as string | null) ?? null,
    }));
  }

  /** Used by the PreToolUse hook: may this session write code right now? */
  checkGate(sessionId: string): GateResult {
    const node = this.getActive(sessionId);
    if (!node) {
      const pending = this.listProposals("pending").length;
      return {
        ok: false,
        code: "no_active_node",
        message: pending
          ? `No active requirement node for session ${sessionId}. ${pending} proposal(s) await user approval: stop and ask the user to approve them (trace approve), then call node_activate with session_id="${sessionId}".`
          : `No active requirement node for session ${sessionId}. Propose the requirement graph (graph_create), wait for approval, then call node_activate with node_id and session_id="${sessionId}".`,
      };
    }
    if (!WORKABLE_STATUSES.includes(node.status)) {
      return {
        ok: false,
        code: "node_not_workable",
        message: `Active node ${node.id} is ${node.status}; edits are only allowed on approved nodes.`,
      };
    }
    return { ok: true, node };
  }

  // ----------------------------------------------------------------- changes

  /**
   * Other sessions that could have made an edit at `at` (ISO time): already started, and not ended before it.
   * A session silent for 6 hours is treated as dead (a crashed one never records its end).
   */
  concurrentSessions(sessionId: string, at: string): string[] {
    const stale = new Date(Date.parse(at) - 6 * 3600_000).toISOString();
    return this.all(
      `SELECT id FROM sessions WHERE id <> ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?) AND last_seen_at >= ? ORDER BY started_at, rowid`,
      sessionId, at, at, stale,
    ).map((r) => r["id"] as string);
  }

  /**
   * Stores a captured diff. Attribution: explicit node -> "declared"; else the
   * session's active node -> "active"; else "unattributed" (the AI did something unrequested).
   * Idempotent on `toolUseId`.
   */
  recordChange(input: RecordChangeInput): GraphChange {
    return tx(this.db, () => {
      if (input.toolUseId) {
        const dup = this.get(`${CHANGE_SELECT} WHERE c.tool_use_id = ?`, input.toolUseId);
        if (dup) return this.mapChange(dup);
      }
      let nodeId: string | null = null;
      let attribution: Attribution = "unattributed";
      let owner: GraphNode | null = null;
      if (input.nodeId) {
        owner = this.requireNode(input.nodeId);
        nodeId = owner.id;
        attribution = "declared";
      } else if (input.attribute !== false) {
        const active = this.getActive(input.sessionId);
        if (active) {
          owner = active;
          nodeId = active.id;
          attribution = "active";
        }
      }
      const outOfScope = owner !== null && !matchesScope(owner.scope, input.file);
      this.touchSession(input.sessionId);
      const id = this.nextId("next_change", "C");
      this.run(
        `INSERT INTO changes(id, node_id, attribution, session_id, tool, file, operation, patch,
                             before_hash, after_hash, tool_use_id, rationale, ts, out_of_scope, author_ambiguous)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, nodeId, attribution, input.sessionId, input.tool, input.file, input.operation, input.patch,
        input.beforeHash ?? null, input.afterHash ?? null, input.toolUseId ?? null, input.rationale ?? null,
        this.now(), outOfScope ? 1 : 0, input.authorAmbiguous ? 1 : 0,
      );
      if (input.contents) {
        const { before, after } = input.contents;
        this.run(
          `INSERT INTO change_contents(change_id, before_exists, after_exists, before_text, after_text, before_skipped, after_skipped)
           VALUES(?,?,?,?,?,?,?)`,
          id, before.exists ? 1 : 0, after.exists ? 1 : 0,
          pack(before.text) as unknown as null, pack(after.text) as unknown as null,
          before.skipped, after.skipped,
        );
      }
      return this.mapChange(this.get(`${CHANGE_SELECT} WHERE c.id = ?`, id)!);
    });
  }

  /** Full before/after text for the given changes. Changes without stored content are omitted. */
  getChangeContents(changeIds: string[]): Record<string, ChangeContent> {
    const out: Record<string, ChangeContent> = {};
    for (const id of new Set(changeIds)) {
      const r = this.get("SELECT * FROM change_contents WHERE change_id = ?", id);
      if (!r) continue;
      const side = (p: "before" | "after"): ContentSide => ({
        exists: Boolean(r[`${p}_exists`]),
        text: unpack(r[`${p}_text`]),
        skipped: ((r[`${p}_skipped`] as string | null) ?? null) as ContentSkipped | null,
      });
      out[id] = { before: side("before"), after: side("after") };
    }
    return out;
  }

  // ------------------------------------------------------------------ commits

  /** Nodes whose not-yet-committed changes touch any of `files`: what a commit of those files carries. */
  pendingNodesForFiles(files: string[]): string[] {
    if (files.length === 0) return [];
    const marks = files.map(() => "?").join(",");
    return this.all(
      `SELECT DISTINCT node_id FROM changes WHERE commit_sha IS NULL AND node_id IS NOT NULL AND file IN (${marks}) ORDER BY node_id`,
      ...files,
    ).map((r) => r["node_id"] as string);
  }

  /** Marks the not-yet-committed changes of `files` as carried by commit `sha`. Returns how many. */
  linkCommit(sha: string, files: string[]): number {
    if (files.length === 0) return 0;
    const marks = files.map(() => "?").join(",");
    return tx(this.db, () => {
      const n = (this.get(`SELECT COUNT(*) AS n FROM changes WHERE commit_sha IS NULL AND file IN (${marks})`, ...files)?.["n"] as number) ?? 0;
      this.run(`UPDATE changes SET commit_sha = ? WHERE commit_sha IS NULL AND file IN (${marks})`, sha, ...files);
      return n;
    });
  }

  // ------------------------------------------------------------------ hook errors

  /** Keeps the newest rows only, so a hook failing on every call cannot grow the database without bound. */
  static readonly MAX_HOOK_ERRORS = 500;

  recordHookError(event: string, sessionId: string | null, message: string, ts: string = this.now()): void {
    this.run("INSERT INTO hook_errors (event, session_id, message, ts) VALUES (?, ?, ?, ?)", event, sessionId, message.slice(0, 2000), ts);
    this.run("DELETE FROM hook_errors WHERE id <= (SELECT MAX(id) FROM hook_errors) - ?", TraceRepo.MAX_HOOK_ERRORS);
  }

  listHookErrors(): GraphHookError[] {
    return this.all("SELECT id, event, session_id, message, ts FROM hook_errors ORDER BY id").map((r) => ({
      id: r["id"] as number,
      event: r["event"] as string,
      session_id: (r["session_id"] as string | null) ?? null,
      message: r["message"] as string,
      ts: r["ts"] as string,
    }));
  }

  /** Human-only: forgets the recorded failures. Returns how many were removed. */
  clearHookErrors(): number {
    const n = (this.get("SELECT COUNT(*) AS n FROM hook_errors")?.["n"] as number | undefined) ?? 0;
    this.run("DELETE FROM hook_errors");
    return n;
  }

  // ------------------------------------------------------------------ ignored files

  /** Notes that the reconciliation skipped `file` for `sessionId` (idempotent; refreshes the timestamp). */
  recordIgnored(sessionId: string, file: string): void {
    this.run(
      "INSERT INTO ignored_files (session_id, file, ts) VALUES (?, ?, ?) ON CONFLICT(session_id, file) DO UPDATE SET ts = excluded.ts",
      sessionId, file, this.now(),
    );
  }

  /** Distinct files skipped by the ignore config, newest first. */
  listIgnored(): { file: string; session_id: string; ts: string }[] {
    return this.all("SELECT file, session_id, ts FROM ignored_files ORDER BY ts DESC, file").map((r) => ({
      file: r["file"] as string,
      session_id: r["session_id"] as string,
      ts: r["ts"] as string,
    }));
  }

  // ------------------------------------------------------------------ review

  /**
   * Human-only. Marks changes as reviewed (or clears the mark). All-or-nothing: an unknown id aborts the
   * whole call. Marking an already reviewed change keeps its original timestamp. Returns how many changed.
   */
  setReviewed(changeIds: string[], reviewed: boolean): { updated: number } {
    return tx(this.db, () => this.applyReviewed(changeIds, reviewed));
  }

  /** Human-only. Marks every still-unreviewed change of `nodeId` as reviewed. */
  reviewNode(nodeId: string): { updated: number } {
    return tx(this.db, () => {
      this.requireNode(nodeId);
      const pending = this.all("SELECT id FROM changes WHERE node_id = ? AND reviewed_at IS NULL", nodeId).map((r) => r["id"] as string);
      return pending.length ? this.applyReviewed(pending, true) : { updated: 0 };
    });
  }

  /** Must run inside a transaction (SQLite has no nested ones). */
  private applyReviewed(changeIds: string[], reviewed: boolean): { updated: number } {
    const ids = [...new Set(changeIds)];
    if (ids.length === 0) throw new TraceError("invalid_input", "No changes given");
    for (const id of ids) {
      if (!this.get("SELECT id FROM changes WHERE id = ?", id)) throw new TraceError("not_found", `Change ${id} does not exist`);
    }
    const ts = this.now();
    let updated = 0;
    for (const id of ids) {
      const isReviewed = this.get("SELECT reviewed_at FROM changes WHERE id = ?", id)!["reviewed_at"] !== null;
      if (isReviewed === reviewed) continue;
      this.run("UPDATE changes SET reviewed_at = ? WHERE id = ?", reviewed ? ts : null, id);
      updated++;
    }
    const first = this.get("SELECT node_id FROM changes WHERE id = ?", ids[0]!)?.["node_id"] as string | null | undefined;
    if (updated > 0) this.logEvent("reviewed", null, first ?? null, `${reviewed ? "reviewed" : "unreviewed"} ${updated} change(s): ${ids.join(", ")}`.slice(0, 300));
    return { updated };
  }

  /** The model claims a captured change for a node (or explains it). Makes it "declared". */
  annotateChange(changeId: string, nodeId: string, rationale?: string): GraphChange {
    return tx(this.db, () => {
      const c = this.get("SELECT id, file FROM changes WHERE id = ?", changeId);
      if (!c) throw new TraceError("not_found", `Change ${changeId} does not exist`);
      const node = this.requireNode(nodeId);
      this.run(
        "UPDATE changes SET node_id = ?, attribution = 'declared', rationale = COALESCE(?, rationale), out_of_scope = ? WHERE id = ?",
        nodeId, rationale ?? null, matchesScope(node.scope, c["file"] as string) ? 0 : 1, changeId,
      );
      return this.mapChange(this.get(`${CHANGE_SELECT} WHERE c.id = ?`, changeId)!);
    });
  }
}
