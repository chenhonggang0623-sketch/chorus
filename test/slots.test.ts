import test from 'node:test';
import assert from 'node:assert/strict';
import { slotFor, slotRefusal } from '../src/core/slots.ts';

test('a free slot goes to anyone', () => {
  assert.equal(slotFor({ occupied: 0, max: 2, human: false }), 'normal');
  assert.equal(slotFor({ occupied: 1, max: 2, human: true }), 'normal');
});

test('at the limit, only a person gets the reserved extra slot', () => {
  assert.equal(slotFor({ occupied: 2, max: 2, human: false }), null);
  assert.equal(slotFor({ occupied: 2, max: 2, human: true }), 'human');
});

test('the extra slot is a single slot, not a second limit', () => {
  assert.equal(slotFor({ occupied: 3, max: 2, human: true }), null);
});

test('the refusal names the limit and the occupied count', () => {
  const message = slotRefusal({ occupied: 2, max: 2, human: true });
  assert.match(message, /concurrency limit reached/);
  assert.match(message, /2 dev sessions running, limit 2/);
  assert.match(message, /human slot is taken too/);
});
