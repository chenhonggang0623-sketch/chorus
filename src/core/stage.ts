import type { TaskStatus } from './tasks.ts';

/**
 * What a task needs from the world right now, independent of the status name:
 * - working: a session (dev or audit) or its test run is holding it; the machine is busy.
 * - person: it waits on a human decision or action.
 * - idle: nothing is happening and no human decision is pending — including a
 *   status that claims to be running with no session behind it (stalled).
 */
export type Stage = 'person' | 'working' | 'idle';

export interface StageView {
  status: TaskStatus | 'draft';
  /** A session for this task is alive (this process's registry or its pid file). */
  sessionAlive: boolean;
  testStatus?: 'pass' | 'fail' | null;
  auditVerdict?: string | null;
  /** An open launch intent: the status moved but the child never started. */
  launchFailed?: boolean;
}

export interface StageResult {
  stage: Stage;
  /** Why this stage won, for the board and for `chorus status`. */
  reason: string;
}

/**
 * Derive one stage from a task view. Rules are monotonic and the first match
 * wins, so every input combination lands on exactly one stage. The invariant that
 * matters: a status with no live session is never reported as working.
 */
export function stageOf(view: StageView): StageResult {
  const { status } = view;

  // Terminal and pre-start states: no actor, nothing pending.
  if (status === 'draft') return { stage: 'idle', reason: 'draft' };
  if (status === 'merged') return { stage: 'idle', reason: 'merged' };
  if (status === 'queued') return { stage: 'idle', reason: 'queued' };

  // Waiting on a human decision.
  if (status === 'needs-human') return { stage: 'person', reason: 'needs-human' };
  if (status === 'blocked') return { stage: 'person', reason: 'blocked' };
  if (status === 'pass') return { stage: 'person', reason: 'ready-to-merge' };

  // running | auditing
  if (view.sessionAlive) {
    return { stage: 'working', reason: status === 'auditing' ? 'auditing' : 'session' };
  }

  // No session behind the status. This is never working: it is a stalled pipeline
  // or one waiting for the next step, and it must not read as running.
  if (view.launchFailed) return { stage: 'idle', reason: 'stalled:launch-failed' };
  if (status === 'auditing') return { stage: 'idle', reason: 'stalled:audit' };
  if (view.testStatus === 'pass') {
    return view.auditVerdict === 'PASS'
      ? { stage: 'idle', reason: 'awaiting-merge' }
      : { stage: 'idle', reason: 'awaiting-audit' };
  }
  return { stage: 'idle', reason: 'stalled' };
}
