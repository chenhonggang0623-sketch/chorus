import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

export interface ServeState {
  pid: number;
  port: number;
  host: string;
  startedAt: string;
}

export function writeServeState(path: string, state: ServeState): void {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

export function readServeState(path: string): ServeState | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<ServeState>;
    if (typeof raw.pid !== 'number' || typeof raw.port !== 'number') return null;
    return {
      pid: raw.pid,
      port: raw.port,
      host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
    };
  } catch {
    return null;
  }
}

export function removeServeState(path: string): void {
  if (existsSync(path)) unlinkSync(path);
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else; treat it as alive
    // like lock.ts does, so we never declare a live session dead.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface StopResult {
  stopped: boolean;
  pid?: number;
  reason?: string;
}

/** SIGTERM the server recorded in the state file; the server kills its sessions on the way out. */
export async function stopServe(path: string, waitMs = 3000): Promise<StopResult> {
  const state = readServeState(path);
  if (!state) return { stopped: false, reason: 'no serve state file; is the console running?' };
  if (!isAlive(state.pid)) {
    removeServeState(path);
    return { stopped: false, pid: state.pid, reason: 'recorded pid is not running; cleared the stale state file' };
  }

  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (err) {
    return { stopped: false, pid: state.pid, reason: (err as Error).message };
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!isAlive(state.pid)) {
      removeServeState(path);
      return { stopped: true, pid: state.pid };
    }
  }
  return { stopped: false, pid: state.pid, reason: `pid ${state.pid} is still alive after SIGTERM` };
}
