import type { DatabaseSync } from 'node:sqlite';

export interface AuditRecord {
  verdict: 'PASS' | 'BLOCK';
  reportPath: string;
  ts: string;
  /** The commit the audit judged; null for records written before this column existed. */
  headSha: string | null;
  /** The policy snapshot in force during the audit; null for records that predate it. */
  policyDigest: string | null;
}

interface AuditRow {
  verdict: 'PASS' | 'BLOCK';
  report_path: string;
  ts: string;
  head_sha: string | null;
  policy_digest: string | null;
}

export function recordAudit(
  db: DatabaseSync,
  taskId: string,
  verdict: 'PASS' | 'BLOCK',
  reportPath: string,
  headSha: string | null,
  policyDigest: string | null = null,
): void {
  db.prepare(
    'INSERT INTO audits (task_id, ts, verdict, report_path, head_sha, policy_digest) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(taskId, new Date().toISOString(), verdict, reportPath, headSha, policyDigest);
}

export function lastAudit(db: DatabaseSync, taskId: string): AuditRecord | null {
  const row = db
    .prepare(
      'SELECT verdict, report_path, ts, head_sha, policy_digest FROM audits WHERE task_id = ? ORDER BY id DESC LIMIT 1',
    )
    .get(taskId) as AuditRow | undefined;
  if (!row) return null;
  return {
    verdict: row.verdict,
    reportPath: row.report_path,
    ts: row.ts,
    headSha: row.head_sha ?? null,
    policyDigest: row.policy_digest ?? null,
  };
}
