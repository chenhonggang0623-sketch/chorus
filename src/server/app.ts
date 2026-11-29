import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Paths } from '../core/config.ts';
import { formatBrief, parseBrief, validateBrief, type Brief } from '../core/brief.ts';
import { hasConfirmMarker, setConfirmMarker } from '../core/confirm.ts';
import { describeConflicts, findConflicts } from '../core/conflicts.ts';
import { listDrafts, insertDrafts, removeDraft, removeDrafts, updateDraft } from '../core/drafts.ts';
import { git } from '../core/git.ts';
import { BadInput, TASK_ID_RE, assertTaskId, repoFileIn, taskDirIn } from '../core/ids.ts';
import { buildSplitArgs } from '../core/launcher.ts';
import { initialOffset, readChunk } from '../core/logstream.ts';
import { mergeTask, precheckMerge } from '../core/merge.ts';
import {
  MAX_FIX_ATTEMPTS,
  MAX_REWORK_ATTEMPTS,
  liveDevSessionCount,
  startAuditSession,
  startDevSession,
  stopSession,
  type OrchestratorDeps,
  type SessionPhase,
} from '../core/orchestrator.ts';
import { budgetVerdict } from '../core/budget.ts';
import { policyOf, snapshotPolicy } from '../core/policy.ts';
import { slotFor, slotRefusal } from '../core/slots.ts';
import { buildSplitPrompt, parseSplit } from '../core/split.ts';
import {
  canTransition,
  createTask,
  getTask,
  transition,
  type Task,
  type TaskState,
  type TaskStatus,
} from '../core/tasks.ts';
import { hasIntent } from '../core/intents.ts';
import { stageOf, type Stage } from '../core/stage.ts';
import { createWorktree } from '../core/worktree.ts';
import { securityMiddleware } from './guard.ts';
import { isAlive } from './pidfile.ts';

export interface ServerDeps extends OrchestratorDeps {
  repo: string;
  paths: Paths;
  /** Host names accepted in the Host header; loopback names are always accepted. */
  allowedHosts?: string[];
}

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');

const STATUS_ORDER: TaskStatus[] = ['running', 'auditing'];

function taskDirOf(deps: ServerDeps, id: string): string {
  return taskDirIn(deps.paths.tasks, id);
}

/** A brief-only task counts as a confirmed 任务书 once the marker exists; without it the card is still a draft. */
function isConfirmed(deps: ServerDeps, id: string): boolean {
  try {
    getTask(deps.db, id);
    return true;
  } catch {
    return hasConfirmMarker(deps.paths.tasks, id);
  }
}

function setConfirmed(deps: ServerDeps, id: string, confirmed: boolean): void {
  setConfirmMarker(deps.paths.tasks, id, confirmed);
}

function readBriefIfAny(deps: ServerDeps, id: string): Brief | null {
  const path = join(taskDirOf(deps, id), 'brief.md');
  if (!existsSync(path)) return null;
  return parseBrief(readFileSync(path, 'utf8'));
}

function commitCount(deps: ServerDeps, task: Task): number {
  const worktree = join(deps.worktrees, task.id);
  if (!existsSync(worktree)) return 0;
  const r = git(worktree, 'rev-list', '--count', `${task.base}..HEAD`);
  return r.ok ? Number(r.stdout) : 0;
}

