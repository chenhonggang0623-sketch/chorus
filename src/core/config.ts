import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitOrThrow } from './git.ts';

export interface Paths {
  repo: string;
  root: string;
  db: string;
  tasks: string;
  worktrees: string;
  settings: string;
}

export function findRepoRoot(cwd: string = process.cwd()): string {
  return gitOrThrow(cwd, 'rev-parse', '--show-toplevel');
}

export function chorusPaths(repo: string): Paths {
  const root = join(repo, '.chorus');
  return {
    repo,
    root,
    db: join(root, 'state.db'),
    tasks: join(root, 'tasks'),
    worktrees: join(root, 'worktrees'),
    settings: join(root, 'agent-settings.json'),
  };
}

export function ensureChorusDirs(paths: Paths): void {
  for (const dir of [paths.root, paths.tasks, paths.worktrees]) {
    mkdirSync(dir, { recursive: true });
  }
}

export function writeAgentSettings(paths: Paths): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const hookScript = resolve(here, '..', 'hooks', 'progress.ts');
  const settings = {
    permissions: {
      allow: [
        'Edit',
        'Write',
        'Read',
        'Glob',
        'Grep',
        'Bash(git status:*)',
        'Bash(git diff:*)',
        'Bash(git log:*)',
        'Bash(git add:*)',
        'Bash(git commit:*)',
      ],
      deny: ['Bash(git push:*)', 'Bash(git reset --hard:*)', 'Bash(rm -rf:*)'],
    },
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: `node ${JSON.stringify(hookScript)}` }] }],
    },
  };
  writeFileSync(paths.settings, `${JSON.stringify(settings, null, 2)}\n`);
  return paths.settings;
}

export function ensureGitignore(repo: string): void {
  const path = join(repo, '.gitignore');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current.split('\n').some((line) => line.trim() === '.chorus/')) return;
  appendFileSync(path, `${current === '' || current.endsWith('\n') ? '' : '\n'}.chorus/\n`);
}
