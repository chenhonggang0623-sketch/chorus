import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Brief } from './brief.ts';
import type { RepoConfig } from './config.ts';
import { buildAuditPrompt, extractResult, parseVerdict } from './audit.ts';
import { git, gitOrThrow } from './git.ts';
import { budgetVerdict } from './budget.ts';
import { recordAudit } from './audits.ts';
import { policyOf, snapshotPolicy, type PolicySnapshot } from './policy.ts';
import { buildAuditArgs, buildDevArgs } from './launcher.ts';
import { lastRunSegment, parseStreamEvent, runTestCommand, runsSummary } from './runner.ts';
import { outOfScopePaths } from './scope.ts';
import { clearIntent } from './intents.ts';
import {
  beginLaunch,
  bumpReviewAttempts,
  bumpTestAttempts,
  canTransition,
  getTask,
  recordSessionResult,
  recordTestRun,
  setPolicy,
  setSessionId,
  transition,
} from './tasks.ts';

export type SessionKind = 'dev' | 'audit';

/** 'testing' means the child exited but the test command is still running for this task. */
export type SessionPhase = 'session' | 'testing';

interface RunningSession {
  pid: number;
  /** Null for a session adopted from a previous server process: there is no handle to wait on. */
  child: ChildProcess | null;
  kind: SessionKind;
  phase: SessionPhase;
  startedAt: string;
  timer?: NodeJS.Timeout;
}

/** In-memory table of child sessions the server is watching; nothing here survives a restart. */
export class SessionRegistry {
  private readonly running = new Map<string, RunningSession>();

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  attach(id: string, child: ChildProcess, kind: SessionKind, timer?: NodeJS.Timeout): void {
    this.running.set(id, {
      pid: child.pid ?? 0,
      child,
      kind,
      phase: 'session',
      startedAt: new Date().toISOString(),
      timer,
    });
  }

  /** Register a session that a previous server process started and this one took over. */
  adopt(id: string, pid: number, kind: SessionKind, startedAt: string): void {
    this.running.set(id, { pid, child: null, kind, phase: 'session', startedAt });
  }

  setPhase(id: string, phase: SessionPhase): void {
    const session = this.running.get(id);
    if (session) session.phase = phase;
  }

  detach(id: string): void {
    const session = this.running.get(id);
    if (session?.timer) clearTimeout(session.timer);
    this.running.delete(id);
  }

  /** Detach only if the entry still belongs to this pid; a repair session may have replaced it. */
  detachIf(id: string, pid: number): void {
    if (this.running.get(id)?.pid === pid) this.detach(id);
  }

