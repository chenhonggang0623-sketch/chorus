import type { InboxItem } from '../types';

const LABELS: Record<string, { text: string; tone: string }> = {
  'needs-human': { text: '需要你决定', tone: 'pill-bad' },
  blocked: { text: '审计驳回', tone: 'pill-bad' },
  'tests-failed': { text: '测试连续失败', tone: 'pill-bad' },
  'rework-exhausted': { text: '返工次数用尽', tone: 'pill-warn' },
  budget: { text: '预算告警', tone: 'pill-warn' },
};

export function Inbox({ items, onOpen }: { items: InboxItem[]; onOpen: (id: string) => void }) {
  if (items.length === 0) {
    return (
      <div className="panel enter mx-auto mt-10 max-w-md px-6 py-10 text-center">
        <p className="title">没有需要你处理的事</p>
        <p className="caption mt-2">任务受阻、测试连续失败或预算超限时，会出现在这里。</p>
      </div>
    );
  }

  return (
    <div className="enter mx-auto max-w-3xl">
      <h1 className="title-xl mb-3">待办</h1>
      <div className="panel divide-y divide-[var(--line)] overflow-hidden">
        {items.map((item, index) => {
          const label = LABELS[item.kind] ?? { text: item.kind, tone: '' };
          return (
            <button
              key={`${item.id}-${item.kind}-${index}`}
              onClick={() => item.id !== '-' && onOpen(item.id)}
              className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--ink)_4%,transparent)]"
            >
              <span className={`pill ${label.tone}`}>{label.text}</span>
              <span className="mono truncate">{item.id}</span>
              <span className="caption truncate">{item.detail}</span>
              <span className="caption ml-auto">打开 ›</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
