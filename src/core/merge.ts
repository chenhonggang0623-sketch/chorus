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

export function precheckMerge(input: PrecheckInput): string[] {
  const errors: string[] = [];
  if (input.status !== 'pass') errors.push(`task status is ${input.status}, expected pass`);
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
  if (gitOrThrow(input.worktreePath, 'status', '--porcelain') !== '') {
    throw new Error('worktree is dirty');
  }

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
}
