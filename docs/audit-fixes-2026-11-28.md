# 审计问题处理记录（2026-11-28）

> 来源：外部审计目录 `ALL-IN-ONE-audit-2026-11-28/`，4 条 P1、11 条 P2、16 条 P3。
> 本文记录每条问题的处理方式与残留风险；代码改动见同一时间段的提交。

## 1. P1（全部关闭）

| # | 问题 | 处理 |
| --- | --- | --- |
| P1-01 | 控制台无来源校验，可被任意网页驱动 | `createApp` 增加中间件：Host 白名单（回环 + 显式 `--allow-remote` 的地址）、写请求校验 `Origin` 与 `Sec-Fetch-Site`、拒绝跨站可发的 `text/plain` / 表单请求体。非回环绑定必须显式 `--allow-remote`。**未做**启动 token：本机进程仍被信任，README 已写明"能访问端口 = 能在仓库里跑命令"。 |
| P1-02 | CLI 会话不受管理，tutorial/e2e 在 audit 处必断 | 会话单一所有者：serve 在跑时 `new/resume/audit` 走本地 HTTP（新增 `/api/resume`）；没有 serve 时 CLI 进程自己拥有会话，前台等到测试与修复跑完。两条路都写 `session.pid`，崩溃后可由 serve 接管。 |
| P1-03 | 合并只认最近一次 PASS，不绑定 HEAD | `audits` 增加 `head_sha`；审计入口与 CLI 写入被审 commit；`precheckMerge` 要求审计 sha 等于当前 HEAD（旧记录无 sha 一律要求重审）。另加：`pass` 任务重开时先转 `needs-human`，`auditing`/`merged` 拒绝启动开发会话。 |
| P1-04 | `:id` / `file` 直接拼路径 | 新增 `src/core/ids.ts`：任务 id 必须是 kebab-case slug，解析后校验前缀；`/api/split` 的 `file` 必须是仓库内相对路径；草稿 `taskId` 与拆解输出同样校验。服务端与 CLI 共用。 |

## 2. P2（全部处理）

| # | 问题 | 处理 |
| --- | --- | --- |
| P2-1 | 零提交分支"合并成功" | `mergeTask` 与合并前置校验都拒绝 `changed.length === 0`。 |
| P2-2 | 合并直写 SQL，墙钟永远 open | 合并成功改走 `transition(db, id, 'merged')`，恢复事件。 |
| P2-3 | 修复会话的 pid 文件被上一会话删除 | 删除前比对文件里的 pid 与本会话 pid；接管路径同样用 `detachIf`。补了回归测试。 |
| P2-4 | 任务契约双真相源 | 不做 `brief.frozen.md`，改为所有流水线读取**建任务时冻结的 tasks 行**：开发 prompt、审计 prompt、测试命令、范围门禁、合并重测统一用 `task.allowedPaths / testCommand / base`。启动后编辑 brief 不再影响执行中的任务。 |
| P2-5 | 路径冲突只检查本批 | 启动与草稿保存的冲突检查加入 `queued/running/auditing/pass` 任务的 allowed paths。 |
| P2-6 | 无事务，`transition` 丢失更新 | `transition` 改为事务内 compare-and-set（`WHERE status = ?`，`changes === 0` 报错）；`createTask` 的行与事件在同一事务。 |
| P2-7 | prompt 走 argv，大 diff E2BIG | 审计 diff 截断到 256KB 并附显式截断标记；开发 prompt 本身很小。未改为 stdin（需真实 CLI 验证）。 |
| P2-8 | 并发合并无互斥，锁竞争误报冲突 | `.chorus/worktrees/.merge.lock` 串行化合并；`index.lock` / `Another git process` 识别后重试一次，仍失败才报冲突。 |
| P2-9 | 合并门漏看重命名/删除 | 合并侧 `git diff --no-renames`，删除的旧路径进入范围判定；补了"重命名隐藏越界删除"的回归测试。 |
| P2-10 | 门禁只看已提交内容 | 三道门（测试前、审计前、合并前）都检查未跟踪文件，白名单与 `copyToWorktree` 之外的一律阻断；`result.md` 与其备份豁免。符号链接指向 worktree 外的写入仍不可见，见残留风险。 |
| P2-11 | deny 两套语法 | 统一为 CLI 的 `Bash(...:*)` 形式；README 把 deny 描述为"护栏不是边界"。 |

## 3. P3（按性价比处理）

已处理：

