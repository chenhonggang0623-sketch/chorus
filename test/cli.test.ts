import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const CLI = join(import.meta.dirname, '..', 'src', 'cli.ts');

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'orch-cli-'));
  sh(repo, 'init', '-q', '-b', 'dev-ai');
  sh(repo, 'config', 'user.email', 't@t.local');
  sh(repo, 'config', 'user.name', 'tester');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  return repo;
}

function fakeClaude(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orch-bin-'));
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    `#!/bin/sh
if [ -n "$CHORUS_ARGS_LOG" ]; then
  echo '---' >> "$CHORUS_ARGS_LOG"
  for a in "$@"; do echo "$a" >> "$CHORUS_ARGS_LOG"; done
fi
case "$*" in
  *"--permission-mode plan"*)
    case "$*" in
      *"(no result.md was produced)"*)
        echo '{"type":"result","subtype":"success","session_id":"sess-audit","result":"VERDICT: BLOCK","total_cost_usd":0.01}'
        ;;
      *"diff --git"*)
        echo '{"type":"result","subtype":"success","session_id":"sess-audit","result":"VERDICT: PASS","total_cost_usd":0.01}'
        ;;
      *)
        echo '{"type":"result","subtype":"success","session_id":"sess-audit","result":"VERDICT: BLOCK","total_cost_usd":0.01}'
        ;;
    esac
    ;;
  *"--resume"*)
    echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
    echo '{"type":"result","subtype":"success","session_id":"sess-1","result":"done","total_cost_usd":0.01}'
    ;;
  *)
    echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
    echo '{"type":"result","subtype":"success","session_id":"sess-1","result":"done","total_cost_usd":0.01}'
    ;;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function chorus(repo: string, bin: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, CHORUS_CLAUDE_BIN: bin },
  });
}

const BRIEF = `## goal
Add pagination

## non-goals
No UI changes

## allowed paths
- a.txt

## acceptance
a.txt contains feature

## test command
true

## base
dev-ai

## deliverables
result.md

## escalate when
contract change
`;

test('init creates the chorus directory and gitignores it', () => {
  const repo = makeRepo();
  const r = chorus(repo, fakeClaude(), 'init');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(repo, '.chorus', 'state.db')), true);
  assert.equal(existsSync(join(repo, '.chorus', 'agent-settings.json')), true);
  assert.match(readFileSync(join(repo, '.gitignore'), 'utf8'), /\.chorus\//);
});

test('new launches a session and records it', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);

  const r = chorus(repo, bin, 'new', 't1', '--confirm');
  assert.equal(r.status, 0, r.stderr);

  const db = join(repo, '.chorus', 'state.db');
  const q = spawnSync(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(${JSON.stringify(db)});const row=db.prepare('SELECT status, session_id, test_status FROM tasks WHERE id=?').get('t1');const last=db.prepare("SELECT type FROM events WHERE task_id='t1' AND type LIKE 'transition:%' ORDER BY id DESC LIMIT 1").get();console.log(JSON.stringify({row,last:last?.type}));`,
    ],
    { encoding: 'utf8' },
  );
  const { row, last } = JSON.parse(q.stdout.trim());
  // Storage is narrowed; the legacy status is replayed from the transition event.
  assert.equal(row.status, 'open');
  assert.equal(last, 'transition:queued->running');
  assert.equal(row.session_id, 'sess-1');
  // the CLI owned the session: it ran the test command before returning
  assert.equal(row.test_status, 'pass');
  assert.equal(existsSync(join(repo, '.chorus', 'tasks', 't1', 'test.log')), true);
  assert.equal(existsSync(join(repo, '.chorus', 'worktrees', 't1', 'a.txt')), true);
  assert.equal(existsSync(join(repo, '.chorus', 'tasks', 't1', 'confirmed')), true, '--confirm writes the marker');
});

test('new copies project config into the worktree and runs in bypass mode', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  writeFileSync(join(repo, 'CLAUDE.md'), 'project rules\n');
  mkdirSync(join(repo, '.claude', 'skills', 'foo'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'skills', 'foo', 'SKILL.md'), 'skill\n');
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);
  const argsLog = join(repo, 'args.log');
  process.env.CHORUS_ARGS_LOG = argsLog;

  const r = chorus(repo, bin, 'new', 't1', '--confirm');
  delete process.env.CHORUS_ARGS_LOG;

  assert.equal(r.status, 0, r.stderr);
  const wt = join(repo, '.chorus', 'worktrees', 't1');
  assert.equal(readFileSync(join(wt, 'CLAUDE.md'), 'utf8'), 'project rules\n');
  assert.equal(readFileSync(join(wt, '.claude', 'skills', 'foo', 'SKILL.md'), 'utf8'), 'skill\n');
  const args = readFileSync(argsLog, 'utf8');
  assert.match(args, /bypassPermissions/);
});