function latestAudit(
  deps: ServerDeps,
  id: string,
): { verdict: string; ts: string; headSha: string | null; policyDigest: string | null } | null {
  const row = deps.db
    .prepare('SELECT verdict, ts, head_sha, policy_digest FROM audits WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .get(id) as { verdict: string; ts: string; head_sha: string | null; policy_digest: string | null } | undefined;
  return row
    ? {
        verdict: row.verdict,
        ts: row.ts,
        headSha: row.head_sha ?? null,
        policyDigest: row.policy_digest ?? null,
      }
    : null;
}

export type BoardColumn = 'draft' | 'running' | 'needAudit' | 'needsHuman' | 'readyToMerge' | 'merged';

export function boardColumn(
  status: TaskStatus | 'draft',
  testStatus: 'pass' | 'fail' | null,
  phase: SessionPhase | null = null,
): BoardColumn {
  if (status === 'draft') return 'draft';
  if (status === 'merged') return 'merged';
  if (status === 'pass') return 'readyToMerge';
  if (status === 'blocked' || status === 'needs-human') return 'needsHuman';
  // A session that is still writing code (or repairing) is running, even if the
  // previous test run left test_status at pass.
  // Only a finished pipeline is waiting for an audit; a session (or the tests it
  // left behind) is still running.
  if (status === 'running' && testStatus === 'pass' && phase === null) return 'needAudit';
  return 'running';
}

/** Allowed paths of tasks that still own a branch; new tasks must not overlap them. */
function activeScopes(deps: ServerDeps, exclude: string[]): Array<{ id: string; allowedPaths: string[] }> {
  // Storage only says open/ended; the overlap rule still looks at the derived
  // status so blocked and needs-human tasks keep their paths out of the way.
  const rows = deps.db
    .prepare("SELECT id, allowed_paths FROM tasks WHERE status = 'open'")
    .all() as Array<{ id: string; allowed_paths: string }>;
  return rows
    .filter((row) => !exclude.includes(row.id))
    .filter((row) => {
      try {
        const status = getTask(deps.db, row.id).status;
        return status === 'queued' || status === 'pass' || STATUS_ORDER.includes(status);
      } catch {
        return false;
      }
    })
    .flatMap((row) => {
      try {
        const allowedPaths = JSON.parse(row.allowed_paths) as unknown;
        if (!Array.isArray(allowedPaths)) return [];
        return [{ id: row.id, allowedPaths: allowedPaths.filter((p): p is string => typeof p === 'string') }];
      } catch {
        // hand-edited or corrupt row: it cannot conflict with anything we can read
        return [];
      }
    });
}

export interface TaskView {
  id: string;
  /** Derived legacy status, unchanged for the web client. */
  status: TaskStatus | 'draft';
  /** The narrowed stored value, added for callers that want the durable state. */
  state: TaskState | null;
  branch: string | null;
  base: string | null;
  commits: number;
  audit: string | null;
  costUsd: number | null;
  durationMs: number | null;
  lastActivityAt: string | null;
  running: boolean;
  goal: string;
  testStatus: 'pass' | 'fail' | null;
  testAttempts: number;
  reviewAttempts: number;
  column: BoardColumn;
  /** What the task needs now: a person, the machine, or nothing. Derived by stageOf. */
  stage: Stage;
  stageReason: string;
  /** False for a brief-only task whose 任务书 has not been confirmed yet. */
  confirmed: boolean;
}

/** A session started by a foreground CLI is not in this server's registry; its pid file is the signal. */
function pidSessionAlive(deps: ServerDeps, id: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(taskDirOf(deps, id), 'session.pid'), 'utf8')) as { pid?: number };
    return typeof raw.pid === 'number' && isAlive(raw.pid);
  } catch {
    return false;
  }
}

function draftIds(deps: ServerDeps): string[] {
  if (!existsSync(deps.paths.tasks)) return [];
  // A stray directory with a non-slug name must not take the whole board down.
  return readdirSync(deps.paths.tasks).filter(
    (id) => TASK_ID_RE.test(id) && existsSync(join(deps.paths.tasks, id, 'brief.md')),
  );
}

export function listTasks(deps: ServerDeps): TaskView[] {
  const sessions = new Map(deps.registry.list().map((session) => [session.taskId, session.phase]));
  const rows = deps.db.prepare('SELECT id FROM tasks').all() as Array<{ id: string }>;
  const known = new Set(rows.map((r) => r.id));
  const ids = [...known, ...draftIds(deps).filter((id) => !known.has(id))];

  const views = ids.map((id): TaskView => {
    const brief = readBriefIfAny(deps, id);
    let task: Task | null = null;
    try {
      task = getTask(deps.db, id);
    } catch {
      task = null;
    }
    const status = task ? task.status : 'draft';
    const testStatus = task?.testStatus ?? null;
    const auditVerdict = latestAudit(deps, id)?.verdict ?? null;
    const sessionAlive = deps.registry.isRunning(id) || pidSessionAlive(deps, id);
    const derived = stageOf({
      status,
      sessionAlive,
      testStatus,
      auditVerdict,
      launchFailed: task ? hasIntent(deps.db, id) : false,
    });
    return {
      id,
      status,
      state: task?.state ?? null,
      branch: task?.branch ?? null,
      base: task?.base ?? brief?.base ?? null,
      commits: task ? commitCount(deps, task) : 0,
      audit: auditVerdict,
      costUsd: task?.costUsd ?? null,
      durationMs: task?.durationMs ?? null,
      lastActivityAt: task?.lastActivityAt ?? null,
      running: deps.registry.isRunning(id),
      goal: brief?.goal ?? '',
      testStatus,
      testAttempts: task?.testAttempts ?? 0,
      reviewAttempts: task?.reviewAttempts ?? 0,
      column: boardColumn(status, testStatus, sessions.get(id) ?? null),
      stage: derived.stage,
      stageReason: derived.reason,
      confirmed: task ? true : isConfirmed(deps, id),
    };
  });

  return views.sort((a, b) => {
    const activeA = STATUS_ORDER.includes(a.status as TaskStatus) ? 0 : 1;
    const activeB = STATUS_ORDER.includes(b.status as TaskStatus) ? 0 : 1;
    if (activeA !== activeB) return activeA - activeB;
    const tA = a.lastActivityAt ?? '';
    const tB = b.lastActivityAt ?? '';
    return tB.localeCompare(tA);
  });
}

