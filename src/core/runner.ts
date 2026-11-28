import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';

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

export interface TestRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  tail: string;
}

/** Prefix of every run marker the server appends to a test log. */
export const RUN_MARKER_PREFIX = '===== RUN ';

/** Run the brief's test command in the worktree; resolves, never rejects. */
export function runTestCommand(input: {
  cwd: string;
  command: string;
  logPath: string;
  /** HEAD sha at the moment the run starts; audited for freshness later. */
  head?: string;
  timeoutMs?: number;
  tailLines?: number;
}): Promise<TestRunResult> {
  const start = existsSync(input.logPath) ? statSync(input.logPath).size : 0;
  const timeoutMs = input.timeoutMs ?? 30 * 60 * 1000;
  const fd = openSync(input.logPath, 'a');
  writeFileSync(fd, `\n${RUN_MARKER_PREFIX}${new Date().toISOString()} head=${input.head ?? 'none'} ${input.command}\n`);

  return new Promise<TestRunResult>((resolve) => {
    let timedOut = false;
    const child = spawn('sh', ['-c', input.command], {
      cwd: input.cwd,
      stdio: ['ignore', fd, fd],
    });
    closeSync(fd); // the child holds its own descriptor now

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
      hard.unref();
    }, timeoutMs);

    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (timedOut) {
        const marker = openSync(input.logPath, 'a');
        writeFileSync(marker, `# TIMEOUT after ${timeoutMs}ms\n`);
        closeSync(marker);
      }
      const buf = readFileSync(input.logPath);
      const segment = buf.subarray(Math.min(start, buf.length)).toString('utf8');
      const lines = segment.trimEnd().split('\n');
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code,
        timedOut,
        tail: lines.slice(-(input.tailLines ?? 80)).join('\n'),
      });
    };

    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
  });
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
