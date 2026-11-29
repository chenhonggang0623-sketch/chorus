import type { DatabaseSync } from 'node:sqlite';
import type { PolicySnapshot } from './policy.ts';

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'needs-human'
  | 'auditing'
  | 'pass'
  | 'blocked'
  | 'merged';

export interface Task {
  id: string;
  branch: string;
  base: string;
  status: TaskStatus;
  allowedPaths: string[];
  testCommand: string;
  sessionId: string | null;
  costUsd: number | null;
  durationMs: number | null;
  startedAt: string | null;
  lastActivityAt: string | null;
  testStatus: 'pass' | 'fail' | null;
  testAttempts: number;
  reviewAttempts: number;
  /** Identity of the policy this task runs under; null for rows created before snapshots. */
  policyDigest: string | null;
  /** The frozen policy itself; null for rows created before snapshots. */
  policyJson: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewTask {
  id: string;
  branch: string;
  base: string;
  allowedPaths: string[];
  testCommand: string;
  /** Frozen at creation: later config edits must not change what this task runs with. */
  policy: PolicySnapshot;
}

const TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  queued: ['running'],
  running: ['auditing', 'needs-human'],
  auditing: ['pass', 'blocked', 'needs-human'],
  blocked: ['running', 'needs-human'],
  pass: ['merged', 'needs-human', 'auditing'],
  'needs-human': ['running', 'auditing', 'merged'],
  merged: [],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  // An unknown status (hand-edited DB) has no outgoing edges instead of throwing.
  return (TRANSITIONS[from] ?? []).includes(to);
}

interface TaskRow {
  id: string;
  branch: string;
  base: string;
  status: TaskStatus;
  allowed_paths: string;
  test_command: string;
  session_id: string | null;
  cost_usd: number | null;
  duration_ms: number | null;
  started_at: string | null;
  last_activity_at: string | null;
  test_status: 'pass' | 'fail' | null;
  test_attempts: number | null;
  review_attempts: number | null;
  policy_digest: string | null;
  policy_json: string | null;
  created_at: string;
  updated_at: string;
}

