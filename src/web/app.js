const state = {
  tasks: [],
  selected: new Set(),
  current: null,
  source: null,
  offset: 0,
  kind: 'session',
};

const $ = (sel) => document.querySelector(sel);
const listErrors = $('#list-errors');
const detailErrors = $('#detail-errors');
const editorErrors = $('#editor-errors');

function fmtTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtCost(v) {
  return typeof v === 'number' ? `$${v.toFixed(3)}` : '-';
}

function showErrors(el, list) {
  el.textContent = list && list.length ? (Array.isArray(list) ? list.join(' ｜ ') : String(list)) : '';
}

async function api(path, options) {
  const res = await fetch(path, options);
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const errors = body?.errors ?? body?.error ?? `HTTP ${res.status}`;
    throw new Error(Array.isArray(errors) ? errors.join(' ｜ ') : String(errors));
  }
  return body;
}

async function loadTasks() {
  const data = await api('/api/tasks');
  state.tasks = data.tasks;
  renderTasks();
}

function renderTasks() {
  const tbody = $('#tasks tbody');
  tbody.innerHTML = '';
  for (const t of state.tasks) {
    const tr = document.createElement('tr');
    tr.className = `status-${t.status}`;
    if (state.current === t.id) tr.classList.add('current');

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = state.selected.has(t.id);
    check.addEventListener('change', () => {
      if (check.checked) state.selected.add(t.id); else state.selected.delete(t.id);
      $('#btn-start').disabled = state.selected.size === 0;
    });

    const cells = [
      t.id,
      t.status,
      t.branch ?? '-',
      String(t.commits),
      t.audit ?? '-',
      fmtCost(t.costUsd),
      fmtTime(t.lastActivityAt),
    ];

    const tdCheck = document.createElement('td');
    tdCheck.appendChild(check);
    tr.appendChild(tdCheck);
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    }
    tr.addEventListener('click', (e) => {
      if (e.target === check) return;
      openDetail(t.id);
    });
    tbody.appendChild(tr);
  }
}

async function openDetail(id) {
  state.current = id;
  state.selected.delete(id);
  $('#editor-pane').hidden = true;
  $('#detail-pane').hidden = false;
  $('#detail-id').textContent = id;
  showErrors(detailErrors, []);
  const data = await api(`/api/tasks/${id}`);
  const t = data.task;
  const testLabel = data.testStatus === 'pass' ? '测试通过' : data.testStatus === 'fail' ? '测试失败' : '未跑测试';
  const meta = [
    `状态 ${data.status}`,
    data.running ? '运行中' : '不在运行',
    testLabel + (data.testAttempts ? `（修复 ${data.testAttempts} 次）` : ''),
    data.audit ? `审计 ${data.audit.verdict}` : '未审计',
    t ? `花费 ${fmtCost(t.costUsd)}` : '',
    t && t.durationMs ? `耗时 ${(t.durationMs / 1000).toFixed(0)}s` : '',
    `base ${data.brief.base}`,
  ].filter(Boolean);
  $('#detail-meta').textContent = meta.join(' · ');

  const testsPanel = document.querySelector('[data-panel="tests"]');
  testsPanel.textContent = data.testLog
    ? `${data.testStatus === 'pass' ? '最近一次：通过' : data.testStatus === 'fail' ? '最近一次：失败' : ''}\n\n${data.testLog}`
    : (data.result || '(还没有测试输出)');
  document.querySelector('[data-panel="diff"]').textContent = data.diff || '(还没有提交)';
  document.querySelector('[data-panel="audit"]').textContent = data.auditReport || '(还没有审计报告)';
  document.querySelector('[data-panel="brief"]').textContent = briefToText(data.brief);

  state.running = data.running;
  state.detail = data;
  const wanted = data.status === 'auditing' ? 'audit' : 'session';
  startStream(id, data.logs, data.running, wanted);
  renderTasks();
}

