import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  lastRunSegment,
  runMarkers,
  runSegments,
  runsSummary,
  spawnDetached,
  parseStreamEvent,
  runTestCommand,
  waitForSessionId,
} from '../src/core/runner.ts';

function fakeClaude(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orch-bin-'));
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    `#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"sess-1"}'
echo '{"type":"result","subtype":"success","session_id":"sess-1","result":"done","total_cost_usd":0.01}'
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

test('parseStreamEvent reads init and result lines', () => {
  const init = parseStreamEvent('{"type":"system","subtype":"init","session_id":"sess-1"}');
  assert.equal(init?.type, 'system');
  assert.equal(init?.sessionId, 'sess-1');
  const result = parseStreamEvent(
    '{"type":"result","subtype":"success","session_id":"sess-1","result":"done","total_cost_usd":0.01}',
  );
  assert.equal(result?.type, 'result');
  assert.equal(result?.result, 'done');
  assert.equal(result?.costUsd, 0.01);
  assert.equal(parseStreamEvent('not json'), null);
});

test('spawnDetached runs the binary and writes its log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-run-'));
  const logPath = join(dir, 'session.log');
  const pid = spawnDetached({ bin: fakeClaude(), args: ['-p', 'x'], cwd: dir, logPath });
  assert.ok(pid > 0);
  const sessionId = await waitForSessionId(logPath, 5000);
  assert.equal(sessionId, 'sess-1');
  assert.match(readFileSync(logPath, 'utf8'), /"result":"done"/);
});

test('waitForSessionId gives up on a silent log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-run-'));
  const logPath = join(dir, 'silent.log');
  writeFileSync(logPath, '');
  const sessionId = await waitForSessionId(logPath, 200);
  assert.equal(sessionId, null);
});

test('runTestCommand resolves with the exit code and tail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-run-'));
  const logPath = join(dir, 'test.log');
  const ok = await runTestCommand({ cwd: dir, command: 'echo hi', logPath, head: 'abc123' });
  assert.equal(ok.ok, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.timedOut, false);
  assert.match(ok.tail, /hi/);
  assert.match(ok.tail, /===== RUN \S+ head=abc123 echo hi/);

  const bad = await runTestCommand({ cwd: dir, command: 'exit 3', logPath });
  assert.equal(bad.ok, false);
  assert.equal(bad.exitCode, 3);
});

test('runTestCommand times out, kills the child and marks the log', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-run-'));
  const logPath = join(dir, 'test.log');
  const started = Date.now();
  const result = await runTestCommand({ cwd: dir, command: 'sleep 5', logPath, timeoutMs: 100 });
  assert.equal(result.timedOut, true);
  assert.equal(result.ok, false);
  assert.ok(Date.now() - started < 2000);
  assert.match(readFileSync(logPath, 'utf8'), /# TIMEOUT after 100ms/);
});

test('the last run segment carries its own marker and body', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-run-'));
  const logPath = join(dir, 'test.log');
  await runTestCommand({ cwd: dir, command: 'echo first', logPath, head: 'aaa111' });
  await runTestCommand({ cwd: dir, command: 'exit 2', logPath, head: 'bbb222' });

  assert.equal(runMarkers(logPath).length, 2);
  const segment = lastRunSegment(logPath);
  assert.equal(segment?.marker.head, 'bbb222');
  assert.match(segment?.body ?? '', /# EXIT 2/);
  assert.doesNotMatch(segment?.body ?? '', /first/);
  assert.equal(runSegments(logPath)[0].marker.head, 'aaa111');
  assert.match(runsSummary(logPath), /1 earlier run\(s\).*passed/);
});

test('timeoutMs 0 disables the test timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-run-'));
  const logPath = join(dir, 'test.log');
  const result = await runTestCommand({ cwd: dir, command: 'sleep 0.4; exit 0', logPath, timeoutMs: 0 });
  assert.equal(result.timedOut, false);
  assert.equal(result.ok, true);
});

test('runTestCommand tail covers only this run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chorus-run-'));
  const logPath = join(dir, 'test.log');
  await runTestCommand({ cwd: dir, command: 'echo first', logPath, head: 'a' });
  const second = await runTestCommand({ cwd: dir, command: 'echo second', logPath, head: 'b' });
  assert.match(second.tail, /second/);
  assert.doesNotMatch(second.tail, /first/);
  assert.equal((readFileSync(logPath, 'utf8').match(/===== RUN /g) ?? []).length, 2);
});
