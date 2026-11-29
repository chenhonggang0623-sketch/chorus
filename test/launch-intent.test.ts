import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatBrief, type Brief } from '../src/core/brief.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { bumpIntentAttempts, hasIntent, listIntents } from '../src/core/intents.ts';
import { SessionRegistry } from '../src/core/orchestrator.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { beginLaunch, createTask, getTask, transition } from '../src/core/tasks.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { reconcileTasks, replayLaunchIntents } from '../src/server/recovery.ts';

const brief: Brief = {
  goal: 'g',
  nonGoals: '',
  allowedPaths: ['src/**'],
  acceptance: 'a',
  testCommand: 'true',
  base: 'dev-ai',
  deliverables: 'result.md',
  escalateWhen: 'e',
};

function fakeBin(): string {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-launch-bin-'));
  const path = join(dir, 'fake-claude');
  // A live child the test can kill; the args it receives are ignored.
  writeFileSync(path, '#!/bin/sh\nsleep 30\n');
  chmodSync(path, 0o755);
  return path;
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'chorus-launch-'));
  const paths = {
    repo: root,
    root: join(root, '.chorus'),
    db: join(root, '.chorus', 'state.db'),
    tasks: join(root, '.chorus', 'tasks'),
    worktrees: join(root, '.chorus', 'worktrees'),
    settings: join(root, '.chorus', 'agent-settings.json'),
  };
  mkdirSync(paths.root, { recursive: true });
  const db = openDb(paths.db);
  mkdirSync(join(paths.tasks, 't1'), { recursive: true });
  mkdirSync(join(paths.worktrees, 't1'), { recursive: true });
  const config = { ...DEFAULT_CONFIG, copyToWorktree: [] };
  createTask(db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/**'],
    testCommand: 'true',
    policy: snapshotPolicy(config),
  });
  const deps: ServerDeps = {
    repo: root,
    paths,
    db,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: fakeBin(),
    config,
    settingsPath: paths.settings,
  };
  return { deps, paths };
}

function writeBrief(paths: { tasks: string }): void {
  writeFileSync(join(paths.tasks, 't1', 'brief.md'), formatBrief('t1', brief));
}

function eventTypes(deps: ServerDeps): string[] {
  const rows = deps.db.prepare('SELECT type FROM events WHERE task_id = ? ORDER BY id').all('t1') as Array<{
    type: string;
  }>;
  return rows.map((row) => row.type);
}

test('beginLaunch commits the status change and the intent together', () => {
  const { deps } = harness();
  beginLaunch(deps.db, 't1', { kind: 'dev', policyDigest: 'digest-1' });
  assert.equal(getTask(deps.db, 't1').status, 'running');
  const intents = listIntents(deps.db);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].kind, 'dev');
  assert.equal(intents[0].policyDigest, 'digest-1');
  assert.equal(intents[0].attempts, 0);
  assert.ok(eventTypes(deps).includes('transition:queued->running'));
  assert.ok(eventTypes(deps).includes('session:started'));
});

test('the recovery entry replays a launch that never spawned a child', () => {
  const { deps, paths } = harness();
  writeBrief(paths);
  // Simulate the crash window: the transaction committed, the spawn never ran.
  beginLaunch(deps.db, 't1', { kind: 'dev', policyDigest: 'digest-1' });
  assert.equal(hasIntent(deps.db, 't1'), true);

  // serve.ts order: adopt any surviving child, then replay what is left.
  reconcileTasks(deps);
  replayLaunchIntents(deps);

  assert.equal(getTask(deps.db, 't1').status, 'running');
  assert.equal(deps.registry.isRunning('t1'), true);
  assert.equal(hasIntent(deps.db, 't1'), false);
  const events = eventTypes(deps);
  assert.ok(events.includes('recovered:no-pid'));
  assert.ok(events.includes('launch:replayed'));
  deps.registry.stopAll();
});

test('a launch is abandoned once the replay cap is reached', () => {
  const { deps, paths } = harness();
  writeBrief(paths);
  beginLaunch(deps.db, 't1', { kind: 'dev', policyDigest: 'digest-1' });
  bumpIntentAttempts(deps.db, 't1', 'dev');
  bumpIntentAttempts(deps.db, 't1', 'dev');

  replayLaunchIntents(deps);

  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.equal(hasIntent(deps.db, 't1'), false);
  assert.ok(eventTypes(deps).includes('launch:abandoned'));
  assert.equal(deps.registry.isRunning('t1'), false);
});

test('a launch without a brief is marked for a human, not replayed', () => {
  const { deps } = harness();
  beginLaunch(deps.db, 't1', { kind: 'dev', policyDigest: 'digest-1' });

  replayLaunchIntents(deps);

  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.equal(hasIntent(deps.db, 't1'), false);
  assert.ok(eventTypes(deps).includes('launch:no-brief'));
});

test('an audit launch is abandoned to a human with an event', () => {
  const { deps } = harness();
  transition(deps.db, 't1', 'running');
  beginLaunch(deps.db, 't1', { kind: 'audit', policyDigest: 'digest-1' });
  assert.equal(getTask(deps.db, 't1').status, 'auditing');

  replayLaunchIntents(deps);

  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.equal(hasIntent(deps.db, 't1'), false);
  assert.ok(eventTypes(deps).includes('launch:audit-abandoned'));
});
