# 结构第一轮：策略快照、槽位、信任边界

日期：2026-11-29 · 分支：`feat/phase1-policy-slots`

## 来源与取舍

外部审计对照 `deepseek-ai/dsh-superagent-prototype` 提了六项改造（M-1…M-6，见
`ALL-IN-ONE-plan-2026-11-29/`）。本轮只做阶段一：M-1 策略快照、M-3 槽位、M-2 信任边界。

推迟：M-4 effect 队列（先用“意图先落库”的最小形态仍待设计）、M-5 审计三审阅者（同模型 ×3
成本，分歧率无基线）、M-6 status 收窄（要动前端契约，先做派生的 `stage` 再说）。不抄合并交给
prompt、无界保留、强绑运行时、模型做 Eval 四条，理由见原方案 §3。

## 决策

| # | 决策 |
| --- | --- |
| D1 | 任务创建时冻结策略快照：`model`、`effort`、`auditEffort`、`permissionMode`、`copyToWorktree`、三个超时、`budget.perTaskUsd`、`budget.onExceed` |
| D2 | 实时读取：`maxConcurrent`、`split`、`budget.perRunUsd`（部署参数，不描述单个任务） |
| D3 | 策略标识只用 `digest`（sha256 前 16 位），不加版本号计数器 |
| D4 | 新会话按当前 config 重新冻结，写 `policy:replaced` 事件；审计不重新冻结 |
| D5 | 合并门禁：审计 `policy_digest` 与任务当前 `policy_digest` 不同则阻断；任一侧为 null（老记录）只告警 |
| D6 | 并发计数跨进程：本进程 registry ∪ 各任务 `session.pid` 存活条目；审计会话不占普通槽 |
| D7 | 人工路径（`resume`、手动 `audit`）可用 `max+1` 的额外槽；`/api/start` 与前台 `new` 只能用普通槽 |
| D8 | 超限立即报错退出（HTTP 409 / CLI exit 1），不排队 |
| D9 | 信任边界写进四条开发 prompt 与审计 prompt；`suspicious-instruction` 只作为审计 finding 约定 |

## 实现

- `src/core/policy.ts`：`snapshotPolicy` / `policyOf` / `digestOf`。`policyOf` 对 `policy_json`
  为空的旧行返回当前 config 并标 `legacy`，解析失败同样回退。
- `src/core/slots.ts`：`slotFor`（纯函数）+ `slotRefusal`（CLI 与 HTTP 共用同一句提示）。
- `src/core/tasks.ts`：`NewTask.policy` 必填；`createTask` 在同一事务里写 `policy_json` /
  `policy_digest` 与 `created` 事件；新增 `setPolicy`（写 `policy:replaced`）。
- `src/core/db.ts`：迁移 `tasks.policy_digest`、`tasks.policy_json`、`audits.policy_digest`。
- `src/core/orchestrator.ts`：`spawnSession` 改收 `timeoutMs`；`liveDevSessionCount` 跨进程计数；
  所有会话参数改读快照；`handleAuditExit` 记录审计时的策略 digest。
- `src/core/audits.ts`：`recordAudit` 接受 `policyDigest`（可选，保持旧调用可用）。
- `src/core/merge.ts`：`precheckMerge` 增加策略比对。
- `src/server/app.ts`：`/api/start` 用 `liveDevSessionCount` + `slotFor`；`/api/resume` 与
  `/api/tasks/:id/audit` 走 `human` 槽；创建的 task 带快照；合并路由传策略字段。
- `src/cli.ts`：前台 `new` 建任务前检查槽位并传快照；手动 `audit` / `resume` 用 `human` 槽；
  `merge` 传策略字段；`status --report` 显示 `policy=`、`audit-head=`、`audit-policy=`。
- `src/core/launcher.ts`、`src/core/audit.ts`：信任边界段。

## 验收

| 指标 | 测法 |
| --- | --- |
| 同一任务两次运行的 launcher 参数一致 | `test/policy.test.ts` digest 稳定性；`test/orchestrator.test.ts` 的 config 编辑用例断言 argv 仍是冻结值 |
| config 改动后新会话换策略并留痕 | 同用例断言 `policy:replaced` 事件与 `policy_digest` 更新 |
| 审计策略漂移阻断合并 | `test/merge.test.ts` 的 `precheckMerge` 用例 |
| CLI / serve 同一套并发判定 | `test/slots.test.ts`；`test/server.test.ts` 的跨进程 pid 用例（start 409、resume 200） |
| 注入文本有判定动作 | `test/audit.test.ts` 断言 `suspicious-instruction`；`test/launcher.test.ts` 断言四条 prompt 都有信任边界 |

