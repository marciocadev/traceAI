import type { ChangeContent, ExportedGraph, GraphChange, GraphNode } from "./types";

// Sample data so the UI can be developed in a plain browser (`npm run dev`), without Tauri.
const T = (m: number) => new Date(Date.UTC(2026, 11, 6, 10, m)).toISOString();
const node = (id: string, title: string, status: GraphNode["status"], depends_on: string[], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title, description: "", kind: "explicit", status, depends_on, acceptance: [], scope: [], prompt_id: "P1", proposal_id: "PR1",
  prompt_span: null, superseded_by: null, created_at: T(0), updated_at: T(5), ...extra,
});
const change = (id: string, node_id: string | null, file: string, patch: string, extra: Partial<GraphChange> = {}): GraphChange => ({
  id, node_id, attribution: node_id ? "active" : "unattributed", session_id: "sess-demo-1", tool: "Edit", file, operation: "modify",
  patch, before_hash: null, after_hash: null, tool_use_id: null, rationale: null, ts: T(10), has_content: false, content_skipped: null, out_of_scope: false, reviewed_at: null, commit_sha: null, author_ambiguous: false, ...extra,
});

const crit = (text: string, met = false) => ({ text, met, met_at: met ? T(8) : null });

const spanOf = (text: string, phrase: string): [number, number] => {
  const i = text.indexOf(phrase);
  return [i, i + phrase.length];
};
const PROMPT = "Create a JWT login: a POST /login endpoint that returns a token, with the password in bcrypt. Then add a refresh token.";

const PROMPT2 = "Also accept GitHub OAuth login, and replace the refresh token with an httpOnly cookie.";

