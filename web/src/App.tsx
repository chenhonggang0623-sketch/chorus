import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { Board } from './components/Board';
import { BriefEditor } from './components/BriefEditor';
import { DraftPanel } from './components/DraftPanel';
import { Inbox } from './components/Inbox';
import { TaskView } from './components/TaskView';
import { money } from './labels';
import type { Brief, Draft, InboxItem, Overview, TaskView as TaskRow } from './types';

type View = 'board' | 'inbox' | 'task' | 'split' | 'brief';

export default function App() {
  const [view, setView] = useState<View>('board');
  const [overview, setOverview] = useState<Overview | null>(null);
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [selectedTask, setSelectedTask] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; brief: Brief } | null>(null);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    try {
      const [o, t, i, d] = await Promise.all([api.overview(), api.tasks(), api.inbox(), api.drafts()]);
      setOverview(o);
      setTasks(t.tasks);
      setInbox(i.items);
      setDrafts(d.drafts);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  function openTask(id: string) {
    setSelectedTask(id);
    setView('task');
  }

  return (
    <div className="flex h-full flex-col bg-[var(--group-bg)] text-[var(--ink)]">
      <header className="vibrancy hairline-b sticky top-0 z-10 flex flex-wrap items-center gap-4 px-5 py-2.5">
        <div className="flex items-baseline gap-2">
          <span className="title-xl leading-none">Chorus</span>
          <span className="caption">本地并行开发台</span>
        </div>

        <div className="seg">
          <button
            className="seg-item"
            data-active={view === 'board' || view === 'task'}
            onClick={() => setView('board')}
          >
            看板
          </button>
          <button className="seg-item" data-active={view === 'inbox'} onClick={() => setView('inbox')}>
            待办{inbox.length > 0 ? ` ${inbox.length}` : ''}
          </button>
        </div>

        {overview && (
          <div className="ml-auto flex flex-wrap items-center gap-2.5">
            <span className="pill">
              并发 {overview.concurrency.running}/{overview.concurrency.max}
            </span>
            <span className="pill">本轮 {money(overview.runCostUsd)}</span>
            <span className="pill pill-accent">
              {overview.model ?? '默认模型'}
              {overview.effort ? ` · ${overview.effort}` : ''}
            </span>
            {overview.budget.exceeded && (
              <span className="pill pill-warn">
                预算超限{overview.budget.paused ? ' · 已暂停自动会话' : ''}
              </span>
            )}
          </div>
        )}
      </header>

      {error && (
        <div className="border-b border-[color-mix(in_srgb,var(--bad)_35%,transparent)] bg-[color-mix(in_srgb,var(--bad)_10%,transparent)] px-5 py-1.5 text-[12px] text-[var(--bad)]">
          {error}
        </div>
      )}

      <main className="scroll-thin min-h-0 flex-1 overflow-auto px-5 py-4">
        {view === 'board' && (
          <Board
            tasks={tasks}
            drafts={drafts}
            onOpen={openTask}
            onChanged={refresh}
            onSplit={() => setView('split')}
            onNewBrief={() => {
              setEditing(null);
              setView('brief');
            }}
            onEdit={async (id) => {
              try {
                const detail = await api.detail(id);
                setEditing({ id, brief: detail.brief });
                setView('brief');
              } catch (err) {
                setError((err as Error).message);
              }
            }}
          />
        )}
        {view === 'inbox' && <Inbox items={inbox} onOpen={openTask} />}
        {view === 'split' && <DraftPanel drafts={drafts} onChanged={refresh} onClose={() => setView('board')} />}
        {view === 'brief' && (
          <BriefEditor
            initial={editing ?? undefined}
            onSaved={() => {
              refresh();
              const back = editing?.id;
              setEditing(null);
              if (back) {
                setSelectedTask(back);
                setView('task');
              } else {
                setView('board');
              }
            }}
            onClose={() => {
              setEditing(null);
              setView(editing ? 'task' : 'board');
            }}
          />
        )}
        {view === 'task' && selectedTask && (
          <TaskView
            taskId={selectedTask}
            tasks={tasks}
            onBack={() => setView('board')}
            onChanged={refresh}
            onSelect={setSelectedTask}
            onEditBrief={(id, brief) => {
              setEditing({ id, brief });
              setView('brief');
            }}
          />
        )}
      </main>
    </div>
  );
}
