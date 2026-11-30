# Chorus 使用教程

从零开始，用 Chorus 在一个真实仓库里并行跑 3 个任务，并在最后做一次只读审计。

## 0. 心智模型

Chorus 只有三层：

```
你的仓库（main / dev-ai 等基线分支）
├── .chorus/                    工具状态，gitignored
│   ├── state.db                SQLite：tasks / events / audits
│   ├── tasks/<id>/brief.md     你写的任务书（八字段）
│   ├── tasks/<id>/result.md    会话交付的改动摘要 + 测试证据
│   ├── tasks/<id>/audit.md     审计报告（首行 VERDICT）
│   └── worktrees/<id>/         每个任务独立的 git worktree
└── 每个任务一个后台 Claude 会话：分析 → 方案 → 开发 → 自测 → 提交
```

状态机：

```
queued → running → auditing → pass → merged
                  ↘ blocked → running（resume 返工）
任意阶段 → needs-human（人工决策）
```

没有服务端、没有调度器、没有数据库进程。所有状态在一个 SQLite 文件里，所有隔离靠 git worktree。

## 1. 准备

要求：

- Node.js 24+（`node --version`；Chorus 直接运行 `.ts`，不需要构建）
- Claude Code CLI（`claude --version`，验证过 2.1.330）
- git 2.x
- 一个已初始化、至少有一个提交的 git 仓库

克隆并冒烟：

```bash
git clone https://github.com/<you>/chorus.git
cd chorus
npm install
./scripts/e2e.sh
```

`e2e.sh` 会在 `/tmp/chorus-e2e` 建一个临时仓库，跑完整链路：起会话 → 提交 → 审计 → 合并。看到 `VERDICT: PASS` 和 `merged t1 into dev-ai` 就说明环境正常。

**必须在普通终端运行。** 从 Claude Code 桌面 App 的 Bash 工具里启动时，会话会报 `Not logged in`：macOS 把 node 子进程的 keychain 访问归因到宿主进程，拿不到凭据。同一个命令在终端里正常。

## 2. 在你的仓库里初始化

```bash
cd /path/to/your-repo
node /path/to/chorus/src/cli.ts init
```

`init` 做五件事，且可重复执行：

1. 创建 `.chorus/{tasks,worktrees}` 和 `state.db`
2. 生成 `.chorus/agent-settings.json`：会话权限 allow/deny + Stop hook
3. 生成 `.chorus/config.json`：`permissionMode` 与 worktree 复制清单
4. 把 `.chorus/` 写进仓库的 `.gitignore`
5. 不碰你现有的 `.claude/` 配置

建议加个 alias：

```bash
alias chorus="node /path/to/chorus/src/cli.ts"
```

后文都用 `chorus` 代指。

## 3. 写第一份 brief

任务边界由你手工定。Chorus 不自动拆任务——这是设计决定，不是缺失。

```bash
mkdir -p .chorus/tasks/user-pagination
$EDITOR .chorus/tasks/user-pagination/brief.md
```

模板在 `src/templates/brief.md`。八个字段，缺一个 `new` 就拒绝启动：

```markdown
# user-pagination

## goal
给用户列表接口加分页，默认每页 10 条。

## non-goals
不改前端；不改数据库 schema。

## allowed paths
- src/main/java/org/example/user/**
- src/test/java/org/example/user/**

## acceptance
GET /users?page=2 返回 10 条，且 total 字段正确。

## test command
mvn -pl user-service test

## base
dev-ai

## deliverables
result.md：改动摘要、测试命令与输出、遗留问题。

## escalate when
需要改 API 契约、需要数据库迁移、或允许路径之外的改动不可避免。
```

规则：

- **allowed paths 是白名单。** 会话只能改这些路径；审计会检查越界。
- **`result.md` 不用写进白名单。** 它是交付物，固定在 worktree 根目录，审计默认豁免。
- **test command 会自动加入会话的 Bash 允许列表**，不需要额外配置。
- **base 是基线分支。** worktree 从这里切出，合并也回到这里。