  stop(id: string): boolean {
    const session = this.running.get(id);
    if (!session) return false;
    if (session.timer) clearTimeout(session.timer);
    if (session.child) session.child.kill('SIGTERM');
    else if (session.pid > 0) {
      try {
        process.kill(session.pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    return true;
  }

  stopAll(): void {
    for (const id of [...this.running.keys()]) this.stop(id);
  }

  list(): Array<{ taskId: string; pid: number; kind: SessionKind; phase: SessionPhase; startedAt: string }> {
    return [...this.running.entries()].map(([taskId, session]) => ({
      taskId,
      pid: session.pid,
      kind: session.kind,
      phase: session.phase,
      startedAt: session.startedAt,
    }));
  }
}

export interface OrchestratorDeps {
  db: DatabaseSync;
  taskDir: string;
  worktrees: string;
  registry: SessionRegistry;
  bin: string;
  config: RepoConfig;
  settingsPath: string;
  /** Cost of every task started by this process; the budget gate reads it. */
  runCostUsd?: number;
  /** Overrides the configured timeout, in milliseconds; tests use this. 0 disables it. */
  sessionTimeoutMs?: number;
  auditTimeoutMs?: number;
}

/** Per-task budget frozen in the snapshot; the per-run cap stays live, it is a deployment knob. */
function budgetFor(deps: OrchestratorDeps, policy: PolicySnapshot) {
  return {
    perTaskUsd: policy.perTaskUsd,
    perRunUsd: deps.config.budget.perRunUsd,
    onExceed: policy.onExceed,
  };
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Dev sessions this repository has running, counted across processes: the in-memory
 * registry covers this process, session.pid files cover a foreground CLI elsewhere.
 */
export function liveDevSessionCount(deps: OrchestratorDeps): number {
  const ids = new Set<string>();
  for (const session of deps.registry.list()) {
    if (session.kind === 'dev') ids.add(session.taskId);
  }
  let entries: string[] = [];
  try {
    entries = readdirSync(deps.taskDir);
  } catch {
    return ids.size;
  }
  for (const id of entries) {
    if (ids.has(id)) continue;
    try {
      const raw = JSON.parse(
        readFileSync(join(deps.taskDir, id, 'session.pid'), 'utf8'),
      ) as { pid?: number; kind?: string };
      if (raw.kind === 'dev' && typeof raw.pid === 'number' && pidAlive(raw.pid)) ids.add(id);
    } catch {
      // no pid file for this task: nothing is running it outside this process
    }
  }
  return ids.size;
}

export interface SessionExit {
  code: number | null;
  timedOut: boolean;
  /** The timeout that was in force, in milliseconds. */
  timeoutMs?: number;
}

export interface SessionOutcome {
  taskId: string;
  kind: SessionKind;
  exitCode: number | null;
  verdict?: 'PASS' | 'BLOCK' | null;
  timedOut?: boolean;
}

function lastResultEvent(logPath: string): ReturnType<typeof parseStreamEvent> {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, 'utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const event = parseStreamEvent(lines[i]);
    if (event?.type === 'result') return event;
  }
  return null;
}

function lastSessionId(logPath: string): string | null {
  if (!existsSync(logPath)) return null;
  const lines = readFileSync(logPath, 'utf8').split('\n');
  // Backwards: a resume retry appends a new session after the old one; keep the newest.
  for (let i = lines.length - 1; i >= 0; i--) {
    const event = parseStreamEvent(lines[i]);
    if (event?.sessionId) return event.sessionId;
  }
  return null;
}

function spawnSession(
  deps: OrchestratorDeps,
  input: {
    taskId: string;
    kind: SessionKind;
    cwd: string;
    logPath: string;
    args: string[];
    /** From the task's policy snapshot; 0 disables the timeout. */
    timeoutMs: number;
    onExit: (exit: SessionExit) => void | Promise<void>;
  },
): number {
  const fd = openSync(input.logPath, 'a');
  const child = spawn(deps.bin, input.args, { cwd: input.cwd, stdio: ['ignore', fd, fd] });
  closeSync(fd);
  const pid = child.pid ?? 0;

  const configuredMs = input.timeoutMs;
  let timedOut = false;
  const timer =
    configuredMs > 0
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          const hard = setTimeout(() => child.kill('SIGKILL'), 10_000);
          hard.unref();
        }, configuredMs)
      : undefined;

  deps.registry.attach(input.taskId, child, input.kind, timer);
  const pidFile = join(deps.taskDir, input.taskId, 'session.pid');
  try {
    writeFileSync(
      pidFile,
      `${JSON.stringify({ pid, kind: input.kind, bin: deps.bin, startedAt: new Date().toISOString() })}\n`,
    );
  } catch {
    // a pid file only helps recovery; a failed write must not stop the session
  }

  let settled = false;
  const finish = (code: number | null) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    // The registry entry is released only after the whole pipeline (tests included)
    // finishes, so a second session cannot be started for this task in the meantime.
    Promise.resolve(input.onExit({ code, timedOut, timeoutMs: configuredMs }))
      .catch(async () => {
        try {
          const current = getTask(deps.db, input.taskId);
          if (canTransition(current.status, 'needs-human')) transition(deps.db, input.taskId, 'needs-human');
        } catch {
          // task row may be gone (tests); nothing to record
        }
      })
      .finally(() => {
        // A repair or rework session started by the pipeline has already replaced
        // this entry; only release the slot that is still ours.
        deps.registry.detachIf(input.taskId, pid);
        try {
          // A repair or rework session writes the same pid path; removing the file
          // blindly would leave that session untracked after a crash.
          const current = JSON.parse(readFileSync(pidFile, 'utf8')) as { pid?: number };
          if (current.pid === pid) unlinkSync(pidFile);
        } catch {
          // already gone
        }
      });
  };
  child.on('error', () => finish(null));
  child.on('close', (code) => finish(code));
  return pid;
}

