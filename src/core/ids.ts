import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

/** Thrown for client input that is structurally invalid; HTTP handlers map it to 400. */
export class BadInput extends Error {}

/** Task ids are user-visible slugs and double as directory names. */
export const TASK_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function assertTaskId(raw: string): string {
  if (!TASK_ID_RE.test(raw)) throw new BadInput(`invalid task id: ${raw}`);
  return raw;
}

/** Resolve a task directory and prove it stayed under the tasks root. */
export function taskDirIn(root: string, raw: string): string {
  const id = assertTaskId(raw);
  const base = resolve(root);
  const dir = resolve(join(base, id));
  if (!dir.startsWith(`${base}${sep}`)) throw new BadInput(`invalid task id: ${raw}`);
  return dir;
}

/** Resolve a repository-relative file, refusing absolute paths, escapes and symlink escapes. */
export function repoFileIn(repo: string, rel: string): string {
  if (rel.trim() === '' || isAbsolute(rel)) throw new BadInput('file must be a repository-relative path');
  const root = resolve(repo);
  const realRoot = existsSync(root) ? realpathSync(root) : root;
  const abs = resolve(root, rel);
  if (!abs.startsWith(`${root}${sep}`)) throw new BadInput('file escapes the repository');
  // A symlink inside the repository can still point outside it; judge the target.
  if (existsSync(abs)) {
    const real = realpathSync(abs);
    if (real !== realRoot && !real.startsWith(`${realRoot}${sep}`)) {
      throw new BadInput('file escapes the repository');
    }
  }
  return abs;
}
