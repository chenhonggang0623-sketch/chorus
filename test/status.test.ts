import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { legacyStatusOf } from '../src/core/stage.ts';
import type { TaskState, TaskStatus } from '../src/core/tasks.ts';
import { createTask, getTask, transition } from '../src/core/tasks.ts';

const POLICY = snapshotPolicy(DEFAULT_CONFIG);
const STATUSES: TaskStatus[] = ['queued', 'running', 'auditing', 'pass', 'blocked', 'needs-human', 'merged'];
const tmpDb = () => openDb(join(mkdtempSync(join(tmpdir(), 'chorus-status-')), 'state.db'));
const newTask = (db: DatabaseSync, id = 't1') =>
  createTask(db, {
    id,
    branch: 'b',
    base: 'dev-ai',
    allowedPaths: [],
    testCommand: 'true',
    policy: POLICY,
  });

test('legacyStatusOf is total: every input combination lands on exactly one legacy status', () => {
  const states: TaskState[] = ['open', 'ended'];
  const transitions: Array<TaskStatus | null> = [null, ...STATUSES];
  const testStatuses: Array<'pass' | 'fail' | null> = ['pass', 'fail', null];
  const verdicts: Array<string | null> = [null, 'PASS', 'BLOCK'];
  let cases = 0;
  for (const state of states) {
    for (const lastTransition of transitions) {
      for (const sessionAlive of [false, true]) {
        for (const sessionKind of [null, 'dev', 'audit'] as const) {
          for (const testStatus of testStatuses) {
            for (const auditVerdict of verdicts) {
              for (const launchFailed of [false, true]) {
                const view = {
                  state,
                  lastTransition,
                  sessionAlive,
                  sessionKind,
                  testStatus,
                  auditVerdict,
                  launchFailed,
                };
                const result = legacyStatusOf(view);
                assert.ok(STATUSES.includes(result), `${JSON.stringify(view)}: bad status ${result}`);
                // Pure: the same inputs give the same answer.
                assert.equal(legacyStatusOf(view), result);
                cases += 1;
              }
            }
          }
        }
      }
    }
  }
  assert.equal(cases, states.length * transitions.length * 2 * 3 * testStatuses.length * verdicts.length * 2);
});

test('the transition log wins: the derived status equals the recorded move', () => {
  for (const state of ['open', 'ended'] as TaskState[]) {
    for (const lastTransition of STATUSES) {
      for (const sessionAlive of [false, true]) {
        for (const auditVerdict of [null, 'PASS', 'BLOCK']) {
          const result = legacyStatusOf({ state, lastTransition, sessionAlive, auditVerdict });
          // A merged storage value or a recorded merged move is terminal; an open
          // row replays whatever move was recorded last, regardless of stale facts.
          const expected = state === 'ended' || lastTransition === 'merged' ? 'merged' : lastTransition;
          assert.equal(result, expected, `${state}/${lastTransition}/${sessionAlive}/${auditVerdict}`);
        }
      }
    }
  }
});

test('without a recorded move the facts decide, first match wins', () => {
  const base = { state: 'open' as TaskState, lastTransition: null };
  assert.equal(legacyStatusOf({ ...base, sessionAlive: false }), 'queued');
  assert.equal(legacyStatusOf({ ...base, sessionAlive: true, sessionKind: 'dev' }), 'running');
  assert.equal(legacyStatusOf({ ...base, sessionAlive: true, sessionKind: 'audit' }), 'auditing');
  assert.equal(legacyStatusOf({ ...base, launchFailed: true }), 'needs-human');
  assert.equal(legacyStatusOf({ ...base, auditVerdict: 'BLOCK' }), 'blocked');
  assert.equal(legacyStatusOf({ ...base, auditVerdict: 'PASS' }), 'pass');
  // A live session outranks the stale verdicts, matching the old running status.
  assert.equal(
    legacyStatusOf({ ...base, sessionAlive: true, sessionKind: 'dev', auditVerdict: 'BLOCK' }),
    'running',
  );
  // Green tests with no session were stored as running while waiting for the audit.
  assert.equal(legacyStatusOf({ ...base, testStatus: 'pass' }), 'running');
});

