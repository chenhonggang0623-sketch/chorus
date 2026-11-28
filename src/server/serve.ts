import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { chorusPaths, loadRepoConfig, type Paths } from '../core/config.ts';
import { openDb } from '../core/db.ts';
import { SessionRegistry } from '../core/orchestrator.ts';
import { createApp, type ServerDeps } from './app.ts';
import { removeServeState, writeServeState } from './pidfile.ts';
import { pollOrphans, reconcileTasks } from './recovery.ts';

const BIN = process.env.CHORUS_CLAUDE_BIN ?? 'claude';

export interface ServeOptions {
  repo: string;
  host: string;
  port: number;
  /** Extra Host header names to accept; loopback names always work. */
  allowedHosts?: string[];
}

export function buildDeps(repo: string, allowedHosts: string[] = []): ServerDeps {
  const paths: Paths = chorusPaths(repo);
  const db = openDb(paths.db);
  return {
    repo,
    paths,
    db,
    allowedHosts,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: BIN,
    config: loadRepoConfig(paths),
    settingsPath: paths.settings,
  };
}

export function serveStatePath(repo: string): string {
  return join(repo, '.chorus', 'serve.json');
}

export function startServer(options: ServeOptions): { deps: ServerDeps; close: () => void } {
  const deps = buildDeps(options.repo, options.allowedHosts);
  // A killed server leaves its sessions running; adopt them before serving so the
  // board never shows a task as running with nothing behind it.
  let orphans = reconcileTasks(deps);
  let ticks = 0;
  const reaper = setInterval(() => {
    ticks += 1;
    // Full pid-reuse check every 30s, plain liveness in between.
    orphans = pollOrphans(deps, orphans, ticks % 6 === 0);
  }, 5_000);
  reaper.unref();

  // A stray exception in one handler must not take the console (and its sessions)
  // down; log it and keep serving.
  const onUncaught = (err: unknown): void => console.error('uncaught exception:', err);
  const onRejection = (err: unknown): void => console.error('unhandled rejection:', err);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  const app = createApp(deps);
  const statePath = serveStatePath(options.repo);
  const server = serve({ fetch: app.fetch, hostname: options.host, port: options.port }, (info) => {
    writeServeState(statePath, {
      pid: process.pid,
      port: info.port,
      host: options.host,
      startedAt: new Date().toISOString(),
    });
    console.log(`chorus serving ${options.repo}`);
    console.log(`  http://${options.host}:${info.port}`);
    console.log(`  stop it with: chorus serve --stop   (state: ${statePath})`);
    console.log('  closing this terminal stops every running session too');
  });
  const close = () => {
    clearInterval(reaper);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onRejection);
    deps.registry.stopAll();
    removeServeState(statePath);
    server.close();
  };
  process.on('SIGINT', () => {
    close();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    close();
    process.exit(0);
  });
  return { deps, close };
}
