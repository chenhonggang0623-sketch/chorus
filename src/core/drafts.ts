import type { DatabaseSync } from 'node:sqlite';
import type { Brief } from './brief.ts';
import type { DraftBrief } from './split.ts';

export interface Draft extends DraftBrief {
  id: number;
  source: string;
  createdAt: string;
}

interface DraftRow {
  id: number;
  task_id: string;
  payload: string;
  source: string | null;
  created_at: string;
}

function rowToDraft(row: DraftRow): Draft {
  const payload = JSON.parse(row.payload) as { brief: Brief; reason?: string };
  return {
    id: row.id,
    taskId: row.task_id,
    brief: payload.brief,
    reason: payload.reason ?? '',
    source: row.source ?? '',
    createdAt: row.created_at,
  };
}

export function insertDrafts(
  db: DatabaseSync,
  drafts: DraftBrief[],
  source: string,
): Draft[] {
  const now = new Date().toISOString();
  const statement = db.prepare(
    'INSERT INTO drafts (task_id, payload, source, created_at) VALUES (?, ?, ?, ?)',
  );
  const created: Draft[] = [];
  for (const draft of drafts) {
    const info = statement.run(
      draft.taskId,
      JSON.stringify({ brief: draft.brief, reason: draft.reason }),
      source,
      now,
    );
    created.push({ ...draft, id: Number(info.lastInsertRowid), source, createdAt: now });
  }
  return created;
}

export function listDrafts(db: DatabaseSync): Draft[] {
  const rows = db.prepare('SELECT * FROM drafts ORDER BY id').all() as unknown as DraftRow[];
  return rows.map(rowToDraft);
}

export function updateDraft(
  db: DatabaseSync,
  id: number,
  input: { taskId: string; brief: Brief; reason?: string },
): Draft | null {
  const info = db
    .prepare('UPDATE drafts SET task_id = ?, payload = ? WHERE id = ?')
    .run(input.taskId, JSON.stringify({ brief: input.brief, reason: input.reason ?? '' }), id);
  if (info.changes === 0) return null;
  const row = db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) as unknown as DraftRow;
  return rowToDraft(row);
}

export function removeDraft(db: DatabaseSync, id: number): boolean {
  return db.prepare('DELETE FROM drafts WHERE id = ?').run(id).changes > 0;
}

export function removeDrafts(db: DatabaseSync, ids: number[]): void {
  const statement = db.prepare('DELETE FROM drafts WHERE id = ?');
  for (const id of ids) statement.run(id);
}
