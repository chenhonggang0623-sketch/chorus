import type { DatabaseSync } from 'node:sqlite';

export interface AuditRecord {
  verdict: 'PASS' | 'BLOCK';
  reportPath: string;
  ts: string;
}

interface AuditRow {
  verdict: 'PASS' | 'BLOCK';
  report_path: string;
  ts: string;
}

export function recordAudit(
  db: DatabaseSync,
  taskId: string,
  verdict: 'PASS' | 'BLOCK',
  reportPath: string,
): void {
  db.prepare('INSERT INTO audits (task_id, ts, verdict, report_path) VALUES (?, ?, ?, ?)').run(
    taskId,
    new Date().toISOString(),
    verdict,
    reportPath,
  );
}

export function lastAudit(db: DatabaseSync, taskId: string): AuditRecord | null {
  const row = db
    .prepare('SELECT verdict, report_path, ts FROM audits WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .get(taskId) as AuditRow | undefined;
  if (!row) return null;
  return { verdict: row.verdict, reportPath: row.report_path, ts: row.ts };
}
