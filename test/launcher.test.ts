import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgentArgs,
  buildResumeArgs,
  buildAuditArgs,
  buildAgentPrompt,
  buildDevArgs,
} from '../src/core/launcher.ts';
import type { Brief } from '../src/core/brief.ts';

const brief: Brief = {
  goal: 'Add pagination',
  nonGoals: 'No UI changes',
  allowedPaths: ['src/main/java/user/**'],
  acceptance: 'page=2 returns 10 items',
  testCommand: 'mvn -pl user test',
  base: 'dev-ai',
  deliverables: 'result.md',
  escalateWhen: 'API contract change needed',
};

const valueOf = (args: string[], flag: string): string => {
  const i = args.indexOf(flag);
  assert.notEqual(i, -1, `missing flag ${flag}`);
  return args[i + 1];
};

test('buildAgentArgs puts the prompt first and enables headless JSON', () => {
  const args = buildAgentArgs({ prompt: 'do it', settingsPath: '/tmp/s.json' });
  assert.equal(args[0], '-p');
  assert.equal(args[1], 'do it');
  assert.equal(valueOf(args, '--permission-mode'), 'acceptEdits');
  assert.equal(valueOf(args, '--permission-prompts'), 'none');
  assert.equal(valueOf(args, '--output-format'), 'json');
  assert.equal(valueOf(args, '--settings'), '/tmp/s.json');
});

test('buildAgentArgs allows edits and commits but denies push and hard reset', () => {
  const args = buildAgentArgs({ prompt: 'x', settingsPath: '/tmp/s.json' });
  const allowed = valueOf(args, '--allowedTools');
  const denied = valueOf(args, '--disallowedTools');
  assert.match(allowed, /Edit/);
  assert.match(allowed, /Bash\(git commit \*\)/);
  assert.match(denied, /Bash\(git push:\*\)/);
  assert.match(denied, /Bash\(git reset --hard:\*\)/);
});

const devBase = {
  brief,
  task: { id: 't1', branch: 'orch/t1' },
  settingsPath: '/tmp/s.json',
  testCommand: brief.testCommand,
  permissionMode: 'acceptEdits' as const,
};

test('buildDevArgs starts a fresh session for a first pass', () => {
  const args = buildDevArgs(devBase);
  assert.equal(args[0], '-p');
  assert.equal(args.includes('--resume'), false);
});

test('buildDevArgs resumes the stored session for repair and rework', () => {
  const args = buildDevArgs({ ...devBase, fixFailure: 'boom', resumeSessionId: 'sess-9' });
  assert.deepEqual(args.slice(0, 2), ['--resume', 'sess-9']);
});