function repoSummary(deps: ServerDeps): string {
  const dirs = existsSync(deps.repo)
    ? readdirSync(deps.repo, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
        .map((entry) => entry.name)
        .slice(0, 30)
    : [];
  const tasks = listTasks(deps)
    .slice(0, 15)
    .map((task) => `- ${task.id} (${task.status}) base=${task.base ?? '-'}: ${task.goal.split('\n')[0].slice(0, 80)}`);
  return [
    `Top-level directories: ${dirs.join(', ') || '(none)'}`,
    'Existing tasks:',
    tasks.join('\n') || '- none',
  ].join('\n');
}

function runClaudeOnce(
  deps: ServerDeps,
  args: string[],
  cwd: string,
  timeoutMs = 5 * 60 * 1000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolvePromise) => {
    const child = spawn(deps.bin, args, { cwd });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr: String(err), code: null });
    });
  });
}

function runningCount(deps: ServerDeps): number {
  return liveDevSessionCount(deps);
}

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();

  app.use('*', securityMiddleware(deps.allowedHosts));
  app.onError((err, c) => {
    if (err instanceof BadInput) return c.json({ ok: false, errors: [err.message] }, 400);
    if (err instanceof HTTPException) return c.json({ ok: false, errors: [err.message] }, err.status);
    return c.json({ ok: false, errors: [err.message] }, 500);
  });

  app.get('/api/tasks', (c) => c.json({ tasks: listTasks(deps), running: deps.registry.list() }));

  app.get('/api/overview', (c) => {
    const tasks = listTasks(deps);
    const columns: Record<BoardColumn, number> = {
      draft: 0,
      running: 0,
      needAudit: 0,
      needsHuman: 0,
      readyToMerge: 0,
      merged: 0,
    };
    const stages: Record<Stage, number> = { person: 0, working: 0, idle: 0 };
    for (const task of tasks) {
      columns[task.column] += 1;
      stages[task.stage] += 1;
    }
    const budget = budgetVerdict(deps.config.budget, {
      taskCostUsd: 0,
      runCostUsd: deps.runCostUsd ?? 0,
    });
    return c.json({
      columns,
      stages,
      concurrency: { running: runningCount(deps), max: deps.config.maxConcurrent },
      runCostUsd: deps.runCostUsd ?? 0,
      budget: { ...deps.config.budget, exceeded: budget.exceeded, paused: budget.paused, reasons: budget.reasons },
      model: deps.config.model ?? null,
      effort: deps.config.effort ?? null,
    });
  });

  app.get('/api/inbox', (c) => {
    const items: Array<{ id: string; kind: string; detail: string }> = [];
    for (const task of listTasks(deps)) {
      if (task.status === 'needs-human') {
        items.push({ id: task.id, kind: 'needs-human', detail: 'needs a human decision' });
      } else if (task.status === 'blocked') {
        items.push({ id: task.id, kind: 'blocked', detail: 'audit blocked the change' });
      } else if (
        task.status === 'running' &&
        task.testStatus === 'fail' &&
        task.testAttempts >= MAX_FIX_ATTEMPTS
      ) {
        items.push({ id: task.id, kind: 'tests-failed', detail: 'tests still failing after repairs' });
      }
      if (task.reviewAttempts >= MAX_REWORK_ATTEMPTS && task.status === 'blocked') {
        items.push({ id: task.id, kind: 'rework-exhausted', detail: 'rework budget used up' });
      }
    }
    const budget = budgetVerdict(deps.config.budget, {
      taskCostUsd: 0,
      runCostUsd: deps.runCostUsd ?? 0,
    });
    for (const reason of budget.reasons) items.push({ id: '-', kind: 'budget', detail: reason });
    return c.json({ items });
  });

  app.post('/api/split', async (c) => {
    const body = (await c.req.json()) as { requirement?: string; file?: string };
    let requirement = (body.requirement ?? '').trim();
    if (!requirement && body.file) {
      const path = repoFileIn(deps.repo, body.file);
      if (!existsSync(path)) return c.json({ ok: false, errors: [`no such file: ${body.file}`] }, 400);
      requirement = readFileSync(path, 'utf8');
    }
    if (!requirement) return c.json({ ok: false, errors: ['empty requirement'] }, 400);

    const prompt = buildSplitPrompt({
      requirement,
      repoSummary: repoSummary(deps),
      maxBriefs: deps.config.split.maxBriefs,
    });
    const run = await runClaudeOnce(
      deps,
      buildSplitArgs({
        prompt,
        settingsPath: deps.settingsPath,
        model: deps.config.model,
        effort: 'low',
      }),
      deps.repo,
    );
    const { drafts, errors } = parseSplit(run.stdout, deps.config.split.maxBriefs);
    if (drafts.length === 0) {
      return c.json({ ok: false, errors, raw: run.stdout.slice(-4000) }, 422);
    }
    const created = insertDrafts(deps.db, drafts, body.file ? `file:${body.file}` : 'text');
    return c.json({ ok: true, drafts: created, errors });
  });

  app.get('/api/drafts', (c) => c.json({ drafts: listDrafts(deps.db) }));

  app.put('/api/drafts/:id', async (c) => {
    const id = Number(c.req.param('id'));
    const body = (await c.req.json()) as { taskId?: string; brief?: Brief; reason?: string };
    if (!body.taskId || !body.brief) return c.json({ ok: false, errors: ['taskId and brief required'] }, 400);
    assertTaskId(body.taskId);
    const errors = validateBrief(body.brief);
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);
    const updated = updateDraft(deps.db, id, { taskId: body.taskId, brief: body.brief, reason: body.reason });
    if (!updated) return c.json({ ok: false, errors: [`no draft ${id}`] }, 404);
    return c.json({ ok: true, draft: updated });
  });

  app.delete('/api/drafts/:id', (c) => {
    const removed = removeDraft(deps.db, Number(c.req.param('id')));
    return c.json({ ok: removed });
  });

  app.post('/api/drafts/save', async (c) => {
    const body = (await c.req.json()) as { ids?: number[] };
    const ids = body.ids ?? [];
    if (ids.length === 0) return c.json({ ok: false, errors: ['no draft ids given'] }, 400);
    const all = listDrafts(deps.db);
    const picked = all.filter((draft) => ids.includes(draft.id));
    if (picked.length !== ids.length) return c.json({ ok: false, errors: ['unknown draft id'] }, 404);

    for (const draft of picked) {
      assertTaskId(draft.taskId);
      const errors = validateBrief(draft.brief);
      if (errors.length > 0) return c.json({ ok: false, errors: errors.map((e) => `${draft.taskId}: ${e}`) }, 400);
    }
    const conflicts = findConflicts([
      ...picked.map((d) => ({ id: d.taskId, allowedPaths: d.brief.allowedPaths })),
      ...activeScopes(deps, picked.map((d) => d.taskId)),
    ]);
    if (conflicts.length > 0) return c.json({ ok: false, errors: [describeConflicts(conflicts)] }, 409);

    const existing = new Set(listTasks(deps).map((task) => task.id));
    for (const draft of picked) {
      if (existing.has(draft.taskId)) {
        return c.json({ ok: false, errors: [`task ${draft.taskId} already exists`] }, 409);
      }
      mkdirSync(taskDirOf(deps, draft.taskId), { recursive: true });
      writeFileSync(join(taskDirOf(deps, draft.taskId), 'brief.md'), formatBrief(draft.taskId, draft.brief));
      setConfirmed(deps, draft.taskId, true);
    }
    removeDrafts(deps.db, ids);
    return c.json({ ok: true, created: picked.map((d) => d.taskId) });
  });

  app.put('/api/tasks/:id/brief', async (c) => {
    const id = assertTaskId(c.req.param('id'));
    const body = (await c.req.json()) as Partial<Brief> & { confirm?: boolean };
    const brief: Brief = {
      goal: body.goal ?? '',
      nonGoals: body.nonGoals ?? '',
      allowedPaths: body.allowedPaths ?? [],
      acceptance: body.acceptance ?? '',
      testCommand: body.testCommand ?? '',
      base: body.base ?? '',
      deliverables: body.deliverables ?? '',
      escalateWhen: body.escalateWhen ?? '',
    };
    const errors = validateBrief(brief);
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);
    mkdirSync(taskDirOf(deps, id), { recursive: true });
    writeFileSync(join(taskDirOf(deps, id), 'brief.md'), formatBrief(id, brief));
    if (body.confirm !== undefined) setConfirmed(deps, id, body.confirm);
    return c.json({ ok: true, confirmed: isConfirmed(deps, id) });
  });

  app.get('/api/tasks/:id', (c) => {
    const id = assertTaskId(c.req.param('id'));
    const brief = readBriefIfAny(deps, id);
    if (!brief) return c.json({ error: `missing brief for ${id}` }, 404);
    let task: Task | null = null;
    try {
      task = getTask(deps.db, id);
    } catch {
      task = null;
    }
    const worktree = join(deps.worktrees, id);
    const diff = task && existsSync(worktree)
      ? git(worktree, 'diff', `${task.base}...HEAD`).stdout
      : '';
    const resultCandidates = [join(worktree, 'result.md'), join(taskDirOf(deps, id), 'result.md')];
    const resultPath = resultCandidates.find((path) => existsSync(path));
    const auditPath = join(taskDirOf(deps, id), 'audit.md');
    const sessionLog = join(taskDirOf(deps, id), 'session.log');
    const auditLog = join(taskDirOf(deps, id), 'audit.log');
    const testLogPath = join(taskDirOf(deps, id), 'test.log');
    const testLog = existsSync(testLogPath)
      ? readFileSync(testLogPath, 'utf8').split('\n').slice(-200).join('\n')
      : '';
    return c.json({
      id,
      brief,
      task,
      status: task ? task.status : 'draft',
      state: task?.state ?? null,
      confirmed: task ? true : isConfirmed(deps, id),
      running: deps.registry.isRunning(id),
      audit: latestAudit(deps, id),
      diff,
      result: resultPath ? readFileSync(resultPath, 'utf8') : '',
      testLog,
      testStatus: task?.testStatus ?? null,
      testAttempts: task?.testAttempts ?? 0,
      auditReport: existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : '',
      logs: {
        session: { path: sessionLog, offset: initialOffset(sessionLog), exists: existsSync(sessionLog) },
        audit: { path: auditLog, offset: initialOffset(auditLog), exists: existsSync(auditLog) },
      },
    });
  });

  app.get('/api/tasks/:id/log/:kind', (c) => {
    const id = assertTaskId(c.req.param('id'));
    const kind = c.req.param('kind') === 'audit' ? 'audit.log' : 'session.log';
    const offset = Number(c.req.query('offset') ?? 0);
    const chunk = readChunk(join(taskDirOf(deps, id), kind), Number.isFinite(offset) ? offset : 0);
    return c.json(chunk);
  });

  app.get('/api/tasks/:id/stream/:kind', (c) => {
    const id = assertTaskId(c.req.param('id'));
    const kind = c.req.param('kind') === 'audit' ? 'audit.log' : 'session.log';
    const path = join(taskDirOf(deps, id), kind);
    const start = Number(c.req.query('offset') ?? initialOffset(path));
    c.header('Cache-Control', 'no-cache');
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let offset = Number.isFinite(start) ? start : 0;
      let idle = 0;
      while (!stream.aborted) {
        const chunk = readChunk(path, offset);
        if (chunk.chunk) {
          offset = chunk.offset;
          idle = 0;
          await stream.writeSSE({ event: 'chunk', data: JSON.stringify({ offset, chunk: chunk.chunk }) });
        } else {
          idle++;
          if (idle % 15 === 0) await stream.writeSSE({ event: 'ping', data: String(offset) });
          if (idle > 1800) break;
        }
        if (!deps.registry.isRunning(id) && idle > 5) break;
        await stream.sleep(200);
      }
    });
  });

  app.post('/api/start', async (c) => {
    const body = (await c.req.json()) as { ids?: string[] };
    const ids = body.ids ?? [];
    if (ids.length === 0) return c.json({ ok: false, errors: ['no task ids given'] }, 400);

    const briefs = new Map<string, Brief>();
    const errors: string[] = [];
    for (const id of ids) {
      assertTaskId(id);
      const brief = readBriefIfAny(deps, id);
      if (!brief) {
        errors.push(`missing brief for ${id}`);
        continue;
      }
      const briefErrors = validateBrief(brief);
      if (briefErrors.length > 0) errors.push(...briefErrors.map((e) => `${id}: ${e}`));
      if (!isConfirmed(deps, id)) {
        errors.push(`${id} 的任务书还是草稿；先在编辑界面点「保存为任务书」`);
      }
      briefs.set(id, brief);
    }
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);

    const conflicts = findConflicts([
      ...[...briefs.entries()].map(([id, brief]) => ({ id, allowedPaths: brief.allowedPaths })),
      ...activeScopes(deps, [...briefs.keys()]),
    ]);
    if (conflicts.length > 0) {
      return c.json({ ok: false, errors: [describeConflicts(conflicts)] }, 409);
    }

    // Count across processes: a foreground `chorus new` elsewhere holds a slot too.
    const occupied = liveDevSessionCount(deps);
    const toStart = [...briefs.keys()].filter((id) => !deps.registry.isRunning(id));
    if (occupied + toStart.length > deps.config.maxConcurrent) {
      return c.json(
        {
          ok: false,
          errors: [
            `${slotRefusal({ occupied, max: deps.config.maxConcurrent, human: false })}; asked to start ${toStart.length}`,
          ],
        },
        409,
      );
    }

    const started: string[] = [];
    for (const [id, brief] of briefs) {
      if (deps.registry.isRunning(id)) continue;
      const worktree = join(deps.worktrees, id);
      let task: Task | null = null;
      try {
        task = getTask(deps.db, id);
      } catch {
        task = null;
      }
      if (!task) {
        createWorktree(deps.repo, {
          taskId: id,
          branch: `orch/${id}`,
          base: brief.base,
          root: deps.paths.root,
        });
        task = createTask(deps.db, {
          id,
          branch: `orch/${id}`,
          base: brief.base,
          allowedPaths: brief.allowedPaths,
          testCommand: brief.testCommand,
          policy: snapshotPolicy(deps.config),
        });
      }
      if (!existsSync(worktree)) {
        errors.push(`missing worktree for ${id}`);
        continue;
      }
      try {
        const session = startDevSession(deps, { id, brief, branch: task.branch });
        session.done.catch(() => undefined);
        started.push(id);
      } catch (err) {
        // e.g. a merged or auditing task: report it instead of a 500 for the batch
        errors.push(`${id}: ${(err as Error).message}`);
      }
    }
    return c.json({ ok: started.length > 0, started, errors }, started.length === 0 && errors.length > 0 ? 409 : 200);
  });

  app.post('/api/resume', async (c) => {
    const body = (await c.req.json()) as { id?: string; prompt?: string };
    const id = assertTaskId(body.id ?? '');
    const brief = readBriefIfAny(deps, id);
    if (!brief) return c.json({ ok: false, errors: [`missing brief for ${id}`] }, 400);
    let task: Task;
    try {
      task = getTask(deps.db, id);
    } catch {
      return c.json({ ok: false, errors: [`${id} has not been started yet`] }, 400);
    }
    if (deps.registry.isRunning(id)) return c.json({ ok: false, errors: ['session still running'] }, 409);
    // A person continuing an existing task may take the reserved extra slot.
    const slot = { occupied: liveDevSessionCount(deps), max: deps.config.maxConcurrent, human: true };
    if (!slotFor(slot)) return c.json({ ok: false, errors: [slotRefusal(slot)] }, 409);
    try {
      const session = startDevSession(deps, { id, brief, branch: task.branch, manualPrompt: body.prompt });
      session.done.catch(() => undefined);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, errors: [(err as Error).message] }, 400);
    }
  });

  app.post('/api/tasks/:id/stop', (c) => {
    const id = assertTaskId(c.req.param('id'));
    const stopped = stopSession(deps, id);
    return c.json({ ok: true, stopped });
  });

  app.post('/api/tasks/:id/audit', (c) => {
    const id = assertTaskId(c.req.param('id'));
    const brief = readBriefIfAny(deps, id);
    if (!brief) return c.json({ ok: false, errors: [`missing brief for ${id}`] }, 400);
    try {
      getTask(deps.db, id);
    } catch {
      return c.json({ ok: false, errors: [`${id} has not been started yet; start it so its tests run`] }, 400);
    }
    if (deps.registry.isRunning(id)) return c.json({ ok: false, errors: ['session still running'] }, 409);
    const slot = { occupied: liveDevSessionCount(deps), max: deps.config.maxConcurrent, human: true };
    if (!slotFor(slot)) return c.json({ ok: false, errors: [slotRefusal(slot)] }, 409);
    try {
      const session = startAuditSession(deps, { id, brief });
      session.done.catch(() => undefined);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, errors: [(err as Error).message] }, 400);
    }
  });

  app.post('/api/tasks/:id/merge', async (c) => {
    const id = assertTaskId(c.req.param('id'));
    let task: Task;
    try {
      task = getTask(deps.db, id);
    } catch {
      return c.json({ ok: false, errors: [`unknown task ${id}`] }, 404);
    }
    const worktree = join(deps.worktrees, id);
    const audit = latestAudit(deps, id);
    const policy = policyOf(task, deps.config).policy;
    const dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout !== '';
    const head = git(worktree, 'rev-parse', 'HEAD');
    const errors = precheckMerge({
      status: task.status,
      auditVerdict: (audit?.verdict as 'PASS' | 'BLOCK' | undefined) ?? null,
      dirty,
      auditedHead: audit?.headSha ?? null,
      currentHead: head.ok ? head.stdout : null,
      auditedPolicy: audit?.policyDigest ?? null,
      currentPolicy: policy.digest,
    });
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);
    try {
      const result = await mergeTask(deps.repo, {
        worktreePath: worktree,
        branch: task.branch,
        base: task.base,
        testCommand: task.testCommand,
        testLogPath: join(taskDirOf(deps, id), 'test.log'),
        allowedPaths: [...task.allowedPaths, ...policy.copyToWorktree],
        testTimeoutMs: policy.testTimeoutMinutes * 60_000,
      });
      if (result.conflicts) return c.json({ ok: false, errors: ['merge conflicts; resolve manually'] }, 409);
      if (result.testFailed || result.baseMoved) {
        if (canTransition(task.status, 'needs-human')) transition(deps.db, id, 'needs-human');
        return c.json(
          {
            ok: false,
            errors: [
              result.baseMoved
                ? 'base moved while the tests ran; the branch was restored — re-run the merge'
                : 'tests failed after rebasing onto the advanced base; the branch was restored',
            ],
            testTail: result.testTail,
          },
          409,
        );
      }
      transition(deps.db, id, 'merged');
      return c.json({ ok: true });
    } catch (err) {
      const message = (err as Error).message;
      return c.json({ ok: false, errors: [message] }, /another merge/.test(message) ? 409 : 400);
    }
  });

  const distRoot = join(WEB_ROOT, 'dist');
  const contentType = (path: string): string => {
    if (path.endsWith('.js')) return 'text/javascript; charset=utf-8';
    if (path.endsWith('.css')) return 'text/css; charset=utf-8';
    if (path.endsWith('.svg')) return 'image/svg+xml';
    if (path.endsWith('.woff2')) return 'font/woff2';
    return 'text/html; charset=utf-8';
  };

  app.get('/assets/*', (c) => {
    const rel = c.req.path.replace(/^\/assets\//, '');
    const file = join(distRoot, 'assets', rel);
    if (!file.startsWith(join(distRoot, 'assets')) || !existsSync(file)) return c.notFound();
    return c.body(readFileSync(file), 200, { 'Content-Type': contentType(file) });
  });

  app.get('/', (c) => {
    const index = join(distRoot, 'index.html');
    if (!existsSync(index)) {
      return c.html(
        '<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:2rem">' +
          '<h1>Chorus</h1><p>前端还没构建。运行 <code>npm run build:web</code> 后刷新。</p></body>',
      );
    }
    return c.html(readFileSync(index, 'utf8'));
  });

  return app;
}
