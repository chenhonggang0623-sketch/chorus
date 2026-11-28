# Chorus P0/P1 改造方案（修订版）

> 仓库：`/Library/workfile/IdeaWorkSpace/ALL-IN-ONE`
> 日期：2026-11-28
> 依据：外部任务书 `chorus-refactor-plan-2026-11-28.md`（未纳入仓库），本文件是逐条核对代码后的修订版。
> 范围：P0-1、P0-2、P0-3、P1-1、P1-2、P1-3、P1-4 共七项。P2 记忆三项推迟（见第 8 节）。

## 0. 基线与不变量

基线（2026-11-28 实测）：

- Node v24.18.0
- `npm test`：109 个测试全部通过

继续遵守的不变量：

1. 测试是确定性命令，由服务器执行，不交给模型。
2. 审计永远新开会话，参数里不出现 `--resume`。
3. 开发、修复、返工共享同一会话上下文。
4. 不新增运行时依赖，只用 Node 内置模块。
5. 不加控制面、不加数据库服务；状态只在 `.chorus/state.db`。
6. 不动用户的 `.claude/` 配置。

## 1. 对原始任务书的三处纠正

### 1.1 P1-4 的 task.lock 前提不成立

任务书写“用 `chorus new` 启动的会话持有 task.lock，服务器目前完全不看这个文件”。

事实：

- `src/cli.ts:74` 取锁，`src/cli.ts:112` 的 `finally` 在会话刚启动、拿到 session id 之后立即释放。锁只在建任务期间存在。
- 服务器侧从不写 `task.lock`（`grep -rn "task.lock" src` 只命中 `cli.ts:74` 与测试）。

后果：按任务书用 lock 里的 pid 做回收，会把仍在运行的 CLI 会话误判为僵尸。修订版改用服务器自己写的 `session.pid`（第 7 节）。

### 1.2 P0-1 漏掉一个并发竞态

`src/core/orchestrator.ts:119-120` 先 `registry.detach` 再调 onExit；测试改异步后，detach 早于测试结束。

- `runningCount` 只统计 kind 为 dev 的注册项（`src/server/app.ts:203`）。
- start 守卫只看 `registry.isRunning`（`src/server/app.ts:535`，批量启动在 `:470-486`）。

后果：测试跑最长 30 分钟期间，同一任务可以再启动一个开发会话。修订版把 detach 挪到 onExit 完成之后，并在注册表里加 `phase: 'session' | 'testing'`（第 2 节）。

### 1.3 “测试晚于最后一次提交”无法从日志判断

任务书 P1-1 让审计判断“result.md 声称绿了，但 test.log 在最后一次 commit 之后没有运行”。日志里没有 HEAD 信息：`src/core/runner.ts:56` 的 marker 只有时间戳和命令。

修订版把它改成机制判定：marker 写 `head=<sha>`，审计入口比对最后一条通过记录的 sha 与当前 HEAD（第 5 节）。

## 2. 已确认的设计决策

| # | 决策 |
| --- | --- |
| D1 | 本轮只做 P0-1..P1-4 七项；P2 推迟 |
| D2 | 测试期间保持并发槽占用：detach 移到 onExit 结束后，注册表加 phase |
| D3 | allowed paths 三层门禁：会话退出后（测试前）、审计入口、合并入口 |
| D4 | “测试晚于最后一次提交”用机制判定，不靠模型 |
| D5 | 合并前记录 base sha，测试后再读一次；变化则拒绝合并转人工 |
| D6 | `--resume` 缺失兜底 = 日志正则 + 一次 fresh 重试 |
| D7 | 重启后孤儿会话优先接管（轮询 pid），不盲杀；pid 复用才转人工 |
| D8 | 单分支 `refactor/p0-p1`，七个 commit，结尾一个 PR |
| D9 | verdict 取前 12 个非空行里的第一个匹配 |
| D10 | 修订版写入仓库 `docs/chorus-p0-p1-refactor.md` |
| D11 | 审计只拿最后一段测试输出 + 前几次运行摘要 |
| D12 | 超时拆分为开发 90 分钟、审计 30 分钟，0 表示不限 |
| D13 | P2 只保留一小节说明，不写完整设计 |
| D14 | 由本会话按顺序实施七项 |

## 3. 实施顺序

顺序按依赖重排：深度防御的门禁模块先落地，合并重写和审计证据都依赖它。