export const demoGraph: ExportedGraph = {
  schema_version: 1,
  project_id: "demo",
  exported_at: T(30),
  prompts: [
    { id: "P1", text: PROMPT, session_id: "sess-demo-1", created_at: T(0) },
    { id: "P2", text: PROMPT2, session_id: "sess-demo-1", created_at: T(20) },
  ],
  proposals: [
    { id: "PR1", prompt_id: "P1", status: "approved", created_at: T(0), decided_at: T(2) },
    { id: "PR2", prompt_id: "P2", status: "pending", created_at: T(20), decided_at: null },
  ],
  nodes: [
    node("R1", "User model with bcrypt password", "done", [], { scope: ["src/auth/**", "src/db/users.ts"], acceptance: [crit("password is never stored in plain text", true), crit("unique email", true)], prompt_span: spanOf(PROMPT, "password in bcrypt") }),
    node("R2", "POST /login endpoint returns a JWT", "in_progress", ["R1"], { scope: ["src/routes/**", "src/auth/**"], description: "Validates credentials and returns a signed token.", acceptance: [crit("401 on wrong password", true), crit("token expires in 15 min")], prompt_span: spanOf(PROMPT, "POST /login endpoint that returns a token") }),
    node("R3", "Refresh token", "approved", ["R2"], { prompt_span: spanOf(PROMPT, "add a refresh token") }),
    node("R4", "Shared auth types", "done", [], { kind: "implicit", description: "Needed to type the JWT payload." }),
    node("R5", "GitHub OAuth login", "proposed", ["R2"], { acceptance: [crit("the callback rejects a bad state parameter"), crit("an existing email account is linked, not duplicated")], scope: ["src/auth/oauth/**", "src/routes/oauth.ts"], prompt_id: "P2", proposal_id: "PR2", prompt_span: spanOf(PROMPT2, "GitHub OAuth login") }),
    node("R6", "Refresh token in an httpOnly cookie", "proposed", ["R3"], { prompt_id: "P2", proposal_id: "PR2", prompt_span: spanOf(PROMPT2, "replace the refresh token with an httpOnly cookie") }),
    node("R7", "Attempt limit", "rejected", ["R2"], { kind: "constraint" }),
    node("R8", "Audit log for logins", "done", ["R1"], { acceptance: [crit("every login is logged")] }),
  ],
  revisions: [
    { id: "V1", node_id: "R3", proposal_id: "PR2", action: "update", title: "Rotating refresh token", description: null, depends_on: null, acceptance: ["invalidates the previous token on every use"], scope: null, reason: null, superseded_by: null, state: "pending", created_at: T(20) },
  ],
  changes: [
    change("C1", "R1", "src/auth/user.ts", "--- a/src/auth/user.ts\n+++ b/src/auth/user.ts\n@@ -1,4 +1,9 @@\n export interface User {\n   id: string;\n-  password: string;\n+  email: string;\n+  passwordHash: string;\n }\n+\n+export async function hash(pw: string) {\n+  return bcrypt.hash(pw, 12);\n+}\n", { commit_sha: "9f3c2a1d4e5b6a7c8d9e0f1a2b3c4d5e6f708192", tool: "Edit", operation: "modify", attribution: "declared", rationale: "Hash em vez de texto puro", has_content: true , reviewed_at: T(11) }),
    change("C2", "R4", "src/auth/types.ts", "--- /dev/null\n+++ b/src/auth/types.ts\n@@ -0,0 +1,3 @@\n+export type JwtPayload = {\n+  sub: string;\n+};\n", { tool: "Write", operation: "create" , reviewed_at: T(11) }),
    change("C3", "R2", "src/routes/login.ts", "--- a/src/routes/login.ts\n+++ b/src/routes/login.ts\n@@ -8,6 +8,12 @@ router.post(\"/login\", async (req, res) => {\n   const user = await users.find(req.body.email);\n-  res.json({ ok: true });\n+  if (!user || !(await verify(req.body.password, user.passwordHash))) {\n+    return res.status(401).json({ error: \"invalid\" });\n+  }\n+  const token = sign({ sub: user.id }, SECRET, { expiresIn: \"15m\" });\n+  res.json({ token });\n });\n", { has_content: true , reviewed_at: T(11) }),
    change("C6", "R2", "src/routes/login.ts", "--- a/src/routes/login.ts\n+++ b/src/routes/login.ts\n@@ -1,3 +1,4 @@\n import { Router } from \"express\";\n+import { rateLimit } from \"../middleware/rate-limit\";\n import { sign, verify } from \"../auth/jwt\";\n import { users } from \"../db/users\";\n", { has_content: true, ts: T(12) }),
    change("C7", "R2", "infra/deploy.yml", "--- a/infra/deploy.yml\n+++ b/infra/deploy.yml\n@@ -3,3 +3,4 @@ env:\n   NODE_ENV: production\n+  JWT_SECRET: ${{ secrets.JWT_SECRET }}\n   PORT: 8080\n", { out_of_scope: true, ts: T(13) }),
    change("C4", null, "package-lock.json", "(large file; content not diffed)\n--- a/package-lock.json\n+++ b/package-lock.json\n", { tool: "Bash-reconciled", author_ambiguous: true, rationale: "Detected at turn end: changed outside Edit/Write (e.g. via the shell). Diff is relative to git HEAD." }),
    change("C5", null, "src/utils/logger.ts", "--- /dev/null\n+++ b/src/utils/logger.ts\n@@ -0,0 +1,2 @@\n+export const log = console.log;\n+// added without being asked\n", { tool: "Observed", session_id: "codex-mcp-client-7f3a91c2", operation: "create", ts: T(25), has_content: true, rationale: "Seen in the working tree (audit mode: this agent has no trace hooks, so edits are recorded after the fact, not blocked)." }),
  ],
  sessions: [
    { id: "sess-demo-1", cwd: "/demo", started_at: T(0), last_seen_at: T(29), ended_at: null, active_node: "R2", mode: "gated", agent: null },
    { id: "sess-demo-0", cwd: "/demo", started_at: T(-60), last_seen_at: T(-30), ended_at: T(-30), active_node: null, mode: "gated", agent: null },
    { id: "codex-mcp-client-7f3a91c2", cwd: "/demo", started_at: T(22), last_seen_at: T(26), ended_at: T(26), active_node: null, mode: "audit", agent: "codex-mcp-client 0.98.0" },
  ],
  active_nodes: { "sess-demo-1": "R2" },
  events: [
    { id: 1, ts: T(0), session_id: "sess-demo-1", kind: "session_start", ref: null, detail: null },
    { id: 2, ts: T(0), session_id: "sess-demo-1", kind: "proposal_created", ref: "PR1", detail: "Create a JWT login: a POST /login endpoint that returns a token" },
    { id: 3, ts: T(2), session_id: null, kind: "proposal_approved", ref: "PR1", detail: null },
    { id: 4, ts: T(3), session_id: "sess-demo-1", kind: "node_activated", ref: "R1", detail: null },
    { id: 5, ts: T(9), session_id: "sess-demo-1", kind: "node_status", ref: "R1", detail: "done" },
    { id: 6, ts: T(11), session_id: null, kind: "criterion_marked", ref: "R1", detail: "met: password is never stored in plain text" },
    { id: 7, ts: T(12), session_id: "sess-demo-1", kind: "node_activated", ref: "R2", detail: null },
    { id: 8, ts: T(20), session_id: "sess-demo-1", kind: "proposal_created", ref: "PR2", detail: "Now add GitHub login and replace the refresh token" },
  ],
  permissions: [
    { id: 1, session_id: "a1b2c3d4", tool_name: "Bash", input: JSON.stringify({ command: "npm test -- auth", description: "Run the auth tests" }), status: "pending", message: null, created_at: T(20), decided_at: null },
  ],
  hook_errors: [
    { id: 1, event: "post-tool-use", session_id: "sess-demo-1", message: "Error: SQLITE_BUSY: database is locked\n    at TraceRepo.recordChange (repo.js:412)", ts: T(12) },
    { id: 2, event: "stop", session_id: "sess-demo-1", message: "reconcile failed: git status exited with 128", ts: T(26) },
  ],
};

