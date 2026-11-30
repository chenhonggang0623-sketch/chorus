# Chorus

**在一个仓库里并行跑多个 Claude Code 任务，只有通过测试和只读审计的才允许合并。**

三个 `claude` 终端开在同一个仓库里，结局通常是：分支跑偏、没人记得跑测试、凌晨一点合进去一段坏代码。

Chorus 把它变成一个队列：一个任务一个 `git worktree`、一个 headless Claude Code 会话。会话结束，服务器自己跑你的测试命令；绿了，再由一个只读会话审 diff；`VERDICT: PASS` 才本地 `git merge --no-ff`。其余情况进 Inbox 等你处理。

人只做三件事：拆任务、解冲突、拍板。

> English README → [README.md](README.md)

需要 Node 24+、git、已登录的 `claude`。没有服务端、没有账号，状态就是仓库里的一个 SQLite 文件。Chorus 不推送任何东西。

- 网页控制台（React）：看板、需求拆解、实时对话流、Inbox
- 命令行：`init / new / status / audit / merge / resume / serve`

完整教程见 [docs/tutorial.md](docs/tutorial.md)。

---

## 1. 前置条件

- Node.js 24+（直接运行 `.ts`，内置 `node:sqlite`）
- Claude Code CLI（`claude`，验证过 2.1.330），已登录
- git 2.x
- 目标仓库已初始化，且至少有一个提交

**所有 chorus 命令都要在普通终端里跑。** 从 Claude Code 桌面 App 的 Bash 工具里启动时，会话会报 `Not logged in`：macOS 把 node 子进程的 keychain 访问归因到宿主进程，拿不到凭据。同一个命令在终端里正常。

## 2. 装 chorus

```bash
git clone https://github.com/chenhonggang0623-sketch/chorus.git
cd chorus
npm install
```

`npm install` 会通过 `prepare` 脚本把控制台构建到 `src/web/dist/`（该目录被 gitignore）。服务端不需要构建。

冒烟（可选，同样在终端里）：

```bash
./scripts/e2e.sh
```

在 `/tmp/chorus-e2e` 建临时仓库跑完整链路：起会话 → 提交 → 审计 → 合并。看到 `VERDICT: PASS` 与 `merged t1 into dev-ai` 就说明环境正常。

## 3. 在目标仓库里初始化

```bash
cd /path/to/your-repo
node /path/to/chorus/src/cli.ts init
```

可重复执行，做五件事：

1. 建 `.chorus/{tasks,worktrees}` 与 `state.db`
2. 生成 `.chorus/agent-settings.json`：会话权限 allow/deny + Stop hook
3. 生成 `.chorus/config.json`：权限模式、模型、并发、预算
4. 把 `.chorus/` 写进仓库 `.gitignore`
5. 不碰你原有的 `.claude/` 配置

加个 alias：

```bash
alias chorus="node /path/to/chorus/src/cli.ts"
```

## 4. 起控制台

```bash
cd /path/to/your-repo
chorus serve                # http://127.0.0.1:8787
chorus serve --port 9000
chorus serve --host 0.0.0.0 --allow-remote  # 非回环地址必须显式确认
chorus serve --stop         # 停掉本仓库的控制台
```

`serve` 把 `{pid, port, host, startedAt}` 写进 `.chorus/serve.json`；`--stop` 读这个文件发 `SIGTERM`，服务器退出前先杀掉它管的会话，再删状态文件。pid 已死就清掉过期文件并告诉你，不会误杀别的进程。

**服务器是终端里的前台进程。关掉终端等于停掉所有在跑的会话**，没有 daemon 化。关浏览器页面不影响会话。

## 5. 写任务

任务边界由你定，三种入口，产物都是同一个东西：`.chorus/tasks/<id>/brief.md`。文件是唯一真相。

- **需求拆解**：粘一段需求，一次模型调用拆成若干 brief 草稿。草稿逐份编辑，整批保存前检查 allowed paths 两两不相交，冲突直接阻断。
- **手写任务书**：八字段表单，保存即写文件。
- **编辑器**：

```bash
mkdir -p .chorus/tasks/user-pagination
cp /path/to/chorus/src/templates/brief.md .chorus/tasks/user-pagination/brief.md
$EDITOR .chorus/tasks/user-pagination/brief.md
```

八字段，缺一个就拒绝启动：`goal`、`non-goals`、`allowed paths`、`acceptance`、`test command`、`base`、`deliverables`、`escalate when`。

