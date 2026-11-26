import { extractResult } from './audit.ts';
import { validateBrief, type Brief } from './brief.ts';

export interface DraftBrief {
  taskId: string;
  brief: Brief;
  reason: string;
}

export function buildSplitPrompt(input: {
  requirement: string;
  repoSummary: string;
  maxBriefs: number;
}): string {
  return `You split a requirement into independent development tasks for parallel execution.

## Requirement
${input.requirement}

## Repository shape
${input.repoSummary}

## Rules
- Produce at most ${input.maxBriefs} tasks. If that is too many, merge related work instead of splitting further.
- Allowed paths of any two tasks MUST NOT overlap: no shared file, no parent/child directories. Shared files (routes, schemas, config) force those tasks to merge.
- Each task must be finishable in one session: analysis, design, code, tests.
- The test command must be runnable in this repository as-is.
- Write paths relative to the repository root, no leading slash, no "..".

## Output
Return ONLY a JSON array, no prose, no code fence. Each element:
{
  "taskId": "kebab-case-id",
  "reason": "one line on why this is a separate task",
  "brief": {
    "goal": "...",
    "nonGoals": "...",
    "allowedPaths": ["..."],
    "acceptance": "...",
    "testCommand": "...",
    "base": "dev-ai",
    "deliverables": "result.md: what changed, tests run, open questions",
    "escalateWhen": "..."
  }
}
`;
}

function asBrief(raw: unknown): Brief | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const text = (key: string): string => (typeof value[key] === 'string' ? (value[key] as string) : '');
  const paths = Array.isArray(value.allowedPaths)
    ? value.allowedPaths.filter((p): p is string => typeof p === 'string')
    : [];
  return {
    goal: text('goal'),
    nonGoals: text('nonGoals'),
    allowedPaths: paths,
    acceptance: text('acceptance'),
    testCommand: text('testCommand'),
    base: text('base'),
    deliverables: text('deliverables'),
    escalateWhen: text('escalateWhen'),
  };
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || `task-${Date.now().toString(36)}`;
}

function extractArray(text: string): unknown[] | null {
  const fenced = text.replace(/^```(?:json)?\s*|\s*```$/gm, '').trim();
  const start = fenced.indexOf('[');
  const end = fenced.lastIndexOf(']');
  if (start === -1 || end === -1 || end < start) return null;
  try {
    const parsed = JSON.parse(fenced.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Turn the model's answer into validated drafts; invalid entries become errors, not drafts. */
export function parseSplit(
  stdout: string,
  maxBriefs: number,
): { drafts: DraftBrief[]; errors: string[] } {
  const text = extractResult(stdout);
  const items = extractArray(text);
  if (!items) return { drafts: [], errors: ['model did not return a JSON array of drafts'] };

  const drafts: DraftBrief[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (drafts.length >= maxBriefs) break;
    const raw = (item ?? {}) as Record<string, unknown>;
    const brief = asBrief(raw.brief);
    if (!brief) {
      errors.push('draft without a brief object');
      continue;
    }
    const briefErrors = validateBrief(brief);
    if (briefErrors.length > 0) {
      errors.push(`draft ${String(raw.taskId ?? '?')}: ${briefErrors.join(', ')}`);
      continue;
    }
    let taskId = typeof raw.taskId === 'string' ? slugify(raw.taskId) : slugify(brief.goal);
    while (seen.has(taskId)) taskId = `${taskId}-2`;
    seen.add(taskId);
    drafts.push({
      taskId,
      brief,
      reason: typeof raw.reason === 'string' ? raw.reason : '',
    });
  }

  if (drafts.length === 0) errors.push('no usable draft after validation');
  return { drafts, errors };
}