- 测试超时改为配置 `testTimeoutMinutes`（默认 30，0 表示不限），开发/审计/测试三类超时都外置。
- 看板列读取会话 phase：有活跃开发会话时不再因陈旧的 `test_status=pass` 显示"待审计"。
- `isAlive` 与 `lock.ts` 对 EPERM 的语义统一（存在即活）。
- 孤儿轮询每 30 秒复核一次命令行，防 pid 复用导致槽位永久占用。
- `serve` 增加 `uncaughtException` / `unhandledRejection` 兜底，单请求异常不再带走整个控制台。
- `events(task_id, type)` 加索引。
- `canTransition` 对未知状态返回 false 而不是抛 TypeError。
- README / tutorial 更新：安全契约、CLI 前台语义、审计绑定 HEAD、合并前置条件、证据来源。

未处理（记为后续工作）：

- `orchestrator.ts` 拆分（session / pipeline-dev / pipeline-audit）——纯结构改动，与现有测试兼容，但本轮改动面已经较大。
- `Brief` 字段常量表、web 类型与 server 契约同步——加字段仍需手改多处。
- worktree/分支自动清理与任务归档。
- `test.log` 证据 HMAC、审计模型记录、`.env` 副本提示。
- `testCommand` 含逗号时 `--allowedTools` 会被拆开的问题——需要改成按会话生成 settings 文件，属单独改动。

## 4. 残留风险（明确写清）

1. 控制台没有登录：能访问端口的人等价于能在仓库里跑命令。防护目标是"浏览器跨站 / DNS rebinding"，不是"本机恶意进程"。
2. deny 列表只是护栏，前缀变体可绕过；真正的边界是运行环境的隔离。
3. 未跟踪/符号链接：门禁看到的是 worktree 内路径，符号链接指向 worktree 外的写入不可见。
4. 测试证据文件可被 bypass 会话改写：防幻觉，不防蓄意造假。
5. 审计与开发默认同模型，提示注入盲区仍在。
6. `scripts/e2e.sh` 与 `kill -9` 接管的手工验证本轮未执行；单测覆盖了 CLI 全链路、接管判定与合并门禁。

## 5. 第二轮复审的处理

复审目录：`00-复审总览.md`（6 条 P2、6 条 P3，全部为上一轮修复的残留或回归）。

| # | 问题 | 处理 |
| --- | --- | --- |
| N-01 | 非 slug 任务目录让看板 400 | `draftIds` 用 `TASK_ID_RE` 过滤，坏目录被忽略而不是抛错。 |
| N-02 | 仓库内符号链接读到仓库外 | `repoFileIn` 对存在的目标做 `realpath` 复核，链接指向仓库外一律 400。 |
| N-03 | 审计绑定"退出时 HEAD"而非被审 diff 的 HEAD | 启动审计时把 HEAD 写进 `audit.head` 并传入退出处理；退出时 HEAD 与它不符则写 `Audit invalidated`、转 `needs-human`、不记录 verdict。接管路径从文件读取同一个值。 |
| N-04 | serve 无单实例锁；退出无条件删状态文件 | 启动前检查 `serve.json` 的 pid 是否存活，存活则拒绝；`close()` 只删自己 pid 的状态文件。 |
| N-05 | `uncaughtException` 吞掉 EADDRINUSE，静默退出 0 | 崩溃兜底改为 listen 成功后才注册；`server.on('error')` 在启动失败时打印并以 1 退出。 |
| N-11 | 测试产物让每次合并被拒 | 撤销"未跟踪文件硬阻断"：未跟踪文件不进合并，测试命令的构建产物不再阻塞测试前/审计前/合并前三道门。P2-10 相应回退为文档化限制。 |
| N-06 | 有 serve 时 `chorus audit` 立即退出 0 | CLI 在 serve 模式下轮询任务状态直到审计结束，打印 verdict，非 PASS 退出码 2；超过 `auditTimeoutMinutes + 2` 报错。 |
| N-07 | testing 阶段显示"待审计" | `boardColumn` 只有在没有注册会话时才进入 `needAudit`。 |
| N-08 | `/api/start` 对 merged 任务 500 | 每个 id 的启动单独捕获，整批都失败时返回 409 并带上原因。 |
| N-09 | `activeScopes` 对坏 `allowed_paths` 抛错 | 解析失败或非数组的行直接跳过冲突检查。 |
| N-10 | `pass → needs-human → running` 非原子 | 新增 `reopenTask`，两步在同一事务里 compare-and-set。 |
| N-12 | `chorus new` 在修复会话仍在跑时返回 | `handleDevExit` 等修复链的 `done` 再解析，命令行模式返回时会话确实结束。 |

复审未再提出的项：P1-01/02/04 判为已修复；P1-03 在本节 N-03 闭环；P2-7 的 `testEvidence`/`resultMd` 未截断，仍可能在大测试日志下触发 argv 上限（见残留风险）。

## 6. 验证

- `npm test`：161 通过（基线 148）。
- `tsc --noEmit`：无错误。
