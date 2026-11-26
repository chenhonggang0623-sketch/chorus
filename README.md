# chorus

轻量并行开发编排器。一个任务一个 git worktree，一个任务一个 Claude Code 会话；需求分析、方案、开发、自测都在会话内完成；全部完成后由一个只读审计会话统一审计，人工只负责拆任务、解冲突和 blocker 决策。

不提供控制面、数据库服务、组织架构、预算系统或可视化 DAG。状态存在仓库内的 SQLite 文件里。

## 前置条件

- Claude Code CLI（`claude`，验证过 2.1.330）
- Node.js 24+（原生运行 `.ts`，`node:sqlite` 内置）
- git 2.x
- 目标仓库已初始化并至少有一个提交

完整使用教程见 [docs/tutorial.md](docs/tutorial.md)：心智模型、第一个任务、并行 3 任务、返工、冲突处理、权限契约、常见问题。

## 快速开始

在目标仓库根目录执行：

```bash
node /path/to/chorus/src/cli.ts init
```

`init` 会创建 `.chorus/`（并写入 `.gitignore`）、初始化 `state.db`、生成 `agent-settings.json`（权限白名单/黑名单 + Stop hook）和 `config.json`（`permissionMode`、模型/思考程度与 worktree 复制清单）。

为每个任务准备 brief：

```bash
mkdir -p .chorus/tasks/t1
cp /path/to/chorus/src/templates/brief.md .chorus/tasks/t1/brief.md
$EDITOR .chorus/tasks/t1/brief.md
```

然后：

```bash
node src/cli.ts new t1        # 建 worktree + 启动后台会话
node src/cli.ts status        # 看板
node src/cli.ts audit t1      # 只读审计，写 audit.md
node src/cli.ts merge t1      # 审计 PASS 后本地 --no-ff 合并
node src/cli.ts resume t1     # 审计 BLOCK 后回原会话返工
```

并发建议 2-3 个任务。订阅额度是共享窗口，开太多会话互相挤。

## 网页控制台

```bash
node src/cli.ts serve            # http://127.0.0.1:8787
node src/cli.ts serve --port 9000 --host 0.0.0.0   # 对外绑定会打印警告
node src/cli.ts serve --stop     # 关掉本仓库正在跑的控制台
```

`serve` 启动时把 `{pid, port, host, startedAt}` 写进 `.chorus/serve.json`；`serve --stop` 读这个文件发 `SIGTERM`，服务器在退出前先杀掉它管的会话，然后删除该文件。pid 已死时会清掉过期文件并告诉你。

前端是 React + Vite + Tailwind，构建产物在 `src/web/dist`，由 `serve` 直接托管。改了前端要 `npm run build:web`；开发时 `npm run dev:web` 起在 5273 并把 `/api` 代理到 8787。

页面里能做的事：

- **看板**：待启动 / 进行中 / 已完成 三列，卡片带状态点、测试状态、审计结论、花费；勾选多个任务一起启动
- **需求拆解**：粘一段需求，一次模型调用拆成若干 brief 草稿；草稿可逐份编辑，整批保存前检查 allowed paths 两两不相交，冲突直接阻断
- **手写 brief**：八字段表单，保存即写 `.chorus/tasks/<id>/brief.md`，文件仍是唯一真相
- **任务视图**：左任务是状态点列表，中间实时对话流（思考折叠、工具调用与结果配对），右侧 diff / 审计报告 / 测试输出 / brief 四个标签
- **Inbox**：只收 `needs-human`、审计 BLOCK、测试连续失败、返工用尽、预算告警
- 启动 / 停止 / 审计 / 合并；顶栏显示并发占用、本轮花费、模型与档位

**测试门禁**：开发会话结束后，服务器自己在 worktree 里跑 brief 的 test command（输出写 `.chorus/tasks/<id>/test.log`）。

- 通过 → 记 `test_status=pass`，才允许审计
- 失败 → 自动起一个修复会话（带上失败的测试输出，上限 2 次）；仍失败转 `needs-human`
- 审计与合并都以最近一次测试为 `pass` 为前提；CLI 的 `audit` 同样受此门禁

**审计 BLOCK 自动返工**：审计结论为 BLOCK 时，带着 `audit.md` 的 findings 自动起一次返工会话；再 BLOCK 转 `needs-human`。

**预算与并发**（`.chorus/config.json`，默认都不设限）：

```json
{
  "maxConcurrent": 3,
  "split": { "maxBriefs": 4 },
  "budget": { "perTaskUsd": null, "perRunUsd": null, "onExceed": "warn" }
}
```

`onExceed: "warn"` 只提示；`"pause"` 超限后不再自动起修复/返工会话（人工启动不受限）。`maxConcurrent` 在看板顶栏显示为 `运行中/上限`，超出时整批启动会被拒绝。

