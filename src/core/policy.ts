import { createHash } from 'node:crypto';
import type { Effort, RepoConfig } from './config.ts';

/**
 * The slice of config a task runs under, frozen when the task row is created.
 * Deployment knobs (maxConcurrent, split, budget.perRunUsd) stay live; everything
 * that changes a single task's behaviour or authorization is captured here.
 */
export interface PolicySnapshot {
  /** sha256 of the fields below, truncated; identity only, no ordering implied. */
  digest: string;
  model?: string;
  effort?: Effort;
  auditEffort?: Effort;
  permissionMode: 'acceptEdits' | 'bypassPermissions';
  copyToWorktree: string[];
  sessionTimeoutMinutes: number;
  auditTimeoutMinutes: number;
  testTimeoutMinutes: number;
  perTaskUsd: number | null;
  onExceed: 'warn' | 'pause';
}

/** Old rows have no snapshot; the fallback is marked so the merge gate can warn. */
export interface PolicyLookup {
  policy: PolicySnapshot;
  legacy: boolean;
}

function body(config: RepoConfig): Omit<PolicySnapshot, 'digest'> {
  return {
    model: config.model,
    effort: config.effort,
    auditEffort: config.auditEffort,
    permissionMode: config.permissionMode,
    copyToWorktree: config.copyToWorktree,
    sessionTimeoutMinutes: config.sessionTimeoutMinutes,
    auditTimeoutMinutes: config.auditTimeoutMinutes,
    testTimeoutMinutes: config.testTimeoutMinutes,
    perTaskUsd: config.budget.perTaskUsd,
    onExceed: config.budget.onExceed,
  };
}

/** Stable digest: key order is fixed by the literal above, undefined drops out. */
export function digestOf(config: RepoConfig): string {
  return createHash('sha256').update(JSON.stringify(body(config))).digest('hex').slice(0, 16);
}

export function snapshotPolicy(config: RepoConfig): PolicySnapshot {
  return { digest: digestOf(config), ...body(config) };
}

/** A task's own policy, or the current config for rows that predate snapshots. */
export function policyOf(task: { policyJson: string | null }, config: RepoConfig): PolicyLookup {
  if (task.policyJson) {
    try {
      return { policy: JSON.parse(task.policyJson) as PolicySnapshot, legacy: false };
    } catch {
      // A hand-edited or truncated row must not take the session down; fall back.
    }
  }
  return { policy: snapshotPolicy(config), legacy: true };
}
