import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSplitPrompt, parseSplit } from '../src/core/split.ts';

const draft = (over: Record<string, unknown> = {}) => ({
  taskId: 'user-pagination',
  reason: 'separate module',
  brief: {
    goal: 'add pagination',
    nonGoals: 'no UI',
    allowedPaths: ['src/main/java/user/**'],
    acceptance: 'page 2 returns 10',
    testCommand: 'mvn -pl user test',
    base: 'dev-ai',
    deliverables: 'result.md',
    escalateWhen: 'contract change',
    ...over,
  },
});

test('parseSplit reads a bare JSON array', () => {
  const { drafts, errors } = parseSplit(JSON.stringify([draft()]), 4);
  assert.deepEqual(errors, []);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].taskId, 'user-pagination');
  assert.equal(drafts[0].brief.testCommand, 'mvn -pl user test');
});

test('parseSplit unwraps the CLI JSON envelope and a code fence', () => {
  const inner = '```json\n' + JSON.stringify([draft()]) + '\n```';
  const stdout = JSON.stringify({ type: 'result', result: inner });
  const { drafts } = parseSplit(stdout, 4);
  assert.equal(drafts.length, 1);
});

test('parseSplit caps the number of drafts', () => {
  const many = Array.from({ length: 6 }, (_, i) => draft({ allowedPaths: [`src/m${i}/**`] }));
  const { drafts } = parseSplit(JSON.stringify(many), 4);
  assert.equal(drafts.length, 4);
});

test('parseSplit drops drafts that fail validation and keeps the rest', () => {
  const body = JSON.stringify([draft({ acceptance: '' }), draft({ allowedPaths: [] })]);
  const { drafts, errors } = parseSplit(body, 4);
  assert.equal(drafts.length, 0);
  // two per-draft errors plus the closing "no usable draft" note
  assert.equal(errors.length, 3);
  assert.match(errors[0], /acceptance/);
  assert.match(errors[1], /allowedPaths/);
});

test('parseSplit reports when the model did not answer with JSON', () => {
  const { drafts, errors } = parseSplit('sure, here are some ideas', 4);
  assert.deepEqual(drafts, []);
  assert.match(errors[0], /JSON array/);
});

test('parseSplit dedupes a repeated task id', () => {
  const body = JSON.stringify([draft(), draft()]);
  const { drafts } = parseSplit(body, 4);
  assert.deepEqual(drafts.map((d) => d.taskId), ['user-pagination', 'user-pagination-2']);
});

test('buildSplitPrompt states the cap and the no-overlap rule', () => {
  const prompt = buildSplitPrompt({ requirement: 'r', repoSummary: 's', maxBriefs: 3 });
  assert.match(prompt, /at most 3 tasks/);
  assert.match(prompt, /MUST NOT overlap/);
  assert.match(prompt, /ONLY a JSON array/);
});
