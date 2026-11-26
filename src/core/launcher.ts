import type { Brief } from './brief.ts';

const ALLOWED_TOOLS = [
  'Write',
  'Edit',
  'Read',
  'Glob',
  'Grep',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(git add *)',
  'Bash(git commit *)',
].join(',');

const DENIED_TOOLS = ['Bash(git push *)', 'Bash(git reset --hard *)', 'Bash(rm -rf *)'].join(',');

const AUDIT_TOOLS = [
  'Read',
  'Glob',
  'Grep',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(git status *)',
].join(',');

export type PermissionMode = 'acceptEdits' | 'bypassPermissions';

function modelFlags(input: { model?: string; effort?: string }): string[] {
  return [
    ...(input.model ? ['--model', input.model] : []),
    ...(input.effort ? ['--effort', input.effort] : []),
  ];
}

function commonFlags(
  settingsPath: string,
  outputFormat: string,
  testCommand: string | undefined,
  permissionMode: PermissionMode,
  model?: string,
  effort?: string,
): string[] {
  const allowed = testCommand ? `${ALLOWED_TOOLS},Bash(${testCommand})` : ALLOWED_TOOLS;
  return [
    '--permission-mode',
    permissionMode,
    '--permission-prompts',
    'none',
    '--output-format',
    outputFormat,
    ...(outputFormat === 'stream-json' ? ['--verbose'] : []),
    '--settings',
    settingsPath,
    ...modelFlags({ model, effort }),
    '--allowedTools',
    allowed,
    '--disallowedTools',
    DENIED_TOOLS,
  ];
}

export function buildAgentArgs(input: {
  prompt: string;
  settingsPath: string;
  outputFormat?: 'json' | 'stream-json';
  testCommand?: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: string;
}): string[] {
  return [
    '-p',
    input.prompt,
    ...commonFlags(
      input.settingsPath,
      input.outputFormat ?? 'json',
      input.testCommand,
      input.permissionMode ?? 'acceptEdits',
      input.model,
      input.effort,
    ),
  ];
}

export function buildResumeArgs(input: {
  sessionId: string;
  prompt: string;
  settingsPath: string;
  outputFormat?: 'json' | 'stream-json';
  testCommand?: string;
  permissionMode?: PermissionMode;
  model?: string;
  effort?: string;
}): string[] {
  return [
    '--resume',
    input.sessionId,
    '-p',
    input.prompt,
    ...commonFlags(
      input.settingsPath,
      input.outputFormat ?? 'json',
      input.testCommand,
      input.permissionMode ?? 'acceptEdits',
      input.model,
      input.effort,
    ),
  ];
}

/** One-shot read-only call that turns a requirement into brief drafts. */
export function buildSplitArgs(input: {
  prompt: string;
  settingsPath: string;
  model?: string;
  effort?: string;
}): string[] {
  return [
    '-p',
    input.prompt,
    '--permission-mode',
    'plan',
    '--permission-prompts',
    'none',
    '--output-format',
    'json',
    '--settings',
    input.settingsPath,
    ...modelFlags({ model: input.model, effort: input.effort }),
    '--allowedTools',
    'Read,Glob,Grep',
  ];
}

export function buildAuditArgs(input: {
  prompt: string;
  settingsPath: string;
  model?: string;
  auditEffort?: string;
  outputFormat?: 'json' | 'stream-json';
}): string[] {
  const outputFormat = input.outputFormat ?? 'json';
  return [
    '-p',
    input.prompt,
    '--permission-mode',
    'plan',
    '--permission-prompts',
    'none',
    '--output-format',
    outputFormat,
    ...(outputFormat === 'stream-json' ? ['--verbose'] : []),
    '--settings',
    input.settingsPath,
    ...modelFlags({ model: input.model, effort: input.auditEffort }),
    '--allowedTools',
    AUDIT_TOOLS,
  ];
}

/** Prompt for the automatic rework after a BLOCK verdict. */
export function buildReworkPrompt(
  brief: Brief,
  task: { id: string; branch: string },
  findings: string,
): string {
  return `${buildAgentPrompt(brief, task)}

## This is a rework pass after a failed audit
The auditor blocked this change. Fix every blocker it listed, keep the change inside the allowed paths, re-run the test command, and commit only source and config files.

Audit findings:
\`\`\`
${findings}
\`\`\`

Finish by rewriting result.md with what you changed and the fresh test evidence.
`;
}

/** Prompt for the automatic repair pass: same contract, plus the failing test output. */
export function buildFixPrompt(
  brief: Brief,
  task: { id: string; branch: string },
  failure: string,
): string {
  return `${buildAgentPrompt(brief, task)}

## This is a repair pass
The test command failed after the previous pass. Fix the cause, keep the change inside the allowed paths, re-run the test command, and commit only source and config files.

Test command: \`${brief.testCommand}\`

Last failure output (tail):
\`\`\`
${failure}
\`\`\`

Finish by rewriting result.md with what you changed and the fresh test evidence.
`;
}

export function buildAgentPrompt(brief: Brief, task: { id: string; branch: string }): string {
  return `# Task ${task.id} on branch ${task.branch}

## goal
${brief.goal}

## non-goals
${brief.nonGoals || '(none stated)'}

## allowed paths (whitelist: touch nothing else)
${brief.allowedPaths.map((p) => `- ${p}`).join('\n')}

## acceptance
${brief.acceptance}

## test command
${brief.testCommand}

## base branch
${brief.base}

## deliverables
${brief.deliverables}

## escalate when
${brief.escalateWhen}

## Contract
- Work only inside this worktree, and only within the allowed paths above.
- Run the test command yourself and paste the evidence into result.md.
- Commit only the source and config files you changed, with a clear message.
- Never commit result.md or any other artifact. Write result.md in the worktree root and leave it untracked; never stage it with git add.
- Never run git push, git reset --hard, or rm -rf.
- If the escalate condition happens, stop and write result.md with a BLOCKED section stating what a human must decide.
- Finish by writing result.md: summary of changes, tests run with their output, open questions.
`;
}