`npm test`：177 用例全绿；`npx tsc --noEmit` 干净。

## 残余风险

- 策略 digest 只覆盖上表字段；prompt 模板变化不算策略变化，靠 `git log` 追溯。
- 跨进程计数依赖 `session.pid` 文件；pid 复用只能靠 `ps` 事后判定，与 `recovery.ts` 同源。
- M-4 未做：`transition` 与 spawn 之间仍有窗口，进程被杀会留下 `running` 无会话，靠 recovery
  的 pid 文件兜底。

# 结构第二轮：启动意图、派生 stage

日期：2026-11-29 · 分支：`feat/phase2-intent-stage`

本轮做阶段二的两项：M-4 的最小形态（启动意图先落库）与 M-6 的第一步（派生 `stage`）。只做
这两项，不建 effect 表、不加后台 drain 循环，也不收窄 `status` 取值。

## 决策

| # | 决策 |
| --- | --- |
| D10 | 新增 `launch_intents` 表（`task_id, kind` 为主键，含 `policy_digest`、`created_at`、`attempts`），不新建 effect 表 |
| D11 | 状态迁移与意图写入在同一个 `BEGIN IMMEDIATE` 事务里提交（`beginLaunch`）；事务提交后、`spawn` 之前的崩溃会留下可读的意图 |
| D12 | `spawn` 成功（拿到 pid）后立即删除意图；失败（pid 为 0）保留意图，交给恢复重放 |
| D13 | 恢复入口在 `reconcileTasks` 之后调用 `replayLaunchIntents`：先认领仍存活的子进程，再重放剩余意图，避免同一次退出被处理两遍 |
| D14 | 重放前先累加 `attempts`（上限 `MAX_LAUNCH_ATTEMPTS = 2`），保证在重放途中再次崩溃也能收敛到放弃，而不是死循环 |
| D15 | 审计意图不自动重放：审计需要围绕 diff 与新鲜测试证据重建上下文，交给人工决定；放弃时写 `launch:audit-abandoned` 并转 `needs-human` |
| D16 | `stageOf` 是纯函数，返回 `person` / `working` / `idle` 与 `reason`，规则单调、第一条命中即答案；`running` / `auditing` 且无存活会话一律落到 `idle`，不显示为运行中 |
| D17 | `boardColumn` 保持不变（作为看板分组），`/api/tasks`、`/api/overview` 与 `chorus status` 改读 `stageOf`；web 只新增 stage 徽标，不删旧字段 |

## 实现

- `src/core/intents.ts`：`recordIntent`（UPSERT，冲突时保留 `attempts` 与 `created_at`）、
  `clearIntent`、`listIntents`、`hasIntent`、`bumpIntentAttempts`、`MAX_LAUNCH_ATTEMPTS`。
- `src/core/db.ts`：`launch_intents` 表（`CREATE TABLE IF NOT EXISTS`，旧库打开时自动建表）。
- `src/core/tasks.ts`：抽出 `applyTransition`（事务内比较并设置）；新增 `beginLaunch`，在同一事务里
  完成状态迁移、`session:started`、`started_at` 与意图写入，供 dev 与 audit 共用。
- `src/core/orchestrator.ts`：`startDevSession` / `startAuditSession` 改用 `beginLaunch`；拿到 pid 后
  `clearIntent`。策略重冻结仍在启动前完成，意图记录启动时的 `policy_digest`。
- `src/server/recovery.ts`：新增 `replayLaunchIntents`。存活会话（含 `reconcileTasks` 认领的）视为
  意图过期并清理；超过上限、缺 `brief.md`、审计意图、重放抛错都转 `needs-human` 并写事件。
- `src/server/serve.ts`：启动时 `reconcileTasks` 后立即 `replayLaunchIntents`。
- `src/core/stage.ts`：`stageOf` 与 `Stage` / `StageView` / `StageResult`。
- `src/server/app.ts`：`TaskView` 增加 `stage` / `stageReason`（`sessionAlive` 同时看本进程 registry
  与 `session.pid`，`launchFailed` 看是否仍有意图）；`/api/overview` 增加 `stages` 计数。
- `src/cli.ts`：`status` 增加 `STAGE` 列，与 API 同一函数。
- `web/src/labels.ts`、`web/src/types.ts`、`web/src/components/Board.tsx`：stage 标签与徽标；旧字段保留。

## 验收

