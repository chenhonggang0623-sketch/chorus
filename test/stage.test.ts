import test from 'node:test';
import assert from 'node:assert/strict';
import { stageOf, type Stage } from '../src/core/stage.ts';
import type { TaskStatus } from '../src/core/tasks.ts';

const STATUSES: Array<TaskStatus | 'draft'> = [
  'draft',
  'queued',
  'running',
  'auditing',
  'pass',
  'blocked',
  'needs-human',
  'merged',
];
const TEST_STATUSES: Array<'pass' | 'fail' | null> = ['pass', 'fail', null];
const AUDIT_VERDICTS: Array<string | null> = [null, 'PASS', 'BLOCK'];
const STAGES: Stage[] = ['person', 'working', 'idle'];

test('every status × session × test × verdict × launch combination lands on exactly one stage', () => {
  let cases = 0;
  for (const status of STATUSES) {
    for (const sessionAlive of [true, false]) {
      for (const testStatus of TEST_STATUSES) {
        for (const auditVerdict of AUDIT_VERDICTS) {
          for (const launchFailed of [false, true]) {
            const result = stageOf({ status, sessionAlive, testStatus, auditVerdict, launchFailed });
            assert.ok(STAGES.includes(result.stage), `${status}/${sessionAlive}: bad stage ${result.stage}`);
            assert.equal(typeof result.reason, 'string');
            assert.ok(result.reason.length > 0);
            // The function is pure: the same inputs give the same answer.
            assert.deepEqual(
              stageOf({ status, sessionAlive, testStatus, auditVerdict, launchFailed }),
              result,
            );
            cases += 1;
          }
        }
      }
    }
  }
  assert.equal(cases, STATUSES.length * 2 * TEST_STATUSES.length * AUDIT_VERDICTS.length * 2);
});

test('a running or auditing task with no live session is never working', () => {
  for (const status of ['running', 'auditing'] as TaskStatus[]) {
    for (const testStatus of TEST_STATUSES) {
      for (const auditVerdict of AUDIT_VERDICTS) {
        for (const launchFailed of [false, true]) {
          const result = stageOf({ status, sessionAlive: false, testStatus, auditVerdict, launchFailed });
          // Never "working", and the only person case here is a green tree waiting
          // for someone to start the audit.
          const awaitingAudit =
            status === 'running' && testStatus === 'pass' && auditVerdict !== 'PASS' && !launchFailed;
          assert.equal(
            result.stage,
            awaitingAudit ? 'person' : 'idle',
            `${status}/${testStatus}: ${result.reason}`,
          );
        }
      }
    }
  }
});

test('a live session is working; a stale running flag is a stall', () => {
  assert.equal(stageOf({ status: 'running', sessionAlive: true }).stage, 'working');
  assert.equal(stageOf({ status: 'auditing', sessionAlive: true }).stage, 'working');
  assert.deepEqual(stageOf({ status: 'running', sessionAlive: false, testStatus: 'fail' }), {
    stage: 'idle',
    reason: 'stalled',
  });
  assert.deepEqual(stageOf({ status: 'running', sessionAlive: false, launchFailed: true }), {
    stage: 'idle',
    reason: 'stalled:launch-failed',
  });
});

test('grounded states map to their stage, first match wins', () => {
  assert.deepEqual(stageOf({ status: 'draft', sessionAlive: false }), { stage: 'idle', reason: 'draft' });
  assert.deepEqual(stageOf({ status: 'queued', sessionAlive: false }), { stage: 'idle', reason: 'queued' });
  assert.deepEqual(stageOf({ status: 'merged', sessionAlive: true }), { stage: 'idle', reason: 'merged' });
  assert.equal(stageOf({ status: 'needs-human', sessionAlive: true }).stage, 'person');
  assert.equal(stageOf({ status: 'blocked', sessionAlive: true }).stage, 'person');
  assert.equal(stageOf({ status: 'pass', sessionAlive: true }).stage, 'person');
  // Status rules precede the launch flag: a human-owned row stays a person even
  // with a stale intent.
  assert.equal(stageOf({ status: 'needs-human', sessionAlive: false, launchFailed: true }).stage, 'person');
});

test('green tests with no session wait for the audit or the merge', () => {
  // Starting the audit is a person's action: the task cannot move on its own.
  assert.deepEqual(stageOf({ status: 'running', sessionAlive: false, testStatus: 'pass' }), {
    stage: 'person',
    reason: 'awaiting-audit',
  });
  assert.deepEqual(
    stageOf({ status: 'running', sessionAlive: false, testStatus: 'pass', auditVerdict: 'PASS' }),
    { stage: 'idle', reason: 'awaiting-merge' },
  );
});
