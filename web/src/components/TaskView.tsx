import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { money, statusLabel, testLabel, verdictLabel } from '../labels';
import type { StreamEvent, TaskDetail, TaskView as TaskViewRow } from '../types';
import { EventCard, parseLines } from './Transcript';

interface Props {
  taskId: string;
  tasks: TaskViewRow[];
  onBack: () => void;
  onChanged: () => void;
  onSelect: (id: string) => void;
  onEditBrief: (id: string, brief: TaskDetail['brief']) => void;
}

const CONTEXT_TABS = [
  ['diff', '改动'],
  ['audit', '审计报告'],
  ['tests', '测试输出'],
  ['brief', '任务书'],
] as const;

function briefText(detail: TaskDetail): string {
  const b = detail.brief;
  return [
    `目标\n${b.goal}`,
    `非目标\n${b.nonGoals || '（未填写）'}`,
    `允许路径\n${b.allowedPaths.join('\n')}`,
    `验收标准\n${b.acceptance}`,
    `测试命令\n${b.testCommand}`,
    `基线分支\n${b.base}`,
    `交付物\n${b.deliverables}`,
    `升级条件\n${b.escalateWhen}`,
  ].join('\n\n');
}

export function TaskView({ taskId, tasks, onBack, onChanged, onSelect, onEditBrief }: Props) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [events, setEvents] = useState<StreamEvent[]>([]);
  const [kind, setKind] = useState<'session' | 'audit'>('session');
  const [contextTab, setContextTab] = useState<(typeof CONTEXT_TABS)[number][0]>('diff');
  const [follow, setFollow] = useState(true);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const streamRef = useRef<HTMLDivElement | null>(null);
  const sourceRef = useRef<EventSource | null>(null);

  async function load(preferredKind?: 'session' | 'audit') {
    const data = await api.detail(taskId);
    setDetail(data);
    const nextKind = preferredKind ?? (data.status === 'auditing' ? 'audit' : 'session');
    setKind(nextKind);
    setEvents([]);
    const initial = data.logs[nextKind];
    if (initial.exists) {
      const chunk = await api.log(taskId, nextKind, initial.offset);
      setEvents(parseLines(chunk.chunk));
      connect(nextKind, chunk.offset);
    } else {
      setStatus(nextKind === 'audit' ? '还没有审计输出' : '会话还没开始，启动后这里会实时显示');
    }
  }

  function connect(nextKind: 'session' | 'audit', offset: number) {
    sourceRef.current?.close();
    const source = new EventSource(api.streamUrl(taskId, nextKind, offset));
    sourceRef.current = source;
    setStatus('');
    source.addEventListener('chunk', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as { chunk: string };
      setEvents((prev) => [...prev, ...parseLines(data.chunk)]);
    });
    source.addEventListener('ping', () => setStatus('暂无新输出'));
    source.onerror = () => setStatus('输出已结束，或连接中断');
  }

  useEffect(() => {
    load().catch((err: Error) => setError(err.message));
    return () => sourceRef.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  useEffect(() => {
    if (follow && streamRef.current) streamRef.current.scrollTop = streamRef.current.scrollHeight;
  }, [events, follow]);

  async function act(name: string, run: () => Promise<unknown>) {
    setBusy(name);
    setError('');
    try {
      await run();
      await load();
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy('');
    }
  }

  const meta = detail
    ? [
        detail.running
          ? '运行中'
          : detail.status === 'draft'
            ? detail.confirmed
              ? '任务书 · 待启动'
              : '草稿 · 待确认'
            : statusLabel(detail.status),
        testLabel(detail.testStatus, detail.testAttempts),
        verdictLabel(detail.audit?.verdict ?? null),
        detail.task?.costUsd != null ? money(detail.task.costUsd) : null,
        detail.task?.durationMs ? `${Math.round(detail.task.durationMs / 1000)} 秒` : null,
      ]
        .filter(Boolean)
        .join(' · ')
    : '';

  const contextBody =
    contextTab === 'diff'
      ? detail?.diff || '还没有提交'
      : contextTab === 'audit'
        ? detail?.auditReport || '还没有审计报告'
        : contextTab === 'tests'
          ? detail?.testLog || detail?.result || '还没有测试输出'
          : detail
            ? briefText(detail)
            : '';

  return (
    <div className="enter flex h-[calc(100vh-96px)] gap-3">
      <aside className="panel flex w-52 shrink-0 flex-col overflow-hidden">
        <div className="hairline-b flex items-center justify-between px-3 py-2">
          <span className="caption">任务</span>
          <button onClick={onBack} className="btn btn-quiet h-6 px-2 text-[11px]">
            返回看板
          </button>
        </div>
        <div className="scroll-thin flex-1 overflow-auto p-1.5">
          {tasks.map((task) => {
            const attention = task.status === 'needs-human' || task.status === 'blocked';
            return (
              <button
                key={task.id}
                onClick={() => onSelect(task.id)}
                className={`mb-0.5 flex w-full items-center gap-2 rounded-[8px] px-2 py-1.5 text-left transition-colors ${
                  task.id === taskId
                    ? 'bg-[color-mix(in_srgb,var(--accent)_12%,transparent)]'
                    : 'hover:bg-[color-mix(in_srgb,var(--ink)_5%,transparent)]'
                }`}
              >
                <span
                  className="dot"
                  style={{
                    background: task.running ? 'var(--ok)' : attention ? 'var(--bad)' : 'var(--ink-3)',
                  }}
                />
                <span className="mono truncate">{task.id}</span>
              </button>
            );
          })}
        </div>
      </aside>

      <section className="panel flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="hairline-b flex flex-wrap items-center gap-2 px-4 py-2.5">
          <div className="min-w-0">
            <div className="mono truncate text-[13px] font-semibold">{taskId}</div>
            <div className="caption mt-0.5 truncate">{meta}</div>
          </div>
          <div className="ml-auto flex gap-1.5">
            {detail?.status === 'draft' && (
              <button className="btn" onClick={() => detail && onEditBrief(taskId, detail.brief)}>
                编辑任务书
              </button>
            )}
            <button className="btn" disabled={!!busy} onClick={() => act('start', () => api.start([taskId]))}>
              启动
            </button>
            <button className="btn" disabled={!!busy} onClick={() => act('stop', () => api.stop(taskId))}>
              停止
            </button>
            <button className="btn" disabled={!!busy} onClick={() => act('audit', () => api.audit(taskId))}>
              审计
            </button>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => act('merge', () => api.merge(taskId))}>
              合并
            </button>
          </div>
        </header>

        {error && (
          <div className="px-4 py-1.5 text-[12px] text-[var(--bad)]">{error}</div>
        )}

        <div className="hairline-b flex items-center gap-3 px-4 py-1.5">
          <div className="seg">
            <button className="seg-item" data-active={kind === 'session'} onClick={() => load('session')}>
              会话输出
            </button>
            <button className="seg-item" data-active={kind === 'audit'} onClick={() => load('audit')}>
              审计输出
            </button>
          </div>
          <label className="caption ml-auto flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={follow}
              onChange={(e) => setFollow(e.target.checked)}
              className="h-3.5 w-3.5 accent-[var(--accent)]"
            />
            跟随最新
          </label>
          <span className="caption">{status}</span>
        </div>

        <div ref={streamRef} className="scroll-thin stream flex-1 space-y-2.5 overflow-auto px-4 py-3">
          {events.map((event, index) => (
            <EventCard key={index} event={event} />
          ))}
          {events.length === 0 && <p className="caption">暂无输出</p>}
        </div>
      </section>

      <aside className="panel flex w-[34%] min-w-[300px] shrink-0 flex-col overflow-hidden">
        <div className="hairline-b px-3 py-2">
          <div className="seg">
            {CONTEXT_TABS.map(([key, label]) => (
              <button
                key={key}
                className="seg-item"
                data-active={contextTab === key}
                onClick={() => setContextTab(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <pre className="scroll-thin pre m-3 flex-1 overflow-auto">{contextBody}</pre>
      </aside>
    </div>
  );
}