1. `fix(runner): run the test command asynchronously and keep the slot busy`
2. `fix(orchestrator): resume the dev session for repair and rework`
3. `feat(scope): hard-gate allowed paths before tests and audit`
4. `fix(merge): re-run tests after rebasing and gate the merge`
5. `fix(audit): treat the server test log as authoritative and fresh`
6. `fix(audit): accept markdown around the verdict line`
7. `fix(server): adopt orphan sessions and time sessions out`

每个 commit 前后都跑 `npm test`，全绿再进下一个。新增或修改的函数都要有 `node:test` + `node:assert/strict` 测试。

依赖关系：

- 第 5 项依赖第 1 项写的 `head=<sha>` marker。
- 第 4 项依赖第 3 项的 `scope.ts`。
- 第 6 项独立，但放在证据改造之后减少冲突。

## 4. P0-1 测试命令改为异步，并保持槽位占用

### 问题

`src/core/runner.ts:49-71` 的 `runTestCommand` 用 `spawnSync`，最长阻塞 30 分钟（`:60`）。阻塞期间事件循环停住：

- 其他会话的 `close` 回调不触发，`SessionRegistry` 不更新；
- SSE 日志流、看板、`/api/tasks` 全部卡住；
- `maxConcurrent` 只在数据库层有意义，执行层仍串行。

### 改动

**1. `runTestCommand` 改成异步、流式写日志、按字节偏移取 tail。**

```ts
export interface TestRunResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  tail: string;
}

export function runTestCommand(input: {
  cwd: string;
  command: string;
  logPath: string;
  /** 测试开始时的 HEAD sha，写进 marker 供审计校验新鲜度。 */
  head?: string;
  timeoutMs?: number;
  tailLines?: number;
}): Promise<TestRunResult>;
```

要点：

- 先记录 `start = 文件当前字节数`，再追加一行 marker：

  ```
  ===== RUN <ISO 时间> head=<sha|none> <命令>
  ```

  这一行是第 5 节解析“最后一次运行”的依据，格式固定，不要在同一次改动里再改。
- 超时用两段式：`SIGTERM`，5 秒后 `SIGKILL`；日志追加 `# TIMEOUT after <ms>ms`（刻意不用 `=====` 前缀，避免被当成一次运行）。
- 永远 resolve，不 reject；调用方只看 `ok`。
- `tail` 只取本次运行追加的部分（从 `start` 偏移开始），不再把历史失败混进来。
- 删掉 `spawnSync` 的 import（文件里已无其他用途）。

**2. 会话退出回调改成 async，注册表保持占用到流水线结束。**

- 新增 `export interface SessionExit { code: number | null; timedOut: boolean }`。
- `spawnSession` 的 `onExit` 改成 `(exit: SessionExit) => void | Promise<void>`。
- `finish` 改成：先 detach 之外的所有事都不变，但 detach 放进 onExit 的 `finally`：

  ```ts
  const finish = (exit: SessionExit) => {
    if (settled) return;
    settled = true;
    Promise.resolve(input.onExit(exit))
      .catch(async () => {
        try {
          const current = getTask(deps.db, input.taskId);
          if (canTransition(current.status, 'needs-human')) transition(deps.db, input.taskId, 'needs-human');
        } catch {
          // 任务行可能已不存在
        }
      })
      .finally(() => deps.registry.detach(input.taskId));
  };
  ```

- `SessionRegistry`：

  ```ts
  export type SessionPhase = 'session' | 'testing';
  interface RunningSession {
    pid: number;
    child: ChildProcess | null;   // 接管来的会话没有句柄
    kind: SessionKind;
    phase: SessionPhase;
    startedAt: string;
    timer?: NodeJS.Timeout;
  }
  ```

  新增 `setPhase(id, phase)`；`attach` 增加可选 `pid`；新增 `adopt(id, pid, kind, startedAt)` 供第 7 节使用；`stop` 在 `child` 为空时用 `process.kill(pid, 'SIGTERM')`。

- `startDevSession` 里，跑测试前 `deps.registry.setPhase(input.id, 'testing')`。

**3. 修复循环加状态守卫。**

测试失败后启动修复会话之前，重新读当前任务，只有 `status === 'running'` 才继续。否则人工已停止任务（`stopSession` 会把状态改成 `needs-human`），修复会话不得把状态改回 `running`。

### 测试

`test/runner.test.ts`：