## 4. 跑第一个任务

```bash
chorus new user-pagination --confirm
# user-pagination: exit=0 tests=pass status=running branch=orch/user-pagination
```

`--confirm` 把这份 brief 标记成已确认的任务书（写 `.chorus/tasks/<id>/confirmed`），与控制台的「保存为任务书」是同一个标记。不确认直接跑会拒绝：

```
user-pagination 的任务书还是草稿；先在页面里点「保存为任务书」，或者确认无误后运行 chorus new user-pagination --confirm
```

`new` 依次做：

1. 校验 brief 八字段与路径白名单，并确认这份 brief 已确认
2. 从 `base` 建分支 `orch/<id>` 和 worktree `.chorus/worktrees/<id>`
3. 启动 `claude -p`（headless、acceptEdits、权限提示一律拒绝）
4. 会话退出后由**这个进程**跑 brief 的 test command；失败自动起修复会话（最多 2 次）
5. 打印会话退出码、测试结果和任务状态后返回

**没有 serve 时 `chorus new` 在前台占用终端**，直到测试门禁跑完；想让多个任务在后台并行，先 `chorus serve`，此时 `chorus new / resume / audit` 会把工作通过本地 HTTP 交给服务器并立即返回。两种方式都会写 `session.pid`，服务器崩溃后重启能接管仍在跑的会话。

看板：

```bash
chorus status
# ID               STATUS   BRANCH               AUDIT   SESSION
# user-pagination  running  orch/user-pagination -       4c04...
```

会话结束后，worktree 里会有提交，根目录有 `result.md`。用 `git -C .chorus/worktrees/user-pagination log --oneline` 观察进度；Stop hook 会往 `.chorus/tasks/<id>/progress.md` 追加每次停车的分支、HEAD 和脏状态。

## 5. 审计

```bash
chorus audit user-pagination
# audit user-pagination: PASS
```

`audit` 做：

1. 守卫：分支上必须已有提交，否则直接拒绝（避免审空 diff）
2. 守卫：`test.log` 最后一次运行的 marker 必须对应当前 HEAD，且 `test_status` 为 `pass`
3. 状态 `running → auditing`
4. 在 worktree 里以 **plan 模式（只读）** 起一个全新会话
5. 输入：brief、`git diff <base>...HEAD`、`test.log` 最后一段原始输出（历次运行只给摘要）、worktree 根的 `result.md`
6. 输出写 `.chorus/tasks/<id>/audit.md`，首行必须是 `VERDICT: PASS|BLOCK`
7. `PASS → pass`，`BLOCK → blocked`（退出码 2），无 VERDICT → `needs-human`

审计只读，不改代码、不跑测试。**测试证据以服务器写的 `test.log` 为准**，`result.md` 只当开发者的自述；两者冲突时以日志为准。审计记录保存**被审 diff 对应的 commit**（启动审计时写入 `audit.head`）；审计会话运行期间分支若有新提交，这次审计作废、任务转 `needs-human`。

已 `pass` 的任务可以再次审计；**合并要求审计的 commit 等于当前 HEAD**。审计之后再有任何提交，合并前必须重审。

## 6. 合并

```bash
chorus merge user-pagination
# merged user-pagination into dev-ai
```

前置条件全部满足才合并：

- 任务状态 `pass`
- 最近一次审计 `PASS`，并且**审计记录的 commit 等于当前 HEAD**
- 分支相对 base 至少有一个提交
- worktree 干净（无未提交改动）；未跟踪文件不进合并，测试产物不影响合并
- 主检出当前在 `base` 分支

合并动作：先在 worktree 里 `git rebase <base>`，**rebase 后、合并前重跑测试**（base 前进后语义冲突会被这一步拦住，失败则把分支还原到 rebase 前）；干净后回主检出 `git merge --no-ff`。测试期间 base 又前进同样拒绝合并。冲突时中止 rebase/merge，状态转 `needs-human`，**不会**自动推送任何东西。同一时刻只允许一个合并。