test('new rejects a brief with missing fields', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 'bad'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 'bad', 'brief.md'), '## goal\nx\n');
  const r = chorus(repo, bin, 'new', 'bad');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /missing field/);
});

test('new refuses a draft brief until it is confirmed', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);

  const draft = chorus(repo, bin, 'new', 't1');
  assert.notEqual(draft.status, 0);
  assert.match(draft.stderr, /草稿/);
  assert.equal(existsSync(join(repo, '.chorus', 'worktrees', 't1')), false);

  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'confirmed'), 'ok\n');
  const confirmed = chorus(repo, bin, 'new', 't1');
  assert.equal(confirmed.status, 0, confirmed.stderr);
});

test('audit refuses a branch with no commits', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);
  assert.equal(chorus(repo, bin, 'new', 't1', '--confirm').status, 0);

  const r = chorus(repo, bin, 'audit', 't1');

  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no commits/i);
});

/** The audit gate reads test_status and the server-written test log; neither comes from the CLI. */
function markTestsGreen(repo: string, id: string): void {
  const wt = join(repo, '.chorus', 'worktrees', id);
  const sha = sh(wt, 'rev-parse', 'HEAD');
  writeFileSync(
    join(repo, '.chorus', 'tasks', id, 'test.log'),
    `===== RUN 2026-01-01T00:00:00.000Z head=${sha} true\n# EXIT 0\n`,
  );
  const db = join(repo, '.chorus', 'state.db');
  const r = spawnSync(
    process.execPath,
    [
      '-e',
      `const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(${JSON.stringify(db)});db.prepare('UPDATE tasks SET test_status=? WHERE id=?').run('pass', ${JSON.stringify(id)});`,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`markTestsGreen failed: ${r.stderr}`);
}

test('merge refuses a branch that committed result.md', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);
  assert.equal(chorus(repo, bin, 'new', 't1', '--confirm').status, 0);

  const wt = join(repo, '.chorus', 'worktrees', 't1');
  writeFileSync(join(wt, 'a.txt'), 'base\nfeature\n');
  writeFileSync(join(wt, 'result.md'), 'done\nTests: pass\n');
  sh(wt, 'add', '.');
  sh(wt, 'commit', '-qm', 'feat with artifact');
  markTestsGreen(repo, 't1');
  assert.equal(chorus(repo, bin, 'audit', 't1').status, 0);

  const merge = chorus(repo, bin, 'merge', 't1');

  assert.notEqual(merge.status, 0);
  assert.match(merge.stderr, /artifact/i);
});

test('audit, status and merge carry a task to merged', () => {
  const repo = makeRepo();
  const bin = fakeClaude();
  assert.equal(chorus(repo, bin, 'init').status, 0);
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  writeFileSync(join(repo, '.chorus', 'tasks', 't1', 'brief.md'), BRIEF);
  assert.equal(chorus(repo, bin, 'new', 't1', '--confirm').status, 0);

  const wt = join(repo, '.chorus', 'worktrees', 't1');
  writeFileSync(join(wt, 'a.txt'), 'base\nfeature\n');
  writeFileSync(join(wt, 'result.md'), 'done\nTests: pass\n');
  sh(wt, 'add', 'a.txt');
  sh(wt, 'commit', '-qm', 'feat: pagination');
  markTestsGreen(repo, 't1');

  const audit = chorus(repo, bin, 'audit', 't1');
  assert.equal(audit.status, 0, audit.stderr);
  assert.equal(existsSync(join(repo, '.chorus', 'tasks', 't1', 'audit.md')), true);

  const reaudit = chorus(repo, bin, 'audit', 't1');
  assert.equal(reaudit.status, 0, 'a passed task can be re-audited');

  const status = chorus(repo, bin, 'status');
  assert.match(status.stdout, /t1/);
  assert.match(status.stdout, /pass/);

  const merge = chorus(repo, bin, 'merge', 't1');
  assert.equal(merge.status, 0, merge.stderr);
  assert.match(readFileSync(join(repo, 'a.txt'), 'utf8'), /feature/);
  const statusAfter = chorus(repo, bin, 'status');
  assert.match(statusAfter.stdout, /merged/);
});
