import type { TaskState, TaskStatus } from './tasks.ts';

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
 * Inputs for the legacy status derivation. The stored state only says whether the
 * task ended; everything else comes from the append-only event log and the facts
 * the read path already has.
 */
export interface LegacyStatusView {
  /** Persisted narrowing: `ended` means a merge landed and nothing reopens it. */
  state: TaskState;
  /**
   * Target of the newest status-bearing event (`created` counts as `queued`).
   * Every old-vocabulary move wrote `transition:<from>-><to>`, so this is the
   * authoritative replay of the seven-value status. Null when no such event exists.
   */
  lastTransition: TaskStatus | null;
  /** A session for this task is alive. Only used when no transition was recorded. */
  sessionAlive?: boolean;
  /** Which kind of session is alive. */
  sessionKind?: 'dev' | 'audit' | null;
  testStatus?: 'pass' | 'fail' | null;
  /** Newest audit verdict. */
  auditVerdict?: string | null;
  /** An open launch intent: the status moved but the child never started. */
  launchFailed?: boolean;
}

const LEGACY_STATUSES: readonly TaskStatus[] = [
  'queued',
  'running',
  'auditing',
  'pass',
  'blocked',
  'needs-human',
  'merged',
];

export function isTaskStatus(value: string): value is TaskStatus {
  return (LEGACY_STATUSES as readonly string[]).includes(value);
}

/**
 * Project the narrowed storage back onto the seven-value vocabulary the API,
 * the CLI and the web still speak. Rules are monotone, first match wins, and the
 * function is pure, so every input lands on exactly one status.
 *
 * The transition event is authoritative: the old state machine wrote one for every
 * move, so replaying the newest one reproduces exactly what the stored column held
 * before narrowing. The fact checks only cover rows that never recorded a move
 * (a hand-inserted row, or a row created before the event log).
 */
export function legacyStatusOf(view: LegacyStatusView): TaskStatus {
  // A merge is the only terminal state, and storage is the durable record of it.
  if (view.state === 'ended') return 'merged';
  if (view.lastTransition === 'merged') return 'merged';
  if (view.lastTransition) return view.lastTransition;

  if (view.sessionAlive) return view.sessionKind === 'audit' ? 'auditing' : 'running';
  if (view.launchFailed) return 'needs-human';
  if (view.auditVerdict === 'PASS') return 'pass';
  if (view.auditVerdict === 'BLOCK') return 'blocked';
  if (view.testStatus === 'pass') return 'running';
  return 'queued';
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
    // A green tree with no session is waiting on a person: someone has to start the
    // audit (or the merge). Neither happens on its own, so this is not idle.
    return view.auditVerdict === 'PASS'
      ? { stage: 'idle', reason: 'awaiting-merge' }
      : { stage: 'person', reason: 'awaiting-audit' };
  }
  return { stage: 'idle', reason: 'stalled' };
}
