import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

function sh(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

test('progress hook appends a note for its worktree task', () => {
  const repo = mkdtempSync(join(tmpdir(), 'orch-hook-'));
  sh(repo, 'init', '-q', '-b', 'dev-ai');
  sh(repo, 'config', 'user.email', 't@t.local');
  sh(repo, 'config', 'user.name', 'tester');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  sh(repo, 'add', '.');
  sh(repo, 'commit', '-qm', 'init');
  mkdirSync(join(repo, '.chorus', 'tasks', 't1'), { recursive: true });
  const wt = join(repo, '.chorus', 'worktrees', 't1');
  sh(repo, 'worktree', 'add', '-q', '-b', 'orch/t1', wt, 'dev-ai');

  const script = join(import.meta.dirname, '..', 'src', 'hooks', 'progress.ts');
  const r = spawnSync(process.execPath, [script], { cwd: wt, input: '{}', encoding: 'utf8' });

  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(join(repo, '.chorus', 'tasks', 't1', 'progress.md'), 'utf8');
  assert.match(text, /orch\/t1/);
  assert.match(text, /init/);
});