- `runTestCommand` 返回 Promise；`sh -c 'echo hi'` → `ok === true`，`tail` 含 `hi`。
- `sh -c 'exit 3'` → `ok === false`、`exitCode === 3`。
- `timeoutMs: 100` 跑 `sleep 5` → `timedOut === true`、`ok === false`，2 秒内结束。
- 同一 `logPath` 连续两次：第二次 `tail` 不含第一次输出；日志含两行 `===== RUN`，第一行含 `head=<sha>`。
- marker 之后的超时行以 `# TIMEOUT` 开头。

`test/orchestrator.test.ts`：

- 假 `claude` 立即退出；测试命令 `sleep 1`。会话退出后立刻调用 `/api/tasks/:id/start` 的等价路径（或直接断言 `registry.isRunning(id) === true` 且 `phase === 'testing'`），证明测试期间槽位仍占用。
- `stopSession` 在 testing 阶段把状态改 `needs-human`；测试失败后不启动修复会话。

### 验收

```bash
node --test test/runner.test.ts test/orchestrator.test.ts
npm test
```

`src/core/runner.ts` 中不再出现 `spawnSync`。

## 5. P0-2 修复与返工改用 `--resume`

### 问题

`src/core/orchestrator.ts:155-160` 在修复和返工时走 `buildAgentArgs`，只带 brief 和失败输出，丢掉上次会话的上下文；而最该干净的审计反而是新会话。`session_id` 已经存在任务表里（`setSessionId`），`buildResumeArgs`（`src/core/launcher.ts:86-110`）也已存在。

另有一个连带 bug：`lastSessionId`（`src/core/orchestrator.ts:98-105`）从前往后找，取到日志里第一条 session id。兜底重试会在同一个 `session.log` 追加新会话，这条会一直取到旧 id。

### 改动

**1. `launcher.ts` 抽出纯函数 `buildDevArgs`。**

```ts
export function buildDevArgs(input: {
  brief: Brief;
  task: { id: string; branch: string };
  fixFailure?: string;
  reworkFindings?: string;
  resumeSessionId?: string | null;
  settingsPath: string;
  testCommand: string;
  permissionMode: PermissionMode;
  model?: string;
  effort?: string;
}): string[];
```

`resumeSessionId` 非空时走 `buildResumeArgs`，否则走 `buildAgentArgs`。

**2. `buildFixPrompt` / `buildReworkPrompt` 增加 `resumed = false` 参数。**

`resumed === true` 时只输出短提示：说明这是同一会话的修复/返工、不要重读仓库、保持 allowed paths、重跑 `brief.testCommand`、重写 result.md，再附失败输出或审计 findings。不再重复整份 brief。

**3. `startDevSession` 决定是否 resume。**

```ts
export interface DevSessionInput {
  id: string;
  brief: Brief;
  branch: string;
  fixFailure?: string;
  reworkFindings?: string;
  /** 'fresh' 用于 resume 失败后的兜底重试。 */
  sessionMode?: 'auto' | 'fresh';
}
```

`isRepair = Boolean(fixFailure || reworkFindings)`；`resumeSessionId = isRepair && sessionMode !== 'fresh' ? task.sessionId : null`。调用 `buildDevArgs`。

**4. 兜底：`--resume` 指向的会话不存在时，用新会话重试一次。**

会话退出后、跑测试之前判断：

```ts
const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : '';
const missingSession =
  resumeSessionId !== null &&
  input.sessionMode !== 'fresh' &&
  /No conversation found|Session .* not found/i.test(logText);
```

命中则用 `{ ...input, sessionMode: 'fresh' }` 重新调用 `startDevSession`，`resolveDone` 后返回，不跑测试、不触发修复。重试路径的 `sessionMode` 固定为 `'fresh'`，不会递归。

**5. `lastSessionId` 改为从后往前找。**

与 `lastResultEvent` 一致；兜底重试追加的新会话才能被取到。

**6. 审计永远不 resume。**

`startAuditSession` 继续用 `buildAuditArgs`，函数上方加一行注释说明这是刻意的：审计必须没有开发上下文。

### 测试

`test/launcher.test.ts`：

- `buildDevArgs` 无 resume → 首项是 `-p`，参数里没有 `--resume`。
- 有 resume → 前两项是 `--resume <id>`。
- `fixFailure` + resume → prompt 含 `Repair pass (same session)`，且不含 brief 的 `## goal` 全文。
- 回归：`buildAuditArgs` 的参数永不含 `--resume`。

