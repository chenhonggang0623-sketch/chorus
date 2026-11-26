import type { BudgetConfig } from './config.ts';

export interface BudgetInput {
  /** Accumulated cost of the task about to run another automatic session. */
  taskCostUsd: number;
  /** Accumulated cost of every task started by this server process. */
  runCostUsd: number;
}

export interface BudgetVerdict {
  exceeded: boolean;
  /** Automatic sessions must not start; a human can still start one by hand. */
  paused: boolean;
  reasons: string[];
}

export function budgetVerdict(budget: BudgetConfig, input: BudgetInput): BudgetVerdict {
  const reasons: string[] = [];
  if (budget.perTaskUsd !== null && input.taskCostUsd >= budget.perTaskUsd) {
    reasons.push(`task cost $${input.taskCostUsd.toFixed(2)} reached cap $${budget.perTaskUsd.toFixed(2)}`);
  }
  if (budget.perRunUsd !== null && input.runCostUsd >= budget.perRunUsd) {
    reasons.push(`run cost $${input.runCostUsd.toFixed(2)} reached cap $${budget.perRunUsd.toFixed(2)}`);
  }
  const exceeded = reasons.length > 0;
  return { exceeded, paused: exceeded && budget.onExceed === 'pause', reasons };
}
