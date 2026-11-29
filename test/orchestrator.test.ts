import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { createTask, getTask, recordTestRun, transition } from '../src/core/tasks.ts';
import {
  SessionRegistry,
  startAuditSession,
  startDevSession,
  stopSession,
  type OrchestratorDeps,
} from '../src/core/orchestrator.ts';
import type { Brief } from '../src/core/brief.ts';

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

function fakeBin(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-bin-'));
  const path = join(dir, 'fake-claude');
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
  return path;
}

function gitRepo(path: string): void {
  const run = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: path, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  run(['init', '-b', 'dev-ai']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'test']);
  writeFileSync(join(path, 'a.txt'), 'a\n');
  run(['add', '.']);
  run(['commit', '-m', 'base']);
}

function harness(
  script: string,
  allowedPaths: string[] = ['src/**'],
  testCommand = 'true',
  overrides: Partial<typeof DEFAULT_CONFIG> = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'chorus-orch-'));
  const db = openDb(join(root, 'state.db'));
  const taskDir = join(root, 'tasks');
  const worktrees = join(root, 'worktrees');
  mkdirSync(join(taskDir, 't1'), { recursive: true });
  mkdirSync(join(worktrees, 't1'), { recursive: true });
  gitRepo(join(worktrees, 't1'));
  const config = { ...DEFAULT_CONFIG, copyToWorktree: [], ...overrides };
  createTask(db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths,
    testCommand,
    policy: snapshotPolicy(config),
  });
  const deps: OrchestratorDeps = {
    db,
    taskDir,
    worktrees,
    registry: new SessionRegistry(),
    bin: fakeBin(script),
    config,
    settingsPath: join(root, 'settings.json'),
  };
  return { root, db, taskDir, worktrees, deps };
}

const devScript = [
  `echo '{"type":"system","session_id":"sess-9"}'`,
  `echo '{"type":"result","result":"done","total_cost_usd":0.42,"duration_ms":1234}'`,
].join('\n');