/** How many automatic repair sessions a failing test run may trigger. */
export const MAX_FIX_ATTEMPTS = 2;

/** How many automatic rework sessions a BLOCK verdict may trigger. */
export const MAX_REWORK_ATTEMPTS = 1;

export interface DevSessionInput {
  id: string;
  brief: Brief;
  branch: string;
  fixFailure?: string;
  reworkFindings?: string;
  /** Free-form follow-up from `chorus resume`; continues the stored session. */
  manualPrompt?: string;
  /** 'fresh' forces a new session; used to retry once after a missing --resume target. */
  sessionMode?: 'auto' | 'fresh';
}

export function startDevSession(
  deps: OrchestratorDeps,
  input: DevSessionInput,
): { pid: number; done: Promise<SessionOutcome> } {
  const task = getTask(deps.db, input.id);
  const worktree = join(deps.worktrees, input.id);
  const logPath = join(deps.taskDir, input.id, 'session.log');
  if (task.status === 'merged' || task.status === 'auditing') {
    throw new Error(`cannot start a dev session for ${input.id}: status is ${task.status}`);
  }

  // A new session runs under the snapshot frozen at creation. If the config has
  // changed since, the snapshot is replaced (the old value goes into an event) and
  // the merge gate lets the older audit lapse: revalidated, not revoked.
  const livePolicy = snapshotPolicy(deps.config);
  let policy = policyOf(task, deps.config).policy;
  if (task.policyJson && task.policyDigest !== livePolicy.digest) {
    setPolicy(deps.db, input.id, livePolicy);
    policy = livePolicy;
  }

  // The status change and the launch intent commit together. A crash before the
  // spawn then leaves an intent recovery can replay, never a task that looks
  // running with nothing behind it.
  beginLaunch(deps.db, input.id, {
    kind: 'dev',
    policyDigest: getTask(deps.db, input.id).policyDigest,
  });

  // The tasks row freezes the contract at creation; a later brief edit must not
  // change what this task is allowed or tested with.
  const brief: Brief = {
    ...input.brief,
    base: task.base,
    allowedPaths: task.allowedPaths,
    testCommand: task.testCommand,
  };
  const frozen = { ...input, brief };
  const isRepair = Boolean(input.fixFailure || input.reworkFindings || input.manualPrompt);
  const resumeSessionId =
    isRepair && input.sessionMode !== 'fresh' ? task.sessionId : null;

  let resolveDone: (outcome: SessionOutcome) => void = () => undefined;
  const done = new Promise<SessionOutcome>((resolve) => {
    resolveDone = resolve;
  });

  const pid = spawnSession(deps, {
    taskId: input.id,
    kind: 'dev',
    cwd: worktree,
    logPath,
    args: buildDevArgs({
      brief,
      task: { id: input.id, branch: input.branch },
      fixFailure: input.fixFailure,
      reworkFindings: input.reworkFindings,
      manualPrompt: input.manualPrompt,
      resumeSessionId,
      settingsPath: deps.settingsPath,
      testCommand: brief.testCommand,
      permissionMode: policy.permissionMode,
      model: policy.model,
      effort: policy.effort,
    }),
    timeoutMs: deps.sessionTimeoutMs ?? policy.sessionTimeoutMinutes * 60_000,
    onExit: (exit) => handleDevExit(deps, frozen, exit, resolveDone),
  });
  // The intent exists only to cover the gap before the child does. A pid of 0
  // means the spawn never produced a process; keep the intent so recovery retries
  // (and its cap eventually abandons it) instead of losing the launch.
  if (pid > 0) clearIntent(deps.db, input.id, 'dev');

  return { pid, done };
}

/**
 * Everything that happens after a dev session leaves its child behind: record the
 * result, then run the scope gate, the tests and the repair loop. Shared with
 * sessions recovered after a server restart, which have no child handle.
 */
