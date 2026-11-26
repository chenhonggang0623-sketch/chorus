import { useState } from 'react';
import { api } from '../api';
import type { Brief } from '../types';
import { BriefFields } from './BriefFields';

const EMPTY: Brief = {
  goal: '',
  nonGoals: '',
  allowedPaths: [],
  acceptance: '',
  testCommand: '',
  base: 'dev-ai',
  deliverables: 'result.md：改动摘要、测试命令与输出、遗留问题。',
  escalateWhen: '',
};

export function BriefEditor({
  initial,
  onSaved,
  onClose,
}: {
  initial?: { id: string; brief: Brief };
  onSaved: (mode: 'draft' | 'task') => void;
  onClose: () => void;
}) {
  const [id, setId] = useState(initial?.id ?? '');
  const [brief, setBrief] = useState<Brief>(initial?.brief ?? EMPTY);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState<'draft' | 'task' | ''>('');

  async function save(mode: 'draft' | 'task') {
    const taskId = id.trim();
    if (!taskId) {
      setError('先给任务起个名字');
      return;
    }
    setSaving(mode);
    setError('');
    try {
      await api.saveBrief(taskId, brief, mode === 'task');
      onSaved(mode);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving('');
    }
  }

  return (
    <div className="enter mx-auto max-w-3xl">
      <div className="mb-3 flex items-baseline justify-between">
        <div>
          <h1 className="title-xl">{initial ? '编辑任务书' : '写任务书'}</h1>
          <p className="caption mt-1">
            「存为草稿」先留在待启动，随时可以再改；「保存为任务书」确认可以启动。
          </p>
        </div>
        <button onClick={onClose} className="btn btn-quiet">
          关闭
        </button>
      </div>

      <div className="panel space-y-4 p-5">
        <div className="grid gap-1 sm:grid-cols-[132px_minmax(0,1fr)] sm:gap-3">
          <div className="pt-1">
            <div className="text-[12.5px] font-medium">任务名</div>
            <div className="caption mt-0.5">小写，短横线分隔</div>
          </div>
          <input
            value={id}
            onChange={(e) => setId(e.target.value)}
            disabled={Boolean(initial)}
            placeholder="user-pagination"
            className="field mono disabled:opacity-60"
          />
        </div>

        <BriefFields brief={brief} onChange={setBrief} />
      </div>

      <div className="mt-3 flex items-center gap-2">
        <button onClick={() => save('draft')} disabled={!!saving} className="btn">
          {saving === 'draft' ? '保存中…' : '存为草稿'}
        </button>
        <button onClick={() => save('task')} disabled={!!saving} className="btn btn-primary">
          {saving === 'task' ? '保存中…' : '保存为任务书'}
        </button>
        {error && <span className="whitespace-pre-wrap text-[12px] text-[var(--bad)]">{error}</span>}
      </div>
    </div>
  );
}