test('a dev session moves queued to running and records cost and duration', async () => {
  const h = harness(devScript);
  const { pid, done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  assert.ok(pid > 0);
  assert.equal(h.deps.registry.isRunning('t1'), true);
  await done;
  const task = getTask(h.db, 't1');
  assert.equal(task.status, 'running');
  assert.equal(task.sessionId, 'sess-9');
  assert.equal(task.costUsd, 0.42);
  assert.equal(task.durationMs, 1234);
  // the registry entry is released only after the whole pipeline finishes
  for (let i = 0; i < 50 && h.deps.registry.isRunning('t1'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.deps.registry.isRunning('t1'), false);
  assert.match(readFileSync(join(h.taskDir, 't1', 'session.log'), 'utf8'), /"type":"result"/);
});

test('a dev session that dies without a result needs a human', async () => {
  const h = harness('exit 3');
  const { done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  await done;
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
});

test('the done promise covers the whole repair chain', async () => {
  const h = harness(devScript, undefined, 'exit 1');
  const failingBrief = { ...brief, testCommand: 'exit 1' };
  const { done } = startDevSession(h.deps, { id: 't1', brief: failingBrief, branch: 'orch/t1' });
  await done;
  // done resolves only after the repairs ran and the attempt cap was reached
  const task = getTask(h.db, 't1');
  assert.equal(task.testStatus, 'fail');
  assert.equal(task.testAttempts, 2);
  assert.equal(task.status, 'needs-human');
  assert.equal(existsSync(join(h.taskDir, 't1', 'test.log')), true);
});

test('an audit is refused while the tests are not green', () => {
  const h = harness(devScript);
  assert.throws(() => startAuditSession(h.deps, { id: 't1', brief }), /green test run is required/);
});

function seedTestLog(h: ReturnType<typeof harness>, head?: string, body = '# EXIT 0'): void {
  const sha =
    head ??
    spawnSync('git', ['rev-parse', 'HEAD'], { cwd: join(h.worktrees, 't1'), encoding: 'utf8' }).stdout.trim();
  writeFileSync(
    join(h.taskDir, 't1', 'test.log'),
    `===== RUN 2026-01-01T00:00:00.000Z head=${sha} true\n${body}\n`,
  );
}

test('an audit session writes audit.md and passes the task on VERDICT: PASS', async () => {
  const h = harness(
    `echo '{"type":"result","result":"VERDICT: PASS","total_cost_usd":0.1,"duration_ms":10}'`,
  );
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h);
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  await done;
  const task = getTask(h.db, 't1');
  assert.equal(task.status, 'pass');
  const report = readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8');
  assert.match(report, /VERDICT: PASS/);
  const audits = h.db.prepare('SELECT verdict FROM audits WHERE task_id = ?').all('t1') as Array<{ verdict: string }>;
  assert.deepEqual(audits.map((a) => a.verdict), ['PASS']);
});

test('an audit session without a verdict needs a human', async () => {
  const h = harness(`echo '{"type":"result","result":"no idea"}'`);
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h);
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  await done;
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  assert.equal(existsSync(join(h.taskDir, 't1', 'audit.md')), true);
});

test('stopping a session needs a human and leaves no registry entry', async () => {
  const h = harness('sleep 5');
  startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  assert.equal(h.deps.registry.isRunning('t1'), true);
  assert.equal(stopSession(h.deps, 't1'), true);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
});

async function waitForPhase(h: ReturnType<typeof harness>, phase: string, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = h.deps.registry.list().find((entry) => entry.taskId === 't1');
    if (session?.phase === phase) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

test('the concurrency slot stays busy while the tests run', async () => {
  const h = harness(devScript, undefined, 'sleep 1');
  const { done } = startDevSession(h.deps, {
    id: 't1',
    brief: { ...brief, testCommand: 'sleep 1' },
    branch: 'orch/t1',
  });
  assert.equal(await waitForPhase(h, 'testing'), true);
  assert.equal(h.deps.registry.isRunning('t1'), true);
  await done;
  assert.equal(await waitForPhase(h, 'gone', 100), false);
  for (let i = 0; i < 50 && h.deps.registry.isRunning('t1'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(h.deps.registry.isRunning('t1'), false);
});

test('a config edit reaches only the next session, and replaces the frozen policy', async () => {
  const h = harness(argsScript, ['src/**', 'args.log'], 'true', { model: 'frozen-model' });
  const argsBrief = { ...brief, allowedPaths: ['src/**', 'args.log'] };
  await startDevSession(h.deps, { id: 't1', brief: argsBrief, branch: 'orch/t1' }).done;
  const argsPath = join(h.worktrees, 't1', 'args.log');
  const first = readFileSync(argsPath, 'utf8').trim().split('\n')[0];
  assert.match(first, /--model frozen-model/);
  let events = h.db
    .prepare("SELECT type, payload FROM events WHERE task_id = 't1'")
    .all() as Array<{ type: string; payload: string | null }>;
  assert.equal(events.some((event) => event.type === 'policy:replaced'), false);

  h.deps.config = { ...h.deps.config, model: 'live-model' };
  await startDevSession(h.deps, { id: 't1', brief: argsBrief, branch: 'orch/t1', sessionMode: 'fresh' }).done;
  const lines = readFileSync(argsPath, 'utf8').trim().split('\n');
  assert.match(lines[lines.length - 1], /--model live-model/);
  events = h.db.prepare("SELECT type, payload FROM events WHERE task_id = 't1'").all() as Array<{
    type: string;
    payload: string | null;
  }>;
  const replaced = events.find((event) => event.type === 'policy:replaced');
  assert.ok(replaced);
  const payload = JSON.parse(replaced.payload ?? '{}') as { from?: string; to?: string };
  assert.notEqual(payload.from, payload.to);
  assert.equal(getTask(h.db, 't1').policyDigest, snapshotPolicy({ ...h.deps.config }).digest);
});

const argsScript = [
  `printf '%s' "$*" | tr '\\n' ' ' >> args.log; echo >> args.log`,
  `echo '{"type":"system","session_id":"sess-9"}'`,
  `echo '{"type":"result","result":"done","total_cost_usd":0.42,"duration_ms":1234}'`,
].join('\n');

test('a repair session resumes the stored session id', async () => {
  const h = harness(argsScript, ['src/**', 'args.log'], 'false');
  const argsBrief = { ...brief, allowedPaths: ['src/**', 'args.log'], testCommand: 'false' };
  const { done } = startDevSession(h.deps, { id: 't1', brief: argsBrief, branch: 'orch/t1' });
  await done;
  const argsPath = join(h.worktrees, 't1', 'args.log');
  for (let i = 0; i < 100; i++) {
    const lines = existsSync(argsPath) ? readFileSync(argsPath, 'utf8').trim().split('\n') : [];
    if (lines.length >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const lines = readFileSync(argsPath, 'utf8').trim().split('\n');
  assert.equal(lines[0].includes('--resume'), false);
  assert.match(lines[1], /--resume sess-9/);
  await new Promise((resolve) => setTimeout(resolve, 300));
});

const missingSessionScript = [
  `printf '%s' "$*" | tr '\\n' ' ' >> args.log; echo >> args.log`,
  `case "$*" in`,
  `  *--resume*) echo "No conversation found with session ID: sess-9"; exit 1;;`,
  `esac`,
  `echo '{"type":"system","session_id":"sess-10"}'`,
  `echo '{"type":"result","result":"done","total_cost_usd":0.1,"duration_ms":10}'`,
].join('\n');

test('a missing resume target retries once as a fresh session', async () => {
  const h = harness(missingSessionScript, ['src/**', 'args.log', 'once'], 'test -f once || { touch once; exit 1; }');
  // args.log and the marker file are untracked, so the whitelist has to admit them.
  const onceBrief = {
    ...brief,
    allowedPaths: ['src/**', 'args.log', 'once'],
    testCommand: 'test -f once || { touch once; exit 1; }',
  };
  const { done } = startDevSession(h.deps, { id: 't1', brief: onceBrief, branch: 'orch/t1' });
  await done;
  const argsPath = join(h.worktrees, 't1', 'args.log');
  for (let i = 0; i < 150; i++) {
    const task = getTask(h.db, 't1');
    const lines = existsSync(argsPath) ? readFileSync(argsPath, 'utf8').trim().split('\n') : [];
    if (task.testStatus === 'pass' && lines.length >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const lines = readFileSync(argsPath, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /--resume/);
  assert.equal(lines[2].includes('--resume'), false);
  assert.equal(getTask(h.db, 't1').testStatus, 'pass');
  assert.equal(getTask(h.db, 't1').sessionId, 'sess-10');
});

function commitFile(cwd: string, name: string): void {
  writeFileSync(join(cwd, name), 'x\n');
  const run = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  run('checkout', '-b', 'orch/t1');
  run('add', '.');
  run('commit', '-m', `add ${name}`);
}

test('the freshness gate refuses a test log from an older HEAD', async () => {
  const h = harness(devScript);
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h, 'deadbeef');
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  const outcome = await done;
  assert.equal(outcome.verdict, null);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  assert.equal(existsSync(join(h.taskDir, 't1', 'audit.log')), false);
  assert.match(readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8'), /freshness gate/i);
});

test('the audit prompt gets the server evidence and the self-report', async () => {
  const h = harness(
    [
      `printf '%s' "$*" > audit-args.log`,
      `echo '{"type":"result","result":"VERDICT: PASS"}'`,
    ].join('\n'),
  );
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h, undefined, 'FAIL one test failed\n# EXIT 1');
  writeFileSync(join(h.worktrees, 't1', 'result.md'), 'all tests pass\n');
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  await done;
  const prompt = readFileSync(join(h.worktrees, 't1', 'audit-args.log'), 'utf8');
  assert.match(prompt, /Test evidence \(raw, produced by the server\)/);
  assert.match(prompt, /FAIL one test failed/);
  assert.match(prompt, /Implementer's self-report/);
  assert.match(prompt, /all tests pass/);
  assert.match(prompt, /If they conflict, trust test\.log\./);
});

test('an audit whose branch moves mid-session records no verdict', async () => {
  const h = harness(
    [
      `echo '{"type":"system","session_id":"sess-audit"}'`,
      `echo move >> a.txt`,
      `git add a.txt`,
      `git commit -qm 'move during audit'`,
      `echo '{"type":"result","result":"VERDICT: PASS"}'`,
    ].join('\n'),
  );
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h);
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  const outcome = await done;
  assert.equal(outcome.verdict, null);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  const audits = h.db.prepare('SELECT COUNT(*) AS n FROM audits').get() as { n: number };
  assert.equal(audits.n, 0);
  assert.match(readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8'), /Audit invalidated/);
});

test('an out-of-scope change stops before the tests run', async () => {
  const h = harness(argsScript);
  commitFile(join(h.worktrees, 't1'), 'README.md');
  const { done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  await done;
  const task = getTask(h.db, 't1');
  assert.equal(task.status, 'needs-human');
  assert.equal(task.testStatus, null);
  assert.equal(existsSync(join(h.taskDir, 't1', 'test.log')), false);
  assert.match(readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8'), /README\.md/);
  assert.equal(readFileSync(join(h.worktrees, 't1', 'args.log'), 'utf8').trim().split('\n').length, 1);
});

test('the audit gate refuses an out-of-scope branch without spending a session', async () => {
  const h = harness(devScript);
  commitFile(join(h.worktrees, 't1'), 'README.md');
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  const outcome = await done;
  assert.equal(outcome.verdict, null);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  assert.equal(existsSync(join(h.taskDir, 't1', 'audit.log')), false);
  assert.match(readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8'), /before audit/);
});

test('a repair session keeps the concurrency slot it replaced', async () => {
  const h = harness(
    [`sleep 0.5`, `echo '{"type":"system","session_id":"sess-9"}'`, `echo '{"type":"result","result":"done"}'`].join(
      '\n',
    ),
    undefined,
    'false',
  );
  const { done } = startDevSession(h.deps, { id: 't1', brief: { ...brief, testCommand: 'false' }, branch: 'orch/t1' });
  // while the repair chain runs, some session must be attached under this id
  let sawRepairSlot = false;
  for (let i = 0; i < 200; i++) {
    if (getTask(h.db, 't1').testAttempts >= 1 && h.deps.registry.isRunning('t1')) {
      sawRepairSlot = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(sawRepairSlot, true);
  await done;
  assert.equal(h.deps.registry.isRunning('t1'), false);
});

test('reopening a passed task leaves pass behind, and a merged task cannot start', async () => {
  const h = harness(devScript);
  transition(h.db, 't1', 'running');
  transition(h.db, 't1', 'auditing');
  transition(h.db, 't1', 'pass');
  const { done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  await done;
  const task = getTask(h.db, 't1');
  assert.equal(task.status, 'running');
  const events = h.db.prepare('SELECT type FROM events WHERE task_id = ?').all('t1') as Array<{ type: string }>;
  assert.ok(events.some((event) => event.type === 'transition:pass->needs-human'));

  transition(h.db, 't1', 'auditing');
  transition(h.db, 't1', 'pass');
  transition(h.db, 't1', 'merged');
  assert.throws(
    () => startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' }),
    /cannot start a dev session/,
  );
});

test('a repair session keeps its own session.pid', async () => {
  const h = harness(
    [`sleep 0.4`, `echo '{"type":"system","session_id":"sess-9"}'`, `echo '{"type":"result","result":"done"}'`].join(
      '\n',
    ),
    undefined,
    'false',
  );
  const { done } = startDevSession(h.deps, { id: 't1', brief: { ...brief, testCommand: 'false' }, branch: 'orch/t1' });
  const pidPath = join(h.taskDir, 't1', 'session.pid');
  let matched = false;
  for (let i = 0; i < 300; i++) {
    const live = h.deps.registry.list().find((session) => session.taskId === 't1');
    if (live && getTask(h.db, 't1').testAttempts >= 1 && existsSync(pidPath)) {
      const written = JSON.parse(readFileSync(pidPath, 'utf8')) as { pid: number };
      if (written.pid === live.pid) {
        matched = true;
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(matched, true, 'the repair session owns the pid file');
  await done;
});

test('a dev session that outlives the timeout is killed and needs a human', async () => {
  const h = harness('sleep 5');
  h.deps.sessionTimeoutMs = 150;
  const started = Date.now();
  const { done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  const outcome = await done;
  assert.equal(outcome.timedOut, true);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  assert.ok(Date.now() - started < 3000);
});

test('an audit that outlives the timeout writes a report and needs a human', async () => {
  const h = harness('sleep 5');
  h.deps.auditTimeoutMs = 150;
  transition(h.db, 't1', 'running');
  recordTestRun(h.db, 't1', 'pass');
  seedTestLog(h);
  const { done } = startAuditSession(h.deps, { id: 't1', brief });
  const outcome = await done;
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.verdict, null);
  assert.equal(getTask(h.db, 't1').status, 'needs-human');
  assert.match(readFileSync(join(h.taskDir, 't1', 'audit.md'), 'utf8'), /timed out/i);
});

test('session.pid exists while a session runs and is removed after it', async () => {
  const h = harness('sleep 1');
  const pidPath = join(h.taskDir, 't1', 'session.pid');
  const { done } = startDevSession(h.deps, { id: 't1', brief, branch: 'orch/t1' });
  for (let i = 0; i < 100 && !existsSync(pidPath); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(pidPath), true);
  await done;
  for (let i = 0; i < 100 && existsSync(pidPath); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(pidPath), false);
});

test('a failing test after a stop does not start a repair session', async () => {
  const h = harness(devScript, undefined, 'sleep 0.4; exit 1');
  const { done } = startDevSession(h.deps, {
    id: 't1',
    brief: { ...brief, testCommand: 'sleep 0.4; exit 1' },
    branch: 'orch/t1',
  });
  assert.equal(await waitForPhase(h, 'testing'), true);
  assert.equal(stopSession(h.deps, 't1'), true);
  await done;
  await new Promise((resolve) => setTimeout(resolve, 300));
  const task = getTask(h.db, 't1');
  assert.equal(task.status, 'needs-human');
  assert.equal(task.testAttempts, 0);
});
