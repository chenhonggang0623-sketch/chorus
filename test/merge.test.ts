import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createWorktree } from '../src/core/worktree.ts';
import { mergeTask, precheckMerge } from '../src/core/merge.ts';

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'orch-git-'));
  sh(repo, 'init', '-q', '-b', 'dev-ai');
  sh(repo, 'config', 'user.email', 't@t.local');
  sh(repo, 'config', 'user.name', 'tester');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  return repo;
}

test('createWorktree adds a branch and a checkout', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  assert.equal(wt.path, join(root, 'worktrees', 't1'));
  assert.equal(sh(wt.path, 'rev-parse', '--abbrev-ref', 'HEAD'), 'orch/t1');
});

test('precheckMerge lists every blocker', () => {
  const errors = precheckMerge({ status: 'running', auditVerdict: null, dirty: true });
  assert.equal(errors.length, 3);
  assert.deepEqual(precheckMerge({ status: 'pass', auditVerdict: 'PASS', dirty: false }), []);
  assert.deepEqual(precheckMerge({ status: 'needs-human', auditVerdict: 'PASS', dirty: false }), []);
});

test('mergeTask merges a clean branch with --no-ff', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');

  const result = mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
  assert.match(readFileSync(join(repo, 'a.txt'), 'utf8'), /feature/);
  assert.equal(sh(repo, 'rev-list', '--merges', '--count', 'HEAD'), '1');
});

test('mergeTask refuses tracked but uncommitted changes', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\ndirty\n');
  assert.throws(
    () => mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' }),
    /dirty/i,
  );
});

test('mergeTask ignores an untracked result.md artifact', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', 'a.txt');
  sh(wt.path, 'commit', '-qm', 'feat');
  writeFileSync(join(wt.path, 'result.md'), '# result\n');

  const result = mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
});

test('mergeTask refuses a branch that committed result.md', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  writeFileSync(join(wt.path, 'result.md'), '# result\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat with artifact');
  assert.throws(
    () => mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' }),
    /artifact/i,
  );
});

test('mergeTask rebases over a commit that added and then untracked result.md', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  writeFileSync(join(wt.path, 'result.md'), '# result\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat with artifact');
  sh(wt.path, 'rm', '--cached', '-q', 'result.md');
  sh(wt.path, 'commit', '-qm', 'chore: untrack artifact');
  writeFileSync(join(repo, 'b.txt'), 'advanced\n');
  sh(repo, 'add', 'b.txt');
  sh(repo, 'commit', '-qm', 'advance base');

  const result = mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
  assert.equal(readFileSync(join(wt.path, 'result.md'), 'utf8'), '# result\n');
});

test('mergeTask reports conflicts and leaves base untouched', () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'branch change\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'branch change');
  writeFileSync(join(repo, 'a.txt'), 'base change\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'base change');

  const result = mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: false, conflicts: true });
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'base change\n');
});