| 指标 | 测法 |
| --- | --- |
| 迁移与意图同一事务落库 | `test/launch-intent.test.ts`：`beginLaunch` 后状态为 `running`、意图存在、事件齐全 |
| “迁移已提交、spawn 未发生”能被恢复 | 同文件：`beginLaunch` 造出该状态，走 `reconcileTasks` + `replayLaunchIntents`，断言会话被拉起、意图清除、事件含 `recovered:no-pid` 与 `launch:replayed` |
| 重放有上限，不会死循环 | 同文件：`attempts` 达到上限后转 `needs-human` 并写 `launch:abandoned` |
| 缺 brief / 审计意图明确放弃 | 同文件：分别写 `launch:no-brief`、`launch:audit-abandoned` |
| 每个状态组合恰好一个 stage | `test/stage.test.ts`：穷举 8 状态 × 会话存活 × 3 测试态 × 3 审计结论 × 意图标志，断言落在三值之一且纯函数稳定 |
| 无会话的 `running` / `auditing` 不显示运行中 | 同文件：这两状态在 `sessionAlive=false` 的所有组合都为 `idle` |
| 看板行为不回归 | `test/server.test.ts` 原有 `boardColumn` 用例保持不变并通过 |

`npm test`：187 用例全绿；`npx tsc --noEmit` 干净。

## 未做项

- `status` 收窄（M-6 后续）：七个取值保持不变，`TRANSITIONS` 未动；`stage` 只是派生视图。
- M-5 审计三审阅者：同模型 ×3 的成本与分歧率仍无基线，未做。
- M-4 的完整形态：未建 effect 表、未加后台 drain 循环；意图只在启动恢复时重放一次。

## 残余风险

- 重放是“再起一个会话”，不是幂等恢复：若崩溃发生在子进程已起、pid 尚未写入的极窄窗口，可能
  短暂出现两个会话；`attempts` 上限与 `reconcileTasks` 的 pid 认领把影响限制在有限范围内。
- 审计意图一律转人工，不自动续跑；对无人值守的长任务这意味着要人工再点一次审计。
- `stageOf` 的 `sessionAlive` 对“外部机器上的会话”无从得知，只能靠本机 `session.pid`；跨机场景
  仍可能把外部会话的任务报成 `idle`。
- `awaiting-audit` 归为 `person`：测试已绿、会话已退、等人工点审计，这条树不会自己往前走。
  `awaiting-merge` 仍为 `idle`——但它只在 `status=running` 且已有一轮 PASS 审计时可达，正常路径
  会先落到 `person/ready-to-merge`。
# 结构第三轮：status 收窄为 open/ended
日期：2026-11-29 · 分支：`feat/phase3-narrow-status`
本轮做 M-6 第二步：`tasks.status` 只存 `open` / `ended`，七个旧取值全部改为派生量。只收窄
存储，`/api/tasks`、`/api/tasks/:id`、`chorus status` 与 web 仍读旧词汇，前端一行未改。
## 决策
| # | 决策 |
| --- | --- |
| D18 | `tasks.status` 只写 `open` 或 `ended`；`merged` 写 `ended`，其余旧值写 `open`。列不重建，沿用 TEXT |
| D19 | 旧词汇由纯函数 `legacyStatusOf(view)` 派生。判定顺序固定、第一条命中即答案，输入组合全覆盖 |
| D20 | 派生以 `transition:<from>-><to>` 事件为准：旧状态机每次迁移都写一条，重放最新一条即可精确还原收窄前的存储值。事实字段（会话、测试、审计、意图）只用于没有迁移事件的兜底行 |
| D21 | `transition()` 的调用点与目标值不变，仍写 `transition:<from>-><to>` 旧词汇事件；校验改为对**派生**状态做，等价于原 `TRANSITIONS` 边 |
| D22 | 并发保护改为在 `BEGIN IMMEDIATE` 内重读派生状态并与调用方读到的 `from` 比较；同存储值的迁移（如 `running->auditing`）也不会丢失更新检测 |
| D23 | `Task.status` 是派生值，`Task.state` 是存储值；`TaskRow.status` 类型收窄为 `TaskState`。API 另加 `state`，旧 `status` 字段不变 |
| D24 | 迁移在每次 `openDb` 执行，`WHERE status NOT IN ('open','ended')` 保证幂等；旧事件不改写，历史仍可读 |
## 映射表
| 旧值 | 存储值 | 派生来源 |
| --- | --- | --- |
| `queued` | `open` | 只有 `created` 事件，无迁移事件 |
| `running` | `open` | 最新迁移事件目标为 `running` |
| `auditing` | `open` | 最新迁移事件目标为 `auditing` |
| `pass` | `open` | 最新迁移事件目标为 `pass`（审计 PASS 且未合并） |
| `blocked` | `open` | 最新迁移事件目标为 `blocked`（最新审计 BLOCK） |
| `needs-human` | `open` | 最新迁移事件目标为 `needs-human`（失败、超时、耗尽、恢复放弃等） |
| `merged` | `ended` | 存储为 `ended`，或最新迁移事件目标为 `merged` |
## 派生规则（`legacyStatusOf`，自上而下第一条命中）
1. `state === 'ended'` → `merged`。
2. 最新迁移事件目标为 `merged` → `merged`（容忍手工把行留在 `open`）。
3. 有最新迁移事件 → 直接返回该事件目标。
4. 无迁移事件时按事实兜底：活会话（审计会话 → `auditing`，否则 `running`）→ 未完成的启动意图
   `needs-human` → 最新审计 `PASS` → `pass` → 最新审计 `BLOCK` → `blocked` → 测试通过 →
   `running` → 其余 `queued`。
