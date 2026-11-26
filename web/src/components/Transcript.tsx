import { money } from '../labels';
import type { StreamEvent } from '../types';

export function parseLines(text: string): StreamEvent[] {
  const events: StreamEvent[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      events.push(JSON.parse(trimmed) as StreamEvent);
    } catch {
      // partial line; ignore
    }
  }
  return events;
}

function Block({ block }: { block: Record<string, unknown> }) {
  const type = String(block.type ?? '');

  if (type === 'thinking') {
    return (
      <details className="mt-1">
        <summary className="caption">思考过程</summary>
        <div className="thinking mt-1 whitespace-pre-wrap pl-3 text-[12px] leading-relaxed">
          {String(block.thinking ?? '')}
        </div>
      </details>
    );
  }

  if (type === 'text') {
    return <div className="whitespace-pre-wrap py-0.5 text-[13px] leading-relaxed">{String(block.text ?? '')}</div>;
  }

  if (type === 'tool_use') {
    const name = String(block.name ?? '');
    return (
      <details className="mt-1">
        <summary className="caption">
          调用工具 <span className="mono text-[var(--ink-2)]">{name}</span>
        </summary>
        <pre className="pre mt-1 max-h-56 overflow-auto">{JSON.stringify(block.input ?? {}, null, 2)}</pre>
      </details>
    );
  }

  if (type === 'tool_result') {
    const raw = block.content;
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '', null, 2);
    return (
      <details>
        <summary className="caption">工具返回</summary>
        <pre className="pre mt-1 max-h-56 overflow-auto">
          {text.length > 4000 ? `${text.slice(0, 4000)}\n…（截断）` : text}
        </pre>
      </details>
    );
  }

  return null;
}

export function EventCard({ event }: { event: StreamEvent }) {
  if (event.type === 'result') {
    const cost = money(typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null);
    const duration =
      typeof event.duration_ms === 'number' ? `${Math.round(event.duration_ms / 1000)} 秒` : '—';
    return (
      <div className="flex items-center gap-2 py-1">
        <span className="pill pill-ok">会话结束</span>
        <span className="caption">
          花费 {cost} · 耗时 {duration}
        </span>
        <span className="hairline-t flex-1" />
      </div>
    );
  }

  if (event.type !== 'assistant' && event.type !== 'user') return null;
  const blocks = event.message?.content;
  if (!Array.isArray(blocks)) return null;
  const visible = blocks.filter((block) => typeof block === 'object' && block !== null);
  if (visible.length === 0) return null;

  const fromAgent = event.type === 'assistant';
  return (
    <div
      className="rounded-[10px] py-1 pl-3"
      style={{
        borderLeft: `2px solid ${fromAgent ? 'var(--accent)' : 'var(--line)'}`,
        background: fromAgent ? 'color-mix(in srgb, var(--accent) 4%, transparent)' : 'transparent',
      }}
    >
      {visible.map((block, index) => (
        <Block key={index} block={block} />
      ))}
    </div>
  );
}
