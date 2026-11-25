import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chorusPaths } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { formatBrief, type Brief } from '../src/core/brief.ts';
import { SessionRegistry } from '../src/core/orchestrator.ts';
import { createApp, listTasks, type ServerDeps } from '../src/server/app.ts';

const brief: Brief = {
  goal: 'Add pagination',
  nonGoals: 'No UI',
  allowedPaths: ['src/a/**'],
  acceptance: 'page=2 returns 10',
  testCommand: 'true',
  base: 'dev-ai',
  deliverables: 'result.md',
  escalateWhen: 'contract change',
};

function setup(): ServerDeps {
  const repo = mkdtempSync(join(tmpdir(), 'chorus-srv-'));
  const run = (args: string[]) => {
    const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  };
  run(['init', '-b', 'dev-ai']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'test']);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  run(['add', '.']);
  run(['commit', '-m', 'base']);

  const paths = chorusPaths(repo);
  mkdirSync(paths.tasks, { recursive: true });
  mkdirSync(paths.worktrees, { recursive: true });
  mkdirSync(join(paths.tasks, 't1'), { recursive: true });
  writeFileSync(join(paths.tasks, 't1', 'brief.md'), formatBrief('t1', brief));
  writeFileSync(join(paths.tasks, 't1', 'session.log'), '{"type":"system","session_id":"s1"}\n');

  const db = openDb(paths.db);
  return {
    repo,
    paths,
    db,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: join(repo, 'no-claude-here'),
    config: { permissionMode: 'bypassPermissions', copyToWorktree: [] },
    settingsPath: join(paths.root, 'agent-settings.json'),
  };
}

test('listTasks shows a brief-only task as draft', () => {
  const deps = setup();
  const views = listTasks(deps);
  assert.equal(views.length, 1);
  assert.equal(views[0].id, 't1');
  assert.equal(views[0].status, 'draft');
  assert.equal(views[0].goal, 'Add pagination');
});

test('PUT brief writes the file and rejects an incomplete brief', async () => {
  const deps = setup();
  const app = createApp(deps);

  const bad = await app.request('/api/tasks/t2/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ goal: 'x' }),
  });
  assert.equal(bad.status, 400);
  const body = (await bad.json()) as { errors: string[] };
  assert.ok(body.errors.includes('missing field: acceptance'));

  const good = await app.request('/api/tasks/t2/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...brief, allowedPaths: ['src/b/**'] }),
  });
  assert.equal(good.status, 200);
  assert.equal(listTasks(deps).some((t) => t.id === 't2'), true);
});

test('starting a batch refuses tasks whose allowed paths overlap', async () => {
  const deps = setup();
  const app = createApp(deps);
  await app.request('/api/tasks/t2/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...brief, allowedPaths: ['src/a/inner/**'] }),
  });

  const res = await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1', 't2'] }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { errors: string[] };
  assert.match(body.errors.join(' '), /t1 <-> t2/);
});

test('detail returns the brief, the empty diff and the log offset', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('/api/tasks/t1');
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    brief: Brief; diff: string; status: string; logs: { session: { offset: number } };
  };
  assert.equal(body.brief.goal, 'Add pagination');
  assert.equal(body.status, 'draft');
  assert.equal(body.diff, '');
  assert.equal(body.logs.session.offset, 0);
});

test('the log endpoint returns only complete new lines', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('/api/tasks/t1/log/session?offset=0');
  const body = (await res.json()) as { offset: number; chunk: string };
  assert.equal(body.chunk, '{"type":"system","session_id":"s1"}\n');
  assert.equal(body.offset, 36);
});

test('stop on an idle task reports that nothing was running', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('/api/tasks/t1/stop', { method: 'POST' });
  const body = (await res.json()) as { stopped: boolean };
  assert.equal(body.stopped, false);
});
