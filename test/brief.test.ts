import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBrief, parseBrief, validateBrief, type Brief } from '../src/core/brief.ts';

const FULL = `# task-1

## goal
Add pagination to user list API.

## non-goals
No UI changes.

## allowed paths
- src/main/java/org/datagear/user/**
- src/test/java/org/datagear/user/**

## acceptance
GET /users?page=2 returns 10 items.

## test command
mvn -pl datagear-web test

## base
dev-ai

## deliverables
result.md with diff summary and test output

## escalate when
API contract change needed.
`;

test('parseBrief extracts all eight fields', () => {
  const b = parseBrief(FULL);
  assert.equal(b.goal, 'Add pagination to user list API.');
  assert.equal(b.nonGoals, 'No UI changes.');
  assert.deepEqual(b.allowedPaths, [
    'src/main/java/org/datagear/user/**',
    'src/test/java/org/datagear/user/**',
  ]);
  assert.equal(b.acceptance, 'GET /users?page=2 returns 10 items.');
  assert.equal(b.testCommand, 'mvn -pl datagear-web test');
  assert.equal(b.base, 'dev-ai');
  assert.equal(b.deliverables, 'result.md with diff summary and test output');
  assert.equal(b.escalateWhen, 'API contract change needed.');
});

test('parseBrief accepts Chinese headings', () => {
  const md = `## 目标
修复登录超时

## 允许路径
- src/auth/**

## 验收标准
超时返回 401

## 测试命令
mvn -pl auth test

## 基线分支
dev-ai

## 交付物
result.md

## 升级条件
需要改数据库
`;
  const b = parseBrief(md);
  assert.equal(b.goal, '修复登录超时');
  assert.deepEqual(b.allowedPaths, ['src/auth/**']);
  assert.equal(b.testCommand, 'mvn -pl auth test');
  assert.equal(b.base, 'dev-ai');
});

test('validateBrief reports missing fields', () => {
  const b = parseBrief(`## goal\nX\n`);
  const errors = validateBrief(b);
  assert.ok(errors.some((e) => e.includes('testCommand')));
  assert.ok(errors.some((e) => e.includes('allowedPaths')));
  assert.ok(errors.some((e) => e.includes('base')));
});

test('validateBrief rejects paths outside the worktree', () => {
  const b: Brief = {
    goal: 'x',
    nonGoals: '',
    allowedPaths: ['../etc/passwd', '/absolute/path'],
    acceptance: 'x',
    testCommand: 'true',
    base: 'dev-ai',
    deliverables: 'result.md',
    escalateWhen: 'x',
  };
  const errors = validateBrief(b);
  assert.equal(errors.filter((e) => e.includes('allowedPaths')).length, 2);
});

test('validateBrief accepts a complete brief', () => {
  assert.deepEqual(validateBrief(parseBrief(FULL)), []);
});

test('formatBrief round-trips through parseBrief', () => {
  const parsed = parseBrief(formatBrief('task-1', parseBrief(FULL)));
  assert.deepEqual(parsed, parseBrief(FULL));
});

test('formatBrief output passes validation', () => {
  assert.deepEqual(validateBrief(parseBrief(formatBrief('task-1', parseBrief(FULL)))), []);
});

test('formatBrief keeps every allowed path on its own line', () => {
  const text = formatBrief('task-1', parseBrief(FULL));
  assert.match(text, /## allowed paths\n- src\/main\/java\/org\/datagear\/user\/\*\*\n- src\/test\/java\/org\/datagear\/user\/\*\*\n/);
});