const text = (t: string | null): ChangeContent["before"] => ({ exists: t !== null, text: t, skipped: null });

const USER_BEFORE = `export interface User {
  id: string;
  password: string;
}
`;
const USER_AFTER = `export interface User {
  id: string;
  email: string;
  passwordHash: string;
}

export async function hash(pw: string) {
  return bcrypt.hash(pw, 12);
}
`;
const LOGIN_HEAD = `import { Router } from "express";
import { sign, verify } from "../auth/jwt";
import { users } from "../db/users";

const SECRET = process.env.JWT_SECRET!;
export const router = Router();

router.get("/health", (_req, res) => {
  res.json({ ok: true });
});

router.post("/register", async (req, res) => {
  const created = await users.create(req.body);
  res.status(201).json({ id: created.id });
});

router.post("/login", async (req, res) => {
  const user = await users.find(req.body.email);
`;
const LOGIN_TAIL = `});

router.post("/logout", (_req, res) => {
  res.status(204).end();
});
`;
const LOGIN_V0 = LOGIN_HEAD + `  res.json({ ok: true });\n` + LOGIN_TAIL;
const LOGIN_V1 =
  LOGIN_HEAD +
  `  if (!user || !(await verify(req.body.password, user.passwordHash))) {
    return res.status(401).json({ error: "invalid" });
  }
  const token = sign({ sub: user.id }, SECRET, { expiresIn: "15m" });
  res.json({ token });
` +
  LOGIN_TAIL;
const LOGIN_V2 = LOGIN_V1.replace('import { sign, verify }', 'import { rateLimit } from "../middleware/rate-limit";\nimport { sign, verify }');

export const demoContents: Record<string, ChangeContent> = {
  C1: { before: text(USER_BEFORE), after: text(USER_AFTER) },
  C3: { before: text(LOGIN_V0), after: text(LOGIN_V1) },
  C6: { before: text(LOGIN_V1), after: text(LOGIN_V2) },
  C5: { before: text(null), after: text("export const log = console.log;\n// added without being asked\n") },
};