function rowToTask(row: TaskRow): Task {
  return {
    id: row.id,
    branch: row.branch,
    base: row.base,
    status: row.status,
    allowedPaths: JSON.parse(row.allowed_paths) as string[],
    testCommand: row.test_command,
    sessionId: row.session_id,
    costUsd: row.cost_usd ?? null,
    durationMs: row.duration_ms ?? null,
    startedAt: row.started_at ?? null,
    lastActivityAt: row.last_activity_at ?? null,
    testStatus: row.test_status ?? null,
    testAttempts: row.test_attempts ?? 0,
    reviewAttempts: row.review_attempts ?? 0,
    policyDigest: row.policy_digest ?? null,
    policyJson: row.policy_json ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function appendEvent(db: DatabaseSync, taskId: string, type: string, payload?: unknown): void {
  db.prepare('INSERT INTO events (task_id, ts, type, payload) VALUES (?, ?, ?, ?)').run(
    taskId,
    new Date().toISOString(),
    type,
    payload === undefined ? null : JSON.stringify(payload),
  );
}

export function createTask(db: DatabaseSync, input: NewTask): Task {
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO tasks (id, branch, base, status, allowed_paths, test_command, session_id,
                          policy_digest, policy_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.branch,
      input.base,
      'queued',
      JSON.stringify(input.allowedPaths),
      input.testCommand,
      null,
      input.policy.digest,
      JSON.stringify(input.policy),
      now,
      now,
    );
    appendEvent(db, input.id, 'created', {
      branch: input.branch,
      base: input.base,
      policyDigest: input.policy.digest,
    });
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getTask(db, input.id);
}

export function getTask(db: DatabaseSync, id: string): Task {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  if (!row) throw new Error(`task not found: ${id}`);
  return rowToTask(row);
}

/**
 * Replace a task's frozen policy when a new session starts under a changed config.
 * The old snapshot goes into the event, so "what changed mid-task" stays answerable.
 */
export function setPolicy(db: DatabaseSync, id: string, policy: PolicySnapshot): Task {
  const current = getTask(db, id);
  db.prepare('UPDATE tasks SET policy_digest = ?, policy_json = ?, updated_at = ? WHERE id = ?').run(
    policy.digest,
    JSON.stringify(policy),
    new Date().toISOString(),
    id,
  );
  appendEvent(db, id, 'policy:replaced', { from: current.policyDigest, to: policy.digest });
  return getTask(db, id);
}

export function setSessionId(db: DatabaseSync, id: string, sessionId: string): Task {
  db.prepare('UPDATE tasks SET session_id = ?, updated_at = ? WHERE id = ?').run(
    sessionId,
    new Date().toISOString(),
    id,
  );
  appendEvent(db, id, 'session', { sessionId });
  return getTask(db, id);
}

export function recordSessionResult(
  db: DatabaseSync,
  id: string,
  input: { costUsd: number | null; durationMs: number | null; startedAt?: string },
): void {
  const now = new Date().toISOString();
  db.prepare(
    'UPDATE tasks SET cost_usd = COALESCE(?, cost_usd), duration_ms = COALESCE(?, duration_ms), last_activity_at = ?, updated_at = ? WHERE id = ?',
  ).run(input.costUsd, input.durationMs, now, now, id);
  appendEvent(db, id, 'session:finished', { costUsd: input.costUsd, durationMs: input.durationMs });
}

export function recordTestRun(db: DatabaseSync, id: string, status: 'pass' | 'fail'): Task {
  const now = new Date().toISOString();
  db.prepare(
    'UPDATE tasks SET test_status = ?, last_activity_at = ?, updated_at = ? WHERE id = ?',
  ).run(status, now, now, id);
  appendEvent(db, id, `tests:${status}`);
  return getTask(db, id);
}

export function bumpTestAttempts(db: DatabaseSync, id: string): number {
  db.prepare('UPDATE tasks SET test_attempts = test_attempts + 1, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id,
  );
  return getTask(db, id).testAttempts;
}

export function bumpReviewAttempts(db: DatabaseSync, id: string): number {
  db.prepare('UPDATE tasks SET review_attempts = review_attempts + 1, updated_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    id,
  );
  return getTask(db, id).reviewAttempts;
}

export function markStarted(db: DatabaseSync, id: string): void {
  const now = new Date().toISOString();
  db.prepare('UPDATE tasks SET started_at = COALESCE(started_at, ?), last_activity_at = ?, updated_at = ? WHERE id = ?')
    .run(now, now, now, id);
  appendEvent(db, id, 'session:started');
}

export function touchActivity(db: DatabaseSync, id: string): void {
  const now = new Date().toISOString();
  db.prepare('UPDATE tasks SET last_activity_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
}

/**
 * Explicitly reopen a passed task for more work: pass -> needs-human -> running,
 * in one transaction so a failure cannot leave the task half-reopened.
 */
export function reopenTask(db: DatabaseSync, id: string): Task {
  const current = getTask(db, id);
  if (current.status !== 'pass') {
    throw new Error(`cannot reopen a task in status ${current.status}`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const next of ['needs-human', 'running'] as TaskStatus[]) {
      const from = getTask(db, id).status;
      const info = db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(next, new Date().toISOString(), id, from);
      if (info.changes === 0) throw new Error(`concurrent status change for ${id}; retry`);
      appendEvent(db, id, `transition:${from}->${next}`);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getTask(db, id);
}

export function transition(db: DatabaseSync, id: string, next: TaskStatus): Task {
  const current = getTask(db, id);
  if (!canTransition(current.status, next)) {
    throw new Error(`illegal transition: ${current.status} -> ${next}`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    // Compare-and-set: a second process that read the same status cannot silently
    // overwrite this one (lost update), it fails loudly instead.
    const info = db
      .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? AND status = ?')
      .run(next, new Date().toISOString(), id, current.status);
    if (info.changes === 0) throw new Error(`concurrent status change for ${id}; retry`);
    appendEvent(db, id, `transition:${current.status}->${next}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return getTask(db, id);
}
