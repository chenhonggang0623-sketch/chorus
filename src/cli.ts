#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  copyRepoFiles,
  ensureGitignore,
  ensureChorusDirs,
  findRepoRoot,
  chorusPaths,
  loadRepoConfig,
  writeAgentSettings,
  writeRepoConfigIfMissing,
  type Paths,
} from './core/config.ts';
import { openDb } from './core/db.ts';
import { createTask, getTask, setSessionId, transition } from './core/tasks.ts';
import { parseBrief, validateBrief } from './core/brief.ts';
import { hasConfirmMarker, setConfirmMarker } from './core/confirm.ts';
import { createWorktree } from './core/worktree.ts';
import {
  buildAgentArgs,
  buildAgentPrompt,
  buildAuditArgs,
  buildResumeArgs,
} from './core/launcher.ts';
import { lastRunSegment, runsSummary, spawnDetached, waitForSessionId } from './core/runner.ts';
import { buildAuditPrompt, extractResult, parseVerdict } from './core/audit.ts';
import { mergeTask, precheckMerge, type MergeResult } from './core/merge.ts';
import { lastAudit, recordAudit } from './core/audits.ts';
import { acquireLock } from './core/lock.ts';
import { git, gitOrThrow } from './core/git.ts';
import { BadInput, assertTaskId } from './core/ids.ts';

const BIN = process.env.CHORUS_CLAUDE_BIN ?? 'claude';
const SESSION_WAIT_MS = 60_000;

function die(message: string): never {
  console.error(message);
  process.exit(1);
}

function setup(): { repo: string; paths: Paths } {
  const repo = findRepoRoot();
  const paths = chorusPaths(repo);
  ensureChorusDirs(paths);
  return { repo, paths };
}

function taskDir(paths: Paths, id: string): string {
  return join(paths.tasks, id);
}

function assertTaskIdOrDie(id: string): void {
  try {
    assertTaskId(id);
  } catch (err) {
    if (err instanceof BadInput) die(err.message);
    throw err;
  }
}

function readBrief(paths: Paths, id: string) {
  assertTaskIdOrDie(id);
  const path = join(taskDir(paths, id), 'brief.md');
  if (!existsSync(path)) die(`missing brief: ${path}`);
  const brief = parseBrief(readFileSync(path, 'utf8'));
  const errors = validateBrief(brief);
  if (errors.length > 0) die(errors.join('\n'));
  return brief;
}

async function cmdNew(id: string | undefined, flags: string[] = []): Promise<void> {
  if (!id) die('usage: chorus new <task-id> [--confirm]');
  const { repo, paths } = setup();
  const brief = readBrief(paths, id);
  if (flags.includes('--confirm')) setConfirmMarker(paths.tasks, id, true);
  if (!hasConfirmMarker(paths.tasks, id)) {
    die(
      `${id} 的任务书还是草稿；先在页面里点「保存为任务书」，或者确认无误后运行 chorus new ${id} --confirm`,
    );
  }
  const db = openDb(paths.db);
  const dir = taskDir(paths, id);
  const lock = acquireLock(join(dir, 'task.lock'));
  try {
    const branch = `orch/${id}`;
    createTask(db, {
      id,
      branch,
      base: brief.base,
      allowedPaths: brief.allowedPaths,
      testCommand: brief.testCommand,
    });
    const worktree = createWorktree(repo, {
      taskId: id,
      branch,
      base: brief.base,
      root: paths.root,
    });
    const config = loadRepoConfig(paths);
    copyRepoFiles(repo, worktree.path, config.copyToWorktree);
    const logPath = join(dir, 'session.log');
    const pid = spawnDetached({
      bin: BIN,
      args: buildAgentArgs({
        prompt: buildAgentPrompt(brief, { id, branch }),
        settingsPath: paths.settings,
        outputFormat: 'stream-json',
        testCommand: brief.testCommand,
        permissionMode: config.permissionMode,
        model: config.model,
        effort: config.effort,
      }),
      cwd: worktree.path,
      logPath,
    });
    const sessionId = await waitForSessionId(logPath, SESSION_WAIT_MS);
    if (sessionId) setSessionId(db, id, sessionId);
    transition(db, id, 'running');
    console.log(`started ${id} branch=${branch} pid=${pid} session=${sessionId ?? 'pending'}`);
  } finally {
    lock.release();
  }
}