test('every reachable legacy status round-trips through the narrowed storage', () => {
  const paths: Record<TaskStatus, TaskStatus[]> = {
    queued: [],
    running: ['running'],
    auditing: ['running', 'auditing'],
    pass: ['running', 'auditing', 'pass'],
    blocked: ['running', 'auditing', 'blocked'],
    'needs-human': ['running', 'needs-human'],
    merged: ['running', 'auditing', 'pass', 'merged'],
  };
  for (const target of STATUSES) {
    const db = tmpDb();
    newTask(db);
    for (const step of paths[target]) transition(db, 't1', step);
    const task = getTask(db, 't1');
    assert.equal(task.status, target, `derived status for ${target}`);
    assert.equal(task.state, target === 'merged' ? 'ended' : 'open', `stored state for ${target}`);
    // The stored column is always narrowed, never a legacy word.
    const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get('t1') as { status: string };
    assert.ok(['open', 'ended'].includes(row.status), `${target} wrote ${row.status}`);
    db.close();
  }
});

test('stored state and transition event replay agree after reopening the database', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chorus-status-')), 'state.db');
  let db = openDb(path);
  newTask(db);
  transition(db, 't1', 'running');
  transition(db, 't1', 'auditing');
  transition(db, 't1', 'pass');
  assert.equal(getTask(db, 't1').status, 'pass');
  db.close();
  db = openDb(path);
  assert.equal(getTask(db, 't1').status, 'pass');
  assert.equal(getTask(db, 't1').state, 'open');
  transition(db, 't1', 'merged');
  assert.equal(getTask(db, 't1').status, 'merged');
  assert.equal(getTask(db, 't1').state, 'ended');
  db.close();
});

test('migration narrows all seven legacy statuses and is idempotent', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'chorus-status-')), 'state.db');
  let db = openDb(path);
  const insert = db.prepare(
    `INSERT INTO tasks (id, branch, base, status, allowed_paths, test_command, created_at, updated_at)
     VALUES (?, 'b', 'dev-ai', ?, '[]', 'true', ?, ?)`,
  );
  const now = new Date().toISOString();
  for (const status of STATUSES) insert.run(`old-${status}`, status, now, now);
  db.close();

  const assertBackfilled = (handle: DatabaseSync) => {
    const rows = handle.prepare('SELECT id, status FROM tasks ORDER BY id').all() as Array<{
      id: string;
      status: string;
    }>;
    assert.equal(rows.length, STATUSES.length);
    for (const row of rows) {
      const legacy = row.id.slice('old-'.length);
      assert.equal(row.status, legacy === 'merged' ? 'ended' : 'open', `${legacy} backfilled to ${row.status}`);
    }
  };

  db = openDb(path);
  assertBackfilled(db);
  // A row already holding a narrowed value must be left alone: the second run
  // cannot remap `open` to `ended` or the reverse. Mark one row ended by hand and
  // check the next open keeps it.
  db.prepare("UPDATE tasks SET status = 'ended' WHERE id = 'old-running'").run();
  db.close();
  db = openDb(path);
  const kept = db.prepare("SELECT status FROM tasks WHERE id = 'old-running'").get() as { status: string };
  assert.equal(kept.status, 'ended');
  const rows = db.prepare('SELECT id, status FROM tasks ORDER BY id').all() as Array<{
    id: string;
    status: string;
  }>;
  for (const row of rows) {
    if (row.id === 'old-running') continue;
    const legacy = row.id.slice('old-'.length);
    assert.equal(row.status, legacy === 'merged' ? 'ended' : 'open');
  }
  db.close();
});