function briefToText(brief) {
  return [
    `goal:\n${brief.goal}`,
    `\nnon-goals:\n${brief.nonGoals || '(none)'}`,
    `\nallowed paths:\n${brief.allowedPaths.join('\n')}`,
    `\nacceptance:\n${brief.acceptance}`,
    `\ntest command:\n${brief.testCommand}`,
    `\nbase: ${brief.base}`,
    `\ndeliverables:\n${brief.deliverables}`,
    `\nescalate when:\n${brief.escalateWhen}`,
  ].join('\n');
}

function startStream(id, logs, running, kind) {
  if (state.source) { state.source.onerror = null; state.source.close(); }
  const stream = $('#stream');
  stream.innerHTML = '';
  state.kind = kind ?? 'session';
  document.querySelectorAll('.kind').forEach((b) => {
    b.classList.toggle('active', b.dataset.kind === state.kind);
  });
  const initial = logs[state.kind];
  state.offset = initial.offset;
  if (!running && !initial.exists) {
    $('#stream-status').textContent = state.kind === 'audit' ? '没有审计输出' : '未运行：启动后这里显示实时输出';
    return;
  }
  $('#stream-status').textContent = initial.exists ? '' : '等待会话启动…';
  if (initial.exists) {
    api(`/api/tasks/${id}/log/${state.kind}?offset=${initial.offset}`)
      .then((chunk) => { appendChunk(chunk.chunk); state.offset = chunk.offset; })
      .catch(() => undefined);
  }
  connect(id);
}

function connect(id) {
  if (state.source) state.source.close();
  const src = new EventSource(`/api/tasks/${id}/stream/${state.kind}?offset=${state.offset}`);
  state.source = src;
  src.addEventListener('chunk', (event) => {
    const data = JSON.parse(event.data);
    state.offset = data.offset;
    appendChunk(data.chunk);
    $('#stream-status').textContent = '';
  });
  src.addEventListener('ping', () => {
    if (!$('#stream-status').textContent) $('#stream-status').textContent = '无新输出';
  });
  src.onerror = () => {
    $('#stream-status').textContent = state.running ? '连接中断，自动重连中…' : '本次会话输出已结束';
  };
}

function appendChunk(text) {
  const stream = $('#stream');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const node = renderEvent(event);
    if (node) stream.appendChild(node);
  }
  if ($('#follow').checked) stream.scrollTop = stream.scrollHeight;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderBlocks(blocks, container) {
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking') {
      const details = el('details', 'thinking');
      details.appendChild(el('summary', '', '思考'));
      details.appendChild(el('div', 'thinking-body', block.thinking ?? ''));
      container.appendChild(details);
    } else if (block.type === 'text') {
      container.appendChild(el('div', 'assistant-text', block.text ?? ''));
    } else if (block.type === 'tool_use') {
      const details = el('details', 'tool');
      details.appendChild(el('summary', '', `工具 ${block.name}`));
      details.appendChild(el('pre', '', JSON.stringify(block.input, null, 2)));
      container.appendChild(details);
    } else if (block.type === 'tool_result') {
      const details = el('details', 'tool-result');
      details.appendChild(el('summary', '', '工具结果'));
      const content = typeof block.content === 'string'
        ? block.content
        : JSON.stringify(block.content, null, 2);
      details.appendChild(el('pre', '', content.length > 4000 ? `${content.slice(0, 4000)}\n… (截断)` : content));
      container.appendChild(details);
    }
  }
}

function renderEvent(event) {
  if (event.type === 'system') return null;
  if (event.type === 'assistant' || event.type === 'user') {
    const blocks = event.message?.content;
    if (!Array.isArray(blocks)) return null;
    const wrap = el('div', `event ${event.type}`);
    renderBlocks(blocks, wrap);
    return wrap.childElementCount ? wrap : null;
  }
  if (event.type === 'result') {
    const cost = typeof event.total_cost_usd === 'number' ? `$${event.total_cost_usd.toFixed(3)}` : '-';
    const duration = typeof event.duration_ms === 'number' ? `${(event.duration_ms / 1000).toFixed(0)}s` : '-';
    return el('div', 'event result', `会话结束 · 花费 ${cost} · 耗时 ${duration}`);
  }
  return null;
}

