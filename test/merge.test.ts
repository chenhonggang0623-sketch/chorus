import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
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
  const errors = precheckMerge({
    status: 'running',
    auditVerdict: null,
    dirty: true,
    auditedHead: 'aaa',
    currentHead: 'bbb',
  });
  assert.equal(errors.length, 4);
  assert.deepEqual(
    precheckMerge({ status: 'pass', auditVerdict: 'PASS', dirty: false, auditedHead: 'aaa', currentHead: 'aaa' }),
    [],
  );
  assert.deepEqual(
    precheckMerge({
      status: 'needs-human',
      auditVerdict: 'PASS',
      dirty: false,
      auditedHead: 'aaa',
      currentHead: 'aaa',
    }),
    [],
  );
});

test('precheckMerge refuses an audit that did not judge HEAD', () => {
  const stale = precheckMerge({
    status: 'pass',
    auditVerdict: 'PASS',
    dirty: false,
    auditedHead: 'aaa',
    currentHead: 'bbb',
  });
  assert.match(stale.join(' '), /re-audit before merging/);
  const legacy = precheckMerge({
    status: 'pass',
    auditVerdict: 'PASS',
    dirty: false,
    auditedHead: null,
    currentHead: 'bbb',
  });
  assert.match(legacy.join(' '), /not bound to a commit/);
});

test('precheckMerge refuses an audit that ran under another policy', () => {
  const stale = precheckMerge({
    status: 'pass',
    auditVerdict: 'PASS',
    dirty: false,
    auditedHead: 'aaa',
    currentHead: 'aaa',
    auditedPolicy: 'old',
    currentPolicy: 'new',
  });
  assert.match(stale.join(' '), /re-audit before merging/);
  // A legacy record has no policy digest; it is a warning, not a blocker.
  const legacy = precheckMerge({
    status: 'pass',
    auditVerdict: 'PASS',
    dirty: false,
    auditedHead: 'aaa',
    currentHead: 'aaa',
    auditedPolicy: null,
    currentPolicy: 'new',
  });
  assert.deepEqual(legacy, []);
});

test('mergeTask merges a clean branch with --no-ff', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');

  const result = await mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
  assert.match(readFileSync(join(repo, 'a.txt'), 'utf8'), /feature/);
  assert.equal(sh(repo, 'rev-list', '--merges', '--count', 'HEAD'), '1');
});

test('mergeTask refuses tracked but uncommitted changes', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\ndirty\n');
  await assert.rejects(
    mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' }),
    /dirty/i,
  );
});

test('mergeTask ignores an untracked result.md artifact', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', 'a.txt');
  sh(wt.path, 'commit', '-qm', 'feat');
  writeFileSync(join(wt.path, 'result.md'), '# result\n');

  const result = await mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
});

test('mergeTask refuses a branch that committed result.md', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  writeFileSync(join(wt.path, 'result.md'), '# result\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat with artifact');
  await assert.rejects(
    mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' }),
    /artifact/i,
  );
});

test('mergeTask rebases over a commit that added and then untracked result.md', async () => {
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

  const result = await mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: true, conflicts: false });
  assert.equal(readFileSync(join(wt.path, 'result.md'), 'utf8'), '# result\n');
});

test('mergeTask reports conflicts and leaves base untouched', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'branch change\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'branch change');
  writeFileSync(join(repo, 'a.txt'), 'base change\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'base change');

  const result = await mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai' });

  assert.deepEqual(result, { merged: false, conflicts: true });
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'base change\n');
});

test('tests that fail after the rebase block the merge and restore the branch', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');
  const branchHead = sh(wt.path, 'rev-parse', 'HEAD');
  writeFileSync(join(repo, 'break.txt'), 'break\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'advance base');
  const baseHead = sh(repo, 'rev-parse', 'HEAD');

  const result = await mergeTask(repo, {
    worktreePath: wt.path,
    branch: 'orch/t1',
    base: 'dev-ai',
    testCommand: 'test ! -f break.txt',
  });

  assert.equal(result.merged, false);
  assert.equal(result.testFailed, true);
  assert.match(result.testTail ?? '', /FAIL|test !/);
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), baseHead);
  assert.equal(sh(wt.path, 'rev-parse', 'HEAD'), branchHead);
  assert.match(readFileSync(join(wt.path, 'a.txt'), 'utf8'), /feature/);
});

