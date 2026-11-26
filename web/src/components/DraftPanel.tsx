import { useState } from 'react';
import { api } from '../api';
import type { Brief, Draft } from '../types';

interface Props {
  drafts: Draft[];
  onChanged: () => void;
  onClose: () => void;
}

function pathsOverlap(a: string, b: string): boolean {
  const prefix = (p: string) => (p.includes('*') ? p.slice(0, p.indexOf('*')) : p).replace(/\/+$/, '');
  const covers = (x: string, y: string) => x === '' || x === y || y.startsWith(`${x}/`);
  return covers(prefix(a), prefix(b)) || covers(prefix(b), prefix(a));
}

const FIELD = 'field';

function DraftCard({
  draft,
  onSave,
  onDelete,
}: {
  draft: Draft;
  onSave: (id: number, taskId: string, brief: Brief) => Promise<void>;
  onDelete: (id: number) => Promise<void>;
}) {
  const [taskId, setTaskId] = useState(draft.taskId);
  const [brief, setBrief] = useState<Brief>(draft.brief);
  const [error, setError] = useState('');
  const field = (key: Exclude<keyof Brief, 'allowedPaths'>) => ({
    value: brief[key],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setBrief({ ...brief, [key]: e.target.value }),
    className: FIELD,
  });

  return (
    <div className="panel p-3">
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        <input
          value={taskId}
          onChange={(e) => setTaskId(e.target.value)}
          className={`${FIELD} mono w-52`}
        />
        <span className="caption min-w-0 flex-1 truncate">{draft.reason}</span>
        <button
          className="btn"
          onClick={() => onSave(draft.id, taskId, brief).catch((err: Error) => setError(err.message))}
        >
          保存修改
        </button>
        <button
          className="btn btn-danger"
          onClick={() => onDelete(draft.id).catch((err: Error) => setError(err.message))}
        >
          丢弃
        </button>
      </div>

      <div className="grid gap-2.5 md:grid-cols-2">
        <label className="grid gap-1">
          <span className="caption">目标</span>
          <textarea rows={3} {...field('goal')} />
        </label>
        <label className="grid gap-1">
          <span className="caption">验收标准</span>
          <textarea rows={3} {...field('acceptance')} />
        </label>
        <label className="grid gap-1">
          <span className="caption">允许路径（每行一个）</span>
          <textarea
            rows={3}
            className={`${FIELD} mono`}
            value={brief.allowedPaths.join('\n')}
            onChange={(e) =>
              setBrief({
                ...brief,
                allowedPaths: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean),
              })
            }
          />
        </label>
        <div className="grid gap-2.5">
          <label className="grid gap-1">
            <span className="caption">测试命令</span>
            <textarea rows={2} {...field('testCommand')} className={`${FIELD} mono`} />
          </label>
          <label className="grid gap-1">
            <span className="caption">基线分支</span>
            <input {...field('base')} />
          </label>
        </div>
      </div>
      {error && <p className="mt-2 text-[12px] text-[var(--bad)]">{error}</p>}
    </div>
  );
}

export function DraftPanel({ drafts, onChanged, onClose }: Props) {
  const [requirement, setRequirement] = useState('');
  const [splitting, setSplitting] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Set<number>>(new Set());

  async function runSplit() {
    setSplitting(true);
    setError('');
    try {
      const result = await api.split({ requirement });
      setRequirement('');
      onChanged();
      if (result.errors.length > 0) setError(result.errors.join('；'));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSplitting(false);
    }
  }

  async function saveSelected() {
    setError('');
    try {
      await api.saveDrafts([...selected]);
      setSelected(new Set());
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const conflicts: string[] = [];
  for (let i = 0; i < drafts.length; i++) {
    for (let j = i + 1; j < drafts.length; j++) {
      for (const a of drafts[i].brief.allowedPaths) {
        for (const b of drafts[j].brief.allowedPaths) {
          if (pathsOverlap(a, b)) conflicts.push(`${drafts[i].taskId} 与 ${drafts[j].taskId}：${a} / ${b}`);
        }
      }
    }
  }

  return (
    <div className="enter mx-auto max-w-4xl space-y-3">
      <div className="flex items-baseline justify-between">
        <h1 className="title-xl">需求拆解</h1>
        <button onClick={onClose} className="btn btn-quiet">
          关闭
        </button>
      </div>

      <div className="panel p-4">
        <textarea
          rows={5}
          value={requirement}
          onChange={(e) => setRequirement(e.target.value)}
          placeholder="把需求贴进来。模型会拆成若干互不重叠的任务书草稿，等你确认后才变成任务。"
          className="field"
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            onClick={runSplit}
            disabled={splitting || requirement.trim().length < 10}
            className="btn btn-primary"
          >
            {splitting ? '拆解中，约 1 分钟…' : '生成草稿'}
          </button>
          <button onClick={saveSelected} disabled={selected.size === 0} className="btn">
            保存选中为任务{selected.size ? `（${selected.size}）` : ''}
          </button>
          {error && <span className="text-[12px] text-[var(--bad)] whitespace-pre-wrap">{error}</span>}
        </div>
      </div>

      {conflicts.length > 0 && (
        <div className="panel border-[color-mix(in_srgb,var(--bad)_40%,transparent)] bg-[color-mix(in_srgb,var(--bad)_8%,var(--panel-bg))] p-3">
          <p className="pill pill-bad">路径冲突</p>
          <p className="caption mt-1.5">这些任务会改同一批文件，整批保存会被拒绝。合并它们，或改路径。</p>
          {conflicts.map((conflict) => (
            <p key={conflict} className="mono mt-1">
              {conflict}
            </p>
          ))}
        </div>
      )}

      <div className="space-y-2.5">
        {drafts.map((draft) => (
          <div key={draft.id} className="flex gap-2.5">
            <input
              type="checkbox"
              className="mt-3.5 h-3.5 w-3.5 accent-[var(--accent)]"
              checked={selected.has(draft.id)}
              onChange={() => {
                const next = new Set(selected);
                if (next.has(draft.id)) next.delete(draft.id);
                else next.add(draft.id);
                setSelected(next);
              }}
            />
            <div className="min-w-0 flex-1">
              <DraftCard
                draft={draft}
                onSave={async (id, taskId, brief) => {
                  await api.updateDraft(id, { taskId, brief, reason: draft.reason });
                  onChanged();
                }}
                onDelete={async (id) => {
                  await api.deleteDraft(id);
                  onChanged();
                }}
              />
            </div>
          </div>
        ))}
      </div>

      {drafts.length === 0 && (
        <div className="rounded-[12px] border border-dashed border-[var(--line)] px-4 py-10 text-center">
          <p className="caption">还没有草稿。贴一段需求，点「生成草稿」。</p>
        </div>
      )}
    </div>
  );
}
