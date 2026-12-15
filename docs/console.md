# 控制台

> English: [docs/en/console.md](en/console.md)

<!-- docs-nav -->
[文档](../README.md#文档) · [架构](architecture.md) · [配置](configuration.md) · [命令行](cli.md) · **控制台** · [基准测试](benchmarks.md) · [限制](limitations.md) · [开发](development.md)

控制台是客户端插件（`dsh.client.platform = web`，构建到 `lib/client.js`），通过 `ctx.slots` 注册进 `main` 与 `sidebar.panellist` 两个插槽。它自己从不读 SQLite：所有数字都来自 `src/console.ts` 在宿主侧实现的路由。

## 路由

| 路由 | 方法 | 返回 |
| --- | --- | --- |
| `/overview` | GET | 会话数、事件数、字节数、WAL 字节、损坏库数、生效 PRAGMA、目录权限、用量明细 |
| `/metrics` | GET | `read`、`append`、`flush`、`open`、`list`、`stat`、`search` 的真实延迟；无注册表时 `available: false` |
| `/roots` | GET | `configured`、`dsh-home`、`sibling-of-root` 三个候选根 |
| `/source` | GET | 某个后端/根下的会话列表（必填 `backend`、`root`，可选 `offset`/`limit`/`q`），目标后端已有则标注 |
| `/migrations` | GET | 转换记录，单条或 `404` |
| `/migrate` | POST | `202` 与作业 id；body `{direction, mode, sessions?, newSessionId?, verify, jsonlRoot?, sqliteRoot?}` |
| `/search` | GET | `{available, query, hits: [{sessionId, seq, type, time, score, snippet}]}`；`q` 必填，`limit` 默认 20、上限 100 |
| `/diagnostics` | GET | 最多 200 条 `{at, level, scope, message}` |
| `/diagnostics/clear` | POST | 清空环形缓冲 |
| `/uninstall-check` | GET | `{sqlite, jsonl, orphaned, unreadable, ok}` |
| `/settings` | GET/POST | 部分更新 `format`、`stabilityFixes`、`language` |

路由层强制的约束：

* 仅在 `connection` 服务存在时注册，且 `apply` 里不 await；
* 仅对 `principal.kind === 'owner'` 生效；
* 所有响应带 `cache-control: no-store`；
* `POST` 先判 `content-type`（纯文本返回 `415`），同一路径按 method 分派（非混合模式返回 `409`）。

## 只读探查

除 `/migrate` 外的所有路由都用 `new DatabaseSync(path, { readOnly: true })`（`src/inspect.ts`）：不建目录、不写一个字节、不产生 `-wal`/`-shm`。单库损坏不会抛错，问题记在条目上，判定顺序为：读错误 → `application_id` → `user_version` → 无 `session` 行 → header 不可读 → header id ≠ `session_id` → 目录名 ≠ `encodeSegment(id)` → 序号不连续。

## 视图

| 视图 | 内容 |
| --- | --- |
| 总览 | 状态行、四个计数卡、逐库空间占用表、生效 PRAGMA（折叠 details） |
| 对话转换 | 插件启用后的自动扫描状态、跳过数量、扫描/转换进度、等待运行中会话的提示、失败项与转换记录 |
| 延迟 | 窗口摘要、p50/p95/max 折线、六行统计表；无样本时显示「未采样」 |
| 设置 | 存储两张卡（SQLite 带默认徽标）、长对话稳定性修复、语言、版本与构建信息、仓库链接、支持与许可 |
| 诊断 | 上述环形缓冲 |

## 转换语义

* 插件启用后以 DSH Session Controller 的会话列表和 Workspace Registry 的全局归档 ID 作为身份清单，再与官方 JSONL provider 实际持有的日志取交集；仅有目录/文件名、未被 DSH 识别的野会话、provider 无法识别或严格读取失败的垃圾/异常文件不会转换。有效会话的子代理会话沿 `parentSession` 链跟随迁移；已归档子代理也按可恢复会话保留。
* 自动扫描不会删除 provider 持有的任何会话。provider 持有但不在上述身份集合及有效子代理树中的野会话（包括缺少 `cwd` 而不可见的冷会话）、无效或未持久化的日志只计入跳过并原样保留；身份集合与目标根目录没有交集时同样只跳过，不会清空会话库。归档会话即使隐藏或缺少 `cwd` 也会保留并转换。
* 自动转换固定采用覆盖模式，保留 `session_id`；通过 staging 和回读验证后发布 SQLite，并把原 JSONL 日志移入 `<jsonlRoot>.replaced/<migrationId>/`，可用于回滚。
* 当前运行中的会话会先等待空闲，并在官方生命周期允许时安全释放写句柄；等待期间页面显示状态，不取消当前工作。
* 已路由到有效 SQLite 副本的会话不会被旧 JSONL 副本覆盖。

不变量：先写暂存再发布（`<session.db>.importing`、`<session dir>.exporting`），回读比对先于 rename，发布前取写租约，JSONL 一侧只走官方 provider。

## 延迟采样

`src/metrics.ts` 用 `performance.now()` 包住真实调用。每个操作在 5 分钟窗口内保留 8192 个样本，5 秒一桶，桶内保留 p50、p95、p99 与 max；摘要卡与表格按同一窗口过滤。`src/metrics-journal.ts` 每 15 秒把该窗口持久化（见[配置](configuration.md)）。
