import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { createTask, getTask, transition, canTransition, setSessionId } from '../src/core/tasks.ts';

const POLICY = snapshotPolicy(DEFAULT_CONFIG);
const tmpDb = () => openDb(join(mkdtempSync(join(tmpdir(), 'chorus-')), 'state.db'));

test('createTask stores a queued task with its fields', () => {
  const db = tmpDb();
  const t = createTask(db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/a/**'],
    testCommand: 'mvn -pl a test',
    policy: POLICY,
  });
  assert.equal(t.status, 'queued');
  assert.equal(t.branch, 'orch/t1');
  const loaded = getTask(db, 't1');
  assert.deepEqual(loaded.allowedPaths, ['src/a/**']);
  assert.equal(loaded.testCommand, 'mvn -pl a test');
});

test('transition queued to running sets status and appends event', () => {
  const db = tmpDb();
  createTask(db, { id: 't1', branch: 'b', base: 'dev-ai', allowedPaths: [], testCommand: 'true', policy: POLICY });
  const t = transition(db, 't1', 'running');
  assert.equal(t.status, 'running');
  const events = db.prepare('SELECT type FROM events WHERE task_id = ? ORDER BY id').all('t1') as Array<{ type: string }>;
  assert.deepEqual(events.map((e) => e.type), ['created', 'transition:queued->running']);
});

test('illegal transition is rejected', () => {
  const db = tmpDb();
  createTask(db, { id: 't1', branch: 'b', base: 'dev-ai', allowedPaths: [], testCommand: 'true', policy: POLICY });
  assert.throws(() => transition(db, 't1', 'merged'), /illegal transition/i);
});

test('canTransition follows the state machine', () => {
  assert.equal(canTransition('queued', 'running'), true);
  assert.equal(canTransition('running', 'merged'), false);
  assert.equal(canTransition('auditing', 'blocked'), true);
  assert.equal(canTransition('blocked', 'running'), true);
  assert.equal(canTransition('pass', 'needs-human'), true);
  assert.equal(canTransition('pass', 'auditing'), true);
  assert.equal(canTransition('needs-human', 'merged'), true);
  assert.equal(canTransition('needs-human', 'auditing'), true);
  assert.equal(canTransition('merged', 'running'), false);
});

test('setSessionId stores the resume handle', () => {
  const db = tmpDb();
  createTask(db, { id: 't1', branch: 'b', base: 'dev-ai', allowedPaths: [], testCommand: 'true', policy: POLICY });
  const t = setSessionId(db, 't1', 'sess-1');
  assert.equal(t.sessionId, 'sess-1');
  assert.equal(getTask(db, 't1').sessionId, 'sess-1');
});
