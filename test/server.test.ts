import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chorusPaths, DEFAULT_CONFIG } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { formatBrief, type Brief } from '../src/core/brief.ts';
import { SessionRegistry } from '../src/core/orchestrator.ts';
import { snapshotPolicy } from '../src/core/policy.ts';
import { canTransition, createTask, getTask, transition } from '../src/core/tasks.ts';
import { boardColumn, createApp, listTasks, type ServerDeps } from '../src/server/app.ts';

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


/** Brief files written directly in tests count as confirmed 任务书 unless a test says otherwise. */
function confirmBrief(deps: ServerDeps, id: string): void {
  writeFileSync(join(deps.paths.tasks, id, 'confirmed'), 'test\n');
}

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
    config: { ...DEFAULT_CONFIG, copyToWorktree: [] },
    settingsPath: join(paths.root, 'agent-settings.json'),
  };
}

test('the board keeps a task with a live session or tests under running', () => {
  assert.equal(boardColumn('running', 'pass', 'session'), 'running');
  assert.equal(boardColumn('running', 'pass', 'testing'), 'running');
  assert.equal(boardColumn('running', 'pass', null), 'needAudit');
  assert.equal(boardColumn('running', 'fail', null), 'running');
});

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
  confirmBrief(deps, 't1');
  confirmBrief(deps, 't2');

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

test('overview reports board columns, concurrency and budget', async () => {
  const deps = setup();
  const app = createApp(deps);
  const body = (await (await app.request('/api/overview')).json()) as {
    columns: Record<string, number>;
    concurrency: { running: number; max: number };
    budget: { paused: boolean };
  };
  assert.equal(body.columns.draft, 1);
  assert.equal(body.columns.running, 0);
  assert.equal(body.concurrency.max, deps.config.maxConcurrent);
  assert.equal(body.budget.paused, false);
});

test('inbox lists a needs-human task', async () => {
  const deps = setup();
  confirmBrief(deps, 't1');
  const app = createApp(deps);
  await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1'] }),
  });
  // The status column is narrowed; drive the legacy status through the machine so
  // the transition event the derivation replays is recorded too.
  const current = getTask(deps.db, 't1').status;
  if (canTransition(current, 'needs-human')) transition(deps.db, 't1', 'needs-human');
  const body = (await (await app.request('/api/inbox')).json()) as {
    items: Array<{ id: string; kind: string }>;
  };
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].kind, 'needs-human');
});

