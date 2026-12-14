import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT,
      payload TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ledger_kind ON ledger_events(kind);
    CREATE INDEX IF NOT EXISTS idx_ledger_ref ON ledger_events(ref_id);

    CREATE TABLE IF NOT EXISTS board_items (
      id TEXT PRIMARY KEY,
      zone TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      author TEXT NOT NULL,
      owner TEXT,
      owner_state TEXT NOT NULL DEFAULT 'idle',
      status TEXT NOT NULL DEFAULT 'active',
      file_path TEXT,
      superseded_by TEXT,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_board_zone_status ON board_items(zone, status);
    CREATE INDEX IF NOT EXISTS idx_board_owner ON board_items(owner);

    CREATE TABLE IF NOT EXISTS keel_nodes (
      item_id TEXT NOT NULL PRIMARY KEY REFERENCES board_items(id),
      spine_kind TEXT NOT NULL CHECK (spine_kind IN ('milestone', 'task')),
      parent_id TEXT REFERENCES board_items(id),
      sort_order REAL,
      lane TEXT NOT NULL CHECK (lane IN ('main', 'side', 'experiment')),
      tag TEXT,
      merge_into_id TEXT REFERENCES board_items(id),
      branch_state TEXT CHECK (branch_state IN ('open', 'merged', 'abandoned')),
      branch_name TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_keel_parent ON keel_nodes(parent_id);

    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS briefings (
      id TEXT PRIMARY KEY,
      trigger_event_seq INTEGER NOT NULL,
      trigger_kind TEXT NOT NULL,
      ref_item_id TEXT NOT NULL,
      headline TEXT NOT NULL,
      summary TEXT NOT NULL,
      suggested_actions TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      adapter TEXT NOT NULL,
      role TEXT NOT NULL,
      capabilities TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      command TEXT,
      extra_args TEXT,
      default_timeout_ms INTEGER,
      env_json TEXT,
      cwd TEXT
    );

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      slice_id TEXT,
      session_id TEXT,
      purpose TEXT NOT NULL DEFAULT 'task',
      status TEXT NOT NULL,
      output TEXT,
      summary TEXT,
      result_block TEXT,
      usage_json TEXT,
      error TEXT,
      duration_ms INTEGER,
      submitted INTEGER NOT NULL DEFAULT 0,
      skip_review INTEGER NOT NULL DEFAULT 0,
      prompt TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_runs_slice ON runs(slice_id);
    CREATE INDEX IF NOT EXISTS idx_runs_agent ON runs(agent_id);

    CREATE TABLE IF NOT EXISTS agent_sessions (
      agent_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_total_cost_usd REAL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, item_id)
    );
  `);

  ensureColumns(db, "agents", [
    ["cost_tier", "INTEGER NOT NULL DEFAULT 2"],
    ["extra_args", "TEXT"],
    ["default_timeout_ms", "INTEGER"],
    ["env_json", "TEXT"],
    ["cwd", "TEXT"],
  ]);
  ensureColumns(db, "runs", [
    ["purpose", "TEXT NOT NULL DEFAULT 'task'"],
    ["summary", "TEXT"],
    ["result_block", "TEXT"],
    ["usage_json", "TEXT"],
    ["duration_ms", "INTEGER"],
    ["submitted", "INTEGER NOT NULL DEFAULT 0"],
    ["skip_review", "INTEGER NOT NULL DEFAULT 0"],
    ["prompt", "TEXT"],
    ["effort", "TEXT"],
    ["effort_note", "TEXT"],
  ]);
  ensureColumns(db, "agent_sessions", [
    ["last_total_cost_usd", "REAL"],
  ]);

  return db;
}

function ensureColumns(db: DatabaseSync, table: string, columns: Array<[string, string]>): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  );
  for (const [name, def] of columns) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def};`);
    }
  }
}