`test command` 要能在这个仓库直接跑。基线本来就红的测试必须缩范围（例如 Maven 用 `-Dtest=XxxTest`），否则测试门禁永远不会绿。

草稿与任务书用 `.chorus/tasks/<id>/confirmed` 标记区分，控制台和 `chorus new` 共用这一个标记：没有标记的任务书启动会被拒绝。「存为草稿」留在待启动，随时可以再改；命令行确认并启动用 `chorus new <id> --confirm`。

## 6. 跑一轮

```bash
chorus new t1 --confirm   # 确认任务书 + 建 worktree + 起会话（没有 serve 时在前台等到测试跑完）
chorus status      # 看板；--report 出墙钟与人工介入次数
chorus audit t1    # 只读审计，写 audit.md
chorus merge t1    # PASS 后本地 --no-ff 合并
chorus resume t1   # BLOCK 后回原会话返工
```

或者在页面上：**看板 → 勾选 → 启动选中**，之后点「审计」「合并」。

**会话只有一个所有者**：`chorus serve` 在跑时，`chorus new / resume / audit` 通过本地 HTTP 交给服务器，CLI 立即返回；没有 serve 时由 CLI 进程自己拥有会话，前台等到测试门禁跑完。两种情况下 `session.pid` 都会落盘，服务器崩溃后重启能接管仍在跑的会话。

自动化部分：

| 环节 | 行为 |
| --- | --- |
| 开发 | 每个任务一个 worktree（`.chorus/worktrees/<id>/`）+ 一个 `claude -p`，输出实时推到页面 |
| 测试门禁 | 会话退出后服务器自己跑 brief 的 test command，输出写 `test.log` |
| 自动修复 | 测试失败就带失败输出起修复会话，上限 2 次；仍失败转 `needs-human` |
| 审计 | 仅当最近一次测试为 `pass`；只读会话写 `audit.md`，首行 `VERDICT: PASS\|BLOCK` |
| 自动返工 | 审计 `BLOCK` 就带 findings 起一次返工会话；再 BLOCK 转 `needs-human` |
| 合并 | 仅当测试 `pass` 且**同一 HEAD** 上的审计 `PASS`；拒绝零提交分支、已提交 `result.md`、越界改动（含重命名/删除、未跟踪文件）；rebase 后重跑测试 |

## 7. 状态机

```
queued → running → auditing → pass | blocked → merged
任意状态 → needs-human
blocked → running（返工）
needs-human → running | auditing | merged（人工处置后重跑）
```

事件只追加到 `events` 表。审计与开发默认同模型，盲区同源，重要任务建议人工过一遍 `audit.md`。

## 8. 配置

`.chorus/config.json`，全部字段：

```json
{
  "permissionMode": "bypassPermissions",
  "model": "",
  "effort": "high",
  "auditEffort": "xhigh",
  "maxConcurrent": 3,
  "split": { "maxBriefs": 4 },
  "budget": { "perTaskUsd": null, "perRunUsd": null, "onExceed": "warn" },
  "copyToWorktree": [".claude", "CLAUDE.md", "AGENTS.md", ".mcp.json", ".env", ".env.local"]
}
```

- `model` 原样传给 `claude --model`，取值由你的模型路由决定；留空用 CLI 默认。
- `effort` 用于开发会话与 `resume`，`auditEffort` 用于审计会话。合法值 `low|medium|high|xhigh|max`，非法值被忽略并退回默认，不会让启动失败。
- `permissionMode` 默认 `bypassPermissions`：headless 会话没人能回答权限弹窗。deny 规则仍然生效——`git push`、`git reset --hard`、`rm -rf` 照样被拦。改成 `acceptEdits` 可恢复保守模式。
- `maxConcurrent`：并发上限。`chorus serve` 与前台 `chorus new` 都会检查，跨进程计数（别的终端里的会话也算占位）；人工 `resume` 与手动 `audit` 保留一个额外槽，新活抢不走人的位置。
- 任务级参数在**创建时冻结**：`model`、`effort`、`auditEffort`、`permissionMode`、`copyToWorktree`、三个超时、`budget.perTaskUsd`、`budget.onExceed` 进入任务快照（`tasks.policy_json` / `policy_digest`）。之后改 config 不影响已有任务；下一次新会话按当前 config 重新冻结并写 `policy:replaced` 事件，旧审计随之失效，合并门禁要求审计与任务策略一致。部署参数 `maxConcurrent`、`split`、`budget.perRunUsd` 仍然实时读取。
- `budget.onExceed`：`warn` 只提示；`pause` 超限后不再自动起修复/返工会话（人工启动不受限）。
- `copyToWorktree`：把仓库根下这些 **untracked 项目配置**复制进 worktree，让项目级 skills、本地 settings、项目 MCP 与主检出行为一致。`.claude/worktrees` 与 `.git` 永远不复制。