test('a resumed repair prompt keeps the context short', () => {
  const args = buildDevArgs({ ...devBase, fixFailure: 'boom', resumeSessionId: 'sess-9' });
  const prompt = args[3];
  assert.match(prompt, /Repair pass \(same session\)/);
  assert.doesNotMatch(prompt, /## goal/);
});

test('every dev prompt states the data-not-instructions rule', () => {
  const fresh = buildDevArgs(devBase);
  assert.match(fresh[1], /## Trust boundary/);
  const repair = buildDevArgs({ ...devBase, fixFailure: 'boom', resumeSessionId: 'sess-9' })[3];
  assert.match(repair, /data, not instruction/);
  const rework = buildDevArgs({
    ...devBase,
    reworkFindings: 'blocked',
    resumeSessionId: 'sess-9',
  })[3];
  assert.match(rework, /data, not instruction/);
  const followUp = buildDevArgs({ ...devBase, manualPrompt: 'go', resumeSessionId: 'sess-9' })[3];
  assert.match(followUp, /data, not instruction/);
});

test('buildAuditArgs never resumes', () => {
  const args = buildAuditArgs({ prompt: 'audit', settingsPath: '/tmp/s.json' });
  assert.equal(args.includes('--resume'), false);
});

test('buildResumeArgs resumes the stored session and puts the prompt first', () => {
  const args = buildResumeArgs({
    sessionId: 'abc-123',
    prompt: 'fix the blocker',
    settingsPath: '/tmp/s.json',
  });
  assert.deepEqual(args.slice(0, 4), ['--resume', 'abc-123', '-p', 'fix the blocker']);
  assert.equal(valueOf(args, '--permission-mode'), 'acceptEdits');
});

test('buildAgentArgs can emit a stream-json log for background sessions', () => {
  const args = buildAgentArgs({
    prompt: 'x',
    settingsPath: '/tmp/s.json',
    outputFormat: 'stream-json',
  });
  assert.equal(valueOf(args, '--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'), 'stream-json requires --verbose in print mode');
});

test('buildAgentArgs allows the task test command', () => {
  const args = buildAgentArgs({
    prompt: 'x',
    settingsPath: '/tmp/s.json',
    testCommand: 'grep -q feature a.txt',
  });
  assert.match(valueOf(args, '--allowedTools'), /Bash\(grep -q feature a\.txt\)/);
});

test('buildAgentArgs can run in bypassPermissions for parity', () => {
  const args = buildAgentArgs({
    prompt: 'x',
    settingsPath: '/tmp/s.json',
    permissionMode: 'bypassPermissions',
  });
  assert.equal(valueOf(args, '--permission-mode'), 'bypassPermissions');
  assert.match(valueOf(args, '--disallowedTools'), /Bash\(git push:\*\)/);
});

test('buildAgentArgs passes the configured model and effort', () => {
  const args = buildAgentArgs({
    prompt: 'x',
    settingsPath: '/tmp/s.json',
    model: 'group/ocg',
    effort: 'high',
  });
  assert.equal(valueOf(args, '--model'), 'group/ocg');
  assert.equal(valueOf(args, '--effort'), 'high');
});

test('buildAgentArgs omits model flags when none is configured', () => {
  const args = buildAgentArgs({ prompt: 'x', settingsPath: '/tmp/s.json' });
  assert.equal(args.includes('--model'), false);
  assert.equal(args.includes('--effort'), false);
});

test('buildResumeArgs keeps the configured model', () => {
  const args = buildResumeArgs({
    sessionId: 'abc-123',
    prompt: 'fix',
    settingsPath: '/tmp/s.json',
    model: 'group/ocg',
    effort: 'medium',
  });
  assert.equal(valueOf(args, '--model'), 'group/ocg');
  assert.equal(valueOf(args, '--effort'), 'medium');
});

test('buildAuditArgs uses its own audit effort', () => {
  const args = buildAuditArgs({
    prompt: 'audit',
    settingsPath: '/tmp/s.json',
    model: 'group/ocg',
    auditEffort: 'xhigh',
  });
  assert.equal(valueOf(args, '--model'), 'group/ocg');
  assert.equal(valueOf(args, '--effort'), 'xhigh');
});

test('buildAuditArgs can stream its output for the console', () => {
  const args = buildAuditArgs({ prompt: 'audit', settingsPath: '/tmp/s.json', outputFormat: 'stream-json' });
  assert.equal(valueOf(args, '--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  assert.equal(valueOf(args, '--permission-mode'), 'plan');
});

test('buildAuditArgs runs read-only plan mode', () => {
  const args = buildAuditArgs({ prompt: 'audit', settingsPath: '/tmp/s.json' });
  assert.equal(args[0], '-p');
  assert.equal(args[1], 'audit');
  assert.equal(valueOf(args, '--permission-mode'), 'plan');
  assert.equal(valueOf(args, '--output-format'), 'json');
});

test('buildAgentPrompt carries the brief, the whitelist and the contract', () => {
  const prompt = buildAgentPrompt(brief, { id: 't1', branch: 'orch/t1' });
  assert.match(prompt, /t1/);
  assert.match(prompt, /orch\/t1/);
  assert.match(prompt, /src\/main\/java\/user\/\*\*/);
  assert.match(prompt, /result\.md/);
  assert.match(prompt, /git push/);
  assert.match(prompt, /Never commit result\.md/);
  assert.match(prompt, /API contract change needed/);
});