`test/orchestrator.test.ts`：

- 假 `claude` 把 `"$@"` 追加写入 `args.log`；`testCommand: 'false'` 触发修复；轮询断言第二次调用含 `--resume sess-9`。
- 兜底：假 `claude` 见到 `--resume` 时输出 `No conversation found with session ID` 并 `exit 1`；断言第三次调用不含 `--resume`，且任务继续走到测试阶段。
- `lastSessionId` 回归：同一日志先旧 id 后新 id，取到新 id。

### 验收

```bash
node --test test/launcher.test.ts test/orchestrator.test.ts
npm test
```

## 6. P1-2 allowed paths 三层门禁（先落地模块与两道门）

### 问题

“有没有越界改文件”现在完全交给审计模型读 diff 判断，是纯机械判定。

### 改动

**1. 新增 `src/core/scope.ts`。**

导出 `globToRegExp(glob)`、`isAllowedPath(file, allowedPaths)`、`outOfScopePaths(changed, allowedPaths)`。语义：

- `src/**` 匹配 `src/a.ts`、`src/a/b.ts`；
- `src/*` 只匹配一层；
- `src/api`（无通配符）视为目录，匹配 `src/api` 及其子路径；
- 支持 `*`、`**`、`?`；反斜杠归一成正斜杠，去掉开头的 `./`。
- `result.md` 不豁免：未跟踪时不出现在 diff 里；一旦被提交，就该被拦下（合并侧本来就禁止提交它）。

**2. 第一道门：开发会话退出后、跑测试之前（`startDevSession` 的 onExit 内）。**

```ts
const changed = gitOrThrow(worktree, 'diff', '--name-only', '--no-renames', `${task.base}...HEAD`)
  .split('\n').map((line) => line.trim()).filter(Boolean);
const outside = outOfScopePaths(changed, task.allowedPaths);
if (outside.length > 0) {
  writeFileSync(join(taskDir, 'audit.md'),
    `# Scope gate failed (before tests)\n\nFiles outside this task's allowed paths:\n\n${outside.map((p) => `- ${p}`).join('\n')}\n`);
  transition(deps.db, input.id, 'needs-human');
  resolveDone({ taskId: input.id, kind: 'dev', exitCode });
  return;
}
```

- 用任务行里的 `task.allowedPaths`（建任务时冻结），不用 `brief.allowedPaths`。
- 越界直接转人工，不跑测试、不触发修复：开发会话的白名单里没有 `git restore`/`checkout`，它修不了这类问题。
- 写进 `audit.md`，看板已有该文件的展示位；标题写明来源。

**3. 第二道门：审计入口（`startAuditSession`）。**

在 `task.testStatus !== 'pass'` 检查之后、任何状态迁移之前做同样的检查。命中则写 `audit.md`（标题 `# Scope gate failed (before audit)`），转 `needs-human`，返回 `verdict: null` 的 outcome，不启动审计会话。

这是深度防御：第一道门之后理论上不会再越界，但人工可能在两次会话之间改动分支。

**4. 第三道门在合并侧，随第 4 节（P0-3）一起实现。**

### 测试

`test/scope.test.ts`：

- `globToRegExp('src/**')` 匹配 `src/a.ts`、`src/a/b.ts`，不匹配 `lib/a.ts`。
- `src/*` 不匹配 `src/a/b.ts`。
- `**/*.ts` 匹配 `a.ts`、`src/a.ts`。
- `src/api` 匹配 `src/api`、`src/api/x.ts`。
- `outOfScopePaths(['src/a.ts', 'README.md'], ['src/**'])` → `['README.md']`。

`test/orchestrator.test.ts`：

- 任务 `allowedPaths: ['src/**']`，worktree 提交 `README.md`：会话退出后状态直接 `needs-human`，`audit.md` 含 `README.md`，`test.log` 不存在，假 `claude` 没有第二次调用。
- 审计门口：构造 `testStatus === 'pass'` 且分支越界的任务，`startAuditSession` 后不产生 `audit.log`。

### 验收

```bash
node --test test/scope.test.ts test/orchestrator.test.ts
npm test
```

## 7. P0-3 合并流程：rebase 后重跑测试，并做第三道门

### 问题

