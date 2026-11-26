import type { Brief, Draft, InboxItem, Overview, TaskDetail, TaskView } from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const value = body as { errors?: string[]; error?: string; raw?: string } | null;
    const message = value?.errors?.join(' ｜ ') ?? value?.error ?? `HTTP ${res.status}`;
    const raw = value?.raw ? `\n\n模型原始输出（尾部）：\n${value.raw.slice(-1500)}` : '';
    throw new Error(message + raw);
  }
  return body as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

export const api = {
  overview: () => request<Overview>('/api/overview'),
  tasks: () => request<{ tasks: TaskView[] }>('/api/tasks'),
  inbox: () => request<{ items: InboxItem[] }>('/api/inbox'),
  drafts: () => request<{ drafts: Draft[] }>('/api/drafts'),
  detail: (id: string) => request<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`),
  log: (id: string, kind: 'session' | 'audit', offset: number) =>
    request<{ offset: number; chunk: string }>(
      `/api/tasks/${encodeURIComponent(id)}/log/${kind}?offset=${offset}`,
    ),
  streamUrl: (id: string, kind: 'session' | 'audit', offset: number) =>
    `/api/tasks/${encodeURIComponent(id)}/stream/${kind}?offset=${offset}`,
  start: (ids: string[]) => request<{ started: string[] }>('/api/start', json({ ids })),
  stop: (id: string) => request<{ stopped: boolean }>(`/api/tasks/${encodeURIComponent(id)}/stop`, json({})),
  audit: (id: string) => request<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}/audit`, json({})),
  merge: (id: string) => request<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}/merge`, json({})),
  saveBrief: (id: string, brief: Brief, confirm: boolean) =>
    request<{ ok: boolean; confirmed: boolean }>(
      `/api/tasks/${encodeURIComponent(id)}/brief`,
      { ...json({ ...brief, confirm }), method: 'PUT' },
    ),
  split: (input: { requirement?: string; file?: string }) =>
    request<{ drafts: Draft[]; errors: string[] }>('/api/split', json(input)),
  updateDraft: (id: number, input: { taskId: string; brief: Brief; reason: string }) =>
    request<{ draft: Draft }>(
      `/api/drafts/${id}`,
      { ...json(input), method: 'PUT' },
    ),
  deleteDraft: (id: number) =>
    request<{ ok: boolean }>(`/api/drafts/${id}`, { method: 'DELETE' }),
  saveDrafts: (ids: number[]) =>
    request<{ created: string[] }>('/api/drafts/save', json({ ids })),
};