export async function handleDevExit(
  deps: OrchestratorDeps,
  input: DevSessionInput,
  exit: SessionExit,
  resolveDone: (outcome: SessionOutcome) => void = () => undefined,
): Promise<void> {
  const task = getTask(deps.db, input.id);
  const worktree = join(deps.worktrees, input.id);
  const logPath = join(deps.taskDir, input.id, 'session.log');
  const { code: exitCode, timedOut } = exit;
  const brief: Brief = {
    ...input.brief,
    base: task.base,
    allowedPaths: task.allowedPaths,
    testCommand: task.testCommand,
  };
  const policy = policyOf(task, deps.config).policy;
  const isRepair = Boolean(input.fixFailure || input.reworkFindings || input.manualPrompt);
  const resumeSessionId = isRepair && input.sessionMode !== 'fresh' ? task.sessionId : null;

  const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const result = lastResultEvent(logPath);
  const sessionId = lastSessionId(logPath);
  if (sessionId) setSessionId(deps.db, input.id, sessionId);
  recordSessionResult(deps.db, input.id, {
    costUsd: result?.costUsd ?? null,
    durationMs: result?.durationMs ?? null,
  });
  if (result?.costUsd) deps.runCostUsd = (deps.runCostUsd ?? 0) + result.costUsd;

  if (timedOut) {
    const running = getTask(deps.db, input.id);
    if (canTransition(running.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    resolveDone({ taskId: input.id, kind: 'dev', exitCode, timedOut: true });
    return;
  }

  // The stored session may be gone (cleaned up, another machine). Retry once as a
  // fresh session; sessionMode 'fresh' on the retry rules out a loop.
  const missingSession =
    resumeSessionId !== null &&
    input.sessionMode !== 'fresh' &&
    /No conversation found|Session .* not found/i.test(logText);
  if (missingSession) {
    startDevSession(deps, { ...input, sessionMode: 'fresh' }).done.catch(() => undefined);
    resolveDone({ taskId: input.id, kind: 'dev', exitCode });
    return;
  }

  const current = getTask(deps.db, input.id);
  const failed = exitCode !== 0 || result === null;
  if (failed) {
    if (canTransition(current.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    resolveDone({ taskId: input.id, kind: 'dev', exitCode });
    return;
  }

  // Hard gate before the expensive part: the dev session has no restore tool in
  // its whitelist, so an out-of-scope change can only be resolved by a human.
  const allowed = [...task.allowedPaths, ...policy.copyToWorktree];
  const changed = gitOrThrow(worktree, 'diff', '--name-only', '--no-renames', `${task.base}...HEAD`)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const outside = outOfScopePaths(changed, allowed);
  if (outside.length > 0) {
    writeFileSync(
      join(deps.taskDir, input.id, 'audit.md'),
      `# Scope gate failed (before tests)\n\nFiles outside this task's allowed paths:\n\n${outside.map((path) => `- ${path}`).join('\n')}\n`,
    );
    const blocked = getTask(deps.db, input.id);
    if (canTransition(blocked.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    resolveDone({ taskId: input.id, kind: 'dev', exitCode });
    return;
  }

  deps.registry.setPhase(input.id, 'testing');
  const head = gitOrThrow(worktree, 'rev-parse', 'HEAD');
  const test = await runTestCommand({
    cwd: worktree,
    command: brief.testCommand,
    logPath: join(deps.taskDir, input.id, 'test.log'),
    head,
    timeoutMs: policy.testTimeoutMinutes * 60_000,
  });
  const afterTest = recordTestRun(deps.db, input.id, test.ok ? 'pass' : 'fail');

  if (!test.ok) {
    const budget = budgetVerdict(budgetFor(deps, policy), {
      taskCostUsd: afterTest.costUsd ?? 0,
      runCostUsd: deps.runCostUsd ?? 0,
    });
    // A human may have stopped the task while the tests ran; never resurrect it.
    if (afterTest.status === 'running' && afterTest.testAttempts < MAX_FIX_ATTEMPTS && !budget.paused) {
      bumpTestAttempts(deps.db, input.id);
      const fix = startDevSession(deps, {
        id: input.id,
        brief,
        branch: input.branch,
        fixFailure: test.tail,
      });
      // The caller's done must cover the repair chain too, otherwise `chorus new`
      // returns while another session is still writing to the worktree.
      await fix.done.catch(() => undefined);
    } else if (afterTest.status === 'running' && canTransition(afterTest.status, 'needs-human')) {
      transition(deps.db, input.id, 'needs-human');
    }
  }

  resolveDone({ taskId: input.id, kind: 'dev', exitCode });
}

/**
 * The auditor always starts a new session: it must not inherit the implementer's
 * context, so buildAuditArgs never gets --resume. Do not "fix" this asymmetry.
 */
export function startAuditSession(
  deps: OrchestratorDeps,
  input: { id: string; brief: Brief },
): { done: Promise<SessionOutcome> } {
  const task = getTask(deps.db, input.id);
  const worktree = join(deps.worktrees, input.id);
  const taskDir = join(deps.taskDir, input.id);
  const logPath = join(taskDir, 'audit.log');

  if (task.testStatus !== 'pass') {
    throw new Error(
      `tests are ${task.testStatus ?? 'not run'} for ${input.id}; a green test run is required before auditing`,
    );
  }
  // The audit judges the work under the policy the task was frozen with; it must not
  // re-freeze, or every audit would silently adopt a config edited mid-task.
  const policy = policyOf(task, deps.config).policy;
  // Defence in depth: the branch may have been touched between the pre-test gate
  // and this point. Gate again before any state change and before spending a session.
  const allowed = [...task.allowedPaths, ...policy.copyToWorktree];
  const changed = gitOrThrow(worktree, 'diff', '--name-only', '--no-renames', `${task.base}...HEAD`)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  const outside = outOfScopePaths(changed, allowed);
  if (outside.length > 0) {
    writeFileSync(
      join(taskDir, 'audit.md'),
      `# Scope gate failed (before audit)\n\nFiles outside this task's allowed paths:\n\n${outside.map((path) => `- ${path}`).join('\n')}\n`,
    );
    if (canTransition(task.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    const done = Promise.resolve<SessionOutcome>({ taskId: input.id, kind: 'audit', exitCode: null, verdict: null });
    return { done };
  }

  // The freshness gate: a green test status means nothing if the last run happened
  // before the newest commit. Compare the marker's HEAD sha with the current one.
  const testLogPath = join(taskDir, 'test.log');
  const segment = lastRunSegment(testLogPath);
  const head = gitOrThrow(worktree, 'rev-parse', 'HEAD');
  // Remember which commit the audit prompt's diff describes; the exit handler
  // records this one, not whatever HEAD happens to be when the session ends.
  writeFileSync(join(taskDir, 'audit.head'), `${head}\n`);
  if (!segment || segment.marker.head === 'none' || segment.marker.head !== head) {
    const detail = segment
      ? `The last test run was on ${segment.marker.head}; HEAD is ${head}.`
      : 'No test run was recorded for this task.';
    writeFileSync(
      join(taskDir, 'audit.md'),
      `# Test freshness gate failed\n\n${detail}\n\nRe-run the task so the server tests the current HEAD.\n`,
    );
    if (canTransition(task.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    const done = Promise.resolve<SessionOutcome>({ taskId: input.id, kind: 'audit', exitCode: null, verdict: null });
    return { done };
  }

  // Same shape as a dev launch: status change and intent commit together so a
  // crash before the spawn is recoverable. beginLaunch throws for the statuses
  // that may not audit (queued, blocked, merged), matching the old gate.
  beginLaunch(deps.db, input.id, { kind: 'audit', policyDigest: policy.digest });

  const diff = gitOrThrow(worktree, 'diff', `${task.base}...HEAD`);
  const resultCandidates = [join(worktree, 'result.md'), join(taskDir, 'result.md')];
  const resultPath = resultCandidates.find((path) => existsSync(path));
  const resultMd = resultPath ? readFileSync(resultPath, 'utf8') : undefined;

  let resolveDone: (outcome: SessionOutcome) => void = () => undefined;
  const done = new Promise<SessionOutcome>((resolve) => {
    resolveDone = resolve;
  });

  const pid = spawnSession(deps, {
    taskId: input.id,
    kind: 'audit',
    cwd: worktree,
    logPath,
    args: buildAuditArgs({
      prompt: buildAuditPrompt({
        brief: {
          ...input.brief,
          base: task.base,
          allowedPaths: task.allowedPaths,
          testCommand: task.testCommand,
        },
        diff,
        testEvidence: segment.body,
        runsSummary: runsSummary(testLogPath),
        resultMd,
      }),
      settingsPath: deps.settingsPath,
      model: policy.model,
      auditEffort: policy.auditEffort,
      outputFormat: 'stream-json',
    }),
    timeoutMs: deps.auditTimeoutMs ?? policy.auditTimeoutMinutes * 60_000,
    onExit: (exit) => handleAuditExit(deps, input, exit, resolveDone, head, policy.digest),
  });
  if (pid > 0) clearIntent(deps.db, input.id, 'audit');

  return { done };
}

/**
 * Everything that happens after an audit session exits; shared with sessions
 * recovered after a server restart, which have no child handle.
 */
export function handleAuditExit(
  deps: OrchestratorDeps,
  input: { id: string; brief: Brief },
  exit: SessionExit,
  resolveDone: (outcome: SessionOutcome) => void = () => undefined,
  judgedHead?: string,
  judgedPolicy?: string | null,
): void {
  const taskDir = join(deps.taskDir, input.id);
  const logPath = join(taskDir, 'audit.log');
  const { code: exitCode, timedOut, timeoutMs } = exit;

  if (timedOut) {
    writeFileSync(
      join(taskDir, 'audit.md'),
      `Audit timed out after ${Math.round((timeoutMs ?? 0) / 60_000)} minutes; no verdict was produced.\n`,
    );
    const running = getTask(deps.db, input.id);
    if (canTransition(running.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    resolveDone({ taskId: input.id, kind: 'audit', exitCode, verdict: null, timedOut: true });
    return;
  }

  // The verdict is about the diff that was rendered at start. If the branch moved
  // in the meantime, the verdict no longer describes HEAD: record nothing.
  const headPath = join(taskDir, 'audit.head');
  const judged =
    judgedHead ?? (existsSync(headPath) ? readFileSync(headPath, 'utf8').trim() : '');
  const worktree = join(deps.worktrees, input.id);
  const currentHead = git(worktree, 'rev-parse', 'HEAD');
  if (judged === '' || !currentHead.ok || currentHead.stdout !== judged) {
    writeFileSync(
      join(taskDir, 'audit.md'),
      `# Audit invalidated\n\nThe branch moved while the audit ran (judged ${judged || 'unknown'}, HEAD ${currentHead.ok ? currentHead.stdout : 'unknown'}); no verdict was recorded. Re-run the audit.\n`,
    );
    const running = getTask(deps.db, input.id);
    if (canTransition(running.status, 'needs-human')) transition(deps.db, input.id, 'needs-human');
    resolveDone({ taskId: input.id, kind: 'audit', exitCode, verdict: null });
    return;
  }

  const raw = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
  const auditResult = lastResultEvent(logPath);
  if (auditResult?.costUsd) deps.runCostUsd = (deps.runCostUsd ?? 0) + auditResult.costUsd;
  const text = extractResult(raw);
  const reportPath = join(taskDir, 'audit.md');
  writeFileSync(reportPath, `${text}\n`);
  const verdict = parseVerdict(raw);
  const current = getTask(deps.db, input.id);
  if (verdict) {
    recordAudit(deps.db, input.id, verdict, reportPath, judged, judgedPolicy ?? current.policyDigest);
  }
  const next = verdict === 'PASS' ? 'pass' : verdict === 'BLOCK' ? 'blocked' : 'needs-human';
  if (canTransition(current.status, next)) transition(deps.db, input.id, next);

  if (verdict === 'BLOCK' && current.reviewAttempts < MAX_REWORK_ATTEMPTS) {
    const budget = budgetVerdict(budgetFor(deps, policyOf(current, deps.config).policy), {
      taskCostUsd: current.costUsd ?? 0,
      runCostUsd: deps.runCostUsd ?? 0,
    });
    if (!budget.paused) {
      bumpReviewAttempts(deps.db, input.id);
      transition(deps.db, input.id, 'running');
      const rework = startDevSession(deps, {
        id: input.id,
        brief: input.brief,
        branch: current.branch,
        reworkFindings: text,
      });
      rework.done.catch(() => undefined);
    }
  }

  resolveDone({ taskId: input.id, kind: 'audit', exitCode, verdict });
}

export function stopSession(deps: OrchestratorDeps, id: string): boolean {
  const stopped = deps.registry.stop(id);
  let status: string | null = null;
  try {
    // Read the derived status: the stored column only says open/ended.
    status = getTask(deps.db, id).status;
  } catch {
    // task row may be gone; nothing to record
  }
  if (status && canTransition(status as never, 'needs-human')) {
    transition(deps.db, id, 'needs-human');
  }
  return stopped;
}