`src/core/merge.ts:61-72`：先 rebase，再直接 `merge --no-ff`。测试是在旧 base 上跑的；rebase 后语义冲突完全可能让合并后的树变红，但流程照常合并。README 的“绿了才允许合并”只对旧 base 成立。

### 改动

**1. `mergeTask` 改成 async，接收测试命令、门禁与 base 复查。**

```ts
export interface MergeInput {
  worktreePath: string;
  branch: string;
  base: string;
  /** 给出则在 rebase 成功后、merge 之前重跑。 */
  testCommand?: string;
  testLogPath?: string;
  /** 给出则做 allowed paths 门禁（第三道门）。 */
  allowedPaths?: string[];
  testTimeoutMs?: number;
}

export interface MergeResult {
  merged: boolean;
  conflicts: boolean;
  testFailed?: boolean;
  testTail?: string;
  baseMoved?: boolean;
}
```

**2. 流程。**

```
校验 worktree clean（现有）
校验 artifact 未提交（现有）
changed = git diff --name-only --no-renames base...HEAD
第三道门：outOfScopePaths(changed, allowedPaths) 非空 → throw
headBeforeRebase = rev-parse HEAD
baseBefore = rev-parse <base>
rebase <base>                     失败 → rebase --abort → { conflicts: true }
testCommand 且测试失败             → reset --keep headBeforeRebase → { testFailed: true, testTail }
测试后再读 base                   变了 → reset --keep headBeforeRebase → { baseMoved: true }
恢复 result.md 备份（现有 finally）
merge --no-ff                     失败 → merge --abort → { conflicts: true }
```

细节：

- 测试调用 `runTestCommand({ cwd: worktreePath, command, logPath, head: headBeforeRebase, timeoutMs })`；`logPath` 默认 `join(worktreePath, '.chorus-merge-test.log')`，调用方传任务目录里的 `test.log` 时日志与开发阶段的记录同处一份。
- 回滚用 `git reset --keep <旧 HEAD>`，不用 `--hard`：入口已校验 clean，`result.md` 是未跟踪文件，`--keep` 会保留它。回滚失败直接抛错，让人看到分支停在 rebase 后。
- `git reset` / `rev-parse` 都是服务器自己执行，不进会话白名单。
- base 在测试期间前进时返回 `baseMoved: true`，不做自动循环：由人重跑合并（下一次会重新 rebase、重跑测试）。

**3. 调用方两个。**

`src/server/app.ts` 的 `/api/tasks/:id/merge`：

```ts
const result = await mergeTask(deps.repo, {
  worktreePath: worktree,
  branch: task.branch,
  base: task.base,
  testCommand: task.testCommand,
  testLogPath: join(taskDirOf(deps, id), 'test.log'),
  allowedPaths: task.allowedPaths,
});
if (result.testFailed || result.baseMoved) {
  if (canTransition(task.status, 'needs-human')) transition(deps.db, id, 'needs-human');
  return c.json({
    ok: false,
    errors: [result.baseMoved
      ? 'base moved while the tests ran; the branch was restored — re-run the merge'
      : 'tests failed after rebasing onto the advanced base; the branch was restored'],
    testTail: result.testTail,
  }, 409);
}
```

`src/cli.ts` 的 `cmdMerge` 改成 async，`main()` 里 `await`；`testFailed` / `baseMoved` 时转 `needs-human`、打印 tail、`die`。

### 测试（`test/merge.test.ts` 全部改为 `await`）

- base 前进导致测试失败：仓库初始 `a.txt`；任务分支改 `a.txt`；base 提交 `break.txt`；`testCommand: 'test ! -f break.txt'`。断言 `merged === false`、`testFailed === true`、base HEAD 未变、worktree HEAD 等于 rebase 前、`a.txt` 仍有分支改动。
- rebase 后测试通过仍能合并：base 加无害文件，`testCommand: 'true'`，断言 merged。
- base 在测试期间前进：`testCommand` 里自己提交到 base（`sh -c 'git -C <repo> commit ...'`），断言 `baseMoved === true`、分支回到 rebase 前、base 只多了那一个提交。
- 门禁：分支提交 `src/a.ts`，`allowedPaths: ['lib/**']` → 抛 `/outside allowed paths/`，base HEAD 未变。
- 现有用例改为 `await mergeTask(...)`。

### 验收

```bash
node --test test/merge.test.ts
npm test
```

## 8. P1-1 审计证据：服务器测试日志为准，并校验新鲜度

### 问题