提交规则：会话只提交改动的源码与配置文件。`result.md` 是产物，留在 worktree 根目录且不提交；`merge` 会拒绝已提交 `result.md` 的分支，提示用 `git rm --cached result.md` 清理后重新审计。rebase 期间 untracked 的产物会自动挪开、结束后还原。

合并后 worktree 和分支都保留，方便复查。清理是手动的：

```bash
git worktree remove .chorus/worktrees/user-pagination
git branch -d orch/user-pagination
```

## 7. 并行跑 3 个任务

拆任务的唯一硬规则：**任意两个任务的 allowed paths 不相交。** 共享文件（路由表、类型定义、schema、migration）的任务串行做。

```bash
mkdir -p .chorus/tasks/{user-pagination,order-export,audit-log}
# 分别写好三份 brief.md，确认路径不重叠

chorus new user-pagination
chorus new order-export
chorus new audit-log

chorus status
```

建议同时 2-3 个。原因：Claude 订阅额度是共享滚动窗口，会话开太多互相挤；而且真实吞吐上限是你能审多少 diff，不是能开多少会话。

三个都结束后：

```bash
chorus audit user-pagination
chorus audit order-export
chorus audit audit-log
chorus status --report
# user-pagination  wall=18m  human-interventions=0
# order-export     wall=22m  human-interventions=1
# audit-log        wall=15m  human-interventions=0
```

审计会话串行跑即可，不需要并行。

## 8. 审计不通过怎么办

```bash
chorus audit order-export
# audit order-export: BLOCK
```

状态转 `blocked`。打开 `.chorus/tasks/order-export/audit.md` 读 findings（按 blocker / major / minor 分级），然后回原会话返工：

```bash
chorus resume order-export
# resumed order-export pid=... session=...
```

`resume` 会：

1. `blocked` 或 `needs-human → running`
2. 用 `claude --resume <session-id>` 续上原会话，上下文不丢
3. 默认指令是"修 audit.md 里的 blocker，重跑测试，更新 result.md"；也可以自定义：
   `chorus resume order-export "只修 blocker，minor 不动"`

会话再次结束后，重新 `chorus audit order-export`。

返工上限由你控制，工具不设自动重试。两次仍不过，就转人工判断——这通常意味着 brief 的验收标准写含糊了。

## 9. 合并冲突怎么办

`chorus merge` 报冲突时，状态是 `needs-human`。解决后不需要绕回 `pass`，但**如果解决过程中产生了新提交，必须重新审计**：合并要求审计记录的 commit 等于当前 HEAD。处理顺序：

```bash
cd .chorus/worktrees/order-export
git rebase dev-ai          # 解决冲突，git add 后 git rebase --continue
# 或先看冲突范围再决定是否回退这个任务

cd /path/to/your-repo
chorus resume order-export "冲突已手工解决，重跑测试并更新 result.md"
chorus audit order-export
chorus merge order-export
```

冲突通常说明拆任务时文件边界没守住。把这次的教训写回下一轮 brief 的白名单。

## 10. 与真实使用等价

Chorus 的会话就是普通 `claude -p`，默认继承你真实使用 Claude Code 的全部环境：

- 全局 `~/.claude/settings.json` 与 hooks
- 已安装插件（commands / agents / hooks）
- 全局 `CLAUDE.md`、auto-memory
- MCP servers（全局 + 项目 `.mcp.json`）
- skills（全局、插件、项目 `.claude/skills`）

**项目级配置的坑**：worktree 只包含 git 跟踪的文件。仓库根下 untracked 的 `.claude/`、`CLAUDE.md`、`.mcp.json`、`.env*` 不会自动出现在 worktree 里。`new` 会按 `.chorus/config.json` 的 `copyToWorktree` 清单把它们复制过去（`.claude/worktrees` 与 `.git` 除外），所以项目级 skills、本地权限、项目 MCP 与主检出行为一致。