test('saving drafts refuses overlapping allowed paths', async () => {
  const deps = setup();
  const app = createApp(deps);
  const drafts = [
    { id: 1, taskId: 'a', brief: { ...brief, allowedPaths: ['src/a/**'] }, reason: '' },
    { id: 2, taskId: 'b', brief: { ...brief, allowedPaths: ['src/a/inner/**'] }, reason: '' },
  ];
  deps.db
    .prepare('INSERT INTO drafts (id, task_id, payload, source, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(1, 'a', JSON.stringify({ brief: drafts[0].brief, reason: '' }), 'text', new Date().toISOString());
  deps.db
    .prepare('INSERT INTO drafts (id, task_id, payload, source, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(2, 'b', JSON.stringify({ brief: drafts[1].brief, reason: '' }), 'text', new Date().toISOString());

  const res = await app.request('/api/drafts/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [1, 2] }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { errors: string[] };
  assert.match(body.errors.join(' '), /a <-> b/);
});

test('saving a clean draft writes the brief file and clears the draft', async () => {
  const deps = setup();
  const app = createApp(deps);
  deps.db
    .prepare('INSERT INTO drafts (id, task_id, payload, source, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(7, 't7', JSON.stringify({ brief: { ...brief, allowedPaths: ['src/z/**'] }, reason: '' }), 'text', new Date().toISOString());

  const res = await app.request('/api/drafts/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [7] }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { created: string[] };
  assert.deepEqual(body.created, ['t7']);
  const briefFile = join(deps.paths.tasks, 't7', 'brief.md');
  assert.match(readFileSync(briefFile, 'utf8'), /goal/);
  const left = (await (await app.request('/api/drafts')).json()) as { drafts: unknown[] };
  assert.equal(left.drafts.length, 0);
});

test('starting more tasks than the concurrency limit is refused', async () => {
  const deps = setup();
  deps.config = { ...deps.config, maxConcurrent: 1 };
  const app = createApp(deps);
  await app.request('/api/tasks/t2/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...brief, allowedPaths: ['src/b/**'] }),
  });
  confirmBrief(deps, 't1');
  confirmBrief(deps, 't2');
  const res = await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1', 't2'] }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { errors: string[] };
  assert.match(body.errors[0], /concurrency limit/);
});

test('a session running elsewhere uses the limit, and a person keeps the extra slot', async () => {
  const deps = setup();
  deps.config = { ...deps.config, maxConcurrent: 1 };
  confirmBrief(deps, 't1');
  createTask(deps.db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/a/**'],
    testCommand: 'true',
    policy: snapshotPolicy(deps.config),
  });
  transition(deps.db, 't1', 'running');
  transition(deps.db, 't1', 'needs-human');
  // A foreground `chorus new` in another process leaves only this trace.
  mkdirSync(join(deps.paths.tasks, 't9'), { recursive: true });
  writeFileSync(
    join(deps.paths.tasks, 't9', 'session.pid'),
    JSON.stringify({ pid: process.pid, kind: 'dev', startedAt: new Date().toISOString() }),
  );

  const app = createApp(deps);
  const start = await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1'] }),
  });
  assert.equal(start.status, 409);
  const refused = (await start.json()) as { errors: string[] };
  assert.match(refused.errors.join(' '), /concurrency limit reached/);

  const resume = await app.request('/api/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 't1', prompt: 'please continue' }),
  });
  assert.equal(resume.status, 200);
});

test('split turns a fake model answer into drafts', async () => {
  const deps = setup();
  const answers = mkdtempSync(join(tmpdir(), 'chorus-split-'));
  const bin = join(answers, 'fake-claude');
  const payload = JSON.stringify([
    {
      taskId: 'draft-a',
      reason: 'isolated module',
      brief: {
        goal: 'do a',
        nonGoals: '',
        allowedPaths: ['src/a/**'],
        acceptance: 'a works',
        testCommand: 'true',
        base: 'dev-ai',
        deliverables: 'result.md',
        escalateWhen: 'contract',
      },
    },
  ]);
  writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(JSON.stringify({ type: 'result', result: payload }))}\n`,
  );
  chmodSync(bin, 0o755);
  deps.bin = bin;
  const app = createApp(deps);

  const res = await app.request('/api/split', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ requirement: 'build feature a' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { drafts: Array<{ taskId: string }> };
  assert.deepEqual(body.drafts.map((d) => d.taskId), ['draft-a']);
});

test('starting an unconfirmed draft is refused until it is saved as a task', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1'] }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { errors: string[] };
  assert.match(body.errors.join(' '), /任务书还是草稿/);
});

test('saving a brief with confirm marks it ready to start', async () => {
  const deps = setup();
  const app = createApp(deps);
  const saved = await app.request('/api/tasks/t1/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...brief, confirm: true }),
  });
  assert.equal(saved.status, 200);
  const tasks = (await (await app.request('/api/tasks')).json()) as {
    tasks: Array<{ id: string; confirmed: boolean }>;
  };
  const t1 = tasks.tasks.find((task) => task.id === 't1');
  assert.equal(t1?.confirmed, true);
  const listed = (await (await app.request('/api/tasks/t1')).json()) as { confirmed: boolean };
  assert.equal(listed.confirmed, true);
});

test('stop on an idle task reports that nothing was running', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('/api/tasks/t1/stop', { method: 'POST' });
  const body = (await res.json()) as { stopped: boolean };
  assert.equal(body.stopped, false);
});

test('the console rejects a foreign Host header (DNS rebinding)', async () => {
  const deps = setup();
  const app = createApp(deps);
  const res = await app.request('http://evil.example/api/tasks', { headers: { host: 'evil.example' } });
  assert.equal(res.status, 403);
});

test('the console rejects a cross-site write and the simple-request body types', async () => {
  const deps = setup();
  const app = createApp(deps);
  const crossSite = await app.request('/api/tasks/t1/stop', {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(crossSite.status, 403);

  const plain = await app.request('/api/tasks/t1/brief', {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(plain.status, 415);

  const sameOrigin = await app.request('/api/tasks/t1/stop', {
    method: 'POST',
    headers: { origin: 'http://localhost' },
  });
  assert.equal(sameOrigin.status, 200);
});

test('task ids that escape the tasks directory are rejected', async () => {
  const deps = setup();
  const app = createApp(deps);
  for (const res of [
    await app.request('/api/tasks/..%2F..%2Fx/log/session'),
    await app.request('/api/tasks/..%2F..%2Fx'),
  ]) {
    assert.equal(res.status, 400);
  }
  const put = await app.request('/api/tasks/..%2F..%2Fescaped/brief', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(brief),
  });
  assert.equal(put.status, 400);
});

test('split refuses a file outside the repository and drafts refuse a bad task id', async () => {
  const deps = setup();
  const app = createApp(deps);
  const split = await app.request('/api/split', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ file: '../../etc/hosts' }),
  });
  assert.equal(split.status, 400);

  const draft = await app.request('/api/drafts/1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskId: '../../x', brief }),
  });
  assert.equal(draft.status, 400);
});

test('a stray non-slug directory does not take the board down', async () => {
  const deps = setup();
  mkdirSync(join(deps.paths.tasks, 'UserPagination'), { recursive: true });
  writeFileSync(join(deps.paths.tasks, 'UserPagination', 'brief.md'), formatBrief('UserPagination', brief));
  const app = createApp(deps);
  const res = await app.request('/api/tasks');
  assert.equal(res.status, 200);
  const body = (await res.json()) as { tasks: Array<{ id: string }> };
  assert.equal(body.tasks.some((task) => task.id === 'UserPagination'), false);
});

test('split refuses a repository symlink that points outside', async () => {
  const deps = setup();
  const outside = mkdtempSync(join(tmpdir(), 'chorus-outside-'));
  writeFileSync(join(outside, 'secret.txt'), 'SECRET\n');
  symlinkSync(join(outside, 'secret.txt'), join(deps.repo, 'leak.txt'));
  symlinkSync(outside, join(deps.repo, 'leak-dir'));
  const app = createApp(deps);
  for (const file of ['leak.txt', 'leak-dir/secret.txt']) {
    const res = await app.request('/api/split', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file }),
    });
    assert.equal(res.status, 400, file);
  }
});

test('starting a merged task reports 409 instead of 500', async () => {
  const deps = setup();
  mkdirSync(join(deps.paths.worktrees, 't1'), { recursive: true });
  writeFileSync(join(deps.paths.tasks, 't1', 'confirmed'), 'ok\n');
  createTask(deps.db, {
    id: 't1',
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/a/**'],
    testCommand: 'true',
    policy: snapshotPolicy(deps.config),
  });
  transition(deps.db, 't1', 'running');
  transition(deps.db, 't1', 'auditing');
  transition(deps.db, 't1', 'pass');
  transition(deps.db, 't1', 'merged');
  const app = createApp(deps);
  const res = await app.request('/api/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: ['t1'] }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { errors: string[] };
  assert.match(body.errors.join(' '), /cannot start a dev session/);
});
