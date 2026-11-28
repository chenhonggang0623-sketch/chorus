function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** Supports **, * and ?. A double star followed by a slash matches zero or more directories. */
export function globToRegExp(glob: string): RegExp {
  const g = normalize(glob).replace(/\/+$/, '');
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`);
}

/** True when a repository-relative path is covered by the task's allowed paths. */
export function isAllowedPath(file: string, allowedPaths: string[]): boolean {
  const f = normalize(file);
  for (const entry of allowedPaths) {
    const e = normalize(entry);
    if (!/[*?]/.test(e)) {
      const dir = e.replace(/\/+$/, '');
      if (f === dir || f.startsWith(`${dir}/`)) return true;
    } else if (globToRegExp(e).test(f)) {
      return true;
    }
  }
  return false;
}

/** The subset of changed files that the task was not allowed to touch. */
export function outOfScopePaths(changed: string[], allowedPaths: string[]): string[] {
  return changed.filter((path) => !isAllowedPath(path, allowedPaths));
}

/** Files the pipeline itself leaves in a worktree; they never count as out of scope. */
const WORKTREE_ARTIFACTS = ['result.md', '.result.md.chorus-bak'];

/** Untracked paths reported by `git status --porcelain` that fall outside the whitelist. */
export function untrackedOutside(porcelain: string, allowedPaths: string[]): string[] {
  return porcelain
    .split('\n')
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3).trim().replace(/^"|"$/g, ''))
    .filter((path) => path.length > 0 && !WORKTREE_ARTIFACTS.includes(path))
    .filter((path) => !isAllowedPath(path, allowedPaths));
}