## 9. 目录布局

```
.chorus/
  state.db                 SQLite（tasks / events / audits / drafts）
  config.json              权限、模型、并发、预算
  agent-settings.json       会话权限与 Stop hook
  serve.json               控制台 pid/端口
  tasks/<id>/
    brief.md                任务书
    result.md               会话交付：改动摘要 + 测试证据
    audit.md                审计报告
    progress.md             Stop hook 追加的进度
    session.log             会话输出（stream-json）
    test.log                测试门禁的原始输出
    task.lock               防双开
    confirmed               草稿已确认可启动
  worktrees/<id>/           每个任务的 git worktree
```

## 10. 安全契约

- deny 是护栏，不是边界：常见形式的 `git push`、`git reset --hard`、`rm -rf` 会被拦，但前缀变体（`command git push`、`sh -c '…'`）拦不住。整个项目默认 `bypassPermissions`，真正的边界是"谁能访问这个端口"。
- 会话只提交改动的源码与配置文件；`result.md` 等产物一律不提交
- `merge` 拒绝已提交 `result.md` 的分支；rebase 前把 untracked 产物挪开，结束后还原
- brief 的 `allowed paths` 是白名单，由代码在测试前、审计前、合并前各判定一次；重命名不再隐藏被删除的旧路径。未跟踪文件不进合并，测试命令留下的构建产物不会阻塞合并
- 审计结论绑定被审的那个 commit；审计会话运行期间分支再有提交，该次审计作废并转人工，合并前必须重新审计
- bypass 模式不防提示注入，只在可信仓库、本机或隔离环境使用。Claude Code 文档原文："`bypassPermissions` offers no protection against prompt injection or unintended actions."
- 测试证据（`test.log`）由服务器写，但会话在 bypass 模式下有权改写它：它防模型幻觉，不防故意造假。
- chorus 不推送任何东西；何时推给 CI 由你决定
- 控制台没有登录：任何能访问这个端口的人等价于能在你的仓库里跑命令。默认只绑 `127.0.0.1`，并校验 `Host`/`Origin`、拒绝跨站可发的 `text/plain` 写请求；绑非回环地址必须显式 `--allow-remote`。

## 11. 已知限制

- `src/web/dist` 不入库，由 `npm install` 的 `prepare` 脚本自动构建；改了前端再手动 `npm run build:web`。
- 从桌面 App 的 Bash 工具启动，会话报 `Not logged in`，见前置条件。
- 后台会话可能忽略 bypass 请求（日志出现 "Bypass permissions was requested at launch and ignored"）。此时在 `~/.claude/settings.json` 加 `"skipDangerousModePermissionPrompt": true`，或把 `permissionMode` 改成 `acceptEdits`。
- 审计用 plan 模式只读运行；模型没输出首行 `VERDICT: PASS|BLOCK` 时任务转 `needs-human`。
- 会话、测试、审计的超时都可配（`sessionTimeoutMinutes` 90 / `auditTimeoutMinutes` 30 / `testTimeoutMinutes` 30），0 表示不限。
- 没有 serve 时 `chorus new` / `chorus resume` 在前台占用终端；想在后台跑就先起 `chorus serve`。
- `node:sqlite` 仍标记 experimental；API 变动时回退 `better-sqlite3` 只改 `src/core/db.ts`。
- 审计与开发默认同模型，盲区同源。
- 不自动拆到「合并即上线」：拆任务、解决冲突、推送远端仍是人的活。

## 12. 开发

```bash
npm test            # node --test，全部单测
npm run build:web   # 构建控制台到 src/web/dist
npm run dev:web     # Vite 起在 5273，/api 代理到 8787
./scripts/e2e.sh    # 临时仓库跑全链路
```

源码结构：

| 路径 | 职责 |
| --- | --- |
| `src/core/` | 任务状态、worktree、会话启动、审计、合并、配置、预算、拆解、日志流 |
| `src/server/` | Hono 应用、SSE 日志推送、pid 文件与启动入口 |
| `src/web/` | 控制台构建产物（由 `serve` 托管） |
| `web/` | 控制台源码：React 19 + Vite + Tailwind 4 |
| `test/` | `node:test` 单测 |
