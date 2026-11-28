import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAuditPrompt, parseVerdict, extractResult } from '../src/core/audit.ts';
import type { Brief } from '../src/core/brief.ts';

const brief: Brief = {
  goal: 'Add pagination',
  nonGoals: '',
  allowedPaths: ['src/user/**'],
  acceptance: 'page=2 returns 10 items',
  testCommand: 'mvn -pl user test',
  base: 'dev-ai',
  deliverables: 'result.md',
  escalateWhen: 'contract change',
};

test('parseVerdict reads a plain-text verdict', () => {
  assert.equal(parseVerdict('VERDICT: PASS\nall good'), 'PASS');
  assert.equal(parseVerdict('some notes\nVERDICT: BLOCK\nfix the race'), 'BLOCK');
});

test('parseVerdict reads a verdict inside the JSON envelope', () => {
  const stdout = `{"type":"result","result":"VERDICT: BLOCK\\nmissing test for empty page"}`;
  assert.equal(parseVerdict(stdout), 'BLOCK');
});

test('parseVerdict returns null when no verdict exists', () => {
  assert.equal(parseVerdict('looks fine to me'), null);
  assert.equal(parseVerdict('VERDICT: MAYBE'), null);
});

test('buildAuditPrompt includes the brief, the diff and the test output', () => {
  const prompt = buildAuditPrompt({
    brief,
    diff: 'diff --git a/x b/x',
    testEvidence: 'Tests run: 3, Failures: 0',
    runsSummary: 'no earlier runs',
  });
  assert.match(prompt, /page=2 returns 10 items/);
  assert.match(prompt, /diff --git a\/x b\/x/);
  assert.match(prompt, /Tests run: 3, Failures: 0/);
  assert.match(prompt, /VERDICT: PASS/);
  assert.match(prompt, /result\.md is the expected deliverable/);
});

test('buildAuditPrompt separates server evidence from the self-report', () => {
  const prompt = buildAuditPrompt({
    brief,
    diff: 'diff',
    testEvidence: 'FAIL: one test failed',
    runsSummary: '2 earlier run(s): 2 failed',
    resultMd: 'all tests pass',
  });
  assert.match(prompt, /Test evidence \(raw, produced by the server\)/);
  assert.match(prompt, /Implementer's self-report/);
  assert.match(prompt, /If they conflict, trust test\.log\./);
  assert.match(prompt, /2 earlier run\(s\): 2 failed/);
  assert.match(prompt, /all tests pass/);
});

test('buildAuditPrompt says so when result.md is absent', () => {
  const prompt = buildAuditPrompt({ brief, diff: 'diff', testEvidence: 'ok', runsSummary: 'none' });
  assert.match(prompt, /\(no result\.md was produced\)/);
});

test('buildAuditPrompt names the base branch so the auditor does not guess', () => {
  const prompt = buildAuditPrompt({ brief, diff: 'diff', testEvidence: 'ok', runsSummary: 'none' });
  assert.match(prompt, /base branch: dev-ai/);
});

test('extractResult unwraps the JSON envelope', () => {
  assert.equal(extractResult('{"type":"result","result":"hello"}'), 'hello');
  assert.equal(extractResult('plain text'), 'plain text');
});
