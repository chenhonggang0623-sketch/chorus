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

    // timeoutMs 0 disables the timeout.
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGTERM');
            const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
            hard.unref();
          }, timeoutMs)
        : undefined;

    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const marker = openSync(input.logPath, 'a');
      if (timedOut) writeFileSync(marker, `# TIMEOUT after ${timeoutMs}ms\n`);
      writeFileSync(marker, `# EXIT ${code ?? 'signal'}\n`);
      closeSync(marker);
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

export interface RunMarker {
  ts: string;
  head: string;
  command: string;
}

export interface RunSegment {
  marker: RunMarker;
  /** Everything the run wrote after its marker, trimmed. */
  body: string;
}

function parseMarker(line: string): RunMarker | null {
  if (!line.startsWith(RUN_MARKER_PREFIX)) return null;
  const parts = line.slice(RUN_MARKER_PREFIX.length).split(' ');
  const ts = parts[0] ?? '';
  const head = (parts[1] ?? '').replace(/^head=/, '') || 'none';
  return { ts, head, command: parts.slice(2).join(' ') };
}

/** Every run marker in the log, oldest first. */
export function runMarkers(logPath: string): RunMarker[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .map(parseMarker)
    .filter((marker): marker is RunMarker => marker !== null);
}

/** The runs in the log, each with the output it produced. */
export function runSegments(logPath: string): RunSegment[] {
  if (!existsSync(logPath)) return [];
  const lines = readFileSync(logPath, 'utf8').split('\n');
  const segments: RunSegment[] = [];
  let current: { marker: RunMarker; body: string[] } | null = null;
  for (const line of lines) {
    const marker = parseMarker(line);
    if (marker) {
      if (current) segments.push({ marker: current.marker, body: current.body.join('\n').trimEnd() });
      current = { marker, body: [] };
    } else if (current) {
      current.body.push(line);
    }
  }
  if (current) segments.push({ marker: current.marker, body: current.body.join('\n').trimEnd() });
  return segments;
}

export function lastRunSegment(logPath: string): RunSegment | null {
  const segments = runSegments(logPath);
  return segments.at(-1) ?? null;
}

function segmentOutcome(body: string): 'passed' | 'failed' | 'timed out' {
  if (/# TIMEOUT/.test(body)) return 'timed out';
  const exit = body.match(/# EXIT (\S+)/);
  return exit && exit[1] === '0' ? 'passed' : 'failed';
}

/** One-line summary of the runs before the last one, for the audit prompt. */
export function runsSummary(logPath: string): string {
  const earlier = runSegments(logPath).slice(0, -1);
  if (earlier.length === 0) return 'no earlier runs';
  const counts = { passed: 0, failed: 0, 'timed out': 0 };
  for (const segment of earlier) counts[segmentOutcome(segment.body)] += 1;
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([outcome, count]) => `${count} ${outcome}`);
  return `${earlier.length} earlier run(s): ${parts.join(', ')}`;
}

/** Tail of any log, bounded by lines and bytes. */
export function readTail(path: string, maxLines = 120, maxBytes = 64 * 1024): string {
  if (!existsSync(path)) return '';
  const buf = readFileSync(path);
  const slice = buf.subarray(Math.max(0, buf.length - maxBytes)).toString('utf8');
  return slice.trimEnd().split('\n').slice(-maxLines).join('\n');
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
