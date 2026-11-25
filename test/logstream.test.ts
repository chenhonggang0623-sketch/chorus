import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initialOffset, readChunk } from '../src/core/logstream.ts';

const tmpLog = () => join(mkdtempSync(join(tmpdir(), 'chorus-log-')), 'session.log');

test('readChunk returns everything after the offset and advances it', () => {
  const path = tmpLog();
  writeFileSync(path, 'one\ntwo\n');
  const first = readChunk(path, 0);
  assert.equal(first.chunk, 'one\ntwo\n');
  assert.equal(first.offset, 8);

  appendFileSync(path, 'three\n');
  const second = readChunk(path, first.offset);
  assert.equal(second.chunk, 'three\n');
  assert.equal(second.offset, 14);
});

test('readChunk holds back a partial line and keeps the offset', () => {
  const path = tmpLog();
  writeFileSync(path, 'one\ntw');
  const chunk = readChunk(path, 0);
  assert.equal(chunk.chunk, 'one\n');
  assert.equal(chunk.offset, 4);

  appendFileSync(path, 'o\n');
  assert.equal(readChunk(path, chunk.offset).chunk, 'two\n');
});

test('readChunk returns nothing when the log has not grown', () => {
  const path = tmpLog();
  writeFileSync(path, 'one\n');
  assert.deepEqual(readChunk(path, 4), { offset: 4, chunk: '' });
});

test('readChunk tolerates a missing log', () => {
  assert.deepEqual(readChunk(tmpLog(), 0), { offset: 0, chunk: '' });
});

test('initialOffset is zero for a small log', () => {
  const path = tmpLog();
  writeFileSync(path, 'one\ntwo\n');
  assert.equal(initialOffset(path), 0);
});

test('initialOffset skips to the first full line inside the tail window', () => {
  const path = tmpLog();
  const lines = Array.from({ length: 100 }, (_, i) => `line-${i}\n`).join('');
  writeFileSync(path, lines);
  const offset = initialOffset(path, 50);
  assert.ok(offset > 0);
  const tail = readChunk(path, offset).chunk;
  assert.equal(tail.startsWith('line-'), true);
  assert.equal(tail.endsWith('line-99\n'), true);
});
