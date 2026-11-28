import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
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

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface BudgetConfig {
  /** Cap for one task's accumulated cost; null means no cap. */
  perTaskUsd: number | null;
  /** Cap for every task started by this server process; null means no cap. */
  perRunUsd: number | null;
  /** warn keeps working and shows a banner; pause stops automatic sessions. */
  onExceed: 'warn' | 'pause';
}

export interface SplitConfig {
  maxBriefs: number;
}

export interface RepoConfig {
  permissionMode: 'acceptEdits' | 'bypassPermissions';
  /** Model passed to every session as `--model`; unset keeps the CLI default. */
  model?: string;
  /** Effort for development sessions; unset keeps the CLI default. */
  effort?: Effort;
  /** Effort for audit sessions; unset keeps the CLI default. */
  auditEffort?: Effort;
  maxConcurrent: number;
  split: SplitConfig;
  budget: BudgetConfig;
  copyToWorktree: string[];
  /** Longest a dev session may run, in minutes; 0 disables the timeout. */
  sessionTimeoutMinutes: number;
  /** Longest an audit session may run, in minutes; 0 disables the timeout. */
  auditTimeoutMinutes: number;
  /** Longest the test command may run, per run, in minutes; 0 disables the timeout. */
  testTimeoutMinutes: number;
}

export const DEFAULT_MAX_CONCURRENT = 3;
export const DEFAULT_MAX_BRIEFS = 4;
export const DEFAULT_SESSION_TIMEOUT_MINUTES = 90;
export const DEFAULT_AUDIT_TIMEOUT_MINUTES = 30;
export const DEFAULT_TEST_TIMEOUT_MINUTES = 30;

function readEffort(value: unknown): Effort | undefined {
  return typeof value === 'string' && (EFFORTS as string[]).includes(value) ? (value as Effort) : undefined;
}

function readModel(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function readPositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;
}

function readNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function readCap(value: unknown): number | null {
  return typeof value === 'number' && value > 0 ? value : null;
}

function readBudget(value: unknown): BudgetConfig {
  const raw = (value ?? {}) as Partial<BudgetConfig>;
  return {
    perTaskUsd: readCap(raw.perTaskUsd),
    perRunUsd: readCap(raw.perRunUsd),
    onExceed: raw.onExceed === 'pause' ? 'pause' : 'warn',
  };
}

export const DEFAULT_CONFIG: RepoConfig = {
  permissionMode: 'bypassPermissions',
  maxConcurrent: DEFAULT_MAX_CONCURRENT,
  split: { maxBriefs: DEFAULT_MAX_BRIEFS },
  budget: { perTaskUsd: null, perRunUsd: null, onExceed: 'warn' },
  copyToWorktree: ['.claude', 'CLAUDE.md', 'AGENTS.md', '.mcp.json', '.env', '.env.local'],
  sessionTimeoutMinutes: DEFAULT_SESSION_TIMEOUT_MINUTES,
  auditTimeoutMinutes: DEFAULT_AUDIT_TIMEOUT_MINUTES,
  testTimeoutMinutes: DEFAULT_TEST_TIMEOUT_MINUTES,
};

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

export function loadRepoConfig(paths: Paths): RepoConfig {
  const path = join(paths.root, 'config.json');
  if (!existsSync(path)) {
    return { ...DEFAULT_CONFIG, copyToWorktree: [...DEFAULT_CONFIG.copyToWorktree] };
  }
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<RepoConfig>;
  return {
    permissionMode: raw.permissionMode === 'acceptEdits' ? 'acceptEdits' : 'bypassPermissions',
    model: readModel(raw.model),
    effort: readEffort(raw.effort),
    auditEffort: readEffort(raw.auditEffort),
    maxConcurrent: readPositiveInt(raw.maxConcurrent, DEFAULT_MAX_CONCURRENT),
    split: { maxBriefs: readPositiveInt(raw.split?.maxBriefs, DEFAULT_MAX_BRIEFS) },
    budget: readBudget(raw.budget),
    copyToWorktree: Array.isArray(raw.copyToWorktree)
      ? raw.copyToWorktree
      : [...DEFAULT_CONFIG.copyToWorktree],
    sessionTimeoutMinutes: readNonNegativeInt(raw.sessionTimeoutMinutes, DEFAULT_SESSION_TIMEOUT_MINUTES),
    auditTimeoutMinutes: readNonNegativeInt(raw.auditTimeoutMinutes, DEFAULT_AUDIT_TIMEOUT_MINUTES),
    testTimeoutMinutes: readNonNegativeInt(raw.testTimeoutMinutes, DEFAULT_TEST_TIMEOUT_MINUTES),
  };
}

export function writeRepoConfigIfMissing(paths: Paths): RepoConfig {
  const path = join(paths.root, 'config.json');
  if (!existsSync(path)) {
    writeFileSync(path, `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`);
  }
  return loadRepoConfig(paths);
}

export function copyRepoFiles(repo: string, dest: string, entries: string[]): void {
  for (const entry of entries) {
    let names: string[];
    if (entry.includes('*')) {
      const pattern = new RegExp(
        `^${entry.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`,
      );
      names = readdirSync(repo).filter((name) => pattern.test(name));
    } else {
      names = existsSync(join(repo, entry)) ? [entry] : [];
    }
    for (const name of names) {
      cpSync(join(repo, name), join(dest, name), {
        recursive: true,
        force: true,
        filter: (src) =>
          !/[\\/]\.claude[\\/]worktrees([\\/]|$)/.test(src) && !/[\\/]\.git([\\/]|$)/.test(src),
      });
    }
  }
}
