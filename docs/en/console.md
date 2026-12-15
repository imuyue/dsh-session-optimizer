# Console

> 简体中文：[docs/console.md](../console.md)

<!-- docs-nav -->
[Docs](../../README.en.md#documentation) · [Architecture](architecture.md) · [Configuration](configuration.md) · [CLI](cli.md) · **Console** · [Benchmarks](benchmarks.md) · [Limitations](limitations.md) · [Development](development.md)

The console is a client plugin (`dsh.client.platform = web`, built to `lib/client.js`) that registers itself into the `main` and `sidebar.panellist` slots through `ctx.slots`. It never reads SQLite itself: every number comes from a Host route implemented in `src/console.ts`.

## Routes

| route | method | returns |
| --- | --- | --- |
| `/overview` | GET | session count, event count, bytes, WAL bytes, damaged stores, effective pragmas, directory mode, usage breakdown |
| `/metrics` | GET | real latency for `read`, `append`, `flush`, `open`, `list`, `stat`, `search`; `available: false` when no registry is mounted |
| `/roots` | GET | `configured`, `dsh-home`, `sibling-of-root` candidate roots |
| `/source` | GET | conversations in one backend/root (`backend` and `root` required, `offset`/`limit`/`q` optional), each flagged when the target backend already has it |
| `/migrations` | GET | conversion history, one entry or `404` |
| `/migrate` | POST | `202` and a job id; body `{direction, mode, sessions?, newSessionId?, verify, jsonlRoot?, sqliteRoot?}` |
| `/search` | GET | `{available, query, hits: [{sessionId, seq, type, time, score, snippet}]}`; `q` required, `limit` default 20, max 100 |
| `/diagnostics` | GET | up to 200 `{at, level, scope, message}` records |
| `/diagnostics/clear` | POST | clears the ring |
| `/uninstall-check` | GET | `{sqlite, jsonl, orphaned, unreadable, ok}` |
| `/settings` | GET/POST | partial update of `format`, `stabilityFixes`, `language` |

Constraints the route layer enforces:

* registered only when the `connection` service exists, and never awaited inside `apply`;
* only for `principal.kind === 'owner'`;
* every response carries `cache-control: no-store`;
* `POST` checks `content-type` first (`415` for plain text) and dispatches one path by method (`409` when the plugin is not in hybrid mode).

## Read-only inspection

Every route except `/migrate` opens databases with `new DatabaseSync(path, { readOnly: true })` (`src/inspect.ts`). It creates no directory, writes no byte, and produces no `-wal`/`-shm` files. A damaged database never throws: the problem is reported on the entry, in this order — read error, `application_id`, `user_version`, missing `session` row, unreadable header, header id ≠ `session_id`, directory name ≠ `encodeSegment(id)`, non-contiguous sequence numbers.

## Views

| view | content |
| --- | --- |
| Overview | status line, four counters, per-store space table, effective pragmas behind a details block |
| Conversion | automatic scan state, skipped count, scan/conversion progress, waiting-for-idle notice, failed items and conversion history |
| Latency | window summary, p50/p95/max line chart, six-row statistics table; an empty registry renders "not sampled" |
| Settings | storage cards (SQLite marked as default), long-conversation stability fixes, language, version and build info, repository link, support and licence |
| Diagnostics | the ring buffer above |

## Conversion semantics

* On activation, the plugin uses the DSH Session Controller list plus the Workspace Registry's global archive IDs as the identity set, then intersects it with materialized logs returned by the official JSONL provider. Directory names, orphan files and unreadable logs are excluded; valid subagent sessions follow their `parentSession` chain, and archived subagents remain recoverable candidates. Archived recoverable Sessions remain candidates even when hidden or missing `cwd`.
* Automatic scanning never deletes provider-held sessions. Wild sessions outside the identity set and valid subagent trees (including cold sessions hidden for missing `cwd`), invalid logs and sessions without durable artifacts are counted as skipped and left untouched. An identity set with no overlap against the target root also leaves every file in place instead of emptying the library. Archived recoverable sessions remain candidates even when hidden or missing `cwd`.
* Automatic conversion always uses overwrite mode and keeps `session_id`. It stages and verifies the SQLite copy, then moves the original JSONL log to `<jsonlRoot>.replaced/<migrationId>/` so it remains recoverable.
* A running conversation waits for the official lifecycle to reach a safe point before the write handle is released; the UI reports the wait instead of interrupting the work.
* A session already routed to a valid SQLite copy is not overwritten by a stale JSONL duplicate.

Invariants: staging is written before publishing (`<session.db>.importing`, `<session dir>.exporting`), the read-back comparison runs before the rename, the write lease is taken before publishing, and the JSONL side only ever goes through the official provider.

## Latency sampling

`src/metrics.ts` wraps the real calls with `performance.now()`. Each operation keeps 8192 samples inside a 5-minute window, bucketed every 5 seconds; each bucket keeps p50, p95, p99 and max. The summary card and the table filter by the same window. The journal in `src/metrics-journal.ts` persists that window every 15 seconds (see [configuration](configuration.md)).