`src/core/orchestrator.ts:239-241` 把开发者写的 `result.md` 当测试输出交给审计；`src/cli.ts` 的 `cmdAudit` 同样。服务器手里有真正跑过的 `test.log` 却没用上，挡不住“我跑过了，绿了”的幻觉。

### 改动

**1. `runner.ts` 增加日志解析工具。**

```ts
export interface RunMarker { ts: string; head: string; command: string }

/** 解析所有 `===== RUN <ts> head=<sha> <cmd>` 行。 */
export function runMarkers(logPath: string): RunMarker[];

/** 最后一条 RUN marker 与其后的日志正文；没有日志返回 null。 */
export function lastRunSegment(logPath: string): { marker: RunMarker; body: string } | null;

/** 人类可读的历次运行摘要，例如 "3 earlier runs: 2 failed, 1 passed(HEAD abc1234)"。 */
export function runsSummary(logPath: string): string;

export function readTail(path: string, maxLines?: number, maxBytes?: number): string;
```

**2. `audit.ts` 的 `buildAuditPrompt` 拆成“证据”和“自述”。**

```ts
export function buildAuditPrompt(input: {
  brief: Brief;
  diff: string;
  testEvidence: string;   // 最后一次运行的原始输出（服务器写的）
  runsSummary: string;    // 之前几次的摘要
  resultMd?: string;      // 开发者的自述
}): string;
```

模板新增：

```md
## Test evidence (raw, produced by the server)
This is the output of the last test run the server executed. It is authoritative.

```text
${testEvidence}
```

Earlier runs for this task: ${runsSummary}

## Implementer's self-report (result.md)
Treat this as a claim, not as evidence. It may be incomplete or wrong.

```text
${resultMd ?? '(no result.md was produced)'}
```

## Evidence rules
- test.log is machine evidence; result.md is the implementer's claim.
- If they conflict, trust test.log.
- If the last run exited non-zero or ended with a TIMEOUT marker, that is a blocker regardless of result.md.
- If result.md describes changes that are absent from the diff, that is a blocker.
```

其余 brief/diff/rules 不变。

**3. 新鲜度门禁（机制判定，接在第 6 节的审计入口门禁之后）。**

```ts
const segment = lastRunSegment(join(taskDir, 'test.log'));
const head = gitOrThrow(worktree, 'rev-parse', 'HEAD').trim();
if (!segment) { /* 写 audit.md：无测试记录；needs-human */ }
if (segment.marker.head !== 'none' && segment.marker.head !== head) {
  writeFileSync(join(taskDir, 'audit.md'),
    `# Test freshness gate failed\n\nLast test run was on ${segment.marker.head}; HEAD is ${head}.\n`);
  transition(deps.db, input.id, 'needs-human');
  return { done: Promise.resolve({ taskId: input.id, kind: 'audit', exitCode: null, verdict: null }) };
}
```

`head === 'none'` 只可能来自旧日志；按失败处理（转人工并提示重跑任务），不要静默放行。

**4. `cmdAudit` 同步。**

读 `.chorus/tasks/<id>/test.log` 的最后一段作为 `testEvidence`，`result.md` 作为 `resultMd`，并做同样的新鲜度检查；没有日志 `die('tests have not been run by the server yet; run chorus serve and start the task')`。

### 测试

`test/audit.test.ts`：

- prompt 同时包含 `Test evidence (raw, produced by the server)` 和 `Implementer's self-report`。
- 含 `If they conflict, trust test.log.`。
- 只给 `testEvidence`、不给 `resultMd` 时，自述段显示 `(no result.md was produced)`。
- `lastRunSegment` 在有两次运行时不返回第一次的正文；`runsSummary` 计数正确。

`test/orchestrator.test.ts`：

- `test.log` 最后一段写 `FAIL`，`result.md` 写 `all tests pass`，断言传给假 claude 的 prompt 两者都在、规则句存在。
- 新鲜度：marker 的 `head` 与当前 HEAD 不同 → 状态 `needs-human`，`audit.log` 不存在，`audit.md` 含 `freshness gate`。

### 验收

```bash
node --test test/audit.test.ts test/orchestrator.test.ts
npm test
```

## 9. P1-3 `parseVerdict` 容忍 markdown

### 问题

