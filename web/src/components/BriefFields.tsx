import type { Brief } from '../types';

const HINTS: Partial<Record<keyof Brief, string>> = {
  goal: '这次要达成什么。写清对象、行为和结果。',
  nonGoals: '明确不做什么，防止会话顺手改别的。',
  allowedPaths: '每行一条。会话只能改这些路径，两个任务的路径不能相交。',
  acceptance: '怎么算完成。可验证的句子最好。',
  testCommand: '会话会自己跑它；跑不通会自动进入修复。',
  base: 'worktree 从这里切出，合并也回到这里。',
  deliverables: '默认写 result.md：改动摘要、测试输出、遗留问题。',
  escalateWhen: '遇到什么情况就停下来交给人。',
};

const ORDER: Array<{ key: Exclude<keyof Brief, 'allowedPaths'>; label: string; rows: number }> = [
  { key: 'goal', label: '目标', rows: 3 },
  { key: 'nonGoals', label: '非目标', rows: 2 },
  { key: 'acceptance', label: '验收标准', rows: 3 },
  { key: 'testCommand', label: '测试命令', rows: 2 },
  { key: 'deliverables', label: '交付物', rows: 2 },
  { key: 'escalateWhen', label: '升级条件', rows: 2 },
];

export function BriefFields({
  brief,
  onChange,
}: {
  brief: Brief;
  onChange: (next: Brief) => void;
}) {
  return (
    <div className="space-y-3">
      {ORDER.slice(0, 2).map((field) => (
        <Row key={field.key} label={field.label} hint={HINTS[field.key]}>
          <textarea
            rows={field.rows}
            value={brief[field.key]}
            onChange={(e) => onChange({ ...brief, [field.key]: e.target.value })}
            className="field"
          />
        </Row>
      ))}

      <Row label="允许路径" hint={HINTS.allowedPaths}>
        <textarea
          rows={4}
          value={brief.allowedPaths.join('\n')}
          onChange={(e) =>
            onChange({
              ...brief,
              allowedPaths: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean),
            })
          }
          className="field mono"
        />
      </Row>

      {ORDER.slice(2, 4).map((field) => (
        <Row key={field.key} label={field.label} hint={HINTS[field.key]}>
          <textarea
            rows={field.rows}
            value={brief[field.key]}
            onChange={(e) => onChange({ ...brief, [field.key]: e.target.value })}
            className={field.key === 'testCommand' ? 'field mono' : 'field'}
          />
        </Row>
      ))}

      <Row label="基线分支" hint={HINTS.base}>
        <input
          value={brief.base}
          onChange={(e) => onChange({ ...brief, base: e.target.value })}
          className="field"
        />
      </Row>

      {ORDER.slice(4).map((field) => (
        <Row key={field.key} label={field.label} hint={HINTS[field.key]}>
          <textarea
            rows={field.rows}
            value={brief[field.key]}
            onChange={(e) => onChange({ ...brief, [field.key]: e.target.value })}
            className="field"
          />
        </Row>
      ))}
    </div>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1 sm:grid-cols-[132px_minmax(0,1fr)] sm:gap-3">
      <div className="pt-1">
        <div className="text-[12.5px] font-medium text-[var(--ink)]">{label}</div>
        {hint && <div className="caption mt-0.5 leading-snug">{hint}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}
