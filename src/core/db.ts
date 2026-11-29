import { DatabaseSync } from 'node:sqlite';

const MIGRATIONS: Array<{ table: string; column: string; sql: string }> = [
  { table: 'tasks', column: 'cost_usd', sql: 'ALTER TABLE tasks ADD COLUMN cost_usd REAL' },
  { table: 'tasks', column: 'duration_ms', sql: 'ALTER TABLE tasks ADD COLUMN duration_ms INTEGER' },
  { table: 'tasks', column: 'started_at', sql: 'ALTER TABLE tasks ADD COLUMN started_at TEXT' },
  { table: 'tasks', column: 'last_activity_at', sql: 'ALTER TABLE tasks ADD COLUMN last_activity_at TEXT' },
  { table: 'tasks', column: 'test_status', sql: 'ALTER TABLE tasks ADD COLUMN test_status TEXT' },
  { table: 'tasks', column: 'test_attempts', sql: 'ALTER TABLE tasks ADD COLUMN test_attempts INTEGER NOT NULL DEFAULT 0' },
  { table: 'tasks', column: 'review_attempts', sql: 'ALTER TABLE tasks ADD COLUMN review_attempts INTEGER NOT NULL DEFAULT 0' },
  { table: 'audits', column: 'head_sha', sql: 'ALTER TABLE audits ADD COLUMN head_sha TEXT' },
  { table: 'tasks', column: 'policy_digest', sql: 'ALTER TABLE tasks ADD COLUMN policy_digest TEXT' },
  { table: 'tasks', column: 'policy_json', sql: 'ALTER TABLE tasks ADD COLUMN policy_json TEXT' },
  { table: 'audits', column: 'policy_digest', sql: 'ALTER TABLE audits ADD COLUMN policy_digest TEXT' },
];

function migrate(db: DatabaseSync): void {
  for (const migration of MIGRATIONS) {
    const columns = db.prepare(`PRAGMA table_info(${migration.table})`).all() as Array<{ name: string }>;
    const existing = new Set(columns.map((c) => c.name));
    if (!existing.has(migration.column)) db.exec(migration.sql);
  }
  backfillTaskStatus(db);
}

/**
 * Narrow `tasks.status` to open/ended. A merged task ended; every other legacy
 * value was an in-flight pipeline step and stays open (the derived status is
 * rebuilt from the `transition:*` events, which are left untouched).
 *
 * Idempotent: the WHERE clause skips rows that already hold a narrowed value, so
 * running this on every open costs one no-op UPDATE and cannot corrupt a second run.
 */
function backfillTaskStatus(db: DatabaseSync): void {
  db.exec(`
    UPDATE tasks
       SET status = CASE WHEN status = 'merged' THEN 'ended' ELSE 'open' END
     WHERE status NOT IN ('open', 'ended')
  `);
}

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      branch TEXT NOT NULL,
      base TEXT NOT NULL,
      status TEXT NOT NULL,
      allowed_paths TEXT NOT NULL,
      test_command TEXT NOT NULL,
      session_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT
    );
    CREATE TABLE IF NOT EXISTS drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      source TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      ts TEXT NOT NULL,
      verdict TEXT NOT NULL,
      report_path TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS launch_intents (
      task_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      policy_digest TEXT,
      created_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (task_id, kind)
    );
    CREATE INDEX IF NOT EXISTS events_task_type ON events (task_id, type);
  `);
  migrate(db);
  return db;
}