`src/core/audit.ts:54` 要求整行只有 `VERDICT: PASS`。模型写成 `**VERDICT: PASS**`、`VERDICT: PASS — reasons`、`- VERDICT: BLOCK`、`VERDICT：PASS` 都会返回 `null`，任务白跑一轮进 `needs-human`。

### 改动

```ts
const VERDICT_RE = /VERDICT\s*[:：]\s*[`*_\s]*(PASS|BLOCK)\b/i;

export function parseVerdict(stdout: string): 'PASS' | 'BLOCK' | null {
  const text = extractResult(stdout);
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 12);
  for (const line of lines) {
    const match = line.match(VERDICT_RE);
    if (match) return match[1].toUpperCase() as 'PASS' | 'BLOCK';
  }
  return null;
}
```

规则：

- 只看前 12 个非空行，取第一个匹配。prompt 要求首行给结论，正文里引用的 verdict 在更后面。
- 允许行首的 `#`、`-`、`>`、`**` 等装饰（正则不锚定行首）。
- `PASSING`、`BLOCKED` 不误匹配（`\b`）。
- 找不到仍返回 `null` → `needs-human`，这是安全默认。

同时把 `buildAuditPrompt` 的规则句收紧为：

```md
- First line of your answer must be exactly `VERDICT: PASS` or `VERDICT: BLOCK`, with nothing else on that line.
```

### 测试

- `**VERDICT: PASS**` → `PASS`
- `VERDICT: PASS — reasons below` → `PASS`
- `- VERDICT: BLOCK` → `BLOCK`
- `VERDICT：PASS` → `PASS`
- 第 3 行才出现 → 识别
- 前 12 行没有、第 20 行才有 → `null`
- `VERDICT: MAYBE` → `null`
- `VERDICT: PASSING` → `null`

### 验收

```bash
node --test test/audit.test.ts
npm test
```

## 10. P1-4 重启后的会话接管与超时

### 问题

1. `SessionRegistry` 只在内存里。`serve` 重启后数据库仍是 `running` / `auditing`，但没人跑会话，任务永远卡着。
2. 挂住的 `claude` 永久占一个并发位，没有超时。
3. `task.lock` 不能作为依据（第 1.1 节）。

### 改动

**1. 服务器写会话 pid 文件。**

`spawnSession` 启动子进程后写 `.chorus/tasks/<id>/session.pid`：

```json
{ "pid": 12345, "kind": "dev", "bin": "claude", "startedAt": "2026-11-28T..." }
```

`finish` 的 `finally` 里删除。写失败不影响会话。

**2. 超时（`config.ts` + `orchestrator.ts`）。**

`RepoConfig` 增加：

```ts
/** 开发会话最长运行分钟数；0 表示不限。默认 90。 */
sessionTimeoutMinutes: number;
/** 审计会话最长运行分钟数；0 表示不限。默认 30。 */
auditTimeoutMinutes: number;
```

`loadRepoConfig` 用新增的 `readNonNegativeInt`（允许 0，非整数回落默认）。`OrchestratorDeps` 增加可选 `sessionTimeoutMs?: number`、`auditTimeoutMs?: number`（测试用，优先于配置）。

`spawnSession` 按 kind 选超时；`timer` 存进注册表项，`finish` 与 `stop` 里 `clearTimeout`；超时先 `SIGTERM`，10 秒后 `SIGKILL`，`timedOut` 传给 onExit。

超时后的处理：

- 开发：`recordSessionResult` 照常写，`transition` 到 `needs-human`，不跑测试。
- 审计：`audit.md` 写 `Audit timed out after <N> minutes`，转 `needs-human`，`verdict: null`。

**3. 接管（新增 `src/server/recovery.ts`）。**

```ts
export interface Orphan { id: string; pid: number; kind: SessionKind }

/** 启动时：能接管的返回，其余 running/auditing 任务转 needs-human。 */
export function reconcileTasks(deps: ServerDeps): Orphan[];
```

判定顺序：

1. 读 `session.pid`。没有 → 转 `needs-human`，记事件 `recovered:no-pid`。
2. pid 死了（`isAlive`，`src/server/pidfile.ts:34`）→ 转 `needs-human`，记事件 `recovered:exited`。
3. pid 活着但 `ps -p <pid> -o command=` 不含 `session.pid` 里记录的 `bin` 文件名 → 判定 pid 被复用，转 `needs-human`，记事件 `recovered:pid-reused`。不盲杀。
4. pid 活着且命令匹配 → 接管：`registry.adopt(id, pid, kind, startedAt)`，返回给调用方轮询。

