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
import { hasIntent } from './core/intents.ts';
import { stageOf } from './core/stage.ts';
import { createTask, getTask, transition, type TaskStatus } from './core/tasks.ts';
import { parseBrief, validateBrief } from './core/brief.ts';
import { hasConfirmMarker, setConfirmMarker } from './core/confirm.ts';
import { createWorktree } from './core/worktree.ts';
import {
  buildAuditArgs,
} from './core/launcher.ts';
import { lastRunSegment, runsSummary } from './core/runner.ts';
import { buildAuditPrompt, extractResult, parseVerdict } from './core/audit.ts';
import { mergeTask, precheckMerge, type MergeResult } from './core/merge.ts';
import { lastAudit, recordAudit } from './core/audits.ts';
import { acquireLock } from './core/lock.ts';
import { git, gitOrThrow } from './core/git.ts';
import { BadInput, assertTaskId } from './core/ids.ts';
import {
  SessionRegistry,
  liveDevSessionCount,
  startDevSession,
  type OrchestratorDeps,
} from './core/orchestrator.ts';
import { policyOf, snapshotPolicy } from './core/policy.ts';
import { slotFor, slotRefusal } from './core/slots.ts';
import { isAlive, readServeState } from './server/pidfile.ts';

const BIN = process.env.CHORUS_CLAUDE_BIN ?? 'claude';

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

/** A foreground session writes session.pid; the CLI has no live registry to ask. */
function pidSessionAlive(paths: Paths, id: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(join(taskDir(paths, id), 'session.pid'), 'utf8')) as { pid?: number };
    return typeof raw.pid === 'number' && isAlive(raw.pid);
  } catch {
    return false;
  }
}

interface LiveServe {
  port: number;
  host: string;
}

/** A serve process that owns sessions for this repository, if one is running. */
function liveServe(paths: Paths): LiveServe | null {
  const state = readServeState(join(paths.root, 'serve.json'));
  if (!state || !isAlive(state.pid)) return null;
  return { port: state.port, host: state.host };
}

interface ServePayload {
  ok?: boolean;
  errors?: string[];
  status?: string;
  audit?: { verdict?: string } | null;
}

async function callServe(
  endpoint: LiveServe,
  method: string,
  path: string,
  body?: unknown,
): Promise<ServePayload> {
  const res = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = (await res.json().catch(() => ({}))) as ServePayload;
  if (!res.ok || payload.ok === false) {
    die((payload.errors ?? [`${method} ${path} failed with ${res.status}`]).join('\n'));
  }
  return payload;
}

function cliDeps(paths: Paths, db = openDb(paths.db)): OrchestratorDeps {
  return {
    db,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: BIN,
    config: loadRepoConfig(paths),
    settingsPath: paths.settings,
  };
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
  const serve = liveServe(paths);
  if (serve) {
    await callServe(serve, 'POST', '/api/start', { ids: [id] });
    console.log(`started ${id} through chorus serve on port ${serve.port}`);
    return;
  }

  const db = openDb(paths.db);
  try {
    const existing = getTask(db, id);
    die(`task ${id} already exists (status ${existing.status}); use chorus resume ${id} instead`);
  } catch (err) {
    if (!(err instanceof Error) || !/task not found/.test(err.message)) throw err;
  }

  const dir = taskDir(paths, id);
  const lock = acquireLock(join(dir, 'task.lock'));
  try {
    const config = loadRepoConfig(paths);
    // No server is running here, so the limit is enforced across processes: every
    // live session.pid counts, this process has not written one yet.
    const slot = { occupied: liveDevSessionCount(cliDeps(paths, db)), max: config.maxConcurrent, human: false };
    if (!slotFor(slot)) die(slotRefusal(slot));
    const branch = `orch/${id}`;
    createTask(db, {
      id,
      branch,
      base: brief.base,
      allowedPaths: brief.allowedPaths,
      testCommand: brief.testCommand,
      policy: snapshotPolicy(config),
    });
    const worktree = createWorktree(repo, {
      taskId: id,
      branch,
      base: brief.base,
      root: paths.root,
    });
    copyRepoFiles(repo, worktree.path, config.copyToWorktree);

    // No server is running, so this process owns the session: it stays in the
    // foreground, waits for the child, then runs the tests and the repair loop.
    const session = startDevSession(cliDeps(paths, db), { id, brief, branch });
    const outcome = await session.done;
    const after = getTask(db, id);
    console.log(
      `${id}: exit=${outcome.exitCode ?? 'signal'} tests=${after.testStatus ?? 'not run'} status=${after.status} branch=${branch}`,
    );
    if (after.status === 'needs-human' || after.status === 'blocked') process.exitCode = 1;
  } finally {
    lock.release();
  }
}

