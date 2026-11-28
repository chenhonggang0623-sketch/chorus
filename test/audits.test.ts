import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/core/db.ts';
import { recordAudit, lastAudit } from '../src/core/audits.ts';

const tmpDb = () => openDb(join(mkdtempSync(join(tmpdir(), 'chorus-')), 'state.db'));

test('recordAudit keeps history and lastAudit returns the newest', () => {
  const db = tmpDb();
  assert.equal(lastAudit(db, 't1'), null);
  recordAudit(db, 't1', 'BLOCK', '/tmp/a1.md', 'aaa');
  recordAudit(db, 't1', 'PASS', '/tmp/a2.md', 'bbb');
  const last = lastAudit(db, 't1');
  assert.equal(last?.verdict, 'PASS');
  assert.equal(last?.reportPath, '/tmp/a2.md');
  assert.equal(last?.headSha, 'bbb');
});