轮询（在 `serve.ts` 里，每 5 秒）：

- pid 还活着 → 继续；
- pid 死了 → 读 `session.log` / `audit.log`，调用导出的 `handleDevExit(deps, ctx, { code: null, timedOut: false })` 或 `handleAuditExit(...)`，走与正常退出完全相同的流水线（记账、跑测试、审计、修复循环）。

为此把 `startDevSession` / `startAuditSession` 的 onExit 主体抽成导出的 `handleDevExit` / `handleAuditExit`，两处共用，避免两套逻辑漂移。等待中的 `done` Promise 由各调用方自己维护；接管路径不返回 `done`。

**4. `serve.ts` 接线。**

```ts
const deps = buildDeps(options.repo);
const orphans = reconcileTasks(deps);
const reaper = setInterval(() => { /* 轮询 orphans，处理退出 */ }, 5_000);
reaper.unref();
```

`close` 里 `clearInterval(reaper)`；`stopAll` 已有，负责正常关闭时终止会话（`src/server/serve.ts:53-64`）。

### 测试

`test/recovery.test.ts`：

- `running` 任务、`session.pid` 指向不存在的 pid → `needs-human`。
- `session.pid` 写 `process.pid`，但 `bin` 写一个不存在的名字 → 判定 pid 复用，`needs-human`。
- 没有 `session.pid` → `needs-human`。
- （可选）`session.pid` 写真实 `sleep 5` 的 pid、`bin` 与命令匹配 → 返回 orphan，状态仍 `running`。

`test/orchestrator.test.ts`：

- `sessionTimeoutMs: 150`，假 `claude` `sleep 5`：`outcome.timedOut === true`、状态 `needs-human`，2 秒内结束。
- `auditTimeoutMs` 同理，`audit.md` 含 `timed out`。
- 退出后 `session.pid` 已删除。

### 验收

```bash
node --test test/recovery.test.ts test/orchestrator.test.ts
npm test
```

手工：起 `chorus serve`，跑一个任务，`kill -9` 服务器，重启；任务应被接管并继续，或（会话已死）转 `needs-human`。看板不再卡在 `running`。

## 11. 回归清单

- [ ] `npm test` 全绿，测试数 ≥ 109 + 新增数。
- [ ] `src/core/runner.ts` 不再出现 `spawnSync`。
- [ ] 测试运行期间 `registry.isRunning(id)` 为真，`phase === 'testing'`；不能重复启动。
- [ ] 修复调用含 `--resume <sessionId>`；审计调用永不含 `--resume`。
- [ ] `--resume` 指向不存在会话时自动用新会话重试一次，不无限循环。
- [ ] 越界文件在测试前就被拦下：无 `test.log`，无第二次 `claude` 调用。
- [ ] 审计入口越界与陈旧测试各写 `audit.md` 并转 `needs-human`。
- [ ] base 前进后测试失败：合并被拒、base 未变、分支回到 rebase 前。
- [ ] 测试期间 base 又前进：`baseMoved === true`，分支回到 rebase 前。
- [ ] `**VERDICT: PASS**` 能被识别。
- [ ] `kill -9` 服务器后重启：在跑会话被接管；已死会话转 `needs-human`。
- [ ] 超时会话被终止并转 `needs-human`。
- [ ] `./scripts/e2e.sh` 在普通终端（非 agent Bash）里跑通。

## 12. 推迟：P2 记忆三项

只记录结论，本轮不实施：

- **P2-1 项目台账 `memory.md` 注入开发提示**：只在新会话路径注入，`--resume` 和审计不注入；台账当参考不当指令；上限 2KB。落地前需要给 `OrchestratorDeps` 补 `paths`。
- **P2-2 审计反模式 `audit-patterns.md`**：作为 `buildAuditPrompt` 的可选段，上限 4KB。
- **P2-3 合并后提案 → 人工确认**：新 API、CLI 子命令、看板横幅，收益依赖 P1 证据链先稳定。P1 全部合入并跑过真实任务后再设计。

## 13. 明确不做

- 不引入新的编排框架、消息队列、外部数据库。
- 不把测试改成 LLM 角色。
- 不做多仓库、云端、团队权限。
- 不自动 push、不自动改 base 分支历史。
- 不让记忆自动写入正式台账（本轮不涉及）。
- 不在本轮改前端交互。