function cmdStatus(report: boolean): void {
  const { paths } = setup();
  const db = openDb(paths.db);
  const rows = db
    .prepare('SELECT id, status, branch, session_id FROM tasks ORDER BY id')
    .all() as Array<{ id: string; status: string; branch: string; session_id: string | null }>;
  if (rows.length === 0) {
    console.log('no tasks');
    return;
  }
  console.log('ID\tSTATUS\tBRANCH\tAUDIT\tSESSION');
  for (const row of rows) {
    const audit = lastAudit(db, row.id);
    console.log(
      `${row.id}\t${row.status}\t${row.branch}\t${audit?.verdict ?? '-'}\t${row.session_id ?? '-'}`,
    );
  }
  if (report) {
    for (const row of rows) {
      const created = db
        .prepare("SELECT ts FROM events WHERE task_id = ? AND type = 'created' ORDER BY id LIMIT 1")
        .get(row.id) as { ts: string } | undefined;
      const merged = db
        .prepare(
          "SELECT ts FROM events WHERE task_id = ? AND type = 'transition:pass->merged' ORDER BY id DESC LIMIT 1",
        )
        .get(row.id) as { ts: string } | undefined;
      const human = db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type LIKE '%needs-human'")
        .get(row.id) as { n: number };
      const wall =
        created && merged
          ? `${Math.round((Date.parse(merged.ts) - Date.parse(created.ts)) / 60000)}m`
          : 'open';
      console.log(`${row.id}\twall=${wall}\thuman-interventions=${human.n}`);
    }
  }
}

