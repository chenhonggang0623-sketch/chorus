import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isAlive,
  readServeState,
  removeServeState,
  stopServe,
  writeServeState,
} from '../src/server/pidfile.ts';

const tmpState = () => join(mkdtempSync(join(tmpdir(), 'chorus-pid-')), 'serve.json');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('writeServeState round-trips through readServeState', () => {
  const path = tmpState();
  writeServeState(path, { pid: 123, port: 8787, host: '127.0.0.1', startedAt: '2026-01-01T00:00:00Z' });
  assert.deepEqual(readServeState(path), {
    pid: 123,
    port: 8787,
    host: '127.0.0.1',
    startedAt: '2026-01-01T00:00:00Z',
  });
});

test('readServeState returns null for a missing or broken file', () => {
  assert.equal(readServeState(tmpState()), null);
  const path = tmpState();
  writeServeState(path, { pid: 1, port: 1, host: 'x', startedAt: '' });
  removeServeState(path);
  assert.equal(readServeState(path), null);
});

test('isAlive sees a running process and not a dead pid', () => {
  assert.equal(isAlive(process.pid), true);
  assert.equal(isAlive(999999), false);
  assert.equal(isAlive(0), false);
});

test('stopServe reports when nothing is recorded', async () => {
  const result = await stopServe(tmpState());
  assert.equal(result.stopped, false);
  assert.match(result.reason ?? '', /no serve state file/);
});

test('stopServe clears a stale state file and says so', async () => {
  const path = tmpState();
  writeServeState(path, { pid: 999999, port: 8787, host: '127.0.0.1', startedAt: '' });
  const result = await stopServe(path);
  assert.equal(result.stopped, false);
  assert.equal(result.pid, 999999);
  assert.match(result.reason ?? '', /stale/);
  assert.equal(existsSync(path), false);
});

test('stopServe terminates the recorded process and removes the state file', async () => {
  // detached + unref: the child is not ours to reap, like a real server started elsewhere.
  const child = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
  child.unref();
  const path = tmpState();
  writeServeState(path, { pid: child.pid ?? 0, port: 8787, host: '127.0.0.1', startedAt: '' });
  await sleep(100);

  const result = await stopServe(path);

  assert.equal(result.stopped, true);
  assert.equal(result.pid, child.pid);
  assert.equal(existsSync(path), false);
  await sleep(200);
  assert.equal(isAlive(child.pid ?? 0), false);
});
