import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from 'node:fs';

export interface Lock {
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function acquireLock(path: string): Lock {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, ts: new Date().toISOString() }));
      closeSync(fd);
      return {
        release(): void {
          try {
            unlinkSync(path);
          } catch {
            // already gone
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      let holder = 0;
      try {
        holder = (JSON.parse(readFileSync(path, 'utf8')) as { pid?: number }).pid ?? 0;
      } catch {
        // unreadable lock counts as stale
      }
      if (holder !== 0 && pidAlive(holder)) {
        throw new Error(`task is locked by pid ${holder}`);
      }
      try {
        unlinkSync(path);
      } catch {
        // raced with another process
      }
    }
  }
  throw new Error(`could not acquire lock: ${path}`);
}