test('tests that pass after the rebase still merge', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');
  writeFileSync(join(repo, 'harmless.txt'), 'ok\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'advance base');

  const result = await mergeTask(repo, {
    worktreePath: wt.path,
    branch: 'orch/t1',
    base: 'dev-ai',
    testCommand: 'test -f harmless.txt',
  });

  assert.deepEqual(result, { merged: true, conflicts: false });
});

test('a base that moves during the post-rebase tests blocks the merge', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');
  const branchHead = sh(wt.path, 'rev-parse', 'HEAD');

  const result = await mergeTask(repo, {
    worktreePath: wt.path,
    branch: 'orch/t1',
    base: 'dev-ai',
    testCommand: `git -C ${repo} commit --allow-empty -qm 'advance during test'`,
  });

  assert.equal(result.merged, false);
  assert.equal(result.baseMoved, true);
  assert.equal(sh(wt.path, 'rev-parse', 'HEAD'), branchHead);
});

test('a branch with no commits is refused instead of "already up to date"', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  await assert.rejects(
    mergeTask(repo, { worktreePath: wt.path, branch: 'orch/t1', base: 'dev-ai', testCommand: 'true' }),
    /no commits/,
  );
  assert.equal(sh(repo, 'rev-list', '--merges', '--count', 'HEAD'), '0');
});

test('a rename cannot hide a deletion outside the allowed paths', async () => {
  const repo = makeRepo();
  mkdirSync(join(repo, 'lib'), { recursive: true });
  writeFileSync(join(repo, 'lib', 'old.ts'), 'export const x = 1;\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'base lib');
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  mkdirSync(join(wt.path, 'src'), { recursive: true });
  sh(wt.path, 'mv', 'lib/old.ts', 'src/new.ts');
  sh(wt.path, 'commit', '-qm', 'move it');
  // With rename detection the diff lists only src/new.ts; --no-renames also lists
  // the deleted lib/old.ts, which is outside the whitelist.
  await assert.rejects(
    mergeTask(repo, {
      worktreePath: wt.path,
      branch: 'orch/t1',
      base: 'dev-ai',
      allowedPaths: ['src/**'],
    }),
    /outside allowed paths/,
  );
  assert.equal(sh(repo, 'rev-list', '--merges', '--count', 'HEAD'), '0');
});

test('test artifacts left untracked do not block the merge', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  mkdirSync(join(wt.path, 'src'), { recursive: true });
  writeFileSync(join(wt.path, 'src', 'a.ts'), 'export {};\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');
  // e.g. a coverage report the test command produced
  writeFileSync(join(wt.path, 'coverage.txt'), 'scratch\n');
  const result = await mergeTask(repo, {
    worktreePath: wt.path,
    branch: 'orch/t1',
    base: 'dev-ai',
    allowedPaths: ['src/**'],
  });
  assert.deepEqual(result, { merged: true, conflicts: false });
});

test('the merge-side gate refuses changes outside the allowed paths', async () => {
  const repo = makeRepo();
  const root = mkdtempSync(join(tmpdir(), 'orch-root-'));
  const wt = createWorktree(repo, { taskId: 't1', branch: 'orch/t1', base: 'dev-ai', root });
  writeFileSync(join(wt.path, 'a.txt'), 'base\nfeature\n');
  sh(wt.path, 'add', '.');
  sh(wt.path, 'commit', '-qm', 'feat');
  const baseHead = sh(repo, 'rev-parse', 'HEAD');

  await assert.rejects(
    mergeTask(repo, {
      worktreePath: wt.path,
      branch: 'orch/t1',
      base: 'dev-ai',
      allowedPaths: ['lib/**'],
    }),
    /outside allowed paths/,
  );
  assert.equal(sh(repo, 'rev-parse', 'HEAD'), baseHead);
});
