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