## 实现
- `src/core/stage.ts`：`TaskState` 只在类型上从 `tasks.ts` 引入；新增 `LegacyStatusView`、
  `legacyStatusOf`、`isTaskStatus`。`stageOf` 未改。
- `src/core/tasks.ts`：`TaskStatus` 保留为派生词汇，新增 `TaskState`；`Task.status` 派生、
  `Task.state` 存储；`getTask` 读最新迁移事件与最新审计后派生；`applyTransition` 写
  `stateOfStatus(next)` 并保留旧词汇事件；`createTask` 写 `open`；`reopenTask` 路径不变。
- `src/core/db.ts`：`backfillTaskStatus`，`merged → ended`，其余 `→ open`，随每次打开执行。
- `src/server/app.ts`：`listTasks` / 任务详情增加 `state`，`status` 仍为派生；`activeScopes`
  先取 `status = 'open'` 再按派生状态过滤，仍只把 `queued/running/auditing/pass` 视为占用。
- `src/server/recovery.ts`：`reconcileTasks` 从 `open` 行中筛出派生 `running/auditing`。
- `src/core/orchestrator.ts`：`stopSession` 改读派生状态。
- `src/cli.ts`：`status` 逐行 `getTask` 取派生状态；`merge` / `resume` / `audit` 的守卫继续读
  `Task.status`，行为不变。
## 验收
| 指标 | 测法 |
| --- | --- |
| 派生函数穷举且单值 | `test/status.test.ts`：2 存储态 × 8 迁移目标 × 2 会话态 × 3 会话类型 × 3 测试态 × 3 审计结论 × 2 意图标志，断言落在七值之一、纯函数稳定 |
| 收窄前后语义等价 | 同文件：七个旧状态各自沿合法路径迁移，断言派生值等于目标、存储只出现 `open/ended`；并断言“最新迁移目标优先于过期事实” |
| 迁移回填与幂等 | 同文件：造含七个旧值的库，重开断言 `merged→ended`、其余 `open`；把一行手工改成 `ended` 再重开，断言不被改写 |
| 既有行为不回归 | `npm test` 全 193 用例通过；仅 `test/cli.test.ts` 与 `test/server.test.ts` 的测试夹具从“直接改 status”改为走 `transition()` 并断言 `open` + 迁移事件 |
`npm test`：193 用例全绿；`npx tsc --noEmit` 干净。
## 兼容层何时可以删
- 删除条件：web 与所有外部调用方只读 `state` + `stage`，不再消费 `status` 的七个旧值；
  `chorus status` 改为打印 `state`/`stage`；没有脚本按 `transition:` 事件文本做解析。
- 满足后，`legacyStatusOf`、`Task.status`、`isTaskStatus` 可以从读路径移除；`tasks.status`
  列可改名为 `state` 或直接以 `state` 语义保留。历史 `transition:*` 事件仍保留，供追溯。
## 残余风险
- 派生质量依赖迁移事件完整。绕过 `transition()` 直接写 `tasks.status` 的行没有新事件，只能靠
  事实兜底；`normalizeState` 把任何非 `ended` 的值当 `open`，不会误判终态。
- `merged` 不可逆：收窄后没有“重新打开已合并任务”的路径，与旧 `TRANSITIONS.merged = []` 一致。
- 事件表继续无界增长；每次 `getTask` 多两次查询（最新迁移事件、最新审计），任务量大时需要
  索引或缓存，当前规模可接受。
- 同存储值的迁移（`open → open`）不再由列值本身区分，并发检测依赖事务内重读；跨进程写仍由
  SQLite 的 `BEGIN IMMEDIATE` 串行化，但绕过本模块的写入不受保护。
