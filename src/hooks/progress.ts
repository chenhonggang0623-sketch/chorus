import { appendFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

function run(args: string[], cwd: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

const cwd = process.cwd();
if (!/[\\/]\.chorus[\\/]worktrees[\\/][^\\/]+$/.test(cwd)) {
  process.exit(0);
}

const taskId = cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'unknown';
const chorusRoot = resolve(cwd, '..', '..');
const repo = resolve(chorusRoot, '..');
const taskDir = join(repo, '.chorus', 'tasks', taskId);
mkdirSync(taskDir, { recursive: true });

const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
const head = run(['log', '-1', '--format=%h %s'], cwd);
const dirty = run(['status', '--porcelain'], cwd) !== '';
const note = `\n## ${new Date().toISOString()}\n- branch: ${branch}\n- head: ${head}\n- dirty: ${dirty ? 'yes' : 'no'}\n`;
appendFileSync(join(taskDir, 'progress.md'), note);
process.exit(0);
