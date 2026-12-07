import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** Marks a migration that rebuilds a table other tables reference: it runs with foreign keys off. */
const FK_OFF = "-- foreign keys off";

/** Each entry is applied once, in order; `PRAGMA user_version` tracks progress. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE prompts (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    prompt_id TEXT NOT NULL REFERENCES prompts(id),
    status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
    created_at TEXT NOT NULL,
    decided_at TEXT
  );

  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL CHECK (kind IN ('explicit','implicit','constraint')),
    status TEXT NOT NULL CHECK (status IN
      ('proposed','approved','in_progress','done','dropped','superseded','rejected')),
    acceptance TEXT NOT NULL DEFAULT '[]',
    prompt_id TEXT NOT NULL REFERENCES prompts(id),
    proposal_id TEXT NOT NULL REFERENCES proposals(id),
    span_start INTEGER,
    span_end INTEGER,
    superseded_by TEXT REFERENCES nodes(id),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE node_deps (
    node_id TEXT NOT NULL REFERENCES nodes(id),
    depends_on_id TEXT NOT NULL REFERENCES nodes(id),
    PRIMARY KEY (node_id, depends_on_id),
    CHECK (node_id <> depends_on_id)
  );

  CREATE TABLE node_revisions (
    id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id),
    proposal_id TEXT NOT NULL REFERENCES proposals(id),
    action TEXT NOT NULL CHECK (action IN ('update','drop')),
    title TEXT,
    description TEXT,
    depends_on TEXT,
    acceptance TEXT,
    reason TEXT,
    superseded_by TEXT REFERENCES nodes(id),
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','applied','rejected')),
    created_at TEXT NOT NULL
  );

  CREATE TABLE changes (
    id TEXT PRIMARY KEY,
    node_id TEXT REFERENCES nodes(id),
    attribution TEXT NOT NULL CHECK (attribution IN ('declared','active','unattributed')),
    session_id TEXT NOT NULL,
    tool TEXT NOT NULL CHECK (tool IN ('Edit','Write','Bash-reconciled')),
    file TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('create','modify','delete')),
    patch TEXT NOT NULL,
    before_hash TEXT,
    after_hash TEXT,
    tool_use_id TEXT,
    rationale TEXT,
    ts TEXT NOT NULL,
    CHECK ((attribution = 'unattributed') = (node_id IS NULL))
  );
  CREATE INDEX changes_node ON changes(node_id);
  CREATE INDEX changes_file ON changes(file);
  CREATE UNIQUE INDEX changes_tool_use ON changes(tool_use_id) WHERE tool_use_id IS NOT NULL;

  CREATE TABLE active_node (
    session_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id),
    updated_at TEXT NOT NULL
  );
  `,
  // v2: sessions (several Claude Code sessions may work on one project at once)
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    cwd TEXT,
    started_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    ended_at TEXT
  );
  `,
  // v3: full before/after file text per change (zlib-compressed utf8), for the UI's code viewer
  `
  CREATE TABLE change_contents (
    change_id TEXT PRIMARY KEY REFERENCES changes(id),
    before_exists INTEGER NOT NULL,
    after_exists INTEGER NOT NULL,
    before_text BLOB,
    after_text BLOB,
    before_skipped TEXT CHECK (before_skipped IN ('binary','too_large','sensitive')),
    after_skipped TEXT CHECK (after_skipped IN ('binary','too_large','sensitive'))
  );
  `,
  // v4: per-node file scope (JSON array of globs) and the out-of-scope flag on changes
  `
  ALTER TABLE nodes ADD COLUMN scope TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE node_revisions ADD COLUMN scope TEXT;
  ALTER TABLE changes ADD COLUMN out_of_scope INTEGER NOT NULL DEFAULT 0;
  `,
  // v5: the user's review mark per change (NULL = not reviewed yet)
  `
  ALTER TABLE changes ADD COLUMN reviewed_at TEXT;
  `,
  // v6: files the Stop reconciliation skipped because of the ignore config (counted, never silent)
  `
  CREATE TABLE ignored_files (
    session_id TEXT NOT NULL,
    file       TEXT NOT NULL,
    ts         TEXT NOT NULL,
    PRIMARY KEY (session_id, file)
  );
  `,
  // v7: hook failures, so a tracing gap is visible instead of silent
  `
  CREATE TABLE hook_errors (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    event      TEXT NOT NULL,
    session_id TEXT,
    message    TEXT NOT NULL,
    ts         TEXT NOT NULL
  );
  `,
  // v8: acceptance criteria become { text, met, met_at } so progress can be tracked. Existing ones start unmet.
  `
  UPDATE nodes SET acceptance = (
    SELECT json_group_array(json_object('text', value, 'met', json('false'), 'met_at', NULL))
    FROM json_each(nodes.acceptance)
  );
  `,
  // v9: the git commit that carried each change (set by the post-commit hook; NULL = not committed yet)
  `
  ALTER TABLE changes ADD COLUMN commit_sha TEXT;
  CREATE INDEX changes_commit ON changes(commit_sha);
  `,
  // v10: a shell edit found at Stop while another session was open may belong to either of them
  `
  ALTER TABLE changes ADD COLUMN author_ambiguous INTEGER NOT NULL DEFAULT 0;
  `,
  // v11: what happened, in order. Approvals and activations otherwise only leave their final state.
  `
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    session_id TEXT,
    kind TEXT NOT NULL,
    ref TEXT,
    detail TEXT
  );
  CREATE INDEX events_session ON events(session_id, id);
  `,
  // v12: Claude asks to use a tool (run a command...) and the user answers in the app
  `
  CREATE TABLE permission_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    tool_name TEXT NOT NULL,
    input TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    message TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX permission_requests_pending ON permission_requests(status, id);
  `,
  // v13: agents without trace hooks (audit mode): how each session is tracked, by which agent, and the
  // "Observed" change origin. SQLite cannot alter a CHECK, so changes is rebuilt (SQLite's documented
  // 12-step procedure: foreign keys off around it, then foreign_key_check before COMMIT).
  `${FK_OFF}
  ALTER TABLE sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'gated' CHECK (mode IN ('gated','audit'));
  ALTER TABLE sessions ADD COLUMN agent TEXT;
  CREATE TABLE changes_v13 (
    id TEXT PRIMARY KEY,
    node_id TEXT REFERENCES nodes(id),
    attribution TEXT NOT NULL CHECK (attribution IN ('declared','active','unattributed')),
    session_id TEXT NOT NULL,
    tool TEXT NOT NULL CHECK (tool IN ('Edit','Write','Bash-reconciled','Observed')),
    file TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('create','modify','delete')),
    patch TEXT NOT NULL,
    before_hash TEXT,
    after_hash TEXT,
    tool_use_id TEXT,
    rationale TEXT,
    ts TEXT NOT NULL,
    out_of_scope INTEGER NOT NULL DEFAULT 0,
    reviewed_at TEXT,
    commit_sha TEXT,
    author_ambiguous INTEGER NOT NULL DEFAULT 0,
    CHECK ((attribution = 'unattributed') = (node_id IS NULL))
  );
  INSERT INTO changes_v13(id, node_id, attribution, session_id, tool, file, operation, patch, before_hash, after_hash,
                          tool_use_id, rationale, ts, out_of_scope, reviewed_at, commit_sha, author_ambiguous)
    SELECT id, node_id, attribution, session_id, tool, file, operation, patch, before_hash, after_hash,
           tool_use_id, rationale, ts, out_of_scope, reviewed_at, commit_sha, author_ambiguous FROM changes;
  DROP TABLE changes;
  ALTER TABLE changes_v13 RENAME TO changes;
  CREATE INDEX changes_node ON changes(node_id);
  CREATE INDEX changes_file ON changes(file);
  CREATE UNIQUE INDEX changes_tool_use ON changes(tool_use_id) WHERE tool_use_id IS NOT NULL;
  CREATE INDEX changes_commit ON changes(commit_sha);
  `,
];

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  migrate(db);
  return db;
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    const sql = MIGRATIONS[v]!;
    const fkOff = sql.startsWith(FK_OFF);
    if (fkOff) db.exec("PRAGMA foreign_keys = OFF"); // a no-op inside a transaction, so before BEGIN
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(sql);
      if (fkOff) {
        const broken = db.prepare("PRAGMA foreign_key_check").all();
        if (broken.length) throw new Error(`migration v${v + 1} broke ${broken.length} foreign key(s)`);
      }
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    } finally {
      if (fkOff) db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

/** Runs `fn` inside BEGIN IMMEDIATE so concurrent writers (hook, MCP, CLI) serialize cleanly. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
