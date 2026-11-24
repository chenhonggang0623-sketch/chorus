import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitOrThrow } from './git.ts';
import type { TaskStatus } from './tasks.ts';

export interface PrecheckInput {
  status: TaskStatus;
  auditVerdict: 'PASS' | 'BLOCK' | null;
  dirty: boolean;
}

export interface MergeResult {
  merged: boolean;
  conflicts: boolean;
}

const ARTIFACTS = ['result.md'];

export function precheckMerge(input: PrecheckInput): string[] {
  const errors: string[] = [];
  if (input.status !== 'pass' && input.status !== 'needs-human') {
    errors.push(`task status is ${input.status}, expected pass`);
  }
  if (input.auditVerdict !== 'PASS') {
    errors.push(`audit verdict is ${input.auditVerdict ?? 'missing'}, expected PASS`);
  }
  if (input.dirty) errors.push('worktree has uncommitted changes');
  return errors;
}

export function mergeTask(
  repo: string,
  input: { worktreePath: string; branch: string; base: string },
): MergeResult {
  if (gitOrThrow(input.worktreePath, 'status', '--porcelain', '--untracked-files=no') !== '') {
    throw new Error('worktree is dirty');
  }

  const changed = gitOrThrow(input.worktreePath, 'diff', '--name-only', `${input.base}...HEAD`)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const artifacts = changed.filter((path) => ARTIFACTS.includes(path));
  if (artifacts.length > 0) {
    throw new Error(
      `artifact files must not be committed: ${artifacts.join(', ')}; remove them from the branch (git rm --cached) and commit only code/config`,
    );
  }

  const backups: Array<{ from: string; to: string }> = [];
  for (const artifact of ARTIFACTS) {
    const path = join(input.worktreePath, artifact);
    if (existsSync(path)) {
      const backup = join(input.worktreePath, `.${artifact}.chorus-bak`);
      renameSync(path, backup);
      backups.push({ from: backup, to: path });
    }
  }

  try {
    const rebase = git(input.worktreePath, 'rebase', input.base);
    if (!rebase.ok) {
      git(input.worktreePath, 'rebase', '--abort');
      return { merged: false, conflicts: true };
    }

    const current = gitOrThrow(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    if (current !== input.base) {
      throw new Error(`repo is on ${current}, expected ${input.base}`);
    }

    const merge = git(repo, 'merge', '--no-ff', '-m', `merge ${input.branch}`, input.branch);
    if (!merge.ok) {
      git(repo, 'merge', '--abort');
      return { merged: false, conflicts: true };
    }

    return { merged: true, conflicts: false };
  } finally {
    for (const backup of backups) {
      if (existsSync(backup.from)) renameSync(backup.from, backup.to);
    }
  }
}
