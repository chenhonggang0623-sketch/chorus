import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { SessionRegistry } from '../src/core/orchestrator.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { createTask, getTask, transition } from '../src/core/tasks.ts';
import type { ServerDeps } from '../src/server/app.ts';
import { pollOrphans, reconcileTasks } from '../src/server/recovery.ts';

function harness() {
  const root = mkdtempSync(join(tmpdir(), 'chorus-recovery-'));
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
  createTask(db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/**'],
    testCommand: 'true',
    policy: snapshotPolicy(DEFAULT_CONFIG),
  });
  transition(db, 't1', 'running');
  const deps: ServerDeps = {
    repo: root,
    paths,
    db,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: 'claude',
    config: { ...DEFAULT_CONFIG, copyToWorktree: [] },
    settingsPath: paths.settings,
  };
  return { deps, paths };
}

function writePidFile(paths: { tasks: string }, content: Record<string, unknown>): void {
  writeFileSync(join(paths.tasks, 't1', 'session.pid'), `${JSON.stringify(content)}\n`);
}

function eventTypes(deps: ServerDeps): string[] {
  const rows = deps.db.prepare('SELECT type FROM events WHERE task_id = ? ORDER BY id').all('t1') as Array<{
    type: string;
  }>;
  return rows.map((row) => row.type);
}

test('a running task without a pid file goes to needs-human', () => {
  const { deps } = harness();
  const orphans = reconcileTasks(deps);
  assert.deepEqual(orphans, []);
  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.ok(eventTypes(deps).includes('recovered:no-pid'));
});

test('a pid file whose process is gone goes to needs-human', () => {
  const { deps, paths } = harness();
  writePidFile(paths, { pid: 999999, kind: 'dev', bin: 'claude', startedAt: new Date().toISOString() });
  const orphans = reconcileTasks(deps);
  assert.deepEqual(orphans, []);
  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.ok(eventTypes(deps).includes('recovered:exited'));
});

test('a live pid that is not the recorded binary is treated as pid reuse', () => {
  const { deps, paths } = harness();
  writePidFile(paths, { pid: process.pid, kind: 'dev', bin: 'chorus-binary-that-does-not-exist', startedAt: new Date().toISOString() });
  const orphans = reconcileTasks(deps);
  assert.deepEqual(orphans, []);
  assert.equal(getTask(deps.db, 't1').status, 'needs-human');
  assert.ok(eventTypes(deps).includes('recovered:pid-reused'));
  assert.equal(deps.registry.isRunning('t1'), false);
});

test('a live matching session is adopted, then finished when its process ends', async () => {
  const { deps, paths } = harness();
  const child: ChildProcess = spawn('sleep', ['5'], { stdio: 'ignore' });
  try {
    writePidFile(paths, { pid: child.pid, kind: 'dev', bin: 'sleep', startedAt: new Date().toISOString() });
    const orphans = reconcileTasks(deps);
    assert.equal(orphans.length, 1);
    assert.equal(deps.registry.isRunning('t1'), true);
    assert.equal(getTask(deps.db, 't1').status, 'running');

    await new Promise<void>((resolve) => {
      child.on('close', () => resolve());
      child.kill('SIGTERM');
    });
    const still = pollOrphans(deps, orphans);
    assert.deepEqual(still, []);
    for (let i = 0; i < 100 && deps.registry.isRunning('t1'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(deps.registry.isRunning('t1'), false);
    // no brief.md exists, so the recovered session cannot continue
    assert.equal(getTask(deps.db, 't1').status, 'needs-human');
    assert.ok(eventTypes(deps).includes('recovered:no-brief'));
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
