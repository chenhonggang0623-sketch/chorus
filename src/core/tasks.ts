import type { DatabaseSync } from 'node:sqlite';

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
  createdAt: string;
  updatedAt: string;
}

export interface NewTask {
  id: string;
  branch: string;
  base: string;
  allowedPaths: string[];
  testCommand: string;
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
  return TRANSITIONS[from].includes(to);
}

interface TaskRow {
  id: string;
  branch: string;
  base: string;
  status: TaskStatus;
  allowed_paths: string;
  test_command: string;
  session_id: string | null;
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function appendEvent(db: DatabaseSync, taskId: string, type: string, payload?: unknown): void {
  db.prepare('INSERT INTO events (task_id, ts, type, payload) VALUES (?, ?, ?, ?)').run(
    taskId,
    new Date().toISOString(),
    type,
    payload === undefined ? null : JSON.stringify(payload),
  );
}

export function createTask(db: DatabaseSync, input: NewTask): Task {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tasks (id, branch, base, status, allowed_paths, test_command, session_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    input.branch,
    input.base,
    'queued',
    JSON.stringify(input.allowedPaths),
    input.testCommand,
    null,
    now,
    now,
  );
  appendEvent(db, input.id, 'created', { branch: input.branch, base: input.base });
  return getTask(db, input.id);
}

export function getTask(db: DatabaseSync, id: string): Task {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  if (!row) throw new Error(`task not found: ${id}`);
  return rowToTask(row);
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

export function transition(db: DatabaseSync, id: string, next: TaskStatus): Task {
  const current = getTask(db, id);
  if (!canTransition(current.status, next)) {
    throw new Error(`illegal transition: ${current.status} -> ${next}`);
  }
  db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(next, new Date().toISOString(), id);
  appendEvent(db, id, `transition:${current.status}->${next}`);
  return getTask(db, id);
}
