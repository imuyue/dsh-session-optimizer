# 配置

> English: [docs/en/configuration.md](en/configuration.md)

<!-- docs-nav -->
[文档](../README.md#文档) · [架构](architecture.md) · **配置** · [命令行](cli.md) · [控制台](console.md) · [基准测试](benchmarks.md) · [限制](limitations.md) · [开发](development.md)

插件通过 `profile/cordis.patch.yml` 里的 Cordis 条目配置。除 `root` 外所有键都可省略。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `root` | ——（必填） | 存放 SQLite 会话的目录 |
| `journalMode` | `wal` | SQLite 日志模式 |
| `synchronous` | `full` | SQLite 持久化级别 |
| `busyTimeoutMs` | `5000` | 语句等待锁的时长 |
| `writeBatchMaxDelayMs` | `200` | 实时写合批窗口 |
| `preparedSessionCacheSize` | `5` | 执行器 LRU 保留的句柄数 |
| `warmupSessions` | `5` | mount 后预热的会话数；`0` 关闭预热 |
| `storageThread` | `worker` | `worker` 让 SQLite 调用离开宿主线程，`inline` 仅用于测试 |
| `hybrid` | `false` | 是否自动把 JSONL 已有会话迁入 SQLite；不影响控制台能否手动切换新会话格式 |
| `jsonlRoot` | `''` | 双后端路由与转换器使用的 JSONL 根；标准布局下留空会自动识别同级的 `sessions` 目录 |
| `stateDirectory` | `''` | 路由表、偏好、延迟日志的存放目录；默认 `dirname(root)/session-backends` |
| `newSessionBackend` | `sqlite` | 双后端路由下新会话初始落在哪个后端（控制台可再切换） |
| `ownSearch` | `false` | 用库内 FTS5 索引提供检索，替代官方 query 包 |
| `coldWindowReads` | `true` | 为超大冷会话启用窗口化 `readEvent`、存储侧冷分页与合并冷观察；不适用时自动回退官方实现 |
| `coldWindowMinEvents` | `4096` | 冷分页与合并冷观察生效的最少存储事件数；短日志直接走官方路径 |
| `coldObservationCacheSize` | `2` | 合并冷观察最多保留的未 pin 冷快照数（LRU）；`0` 表示租约释放后不保留 |

## 大会话的冷窗口读与冷观察

`coldWindowReads: true`（默认）时，插件在宿主存在对应服务的前提下用带作用域的 effect 包装三处官方方法；插件卸载、服务替换或 `coldWindowReads: false` 时恢复原方法。所有包装只做只读加速，不修改存储内容，也不改变错误分类与取消语义：任何异常、未知形状或拒绝条件都会调用捕获的官方原方法（保留原始 `this`）。

* **`sessionQuery.readEvent`** —— 目标是冷会话（不在 `ctx.sessions` 中）且 `stat` 为 `location.kind === 'sqlite'`、`formatStatus === 'current'`、窗口不触及存储末尾时，只对 `[seq - before, seq + after]` 调 `handle.read(startSeq, length)`，返回用官方 `snapshotSessionEvent` 生成的快照；窗口触及末尾（可能含内存中的中断 turn closers）或靠近末尾的缺失 seq 交给官方。远离末尾（`seq - eventCount >= 1024`）确定不存在的事件直接抛 `SESSION_QUERY_EVENT_NOT_FOUND`，不再为一次未命中加载并深拷贝整份日志。live 会话直接从 `snapshotEvents(from, to)` 切窗口。非法 `before`/`after` 仍走官方 `_readWindow` 校验报 `SESSION_QUERY_INVALID_WINDOW`。
* **`historyController.events`（`page` 与 `events` Remote）** —— 仅对 `address.kind === 'session'`、当前非 live、参数按官方 `resolveHistoryRequest` 同规则预校验通过的请求，交给存储执行器的 `readHistoryPage` 在 worker（默认 `storageThread: 'worker'`）里按官方 `paginate` 切页规则扫描并切页，只把最终页的原始 JSON 行传回主线程 `JSON.parse`，不再跨 worker 传数万个解析后的事件对象。存储侧要求 seal 有效（`sliceIsTrusted()`）、导入已 `ready`、`session.event_count` 与实际行数一致、无 pending 写入、`cwd` 存在、`origin !== 'subagent'`、最后一个 turn 边界不是未闭合的 `turn/start` 且满足 `coldWindowMinEvents`；切页用按文件戳缓存的紧凑索引（每条事件 1 字节 kind + 8 字节组起点）找出 `cut`，并核对返回行 `seq` 严格连续。任何一条不满足（含撕裂尾导致的行数变化）都回退官方观察路径，由官方处理 `session/not-found`、`gateway/bad-request`、`session/agent-busy` 与 closers。
* **`sessionQuery.observeSession`** —— 对 `stat` 为冷 SQLite `current` 且 `eventCount >= coldWindowMinEvents` 的会话，按 `revision` 合并并发 `sessionData.open`（同一 revision 在途只加载一次），projection 单元先在状态注册表里以约 20ms 时间片逐步折叠并用 `setTimeout(0)` 让出事件循环，再分批调用官方 `getProjections` 生成视图与 schema 校验，结果与官方同步折叠完全一致。未 pin 的准备结果按 LRU 最多保留 `coldObservationCacheSize` 个，`revision` 或 `persistenceIdentity` 变化即失效，`session/created` 触发时立即从缓存移除（冷事件数组不会与 live `Session` 同时常驻），租约按 `retain` / `[Symbol.dispose]` 正确计数引用。

此外，整段分页装配（`assemblePaged` / `loadSessionPaged`）不再只做微任务 `await`：当 `InlineExecutor` 或预取命中让页 promise 立即兑现时，微任务链会连续几秒不让出事件循环、饿死 WebSocket 心跳定时器（默认 2s 一次、连续丢失约 4s 即断开连接并重连 `follow` 重置窗口）。现在行解析与页循环都按耗时预算（约 16ms）通过 `setTimeout(0)` 让出定时器阶段，`InlineExecutor` 整段读的页大小固定为 2048 事件（worker 路径仍为 8192 事件页），把单次主线程停顿压到几十毫秒量级。

## 补丁文件

`cordis.patch.yml` 关掉官方 JSONL 持久化并挂载本插件。默认补丁会自动打开
hybrid，并把 DSH 默认的 JSONL 根目录接到 `~/.dsh/sessions`。启用插件后，新会话
写入 SQLite，插件会以 DSH Session 列表和全局归档 ID 为清单来源，再与 JSONL provider
实际持有的日志取交集，严格校验后以覆盖模式迁入 SQLite。运行中的对话会等到安全
释放后再处理；原始日志会移入 `<jsonlRoot>.replaced/<migrationId>/`，不会直接删除。
未进入转换清单的野会话、异常文件或无效日志只计入跳过并原样保留；即使它们未被当前
可见列表或归档集合识别，自动扫描也不会删除 provider 持有的任何会话。根目录与当前
身份没有交集时同样只跳过，避免错误配置清空会话库。归档会话即使缺少 `cwd` 也保留
转换资格。

```yaml
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-optimizer
      name: dsh-session-optimizer
      config:
        root: !!js dshHomePath('sessions-sqlite')
        hybrid: true
        jsonlRoot: !!js dshHomePath('sessions')
```

自动迁移由 `hybrid` 单独控制，与「新会话用哪种格式」解耦。`hybrid: true` 时插件自动把 JSONL 上属于迁移清单的已有会话迁入 SQLite，此时必须显式给出 `jsonlRoot`，官方 `session-persistence-jsonl` 条目也必须保持挂载但 `disabled: true`（`HybridSessionPersistence` 占用唯一 `sessionPersistence` 席位，官方 provider 由插件在隔离作用域里挂载读取 JSONL 一侧）。`hybrid: false`（默认）**只关闭自动迁移，不再把新会话锁死在 SQLite**：只要显式配置了 `jsonlRoot`，或处于标准默认布局（SQLite 根目录名为 `sessions-sqlite` 且同级 `sessions` 目录已存在，0.1.32 旧补丁只写 `root` 时同样命中），插件都会把 SQLite 和官方 JSONL 两个后端挂在路由表后面，控制台里的 SQLite 与 JSONL 两张格式卡都能随时互相点击切换。已有会话（含尚未迁移的 JSONL 旧会话）留在原后端正常列出、读取和追加，切换只影响之后新建会话的落点，不会触发任何后台搬迁。只有自定义的 SQLite 目录旁没有 `sessions`、也没配 `jsonlRoot`（或官方 JSONL provider 包缺失）时，才退回纯 SQLite 独占挂载，那种情况下 JSONL 卡才不可用。

## 控制台偏好

控制台写 `<stateDirectory>/console-settings.json`：

```json
{ "format": "sqlite", "stabilityFixes": true, "language": "zh" }
```

| 键 | 作用 |
| --- | --- |
| `format` | 新会话落在哪个后端；改完立即生效；双后端挂载时 SQLite 与 JSONL 始终可互相切换，只有纯 SQLite 独占挂载时另一张卡才为 disabled |
| `stabilityFixes` | 映射到 `seal`；关闭后不再产生新封口（`SessionDatabase.retune` 对缓存中的句柄同步生效） |
| `language` | 仅控制台语言（`client/i18n.ts`），从不改动已存数据 |

写盘是原子的：`0600` 临时文件 rename 覆盖目标，目录 `0700`。失败时返回 HTTP 500，前缀为 `cannot write the preferences file:`。这是部分更新接口，省略的键保持原值；seed 值本身从不落盘，否则会覆盖 profile 的 `newSessionBackend`。

## 延迟日志

`src/metrics.ts` 用 `performance.now()` 包住真实调用，每个操作在 5 分钟窗口内保留 8192 个样本，按 5 秒一桶统计 p50/p95/p99/max。`src/metrics-journal.ts` 每 15 秒把窗口写入 `<stateDirectory>/latency.json`（`0600`、`version: 1`），读回时只保留窗口内的记录；`lastObservedAt` 不恢复，写盘失败静默处理。

## 检索

可选的库内检索索引是每个 `session.db` 里的一张 contentless FTS5 表（`event_fts`，`content=''`，`rowid = seq + 1`，`contentless_delete=1`）。索引消息正文、工具调用与工具输出，不索引 reasoning 与 turn 收尾。

* 需要 `ownSearch: true`，并移除 `@deepseek-ai/dsh-session-query-sqlite`，避免两个检索提供方争抢席位。
* 中文按相邻二字组索引，查询时二字组相与，因为 FTS5 的 `unicode61` 分词器会把一段汉字当作一个 token。
* 游标是不透明 base64url JSON；游标失配报 `SESSION_QUERY_STALE_CURSOR`。
* 即使关闭 own-search，表仍随写入维护，之后开启只需一次预热 `indexStore()`。
* 覆盖到的行数记在同库的 `event_fts_state.built_rows`：每次追加在自己那个事务里把它推进到「已索引到第几条」，所以插件自己写的会话首搜直接查索引。由更早版本写下的会话没有这一行，会付一次全量重建，那次重建顺带把计数补上——之后同样直接查。索引与日志一旦不连续（截断、扩容、外部改写），计数就对不上，读者退回重建，而不是拿一个残缺索引给出「没有匹配」的假答案。
