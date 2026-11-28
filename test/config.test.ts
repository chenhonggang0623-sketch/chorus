import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chorusPaths,
  copyRepoFiles,
  loadRepoConfig,
  writeRepoConfigIfMissing,
} from '../src/core/config.ts';

function tmpRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'chorus-cfg-'));
  mkdirSync(join(repo, '.chorus'), { recursive: true });
  return repo;
}

test('writeRepoConfigIfMissing defaults to bypassPermissions with a copy list', () => {
  const repo = tmpRepo();
  const paths = chorusPaths(repo);
  const config = writeRepoConfigIfMissing(paths);
  assert.equal(config.permissionMode, 'bypassPermissions');
  assert.ok(config.copyToWorktree.includes('.claude'));
  assert.ok(config.copyToWorktree.includes('CLAUDE.md'));
  const onDisk = JSON.parse(readFileSync(join(repo, '.chorus', 'config.json'), 'utf8'));
  assert.equal(onDisk.permissionMode, 'bypassPermissions');
});

test('writeRepoConfigIfMissing keeps an existing file', () => {
  const repo = tmpRepo();
  const paths = chorusPaths(repo);
  writeFileSync(
    join(repo, '.chorus', 'config.json'),
    JSON.stringify({ permissionMode: 'acceptEdits', copyToWorktree: [] }),
  );
  const config = loadRepoConfig(paths);
  assert.equal(config.permissionMode, 'acceptEdits');
  assert.deepEqual(config.copyToWorktree, []);
});

test('loadRepoConfig reads the model and the two effort levels', () => {
  const repo = tmpRepo();
  const paths = chorusPaths(repo);
  writeFileSync(
    join(repo, '.chorus', 'config.json'),
    JSON.stringify({
      permissionMode: 'bypassPermissions',
      model: 'group/ocg',
      effort: 'high',
      auditEffort: 'xhigh',
      copyToWorktree: [],
    }),
  );
  const config = loadRepoConfig(paths);
  assert.equal(config.model, 'group/ocg');
  assert.equal(config.effort, 'high');
  assert.equal(config.auditEffort, 'xhigh');
});

test('loadRepoConfig defaults the timeouts and accepts zero as "no timeout"', () => {
  const repo = tmpRepo();
  const paths = chorusPaths(repo);
  const configPath = join(repo, '.chorus', 'config.json');

  writeFileSync(configPath, JSON.stringify({ copyToWorktree: [] }));
  const defaults = loadRepoConfig(paths);
  assert.equal(defaults.sessionTimeoutMinutes, 90);
  assert.equal(defaults.auditTimeoutMinutes, 30);

  assert.equal(defaults.testTimeoutMinutes, 30);

  writeFileSync(
    configPath,
    JSON.stringify({ sessionTimeoutMinutes: 0, auditTimeoutMinutes: 15, testTimeoutMinutes: 0 }),
  );
  const custom = loadRepoConfig(paths);
  assert.equal(custom.sessionTimeoutMinutes, 0);
  assert.equal(custom.auditTimeoutMinutes, 15);
  assert.equal(custom.testTimeoutMinutes, 0);

  writeFileSync(configPath, JSON.stringify({ sessionTimeoutMinutes: -1, auditTimeoutMinutes: 'x' }));
  const invalid = loadRepoConfig(paths);
  assert.equal(invalid.sessionTimeoutMinutes, 90);
  assert.equal(invalid.auditTimeoutMinutes, 30);
});

test('loadRepoConfig drops an unknown effort and a blank model', () => {
  const repo = tmpRepo();
  const paths = chorusPaths(repo);
  writeFileSync(
    join(repo, '.chorus', 'config.json'),
    JSON.stringify({ model: '   ', effort: 'extreme', auditEffort: 'max', copyToWorktree: [] }),
  );
  const config = loadRepoConfig(paths);
  assert.equal(config.model, undefined);
  assert.equal(config.effort, undefined);
  assert.equal(config.auditEffort, 'max');
});

test('copyRepoFiles copies .claude and CLAUDE.md but not .claude/worktrees', () => {
  const repo = tmpRepo();
  const dest = mkdtempSync(join(tmpdir(), 'chorus-wt-'));
  mkdirSync(join(repo, '.claude', 'skills', 'foo'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'skills', 'foo', 'SKILL.md'), 'skill\n');
  mkdirSync(join(repo, '.claude', 'worktrees', 'old'), { recursive: true });
  writeFileSync(join(repo, '.claude', 'worktrees', 'old', 'x'), 'x\n');
  writeFileSync(join(repo, 'CLAUDE.md'), 'rules\n');
  writeFileSync(join(repo, '.mcp.json'), '{"mcpServers":{}}\n');
  writeFileSync(join(repo, '.env'), 'A=1\n');

  copyRepoFiles(repo, dest, ['.claude', 'CLAUDE.md', '.mcp.json', '.env']);

  assert.equal(readFileSync(join(dest, '.claude', 'skills', 'foo', 'SKILL.md'), 'utf8'), 'skill\n');
  assert.equal(readFileSync(join(dest, 'CLAUDE.md'), 'utf8'), 'rules\n');
  assert.equal(readFileSync(join(dest, '.mcp.json'), 'utf8'), '{"mcpServers":{}}\n');
  assert.equal(readFileSync(join(dest, '.env'), 'utf8'), 'A=1\n');
  assert.equal(existsSync(join(dest, '.claude', 'worktrees')), false);
});
