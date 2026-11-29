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

export type Column = 'draft' | 'running' | 'needAudit' | 'needsHuman' | 'readyToMerge' | 'merged';

export interface TaskView {
  id: string;
  status: string;
  branch: string | null;
  base: string | null;
  commits: number;
  audit: string | null;
  costUsd: number | null;
  durationMs: number | null;
  lastActivityAt: string | null;
  running: boolean;
  goal: string;
  testStatus: 'pass' | 'fail' | null;
  testAttempts: number;
  reviewAttempts: number;
  column: Column;
  /** Derived by the server: what the task needs now. */
  stage: 'person' | 'working' | 'idle';
  stageReason: string;
  confirmed: boolean;
}

export interface Overview {
  columns: Record<Column, number>;
  stages: Record<'person' | 'working' | 'idle', number>;
  concurrency: { running: number; max: number };
  runCostUsd: number;
  budget: {
    perTaskUsd: number | null;
    perRunUsd: number | null;
    onExceed: 'warn' | 'pause';
    exceeded: boolean;
    paused: boolean;
    reasons: string[];
  };
  model: string | null;
  effort: string | null;
}

export interface InboxItem {
  id: string;
  kind: string;
  detail: string;
}

export interface Draft {
  id: number;
  taskId: string;
  brief: Brief;
  reason: string;
  source: string;
  createdAt: string;
}

export interface TaskDetail {
  id: string;
  brief: Brief;
  task: {
    status: string;
    costUsd: number | null;
    durationMs: number | null;
    sessionId: string | null;
  } | null;
  status: string;
  confirmed: boolean;
  running: boolean;
  audit: { verdict: string; ts: string } | null;
  diff: string;
  result: string;
  testLog: string;
  testStatus: 'pass' | 'fail' | null;
  testAttempts: number;
  auditReport: string;
  logs: Record<'session' | 'audit', { path: string; offset: number; exists: boolean }>;
}

export interface StreamEvent {
  type: string;
  message?: { content?: Array<Record<string, unknown>> };
  result?: string;
  total_cost_usd?: number;
  duration_ms?: number;
}
