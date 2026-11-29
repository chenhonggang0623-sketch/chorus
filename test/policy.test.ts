import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { digestOf, policyOf, snapshotPolicy } from '../src/core/policy.ts';

test('the snapshot digest is stable and ignores deployment knobs', () => {
  const a = snapshotPolicy({ ...DEFAULT_CONFIG, model: 'm1', copyToWorktree: ['x'] });
  const b = snapshotPolicy({ ...DEFAULT_CONFIG, model: 'm1', copyToWorktree: ['x'] });
  assert.equal(a.digest, b.digest);
  // maxConcurrent, split and the per-run cap do not describe a single task.
  const deployment = snapshotPolicy({
    ...DEFAULT_CONFIG,
    model: 'm1',
    copyToWorktree: ['x'],
    maxConcurrent: 99,
    split: { maxBriefs: 9 },
    budget: { ...DEFAULT_CONFIG.budget, perRunUsd: 1234 },
  });
  assert.equal(deployment.digest, a.digest);
});

test('the snapshot digest changes with anything a task actually runs under', () => {
  const base = snapshotPolicy(DEFAULT_CONFIG);
  for (const changed of [
    { model: 'other' },
    { effort: 'low' as const },
    { auditEffort: 'max' as const },
    { permissionMode: 'acceptEdits' as const },
    { copyToWorktree: ['extra'] },
    { sessionTimeoutMinutes: 1 },
    { auditTimeoutMinutes: 1 },
    { testTimeoutMinutes: 1 },
    { budget: { ...DEFAULT_CONFIG.budget, perTaskUsd: 5 } },
    { budget: { ...DEFAULT_CONFIG.budget, onExceed: 'pause' as const } },
  ]) {
    const next = snapshotPolicy({ ...DEFAULT_CONFIG, ...changed });
    assert.notEqual(next.digest, base.digest, JSON.stringify(changed));
  }
});

test('policyOf prefers the frozen row and marks rows that predate snapshots', () => {
  const frozen = snapshotPolicy({ ...DEFAULT_CONFIG, model: 'frozen' });
  const live = { ...DEFAULT_CONFIG, model: 'live' };
  const fromRow = policyOf({ policyJson: JSON.stringify(frozen) }, live);
  assert.equal(fromRow.legacy, false);
  assert.equal(fromRow.policy.model, 'frozen');

  const legacy = policyOf({ policyJson: null }, live);
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.policy.model, 'live');
  assert.equal(legacy.policy.digest, digestOf(live));
});

test('a corrupt policy row falls back instead of taking the session down', () => {
  const live = { ...DEFAULT_CONFIG, model: 'live' };
  const lookup = policyOf({ policyJson: '{"model":' }, live);
  assert.equal(lookup.legacy, true);
  assert.equal(lookup.policy.model, 'live');
});