function cmdAudit(id: string | undefined): void {
  if (!id) die('usage: chorus audit <task-id>');
  assertTaskIdOrDie(id);
  const { paths } = setup();
  const db = openDb(paths.db);
  const task = getTask(db, id);
  const worktree = join(paths.worktrees, id);
  if (!existsSync(worktree)) die(`missing worktree: ${worktree}`);
  const commits = Number(gitOrThrow(worktree, 'rev-list', '--count', `${task.base}..HEAD`));
  if (commits === 0) {
    die(`no commits on ${task.branch} yet; wait for the session to finish before auditing`);
  }
  if (task.testStatus !== 'pass') {
    die(
      `tests are ${task.testStatus ?? 'not run'} for ${id}; run the task in the console (or fix the failures) before auditing`,
    );
  }
  const testLogPath = join(taskDir(paths, id), 'test.log');
  const segment = lastRunSegment(testLogPath);
  const head = gitOrThrow(worktree, 'rev-parse', 'HEAD');
  if (!segment) die('tests have not been run by the server yet; run chorus serve and start the task');
  if (segment.marker.head === 'none' || segment.marker.head !== head) {
    die(
      `the last test run was on ${segment.marker.head}, HEAD is ${head}; re-run the task so the server tests the current HEAD`,
    );
  }

  if (task.status === 'running' || task.status === 'pass' || task.status === 'needs-human') {
    transition(db, id, 'auditing');
  }
  else if (task.status !== 'auditing') die(`cannot audit a task in status ${task.status}`);

  const brief = readBrief(paths, id);
  const diff = gitOrThrow(worktree, 'diff', `${task.base}...HEAD`);
  const resultCandidates = [join(worktree, 'result.md'), join(taskDir(paths, id), 'result.md')];
  const resultPath = resultCandidates.find((path) => existsSync(path));
  const resultMd = resultPath ? readFileSync(resultPath, 'utf8') : undefined;

  const config = loadRepoConfig(paths);
  const run = spawnSync(BIN, buildAuditArgs({
    prompt: buildAuditPrompt({
      brief,
      diff,
      testEvidence: segment.body,
      runsSummary: runsSummary(testLogPath),
      resultMd,
    }),
    settingsPath: paths.settings,
    model: config.model,
    auditEffort: config.auditEffort,
  }), { cwd: worktree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

  const reportPath = join(taskDir(paths, id), 'audit.md');
  writeFileSync(reportPath, `${extractResult(run.stdout ?? '')}\n`);

  const verdict = parseVerdict(run.stdout ?? '');
  if (verdict) recordAudit(db, id, verdict, reportPath, head);
  if (verdict === 'PASS') transition(db, id, 'pass');
  else if (verdict === 'BLOCK') transition(db, id, 'blocked');
  else transition(db, id, 'needs-human');
  console.log(`audit ${id}: ${verdict ?? 'NO VERDICT -> needs-human'}`);
  if (verdict === 'BLOCK' || verdict === null) process.exit(2);
}

async function cmdMerge(id: string | undefined): Promise<void> {
  if (!id) die('usage: chorus merge <task-id>');
  assertTaskIdOrDie(id);
  const { repo, paths } = setup();
  const db = openDb(paths.db);
  const task = getTask(db, id);
  const worktree = join(paths.worktrees, id);
  const audit = lastAudit(db, id);
  const dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout !== '';
  const head = git(worktree, 'rev-parse', 'HEAD');
  const errors = precheckMerge({
    status: task.status,
    auditVerdict: audit?.verdict ?? null,
    dirty,
    auditedHead: audit?.headSha ?? null,
    currentHead: head.ok ? head.stdout : null,
  });
  if (errors.length > 0) die(errors.join('\n'));

  let result: MergeResult;
  try {
    result = await mergeTask(repo, {
      worktreePath: worktree,
      branch: task.branch,
      base: task.base,
      testCommand: task.testCommand,
      testLogPath: join(taskDir(paths, id), 'test.log'),
      allowedPaths: task.allowedPaths,
    });
  } catch (err) {
    die((err as Error).message);
  }
  if (result.conflicts) {
    transition(db, id, 'needs-human');
    die(`merge conflicts on ${id}: resolve manually, then re-run merge`);
  }
  if (result.testFailed || result.baseMoved) {
    transition(db, id, 'needs-human');
    if (result.testTail) console.error(result.testTail);
    die(
      result.baseMoved
        ? `base moved while the tests ran on ${id}; the branch was restored, base untouched`
        : `post-rebase tests failed on ${id}; the branch was restored, base untouched`,
    );
  }
  transition(db, id, 'merged');
  console.log(`merged ${id} into ${task.base}`);
}

async function cmdResume(id: string | undefined, prompt: string): Promise<void> {
  if (!id) die('usage: chorus resume <task-id> [prompt]');
  assertTaskIdOrDie(id);
  const { paths } = setup();
  const db = openDb(paths.db);
  const task = getTask(db, id);
  const worktree = join(paths.worktrees, id);
  if (!task.sessionId) die(`task ${id} has no session id to resume`);
  if (task.status === 'blocked' || task.status === 'needs-human') transition(db, id, 'running');
  const logPath = join(taskDir(paths, id), 'session.log');
  const config = loadRepoConfig(paths);
  const pid = spawnDetached({
    bin: BIN,
    args: buildResumeArgs({
      sessionId: task.sessionId,
      prompt:
        prompt ||
        'Continue the task: fix the blockers listed in audit.md, re-run the tests, and update result.md.',
      settingsPath: paths.settings,
      outputFormat: 'stream-json',
      testCommand: task.testCommand,
      permissionMode: config.permissionMode,
      model: config.model,
      effort: config.effort,
    }),
    cwd: worktree,
    logPath,
  });
  const sessionId = await waitForSessionId(logPath, SESSION_WAIT_MS);
  console.log(`resumed ${id} pid=${pid} session=${sessionId ?? task.sessionId}`);
}

function cmdInit(): void {
  const { repo, paths } = setup();
  openDb(paths.db);
  writeAgentSettings(paths);
  const config = writeRepoConfigIfMissing(paths);
  ensureGitignore(repo);
  console.log(`chorus initialized at ${paths.root} (permissionMode=${config.permissionMode})`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'init':
      cmdInit();
      break;
    case 'new':
      await cmdNew(rest[0], rest.slice(1));
      break;
    case 'status':
      cmdStatus(rest.includes('--report'));
      break;
    case 'audit':
      cmdAudit(rest[0]);
      break;
    case 'merge':
      await cmdMerge(rest[0]);
      break;
    case 'resume':
      await cmdResume(rest[0], rest.slice(1).join(' '));
      break;
    case 'serve': {
      const { repo } = setup();
      if (rest.includes('--stop')) {
        const { stopServe } = await import('./server/pidfile.ts');
        const { serveStatePath } = await import('./server/serve.ts');
        const result = await stopServe(serveStatePath(repo));
        if (result.stopped) console.log(`stopped chorus serve (pid ${result.pid})`);
        else die(`could not stop chorus serve: ${result.reason}`);
        break;
      }
      const flag = (name: string): string | undefined => {
        const i = rest.indexOf(`--${name}`);
        return i === -1 ? undefined : rest[i + 1];
      };
      const host = flag('host') ?? '127.0.0.1';
      const port = Number(flag('port') ?? 8787);
      if (!Number.isInteger(port) || port <= 0) die(`invalid --port: ${flag('port')}`);
      const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
      if (!loopback && !rest.includes('--allow-remote')) {
        die(
          `refusing to bind ${host}: the console runs commands without authentication. Pass --allow-remote to accept the risk`,
        );
      }
      const { startServer } = await import('./server/serve.ts');
      startServer({ repo, host, port, allowedHosts: loopback ? [] : [host] });
      break;
    }
    case 'agents': {
      const r = spawnSync('claude', ['agents'], { stdio: 'inherit' });
      process.exit(r.status ?? 1);
    }
    default:
      die('usage: chorus <init|new|status|audit|merge|resume|serve|agents> [args]');
  }
}

await main();
