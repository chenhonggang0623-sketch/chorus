import { serve } from '@hono/node-server';
import { chorusPaths, loadRepoConfig, type Paths } from '../core/config.ts';
import { openDb } from '../core/db.ts';
import { SessionRegistry } from '../core/orchestrator.ts';
import { createApp, type ServerDeps } from './app.ts';

const BIN = process.env.CHORUS_CLAUDE_BIN ?? 'claude';

export interface ServeOptions {
  repo: string;
  host: string;
  port: number;
}

export function buildDeps(repo: string): ServerDeps {
  const paths: Paths = chorusPaths(repo);
  const db = openDb(paths.db);
  return {
    repo,
    paths,
    db,
    taskDir: paths.tasks,
    worktrees: paths.worktrees,
    registry: new SessionRegistry(),
    bin: BIN,
    config: loadRepoConfig(paths),
    settingsPath: paths.settings,
  };
}

export function startServer(options: ServeOptions): { deps: ServerDeps; close: () => void } {
  const deps = buildDeps(options.repo);
  const app = createApp(deps);
  const server = serve({ fetch: app.fetch, hostname: options.host, port: options.port }, (info) => {
    console.log(`chorus serving ${options.repo}`);
    console.log(`  http://${options.host}:${info.port}`);
    console.log('  keep this terminal open: closing it stops every running session');
  });
  const close = () => {
    deps.registry.stopAll();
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
