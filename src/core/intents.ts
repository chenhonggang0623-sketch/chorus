import type { DatabaseSync } from 'node:sqlite';

export type LaunchKind = 'dev' | 'audit';

/** Automatic replays recovery may attempt for one intent before giving up. */
export const MAX_LAUNCH_ATTEMPTS = 2;

export interface LaunchIntent {
  taskId: string;
  kind: LaunchKind;
  policyDigest: string | null;
  createdAt: string;
  /** Replays already attempted; survives a crash mid-replay. */
  attempts: number;
}

interface IntentRow {
  task_id: string;
  kind: LaunchKind;
  policy_digest: string | null;
  created_at: string;
  attempts: number | null;
}

/**
 * Record that a session is about to be spawned. Call it inside the same
 * transaction that moves the task into its working status: a crash after that
 * commit then leaves an intent recovery can see, never a task that claims to be
 * running with nothing behind it. Attempts are preserved on conflict so a crash
 * loop still counts toward the cap.
 */
export function recordIntent(
  db: DatabaseSync,
  input: { taskId: string; kind: LaunchKind; policyDigest: string | null; createdAt?: string },
): void {
  db.prepare(
    `INSERT INTO launch_intents (task_id, kind, policy_digest, created_at, attempts)
     VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(task_id, kind) DO UPDATE SET policy_digest = excluded.policy_digest`,
  ).run(input.taskId, input.kind, input.policyDigest, input.createdAt ?? new Date().toISOString());
}

export function clearIntent(db: DatabaseSync, taskId: string, kind: LaunchKind): void {
  db.prepare('DELETE FROM launch_intents WHERE task_id = ? AND kind = ?').run(taskId, kind);
}

export function listIntents(db: DatabaseSync): LaunchIntent[] {
  const rows = db
    .prepare('SELECT task_id, kind, policy_digest, created_at, attempts FROM launch_intents ORDER BY created_at, task_id')
    .all() as unknown as IntentRow[];
  return rows.map((row) => ({
    taskId: row.task_id,
    kind: row.kind,
    policyDigest: row.policy_digest ?? null,
    createdAt: row.created_at,
    attempts: row.attempts ?? 0,
  }));
}

export function hasIntent(db: DatabaseSync, taskId: string): boolean {
  const row = db.prepare('SELECT 1 AS one FROM launch_intents WHERE task_id = ? LIMIT 1').get(taskId) as
    | { one: number }
    | undefined;
  return row !== undefined;
}

export function bumpIntentAttempts(db: DatabaseSync, taskId: string, kind: LaunchKind): number {
  db.prepare('UPDATE launch_intents SET attempts = attempts + 1 WHERE task_id = ? AND kind = ?').run(taskId, kind);
  const row = db.prepare('SELECT attempts FROM launch_intents WHERE task_id = ? AND kind = ?').get(taskId, kind) as
    | { attempts: number | null }
    | undefined;
  return row?.attempts ?? 0;
}