function openEditor(brief, id) {
  const form = $('#brief-form');
  form.reset();
  showErrors(editorErrors, []);
  form.elements.id.value = id ?? '';
  form.elements.id.disabled = Boolean(id);
  if (brief) {
    form.elements.goal.value = brief.goal;
    form.elements.nonGoals.value = brief.nonGoals;
    form.elements.allowedPaths.value = brief.allowedPaths.join('\n');
    form.elements.acceptance.value = brief.acceptance;
    form.elements.testCommand.value = brief.testCommand;
    form.elements.base.value = brief.base;
    form.elements.deliverables.value = brief.deliverables;
    form.elements.escalateWhen.value = brief.escalateWhen;
  } else {
    form.elements.base.value = 'dev-ai';
    form.elements.deliverables.value = 'result.md：改动摘要、测试命令与输出、遗留问题。';
  }
  $('#detail-pane').hidden = true;
  $('#editor-pane').hidden = false;
}

$('#btn-new').addEventListener('click', () => openEditor(null, null));
$('#btn-refresh').addEventListener('click', () => loadTasks().catch((e) => showErrors(listErrors, [e.message])));
$('#btn-cancel-edit').addEventListener('click', () => { $('#editor-pane').hidden = true; });

$('#brief-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const id = form.elements.id.value.trim();
  const brief = {
    goal: form.elements.goal.value,
    nonGoals: form.elements.nonGoals.value,
    allowedPaths: form.elements.allowedPaths.value.split('\n').map((s) => s.trim()).filter(Boolean),
    acceptance: form.elements.acceptance.value,
    testCommand: form.elements.testCommand.value,
    base: form.elements.base.value,
    deliverables: form.elements.deliverables.value,
    escalateWhen: form.elements.escalateWhen.value,
  };
  try {
    await api(`/api/tasks/${encodeURIComponent(id)}/brief`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(brief),
    });
    $('#editor-pane').hidden = true;
    await loadTasks();
    await openDetail(id);
  } catch (err) {
    showErrors(editorErrors, [err.message]);
  }
});

$('#btn-start').addEventListener('click', async () => {
  showErrors(listErrors, []);
  try {
    await api('/api/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [...state.selected] }),
    });
    state.selected.clear();
    $('#btn-start').disabled = true;
    await loadTasks();
  } catch (err) {
    showErrors(listErrors, [err.message]);
  }
});

document.querySelectorAll('.kind').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (!state.current || !state.detail) return;
    startStream(state.current, state.detail.logs, state.running, btn.dataset.kind);
  });
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.panel').forEach((panel) => {
      panel.classList.toggle('active', panel.dataset.panel === tab.dataset.tab);
    });
  });
});

document.querySelector('.detail-head .actions').addEventListener('click', async (event) => {
  const act = event.target.dataset?.act;
  if (!act || !state.current) return;
  const id = state.current;
  showErrors(detailErrors, []);
  try {
    if (act === 'close') {
      if (state.source) state.source.close();
      $('#detail-pane').hidden = true;
      state.current = null;
      renderTasks();
      return;
    }
    if (act === 'edit') {
      const data = await api(`/api/tasks/${id}`);
      openEditor(data.brief, id);
      return;
    }
    if (act === 'start') await api('/api/start', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: [id] }),
    });
    if (act === 'stop') await api(`/api/tasks/${id}/stop`, { method: 'POST' });
    if (act === 'audit') await api(`/api/tasks/${id}/audit`, { method: 'POST' });
    if (act === 'merge') await api(`/api/tasks/${id}/merge`, { method: 'POST' });
    await loadTasks();
    await openDetail(id);
  } catch (err) {
    showErrors(detailErrors, [err.message]);
  }
});

loadTasks().catch((err) => showErrors(listErrors, [err.message]));
setInterval(() => { loadTasks().catch(() => undefined); }, 5000);