想加要复制的东西（例如 `docs/`、`config/local.yaml`），编辑 `.chorus/config.json`：

```json
{
  "permissionMode": "bypassPermissions",
  "model": "",
  "effort": "high",
  "auditEffort": "xhigh",
  "copyToWorktree": [".claude", "CLAUDE.md", ".mcp.json", ".env*", "config/local.yaml"]
}
```

支持 `*` 通配；目录递归复制。

### 模型与思考程度

`model`、`effort`、`auditEffort` 是可选字段：

- `model` 原样传给 `claude --model`。取值取决于你自己的模型路由，每家的名字都不一样，所以这里留空——不填就用 CLI 默认模型。
- `effort` 用于开发会话和 `resume`，`auditEffort` 用于审计会话；不填就不传 `--effort`。合法值：`low`、`medium`、`high`、`xhigh`、`max`。
- 写错的值会被忽略并退回 CLI 默认，不会让任务启动失败。

实测参考：把审计设成比开发高一档（`high` / `xhigh`）是合理起点。审计是判断步骤，值得花思考；开发会话迭代次数多，档位过高会明显拖慢墙钟。

## 11. 权限与安全契约

headless 会话没人能回答权限弹窗，所以默认 `permissionMode: "bypassPermissions"`：MCP、插件工具、任意 Bash 命令都直接执行，与你在交互式 Claude 里点"允许"等价。

仍然生效的 deny 规则（任何模式都拦）：

- `git push`
- `git reset --hard`
- `rm -rf`

注意：deny 只覆盖这三类。bypass 模式不防提示注入——Claude Code 文档原文："`bypassPermissions` offers no protection against prompt injection or unintended actions." 只在可信仓库使用；不确定时把 `config.json` 改成 `"acceptEdits"`，回到"文件编辑自动批、其余拒绝"的保守模式。

会话日志里出现 `Bypass permissions was requested at launch and ignored` 时：在 `~/.claude/settings.json` 加 `"skipDangerousModePermissionPrompt": true`，或退回 `acceptEdits`。

v0.1 不推送任何分支。何时推到远端、何时让 CI 跑，由你在合并后手动决定。

## 12. 常见问题

**`Not logged in · Please run /login`**
在 Claude Code 桌面 App 的 Bash 工具里启动了会话。改在普通终端跑；产品本身没有问题。

**`no commits on orch/<id> yet`**
会话还没提交就跑了 audit。等 `progress.md` 出现新的记录，或看 `chorus status` 从 `running` 变化后再审计。

**`missing field: ...`**
brief 少字段。goal、allowed paths、acceptance、test command、base、deliverables、escalate when 必填；non-goals 可留空，甚至整个标题缺失也不报错。

**`task status is X, expected pass`**
合并前置不满足。先看 `chorus status` 和 `audit.md`。

**审计输出 `NO VERDICT`**
模型没按要求首行输出 `VERDICT: PASS|BLOCK`。任务转 `needs-human`，读 `audit.md` 判断结论，必要时手工推进（resume 后重审）。

**额度被限流**
会话会中断。恢复方式：`chorus resume <id>`，或等窗口恢复后重跑。并行数降到 2。

**成本参考**
单任务真实端到端约 $0.3-0.5、3-10 分钟；5 个任务一轮约 $1.5-2.5。

## 13. 每日工作流清单

1. 拆任务：每个任务一份 brief，确认 allowed paths 两两不相交
2. `chorus serve` 之后 `chorus new <id> --confirm` × 2-3（没有 serve 时每个 `new` 会前台占用终端）
3. 干活期间 `chorus status` 看状态，不要盯日志
4. 会话结束（测试已自动跑过）→ `chorus audit <id>`
5. `BLOCK` → 读 `audit.md` → `chorus resume <id>` → 再审计
6. `PASS` → `chorus merge <id>`
7. 一轮结束 → `chorus status --report` 记录墙钟和人工介入次数
8. 手动推送到远端，决定是否让 CI 跑

## 14. 网页控制台

