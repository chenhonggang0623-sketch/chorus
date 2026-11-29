import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { money, stageLabel, stageTone, statusLabel, testLabel, testTone, verdictLabel } from '../labels';
import type { Draft, TaskView } from '../types';

interface Props {
  tasks: TaskView[];
  drafts: Draft[];
  onOpen: (id: string) => void;
  onChanged: () => void;
  onSplit: () => void;
  onNewBrief: () => void;
  onEdit: (id: string) => void;
}

const GROUPS = [
  { key: 'todo', title: '待启动', hint: '只写了任务书，还没有会话' },
  { key: 'doing', title: '进行中', hint: '会话、测试或审计在跑' },
  { key: 'done', title: '已完成', hint: '审计通过并已合并' },
] as const;

function groupOf(task: TaskView): 'todo' | 'doing' | 'done' {
  if (task.status === 'merged') return 'done';
  if (task.status === 'draft') return 'todo';
  return 'doing';
}

function Card({
  task,
  selected,
  onToggle,
  onOpen,
  onEdit,
}: {
  task: TaskView;
  selected: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onEdit: () => void;
}) {
  const attention = task.status === 'needs-human' || task.status === 'blocked';
  const tone = testTone(task.testStatus);
  const derived = stageTone(task.stage);
  return (
    <div className={`card enter mb-2 p-3 ${attention ? 'card-attention' : ''}`}>
      <div className="flex items-start gap-2.5">
        <input
          type="checkbox"
          checked={selected}
          onChange={onToggle}
          className="mt-1 h-3.5 w-3.5 accent-[var(--accent)]"
        />
        <button onClick={onOpen} className="min-w-0 flex-1 text-left">
          <div className="flex items-center gap-2">
            <span
              className="dot"
              style={{
                background: task.running
                  ? 'var(--ok)'
                  : attention
                    ? 'var(--bad)'
                    : 'var(--ink-3)',
              }}
            />
            <span className="mono truncate font-medium text-[var(--ink)]">{task.id}</span>
          </div>
          <p className="mt-1 line-clamp-2 text-[12px] leading-snug text-[var(--ink-2)]">
            {task.goal.replace(/\n/g, ' ')}
          </p>
        </button>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className={`pill ${attention ? 'pill-bad' : task.status === 'draft' && !task.confirmed ? '' : 'pill-accent'}`}>
          {task.status === 'draft' ? (task.confirmed ? '任务书' : '草稿') : statusLabel(task.status)}
        </span>
        <span
          className={`pill ${derived === 'ok' ? 'pill-ok' : derived === 'bad' ? 'pill-bad' : ''}`}
          title={task.stageReason}
        >
          {stageLabel(task.stage)}
        </span>
        <span className={`pill ${tone === 'ok' ? 'pill-ok' : tone === 'bad' ? 'pill-bad' : ''}`}>
          {testLabel(task.testStatus, task.testAttempts)}
        </span>
        {task.audit && (
          <span className={`pill ${task.audit === 'PASS' ? 'pill-ok' : 'pill-bad'}`}>
            {verdictLabel(task.audit)}
          </span>
        )}
        {task.costUsd != null && <span className="caption ml-auto">{money(task.costUsd)}</span>}
        {task.status === 'draft' && (
          <button
            onClick={onEdit}
            className={`btn btn-quiet h-6 px-2 text-[11px] ${task.costUsd == null ? 'ml-auto' : ''}`}
          >
            编辑
          </button>
        )}
      </div>
    </div>
  );
}

export function Board({ tasks, drafts, onOpen, onChanged, onSplit, onNewBrief, onEdit }: Props) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => setSelected(new Set()), [tasks.length]);

  const grouped = useMemo(() => {
    const map = { todo: [] as TaskView[], doing: [] as TaskView[], done: [] as TaskView[] };
    for (const task of tasks) map[groupOf(task)].push(task);
    return map;
  }, [tasks]);

  async function startSelected() {
    if (selected.size === 0) return;
    setBusy(true);
    setError('');
    try {
      await api.start([...selected]);
      setSelected(new Set());
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const startable = grouped.todo.length > 0 || grouped.doing.some((t) => !t.running);

  return (
    <div className="enter">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button onClick={onSplit} className="btn btn-primary">
          需求拆解
        </button>
        <button onClick={onNewBrief} className="btn">
          写任务书
        </button>
        {drafts.length > 0 && (
          <button onClick={onSplit} className="btn btn-quiet">
            {drafts.length} 份草稿待确认
          </button>
        )}
        {selected.size > 0 ? (
          <div className="ml-auto flex items-center gap-2">
            <span className="caption">已选 {selected.size} 个</span>
            <button onClick={() => setSelected(new Set())} className="btn btn-quiet">
              取消
            </button>
            <button onClick={startSelected} disabled={busy} className="btn btn-primary">
              {busy ? '启动中…' : '确认启动'}
            </button>
          </div>
        ) : (
          <span className="caption ml-auto">
            {startable ? '勾选卡片后点「确认启动」' : ''}
          </span>
        )}
        {error && <span className="w-full text-[12px] text-[var(--bad)]">{error}</span>}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        {GROUPS.map((group) => (
          <section key={group.key} className="group p-2.5">
            <header className="mb-2 flex items-baseline justify-between px-1.5">
              <div>
                <h2 className="title">{group.title}</h2>
                <p className="caption mt-0.5">{group.hint}</p>
              </div>
              <span className="caption">{grouped[group.key].length}</span>
            </header>
            <div className="min-h-20">
              {grouped[group.key].map((task) => (
                <Card
                  key={task.id}
                  task={task}
                  selected={selected.has(task.id)}
                  onToggle={() => {
                    const next = new Set(selected);
                    if (next.has(task.id)) next.delete(task.id);
                    else next.add(task.id);
                    setSelected(next);
                  }}
                  onOpen={() => onOpen(task.id)}
                  onEdit={() => onEdit(task.id)}
                />
              ))}
              {grouped[group.key].length === 0 && (
                <div className="rounded-[10px] border border-dashed border-[var(--line)] px-3 py-8 text-center">
                  <p className="caption">
                    {group.key === 'todo'
                      ? '拆一条需求，或者写一份任务书'
                      : group.key === 'doing'
                        ? '还没有会话在跑'
                        : '通过审计的任务会出现在这里'}
                  </p>
                </div>
              )}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