对话流通过 SSE 实时推送，先从 `session.log` 最近 512KB 开始，断线用字节偏移续传。关页面不影响会话。

**服务器必须在终端里跑**，而且关掉终端就等于停掉所有在跑的会话——页面不是常驻服务，没有 daemon 化。

## 端到端演练

在普通终端（不要在 agent 会话里）运行：

```bash
./scripts/e2e.sh
```

脚本在 `/tmp/chorus-e2e` 建临时仓库，跑完 new → audit → merge 全流程。

## 目录布局

```
.chorus/
  state.db                  SQLite（tasks / events / audits）
  agent-settings.json       会话权限与 hook
  tasks/<id>/
    brief.md                你手写的任务书
    result.md               会话交付：改动摘要 + 测试证据
    audit.md                审计报告
    progress.md             Stop hook 追加的进度
    session.log             会话输出（stream-json）
    task.lock               防双开
  worktrees/<id>/           每个任务的 git worktree
```

## 状态机

`queued → running → auditing → pass|blocked → merged`，任何阶段可转 `needs-human`。
事件只追加到 `events` 表；`status --report` 输出墙钟与人工介入次数。

## 与真实使用等价

会话是普通 `claude -p`，默认继承你的全局 settings、hooks、插件、CLAUDE.md、skills 和 MCP servers。此外 `new` 会把仓库根下这些 **untracked 项目配置**复制进 worktree（清单在 `.chorus/config.json` 的 `copyToWorktree`）：

```
.claude/  CLAUDE.md  AGENTS.md  .mcp.json  .env  .env.local
```

`.claude/worktrees` 与 `.git` 永远不复制。项目级 skills、本地 settings、项目 MCP 因此与主检出行为一致。

## 模型与思考程度

`.chorus/config.json` 可以指定会话用的模型与思考程度，开发会话和审计会话分开配：

```json
{
  "permissionMode": "bypassPermissions",
  "model": "group/ocg",
  "effort": "high",
  "auditEffort": "xhigh",
  "copyToWorktree": [".claude", "CLAUDE.md", ".mcp.json"]
}
```

- `model` 原样传给 `claude --model`，取值由你的模型路由决定（上面示例是 magpie 的模型组引用）。留空则用 CLI 默认模型。
- `effort` 用于开发会话、`resume`；`auditEffort` 用于审计会话。合法值：`low`、`medium`、`high`、`xhigh`、`max`。留空则不传 `--effort`。
- 非法值会被忽略并退回 CLI 默认，不会让任务启动失败。

`permissionMode` 默认 `bypassPermissions`：headless 会话没人能回答权限弹窗，bypass 让 MCP/插件工具与真实交互式使用一致。deny 规则仍然生效——`git push`、`git reset --hard`、`rm -rf` 照样被拦（Claude Code 文档："a deny rule that matches the command blocks it"）。改成 `acceptEdits` 可恢复保守模式。

## 安全契约

- deny（任何模式下都拦）：`git push`、`git reset --hard`、`rm -rf`。
- 会话只提交改动的源码与配置文件；`result.md` 等产物一律不提交（prompt 合同明确禁止 `git add` 产物）。
- `merge` 拒绝已提交 `result.md` 的分支；rebase 前会把 untracked 产物挪开、结束后还原。
- 任务通过（`pass`）后可重新审计；合并冲突（`needs-human`）解决后可直接重跑 `merge`。
- bypass 模式不防提示注入，只在可信仓库、本机或隔离环境使用。Claude Code 文档原文："`bypassPermissions` offers no protection against prompt injection or unintended actions."
- brief 的 allowed paths 是白名单；审计会检查越界改动。
- v0.1 不推送任何东西；何时推给 CI 由你决定。

## 已知限制

- `node:sqlite` 仍标记 experimental；若 API 变动，回退 `better-sqlite3` 只需改 `src/core/db.ts`。
- 审计与开发默认同模型，盲区同源。
- `claude --bg` 在未信任目录会被拒绝，因此后台会话走后台 `claude -p`。
- 从 Claude Code 桌面 App 的 Bash 工具里启动 chorus，会话会报 `Not logged in`：macOS 把 node 子进程的 keychain 归因到宿主进程，拿不到凭据。请在普通终端运行 chorus 命令；同一个命令在终端里正常。
- 审计使用 plan 模式只读运行；若模型未按要求输出首行 `VERDICT: PASS|BLOCK`，任务转 `needs-human`。
- 后台会话可能忽略 bypass 请求（日志出现 "Bypass permissions was requested at launch and ignored"）。此时在 `~/.claude/settings.json` 加 `"skipDangerousModePermissionPrompt": true`，或把 `config.json` 的 `permissionMode` 改为 `acceptEdits`。

## 路线

v0.2：同一核心库上加 HTTP 层与 Web 看板（TypeScript，Fastify/Hono + React）。
