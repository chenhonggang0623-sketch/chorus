import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnDetached, parseStreamEvent, waitForSessionId } from '../src/core/runner.ts';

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
