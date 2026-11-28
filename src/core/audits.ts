import type { DatabaseSync } from 'node:sqlite';

export interface AuditRecord {
  verdict: 'PASS' | 'BLOCK';
  reportPath: string;
  ts: string;
  /** The commit the audit judged; null for records written before this column existed. */
  headSha: string | null;
}

interface AuditRow {
  verdict: 'PASS' | 'BLOCK';
  report_path: string;
  ts: string;
  head_sha: string | null;
}

export function recordAudit(
  db: DatabaseSync,
  taskId: string,
  verdict: 'PASS' | 'BLOCK',
  reportPath: string,
  headSha: string | null,
): void {
  db.prepare('INSERT INTO audits (task_id, ts, verdict, report_path, head_sha) VALUES (?, ?, ?, ?, ?)').run(
    taskId,
    new Date().toISOString(),
    verdict,
    reportPath,
    headSha,
  );
}

export function lastAudit(db: DatabaseSync, taskId: string): AuditRecord | null {
  const row = db
    .prepare('SELECT verdict, report_path, ts, head_sha FROM audits WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .get(taskId) as AuditRow | undefined;
  if (!row) return null;
  return { verdict: row.verdict, reportPath: row.report_path, ts: row.ts, headSha: row.head_sha ?? null };
}