命令行之外，还有一个本地页面，用来代替「开几个终端窗口盯会话」。

```bash
npm run build:web              # 改了前端之后才需要；首次 npm install 已自动构建
chorus serve                   # 默认 http://127.0.0.1:8787
chorus serve --stop            # 关掉本仓库的控制台
```

启动信息会写进 `.chorus/serve.json`（pid/端口/绑定地址）。`serve --stop` 按这个文件发 `SIGTERM`，服务器会先停掉它管理的所有会话再退出。没有这个文件、或里面的 pid 已经不在了，命令会直接告诉你，不会误杀别的进程。

在浏览器打开这个地址：

1. **需求拆解**：粘一段需求 → 「生成草稿」→ 模型拆成若干 brief 草稿 → 逐份编辑 → 勾选「保存选中为任务」。草稿之间 allowed paths 相交时整批保存被拒，界面直接标出冲突对
2. **手写 brief**：填八字段，保存即写 brief 文件；没启动的任务显示在「待启动」
3. **看板**：待启动 / 进行中 / 已完成，卡片带状态点、测试状态、审计结论、花费；勾选后「启动选中」
4. **Inbox**：`needs-human`、审计 BLOCK、测试连续失败、返工用尽、预算告警都在这里
5. **任务视图**：左列任务、中间实时对话流（思考默认折叠、工具调用与结果成对）、右侧 diff / 审计报告 / 测试输出 / brief
6. **操作按钮**：启动 / 停止 / 审计 / 合并；顶栏显示并发占用、本轮花费、模型与档位

几个必须知道的语义：

- **服务器在终端里跑，关掉终端等于停掉所有会话。** 页面不是常驻服务。
- 对话流是 `session.log` 的实时增量：先取最近 512KB，再按字节偏移续传；页面刷新不会重复也不会丢。
- 「停止」发 `SIGTERM`，任务转 `needs-human`，日志留在 `.chorus/tasks/<id>/`。
- 会话跑完（进程退出）状态仍是 `running`，要审计过才算过。这跟命令行完全一致。
- **测试门禁**：服务器在会话结束后自己跑 brief 的 test command。失败会自动起修复会话（带上失败输出，最多 2 次），仍未过转 `needs-human`；测试没绿不允许审计，也不允许合并。测试原始输出在「测试输出」页签，来自 `test.log`，不是会话自己写的结论。

实测一轮：粘贴需求 → 拆出 2 份草稿（路径不相交）→ 手工修正 test command → 保存为任务 → 启动其中一个 → 会话 90 秒、$0.43 → 服务器自己跑测试：通过 → 看板显示「测试通过」。

**预算与并发**（`.chorus/config.json`，默认不设限）：`maxConcurrent` 是并发上限，`chorus serve` 与前台 `chorus new` 都检查，按跨进程的活会话计数；人工 `resume` / `audit` 有一个额外槽。`budget.perTaskUsd` 在任务创建时冻结，`budget.perRunUsd` 是本轮上限实时读取，`onExceed` 取 `warn`（只提示）或 `pause`（超限后不再自动起修复/返工会话）。

**策略快照**：任务创建时把 `model`、`effort`、`auditEffort`、`permissionMode`、`copyToWorktree`、超时与单任务预算冻结进任务行。之后改 config 不会改变已有任务的会话参数；下一次新会话重新冻结并记录 `policy:replaced`，旧审计不再覆盖新策略，合并门禁会要求重新审计。`chorus status --report` 显示 `policy=` 与 `audit-head=` / `audit-policy=`。

## 15. 限制与下一步

- 审计与开发默认同模型，盲区同源；重要任务建议人工过一遍 audit.md。
- `node:sqlite` 仍标记 experimental；API 变动时回退 `better-sqlite3` 只改 `src/core/db.ts`。
- 不自动拆任务、不自动合并、不自动推送——这三件事是产品边界，不是未完成项。
- v0.2 计划：同一核心库加 HTTP 层和 Web 看板（TypeScript）。
