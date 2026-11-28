import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { git, gitOrThrow } from './git.ts';
import { runTestCommand } from './runner.ts';
import { outOfScopePaths } from './scope.ts';
import type { TaskStatus } from './tasks.ts';

export interface PrecheckInput {
  status: TaskStatus;
  auditVerdict: 'PASS' | 'BLOCK' | null;
  dirty: boolean;
}

export interface MergeInput {
  worktreePath: string;
  branch: string;
  base: string;
  /** When given, the tests are re-run after the rebase and before the merge. */
  testCommand?: string;
  /** Test log path, usually .chorus/tasks/<id>/test.log. */
  testLogPath?: string;
  /** When given, a second check that nothing outside the task's allowed paths changed. */
  allowedPaths?: string[];
  testTimeoutMs?: number;
}

export interface MergeResult {
  merged: boolean;
  conflicts: boolean;
  testFailed?: boolean;
  testTail?: string;
  /** The base branch advanced while the post-rebase tests ran; nothing was merged. */
  baseMoved?: boolean;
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

function restoreBranch(worktreePath: string, head: string): void {
  // --keep rather than --hard: the worktree was clean on entry, and untracked
  // files (result.md, its backup) must survive the rollback.
  const reset = git(worktreePath, 'reset', '--keep', head);
  if (!reset.ok) {
    throw new Error(`the branch could not be restored after a failed post-rebase check: ${reset.stderr}`);
  }
}

export async function mergeTask(repo: string, input: MergeInput): Promise<MergeResult> {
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

  if (input.allowedPaths && input.allowedPaths.length > 0) {
    const outside = outOfScopePaths(changed, input.allowedPaths);
    if (outside.length > 0) {
      throw new Error(`changes outside allowed paths: ${outside.join(', ')}`);
    }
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
    const headBeforeRebase = gitOrThrow(input.worktreePath, 'rev-parse', 'HEAD');
    const baseBefore = git(input.worktreePath, 'rev-parse', input.base);

    const rebase = git(input.worktreePath, 'rebase', input.base);
    if (!rebase.ok) {
      git(input.worktreePath, 'rebase', '--abort');
      return { merged: false, conflicts: true };
    }

    if (input.testCommand) {
      const test = await runTestCommand({
        cwd: input.worktreePath,
        command: input.testCommand,
        logPath: input.testLogPath ?? join(input.worktreePath, '.chorus-merge-test.log'),
        head: headBeforeRebase,
        timeoutMs: input.testTimeoutMs,
      });
      if (!test.ok) {
        restoreBranch(input.worktreePath, headBeforeRebase);
        return { merged: false, conflicts: false, testFailed: true, testTail: test.tail };
      }
      const baseAfter = git(input.worktreePath, 'rev-parse', input.base);
      if (baseBefore.ok && baseAfter.ok && baseBefore.stdout !== baseAfter.stdout) {
        restoreBranch(input.worktreePath, headBeforeRebase);
        return { merged: false, conflicts: false, baseMoved: true, testTail: test.tail };
      }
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
