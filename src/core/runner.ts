import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';

export interface StreamEvent {
  type: string;
  sessionId: string | null;
  result: string | null;
  costUsd: number | null;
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
