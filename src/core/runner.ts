import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';

export interface StreamEvent {
  type: string;
  sessionId: string | null;
  result: string | null;
  costUsd: number | null;
  durationMs: number | null;
}

export function parseStreamEvent(line: string): StreamEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.type !== 'string') return null;
    return {
      type: obj.type,
      sessionId: typeof obj.session_id === 'string' ? obj.session_id : null,
      result: typeof obj.result === 'string' ? obj.result : null,
      costUsd: typeof obj.total_cost_usd === 'number' ? obj.total_cost_usd : null,
      durationMs: typeof obj.duration_ms === 'number' ? obj.duration_ms : null,
    };
  } catch {
    return null;
  }
}

export function spawnDetached(input: {
  bin: string;
  args: string[];
  cwd: string;
  logPath: string;
}): number {
  const fd = openSync(input.logPath, 'a');
  // Not detached: a new session (nohup/setsid) loses keychain auth on macOS and
  // the child fails with "Not logged in". Orphaned children keep the session.
  const child = spawn(input.bin, input.args, {
    cwd: input.cwd,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  closeSync(fd);
  return child.pid ?? 0;
}

/** Run the brief's test command in the worktree; returns whether it exited clean. */
export function runTestCommand(input: {
  cwd: string;
  command: string;
  logPath: string;
  timeoutMs?: number;
}): { ok: boolean; exitCode: number | null; tail: string } {
  const fd = openSync(input.logPath, 'a');
  writeFileSync(fd, `\n===== ${new Date().toISOString()} ${input.command}\n`);
  const child = spawnSync('sh', ['-c', input.command], {
    cwd: input.cwd,
    stdio: ['ignore', fd, fd],
    timeout: input.timeoutMs ?? 30 * 60 * 1000,
    encoding: 'utf8',
  });
  closeSync(fd);
  const output = existsSync(input.logPath) ? readFileSync(input.logPath, 'utf8') : '';
  const lines = output.trimEnd().split('\n');
  return {
    ok: child.status === 0,
    exitCode: child.status,
    tail: lines.slice(-80).join('\n'),
  };
}

export async function waitForSessionId(logPath: string, timeoutMs: number): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(logPath)) {
      for (const line of readFileSync(logPath, 'utf8').split('\n')) {
        const event = parseStreamEvent(line);
        if (event?.sessionId) return event.sessionId;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}
