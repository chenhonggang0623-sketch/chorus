export interface Brief {
  goal: string;
  nonGoals: string;
  allowedPaths: string[];
  acceptance: string;
  testCommand: string;
  base: string;
  deliverables: string;
  escalateWhen: string;
}

const ALIASES: Record<string, keyof Brief> = {
  goal: 'goal',
  '目标': 'goal',
  'non-goals': 'nonGoals',
  'non goals': 'nonGoals',
  '非目标': 'nonGoals',
  'allowed paths': 'allowedPaths',
  '允许路径': 'allowedPaths',
  '允许路径白名单': 'allowedPaths',
  acceptance: 'acceptance',
  'acceptance criteria': 'acceptance',
  '验收标准': 'acceptance',
  'test command': 'testCommand',
  '测试命令': 'testCommand',
  base: 'base',
  'base branch': 'base',
  '基线分支': 'base',
  deliverables: 'deliverables',
  '交付物': 'deliverables',
  'escalate when': 'escalateWhen',
  escalate: 'escalateWhen',
  '升级条件': 'escalateWhen',
};

const REQUIRED_TEXT: Array<Exclude<keyof Brief, 'allowedPaths'>> = [
  'goal',
  'acceptance',
  'testCommand',
  'base',
  'deliverables',
  'escalateWhen',
];

export function parseBrief(markdown: string): Brief {
  const brief: Brief = {
    goal: '',
    nonGoals: '',
    allowedPaths: [],
    acceptance: '',
    testCommand: '',
    base: '',
    deliverables: '',
    escalateWhen: '',
  };

  let current: keyof Brief | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    if (current === null) return;
    const text = buffer.join('\n').trim();
    if (current === 'allowedPaths') {
      brief.allowedPaths = text
        .split('\n')
        .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
        .filter((line) => line.length > 0);
    } else {
      brief[current] = text as never;
    }
  };

  for (const line of markdown.split('\n')) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flush();
      const key = ALIASES[heading[1].toLowerCase()];
      current = key ?? null;
      buffer = [];
      continue;
    }
    if (current !== null) buffer.push(line);
  }
  flush();
  return brief;
}

/** Render a brief back to the eight-field markdown the parser reads. */
export function formatBrief(id: string, brief: Brief): string {
  const paths = brief.allowedPaths.map((path) => `- ${path}`).join('\n');
  return [
    `# ${id}`,
    '',
    '## goal',
    brief.goal,
    '',
    '## non-goals',
    brief.nonGoals,
    '',
    '## allowed paths',
    paths,
    '',
    '## acceptance',
    brief.acceptance,
    '',
    '## test command',
    brief.testCommand,
    '',
    '## base',
    brief.base,
    '',
    '## deliverables',
    brief.deliverables,
    '',
    '## escalate when',
    brief.escalateWhen,
    '',
  ].join('\n');
}

export function validateBrief(brief: Brief): string[] {
  const errors: string[] = [];
  for (const field of REQUIRED_TEXT) {
    if (!brief[field].trim()) errors.push(`missing field: ${field}`);
  }
  if (brief.allowedPaths.length === 0) errors.push('missing field: allowedPaths');
  for (const path of brief.allowedPaths) {
    if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) {
      errors.push(`allowedPaths entry must be relative: ${path}`);
    } else if (path.split(/[\\/]/).includes('..')) {
      errors.push(`allowedPaths entry must stay inside the worktree: ${path}`);
    }
  }
  return errors;
}
