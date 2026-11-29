import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseBrief } from '../core/brief.ts';
import {
  MAX_LAUNCH_ATTEMPTS,
  bumpIntentAttempts,
  clearIntent,
  listIntents,
} from '../core/intents.ts';
import { handleAuditExit, handleDevExit, startDevSession, type SessionKind } from '../core/orchestrator.ts';
import { appendEvent, canTransition, getTask, transition } from '../core/tasks.ts';
import type { ServerDeps } from './app.ts';
import { isAlive } from './pidfile.ts';

interface PidFile {
  pid: number;
  kind: SessionKind;
  bin: string;
  startedAt: string;
}

/** A session from a previous server process that is still running and was taken over. */
export interface Orphan {
  id: string;
  pid: number;
  kind: SessionKind;
  startedAt: string;
  /** Binary recorded when the session started; used to detect pid reuse later. */
  bin: string;
}

function readPidFile(path: string): PidFile | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<PidFile>;
    if (typeof raw.pid !== 'number' || (raw.kind !== 'dev' && raw.kind !== 'audit')) return null;
    return {
      pid: raw.pid,
      kind: raw.kind,
      bin: typeof raw.bin === 'string' ? raw.bin : '',
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function commandOf(pid: number): string {
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout ?? '').trim() : '';
}

function removePidFile(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
}

function needsHuman(deps: ServerDeps, id: string, reason: string, pid?: number): void {
  try {
    const row = getTask(deps.db, id);
    if (canTransition(row.status, 'needs-human')) transition(deps.db, id, 'needs-human');
    appendEvent(deps.db, id, reason, pid === undefined ? undefined : { pid });
  } catch {
    // task row may be gone; nothing to recover
  }
}

/**
 * Startup pass: adopt the sessions a killed server left behind, send everything
 * else that claims to be running to needs-human. A live process whose command does
 * not match the recorded binary is treated as pid reuse and never killed.
 */
export function reconcileTasks(deps: ServerDeps): Orphan[] {
  // Storage says open/ended; only a derived running/auditing task needs reconciling.
  const open = deps.db
    .prepare("SELECT id FROM tasks WHERE status = 'open'")
    .all() as Array<{ id: string }>;
  const rows = open.filter((row) => {
    const status = getTask(deps.db, row.id).status;
    return status === 'running' || status === 'auditing';
  });
  const orphans: Orphan[] = [];
  for (const row of rows) {
    const pidPath = join(deps.taskDir, row.id, 'session.pid');
    const pidFile = readPidFile(pidPath);
    if (!pidFile) {
      needsHuman(deps, row.id, 'recovered:no-pid');
      continue;
    }
    if (!isAlive(pidFile.pid)) {
      removePidFile(pidPath);
      needsHuman(deps, row.id, 'recovered:exited', pidFile.pid);
      continue;
    }
    if (pidFile.bin === '' || !commandOf(pidFile.pid).includes(basename(pidFile.bin))) {
      needsHuman(deps, row.id, 'recovered:pid-reused', pidFile.pid);
      continue;
    }
    deps.registry.adopt(row.id, pidFile.pid, pidFile.kind, pidFile.startedAt);
    appendEvent(deps.db, row.id, 'recovered:adopted', { pid: pidFile.pid });
    orphans.push({
      id: row.id,
      pid: pidFile.pid,
      kind: pidFile.kind,
      startedAt: pidFile.startedAt,
      bin: pidFile.bin,
    });
  }
  return orphans;
}

/**
 * Replay the launch intents a killed process left behind. An intent means the task
 * moved to its working status but the child was never spawned (or its pid was never
 * recorded). Replaying re-runs the launch; the attempt counter moves before the
 * spawn, so a launch that keeps crashing is abandoned to needs-human instead of
 * looping forever. Audit launches are not replayed: an audit needs the diff and a
 * fresh test run rebuilt around it, so a human decides rather than automate a
 * possibly stale judgment.
 *
 * Runs after reconcileTasks, which has already handled any child that does exist.
 */
