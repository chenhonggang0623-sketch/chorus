import type { Brief } from './brief.ts';

export function buildAuditPrompt(input: { brief: Brief; diff: string; testOutput: string }): string {
  const { brief, diff, testOutput } = input;
  return `You are a read-only auditor. Judge whether the change below satisfies the task brief.

## Task brief
- goal: ${brief.goal}
- non-goals: ${brief.nonGoals || '(none stated)'}
- allowed paths: ${brief.allowedPaths.join(', ')}
- base branch: ${brief.base}
- acceptance: ${brief.acceptance}
- deliverables: ${brief.deliverables}
- escalate when: ${brief.escalateWhen}

## Diff (base...HEAD)
\`\`\`diff
${diff}
\`\`\`

## Test output provided by the implementer
\`\`\`
${testOutput}
\`\`\`

## Rules
- Read-only: do not modify files, do not run tests.
- result.md is the expected deliverable and is written at the worktree root; it does not count as an out-of-whitelist change.
- The base branch is the one named in the brief. It may not be "master" or "main"; do not guess.
- Check: acceptance met, no files touched outside the allowed paths (result.md excepted), tests actually cover the change, no obvious defect.
- First line of your answer must be exactly one of: VERDICT: PASS|BLOCK
- After the verdict line, list findings by severity (blocker, major, minor), each with file and line.
`;
}

export function extractResult(stdout: string): string {
  const lines = stdout.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as { result?: unknown };
      if (typeof parsed.result === 'string') return parsed.result;
      break;
    } catch {
      // not the JSON envelope line
    }
  }
  return stdout;
}

export function parseVerdict(stdout: string): 'PASS' | 'BLOCK' | null {
  const text = extractResult(stdout);
  const matches = [...text.matchAll(/^VERDICT:\s*(PASS|BLOCK)\s*$/gm)];
  if (matches.length === 0) return null;
  return matches[matches.length - 1][1] as 'PASS' | 'BLOCK';
}