function cmdStatus(report: boolean): void {
  const { paths } = setup();
  const db = openDb(paths.db);
  const rows = db
    .prepare('SELECT id, status, branch, session_id, test_status FROM tasks ORDER BY id')
    .all() as unknown as Array<{
    id: string;
    status: string;
    branch: string;
    session_id: string | null;
    test_status: 'pass' | 'fail' | null;
  }>;
  if (rows.length === 0) {
    console.log('no tasks');
    return;
  }
  console.log('ID\tSTATUS\tSTAGE\tBRANCH\tAUDIT\tSESSION');
  for (const row of rows) {
    const audit = lastAudit(db, row.id);
    // Same derivation the API and the board read, so the CLI cannot disagree.
    const stage = stageOf({
      status: row.status as TaskStatus,
      sessionAlive: pidSessionAlive(paths, row.id),
      testStatus: row.test_status,
      auditVerdict: audit?.verdict ?? null,
      launchFailed: hasIntent(db, row.id),
    });
    console.log(
      `${row.id}\t${row.status}\t${stage.stage}\t${row.branch}\t${audit?.verdict ?? '-'}\t${row.session_id ?? '-'}`,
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
      // Which policy the tree was produced under, and which commit the audit judged.
      const policy = db.prepare('SELECT policy_digest FROM tasks WHERE id = ?').get(row.id) as
        | { policy_digest: string | null }
        | undefined;
      const audit = lastAudit(db, row.id);
      const short = (sha: string | null | undefined): string => (sha ? sha.slice(0, 8) : '-');
      console.log(
        `${row.id}\twall=${wall}\thuman-interventions=${human.n}\tpolicy=${short(policy?.policy_digest)}\taudit-head=${short(audit?.headSha)}\taudit-policy=${short(audit?.policyDigest)}`,
      );
    }
  }
}

async function cmdAudit(id: string | undefined): Promise<void> {
  if (!id) die('usage: chorus audit <task-id>');
  assertTaskIdOrDie(id);
  const { paths } = setup();
  const serve = liveServe(paths);
  if (serve) {
    await callServe(serve, 'POST', `/api/tasks/${id}/audit`);
    // The HTTP call returns when the session starts; wait for its verdict so the
    // CLI contract (exit code and printed verdict) holds in both modes.
    const limitMinutes = loadRepoConfig(paths).auditTimeoutMinutes;
    const deadline = Date.now() + (limitMinutes > 0 ? limitMinutes + 2 : 60) * 60_000;
    let verdict: string | null = null;
    let settled = false;
    while (Date.now() < deadline) {
      const detail = await callServe(serve, 'GET', `/api/tasks/${id}`);
      if (detail.status !== 'auditing') {
        verdict = detail.audit?.verdict ?? null;
        settled = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    if (!settled) die(`audit of ${id} did not finish within ${limitMinutes + 2} minutes`);
    console.log(`audit ${id}: ${verdict ?? 'NO VERDICT -> needs-human'} (via chorus serve)`);
    if (verdict !== 'PASS') process.exitCode = 2;
    return;
  }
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

  // A manual audit is a person's action; it may take the reserved extra slot.
  const slot = { occupied: liveDevSessionCount(cliDeps(paths, db)), max: loadRepoConfig(paths).maxConcurrent, human: true };
  if (!slotFor(slot)) die(slotRefusal(slot));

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
  const policy = policyOf(task, config).policy;
  const run = spawnSync(BIN, buildAuditArgs({
    prompt: buildAuditPrompt({
      brief,
      diff,
      testEvidence: segment.body,
      runsSummary: runsSummary(testLogPath),
      resultMd,
    }),
    settingsPath: paths.settings,
    model: policy.model,
    auditEffort: policy.auditEffort,
  }), { cwd: worktree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

  const reportPath = join(taskDir(paths, id), 'audit.md');
  writeFileSync(reportPath, `${extractResult(run.stdout ?? '')}\n`);

  const verdict = parseVerdict(run.stdout ?? '');
  if (verdict) recordAudit(db, id, verdict, reportPath, head, policy.digest);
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
  const policy = policyOf(task, loadRepoConfig(paths)).policy;
  const dirty = git(worktree, 'status', '--porcelain', '--untracked-files=no').stdout !== '';
  const head = git(worktree, 'rev-parse', 'HEAD');
  const errors = precheckMerge({
    status: task.status,
    auditVerdict: audit?.verdict ?? null,
    dirty,
    auditedHead: audit?.headSha ?? null,
    currentHead: head.ok ? head.stdout : null,
    auditedPolicy: audit?.policyDigest ?? null,
    currentPolicy: policy.digest,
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
      allowedPaths: [...task.allowedPaths, ...policy.copyToWorktree],
      testTimeoutMs: policy.testTimeoutMinutes * 60_000,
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
  const text =
    prompt || 'Continue the task: fix the blockers listed in audit.md, re-run the tests, and update result.md.';

  const serve = liveServe(paths);
  if (serve) {
    await callServe(serve, 'POST', '/api/resume', { id, prompt: text });
    console.log(`resumed ${id} through chorus serve on port ${serve.port}`);
    return;
  }

  const deps = cliDeps(paths, db);
  const slot = { occupied: liveDevSessionCount(deps), max: deps.config.maxConcurrent, human: true };
  if (!slotFor(slot)) die(slotRefusal(slot));
  const brief = readBrief(paths, id);
  const session = startDevSession(deps, { id, brief, branch: task.branch, manualPrompt: text });
  const outcome = await session.done;
  const after = getTask(db, id);
  console.log(
    `resumed ${id}: exit=${outcome.exitCode ?? 'signal'} tests=${after.testStatus ?? 'not run'} status=${after.status}`,
  );
  if (after.status === 'needs-human' || after.status === 'blocked') process.exitCode = 1;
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
      await cmdAudit(rest[0]);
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
      try {
        startServer({ repo, host, port, allowedHosts: loopback ? [] : [host] });
      } catch (err) {
        die((err as Error).message);
      }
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
