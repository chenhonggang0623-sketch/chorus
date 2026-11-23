import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock } from '../src/core/lock.ts';

const tmpLock = () => join(mkdtempSync(join(tmpdir(), 'chorus-lock-')), 'task.lock');

test('acquireLock creates the lock file', () => {
  const path = tmpLock();
  const lock = acquireLock(path);
  assert.equal(existsSync(path), true);
  lock.release();
});

test('second acquire while held throws', () => {
  const path = tmpLock();
  const lock = acquireLock(path);
  assert.throws(() => acquireLock(path), /locked/i);
  lock.release();
});

test('release allows re-acquire and removes the file', () => {
  const path = tmpLock();
  acquireLock(path).release();
  assert.equal(existsSync(path), false);
  const again = acquireLock(path);
  again.release();
});

test('stale lock from a dead pid is taken over', () => {
  const path = tmpLock();
  writeFileSync(path, JSON.stringify({ pid: 4000000, ts: new Date().toISOString() }));
  const lock = acquireLock(path);
  assert.equal(existsSync(path), true);
  lock.release();
});