export function replayLaunchIntents(deps: ServerDeps): void {
  for (const intent of listIntents(deps.db)) {
    const { taskId, kind } = intent;
    // A session is already tracked for this task (adopted, or started by a
    // foreground CLI since the intent was written): the intent is stale.
    if (deps.registry.isRunning(taskId)) {
      clearIntent(deps.db, taskId, kind);
      appendEvent(deps.db, taskId, 'launch:stale', { kind });
      continue;
    }
    if (intent.attempts >= MAX_LAUNCH_ATTEMPTS) {
      needsHuman(deps, taskId, 'launch:abandoned');
      clearIntent(deps.db, taskId, kind);
      continue;
    }
    if (kind === 'audit') {
      needsHuman(deps, taskId, 'launch:audit-abandoned');
      clearIntent(deps.db, taskId, kind);
      continue;
    }

    const briefPath = join(deps.taskDir, taskId, 'brief.md');
    if (!existsSync(briefPath)) {
      needsHuman(deps, taskId, 'launch:no-brief');
      clearIntent(deps.db, taskId, kind);
      continue;
    }

    // Count before spawning: a crash during this very replay must still move the
    // counter, or the next startup would retry forever.
    const attempt = bumpIntentAttempts(deps.db, taskId, kind);
    try {
      const row = getTask(deps.db, taskId);
      const brief = parseBrief(readFileSync(briefPath, 'utf8'));
      const { pid } = startDevSession(deps, { id: taskId, brief, branch: row.branch });
      if (pid > 0) {
        clearIntent(deps.db, taskId, kind);
        appendEvent(deps.db, taskId, 'launch:replayed', { attempt });
      } else {
        appendEvent(deps.db, taskId, 'launch:replay-failed', { attempt });
      }
    } catch (err) {
      needsHuman(deps, taskId, 'launch:abandoned');
      clearIntent(deps.db, taskId, kind);
      appendEvent(deps.db, taskId, 'launch:replay-error', { attempt, error: (err as Error).message });
    }
  }
}

/** Re-run the exit pipeline for an adopted session whose process has ended. */
function finishOrphan(deps: ServerDeps, orphan: Orphan): void {
  const pidPath = join(deps.taskDir, orphan.id, 'session.pid');
  removePidFile(pidPath);

  let row;
  try {
    row = getTask(deps.db, orphan.id);
  } catch {
    deps.registry.detachIf(orphan.id, orphan.pid);
    return;
  }
  if (row.status !== 'running' && row.status !== 'auditing') {
    deps.registry.detachIf(orphan.id, orphan.pid);
    return;
  }

  const briefPath = join(deps.taskDir, orphan.id, 'brief.md');
  if (!existsSync(briefPath)) {
    needsHuman(deps, orphan.id, 'recovered:no-brief', orphan.pid);
    deps.registry.detachIf(orphan.id, orphan.pid);
    return;
  }
  const brief = parseBrief(readFileSync(briefPath, 'utf8'));
  appendEvent(deps.db, orphan.id, 'recovered:exited', { pid: orphan.pid });

  if (orphan.kind === 'dev') {
    void handleDevExit(deps, { id: orphan.id, brief, branch: row.branch }, { code: null, timedOut: false })
      .catch(() => needsHuman(deps, orphan.id, 'recovered:handler-failed', orphan.pid))
      .finally(() => deps.registry.detachIf(orphan.id, orphan.pid));
  } else {
    handleAuditExit(deps, { id: orphan.id, brief }, { code: null, timedOut: false });
    deps.registry.detachIf(orphan.id, orphan.pid);
  }
}

/**
 * Poll adopted sessions; returns the ones still running. With `verify`, the
 * process command line is checked too, so a reused pid cannot keep a finished
 * task "running" forever.
 */
export function pollOrphans(deps: ServerDeps, orphans: Orphan[], verify = false): Orphan[] {
  const still: Orphan[] = [];
  for (const orphan of orphans) {
    const alive = isAlive(orphan.pid);
    const ours = !verify || (orphan.bin !== '' && commandOf(orphan.pid).includes(basename(orphan.bin)));
    if (alive && ours) {
      still.push(orphan);
      continue;
    }
    if (alive) {
      removePidFile(join(deps.taskDir, orphan.id, 'session.pid'));
      deps.registry.detachIf(orphan.id, orphan.pid);
      needsHuman(deps, orphan.id, 'recovered:pid-reused', orphan.pid);
      continue;
    }
    finishOrphan(deps, orphan);
  }
  return still;
}
