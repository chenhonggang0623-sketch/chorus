export const STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '运行中',
  auditing: '审计中',
  pass: '待合并',
  blocked: '已驳回',
  'needs-human': '待人处理',
  merged: '已合并',
  draft: '草稿',
};

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

export const STAGE_LABEL: Record<string, string> = {
  person: '待人',
  working: '运行中',
  idle: '空闲',
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] ?? stage;
}

export function stageTone(stage: string): 'ok' | 'bad' | 'plain' {
  if (stage === 'working') return 'ok';
  if (stage === 'person') return 'bad';
  return 'plain';
}

export function testLabel(status: 'pass' | 'fail' | null, attempts: number): string {
  if (status === 'pass') return '测试通过';
  if (status === 'fail') return attempts > 0 ? `测试失败 · 修复 ${attempts}` : '测试失败';
  return '未跑测试';
}

export function testTone(status: 'pass' | 'fail' | null): 'ok' | 'bad' | 'plain' {
  if (status === 'pass') return 'ok';
  if (status === 'fail') return 'bad';
  return 'plain';
}

export function verdictLabel(verdict: string | null): string {
  if (!verdict) return '未审计';
  return verdict === 'PASS' ? '审计通过' : verdict === 'BLOCK' ? '审计驳回' : verdict;
}

export function money(value: number | null | undefined): string {
  return typeof value === 'number' ? `$${value.toFixed(2)}` : '—';
}

export function clock(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}
