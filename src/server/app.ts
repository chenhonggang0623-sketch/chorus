import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Paths } from '../core/config.ts';
import { formatBrief, parseBrief, validateBrief, type Brief } from '../core/brief.ts';
import { describeConflicts, findConflicts } from '../core/conflicts.ts';
import { git } from '../core/git.ts';
import { initialOffset, readChunk } from '../core/logstream.ts';
import { mergeTask, precheckMerge } from '../core/merge.ts';
import {
  startAuditSession,
  startDevSession,
  stopSession,
  type OrchestratorDeps,
} from '../core/orchestrator.ts';
import { createTask, getTask, type Task, type TaskStatus } from '../core/tasks.ts';
import { createWorktree } from '../core/worktree.ts';

export interface ServerDeps extends OrchestratorDeps {
  repo: string;
  paths: Paths;
}

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'web');

const STATUS_ORDER: TaskStatus[] = ['running', 'auditing'];

function taskDirOf(deps: ServerDeps, id: string): string {
  return join(deps.paths.tasks, id);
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

function latestAudit(deps: ServerDeps, id: string): { verdict: string; ts: string } | null {
  const row = deps.db
    .prepare('SELECT verdict, ts FROM audits WHERE task_id = ? ORDER BY id DESC LIMIT 1')
    .get(id) as { verdict: string; ts: string } | undefined;
  return row ?? null;
}

export interface TaskView {
  id: string;
  status: TaskStatus | 'draft';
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
}

function draftIds(deps: ServerDeps): string[] {
  if (!existsSync(deps.paths.tasks)) return [];
  return readdirSync(deps.paths.tasks).filter((id) =>
    existsSync(join(deps.paths.tasks, id, 'brief.md')),
  );
}

export function listTasks(deps: ServerDeps): TaskView[] {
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
    return {
      id,
      status: task ? task.status : 'draft',
      branch: task?.branch ?? null,
      base: task?.base ?? brief?.base ?? null,
      commits: task ? commitCount(deps, task) : 0,
      audit: latestAudit(deps, id)?.verdict ?? null,
      costUsd: task?.costUsd ?? null,
      durationMs: task?.durationMs ?? null,
      lastActivityAt: task?.lastActivityAt ?? null,
      running: deps.registry.isRunning(id),
      goal: brief?.goal ?? '',
      testStatus: task?.testStatus ?? null,
      testAttempts: task?.testAttempts ?? 0,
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

export function createApp(deps: ServerDeps): Hono {
  const app = new Hono();

  app.get('/api/tasks', (c) => c.json({ tasks: listTasks(deps), running: deps.registry.list() }));

  app.put('/api/tasks/:id/brief', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json()) as Partial<Brief>;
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
    return c.json({ ok: true });
  });

  app.get('/api/tasks/:id', (c) => {
    const id = c.req.param('id');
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
    const id = c.req.param('id');
    const kind = c.req.param('kind') === 'audit' ? 'audit.log' : 'session.log';
    const offset = Number(c.req.query('offset') ?? 0);
    const chunk = readChunk(join(taskDirOf(deps, id), kind), Number.isFinite(offset) ? offset : 0);
    return c.json(chunk);
  });

  app.get('/api/tasks/:id/stream/:kind', (c) => {
    const id = c.req.param('id');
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
      const brief = readBriefIfAny(deps, id);
      if (!brief) {
        errors.push(`missing brief for ${id}`);
        continue;
      }
      const briefErrors = validateBrief(brief);
      if (briefErrors.length > 0) errors.push(...briefErrors.map((e) => `${id}: ${e}`));
      briefs.set(id, brief);
    }
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);

    const conflicts = findConflicts(
      [...briefs.entries()].map(([id, brief]) => ({ id, allowedPaths: brief.allowedPaths })),
    );
    if (conflicts.length > 0) {
      return c.json({ ok: false, errors: [describeConflicts(conflicts)] }, 409);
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
        });
      }
      if (!existsSync(worktree)) {
        errors.push(`missing worktree for ${id}`);
        continue;
      }
      const session = startDevSession(deps, { id, brief, branch: task.branch });
      session.done.catch(() => undefined);
      started.push(id);
    }
    return c.json({ ok: true, started, errors });
  });

  app.post('/api/tasks/:id/stop', (c) => {
    const id = c.req.param('id');
    const stopped = stopSession(deps, id);
    return c.json({ ok: true, stopped });
  });

  app.post('/api/tasks/:id/audit', (c) => {
    const id = c.req.param('id');
    const brief = readBriefIfAny(deps, id);
    if (!brief) return c.json({ ok: false, errors: [`missing brief for ${id}`] }, 400);
    try {
      getTask(deps.db, id);
    } catch {
      return c.json({ ok: false, errors: [`${id} has not been started yet; start it so its tests run`] }, 400);
    }
    if (deps.registry.isRunning(id)) return c.json({ ok: false, errors: ['session still running'] }, 409);
    try {
      const session = startAuditSession(deps, { id, brief });
      session.done.catch(() => undefined);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, errors: [(err as Error).message] }, 400);
    }
  });

  app.post('/api/tasks/:id/merge', (c) => {
    const id = c.req.param('id');
    let task: Task;
    try {
      task = getTask(deps.db, id);
    } catch {
      return c.json({ ok: false, errors: [`unknown task ${id}`] }, 404);
    }
    const worktree = join(deps.worktrees, id);
    const audit = latestAudit(deps, id);
    const dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout !== '';
    const errors = precheckMerge({
      status: task.status,
      auditVerdict: (audit?.verdict as 'PASS' | 'BLOCK' | undefined) ?? null,
      dirty,
    });
    if (errors.length > 0) return c.json({ ok: false, errors }, 400);
    try {
      const result = mergeTask(deps.repo, { worktreePath: worktree, branch: task.branch, base: task.base });
      if (result.conflicts) return c.json({ ok: false, errors: ['merge conflicts; resolve manually'] }, 409);
      deps.db
        .prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?')
        .run('merged', new Date().toISOString(), id);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ ok: false, errors: [(err as Error).message] }, 400);
    }
  });

  app.get('/', (c) => c.html(readFileSync(join(WEB_ROOT, 'index.html'), 'utf8')));
  app.get('/app.js', (c) => c.body(readFileSync(join(WEB_ROOT, 'app.js'), 'utf8'), 200, {
    'Content-Type': 'text/javascript; charset=utf-8',
  }));
  app.get('/styles.css', (c) => c.body(readFileSync(join(WEB_ROOT, 'styles.css'), 'utf8'), 200, {
    'Content-Type': 'text/css; charset=utf-8',
  }));

  return app;
}
