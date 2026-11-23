import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gitOrThrow } from './git.ts';

export interface WorktreeInfo {
  path: string;
  branch: string;
  base: string;
}

export function createWorktree(
  repo: string,
  options: { taskId: string; branch: string; base: string; root: string },
): WorktreeInfo {
  const path = join(options.root, 'worktrees', options.taskId);
  mkdirSync(join(options.root, 'worktrees'), { recursive: true });
  gitOrThrow(repo, 'worktree', 'add', '-b', options.branch, path, options.base);
  return { path, branch: options.branch, base: options.base };
}
