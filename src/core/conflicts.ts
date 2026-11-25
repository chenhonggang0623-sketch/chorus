/** Two task path whitelists must not overlap: a shared file cannot be edited twice in parallel. */

function staticPrefix(pattern: string): string {
  const star = pattern.indexOf('*');
  const prefix = star === -1 ? pattern : pattern.slice(0, star);
  return prefix.replace(/\/+$/, '');
}

function covers(a: string, b: string): boolean {
  if (a === '') return true;
  if (a === b) return true;
  return b.startsWith(`${a}/`);
}

export function pathsOverlap(a: string, b: string): boolean {
  const pa = staticPrefix(a.trim());
  const pb = staticPrefix(b.trim());
  return covers(pa, pb) || covers(pb, pa);
}

export interface Conflict {
  tasks: [string, string];
  paths: [string, string];
}

export function findConflicts(
  tasks: Array<{ id: string; allowedPaths: string[] }>,
): Conflict[] {
  const conflicts: Conflict[] = [];
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      for (const a of tasks[i].allowedPaths) {
        for (const b of tasks[j].allowedPaths) {
          if (pathsOverlap(a, b)) conflicts.push({ tasks: [tasks[i].id, tasks[j].id], paths: [a, b] });
        }
      }
    }
  }
  return conflicts;
}

export function describeConflicts(conflicts: Conflict[]): string {
  return conflicts
    .map((c) => `${c.tasks[0]} <-> ${c.tasks[1]}: ${c.paths[0]} overlaps ${c.paths[1]}`)
    .join('\n');
}
