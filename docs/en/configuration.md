# Configuration

> 简体中文：[docs/configuration.md](../configuration.md)

<!-- docs-nav -->
[Docs](../../README.en.md#documentation) · [Architecture](architecture.md) · **Configuration** · [CLI](cli.md) · [Console](console.md) · [Benchmarks](benchmarks.md) · [Limitations](limitations.md) · [Development](development.md)

The plugin is configured through its Cordis entry in `profile/cordis.patch.yml`. Every key is optional except `root`.

| key | default | meaning |
| --- | --- | --- |
| `root` | — (required) | directory that holds the SQLite sessions |
| `journalMode` | `wal` | SQLite journal mode |
| `synchronous` | `full` | SQLite durability level |
| `busyTimeoutMs` | `5000` | how long a statement waits for a lock |
| `writeBatchMaxDelayMs` | `200` | live-hook coalescing window |
| `preparedSessionCacheSize` | `5` | open handles kept in the executor LRU |
| `warmupSessions` | `5` | sessions preloaded after mount; `0` disables warmup |
| `storageThread` | `worker` | `worker` moves SQLite calls off the host thread; `inline` is for tests |
| `hybrid` | `false` | mount the official JSONL provider alongside SQLite behind the router (needs `jsonlRoot`); enables conversion and format switching for new sessions, and never migrates existing sessions automatically |
| `jsonlRoot` | `''` | JSONL root used by the dual-backend router and converter; in the standard layout an empty value auto-detects a sibling `sessions` directory |
| `stateDirectory` | `''` | where the routing table, preferences and latency journal live; default `dirname(root)/session-backends` |
| `newSessionBackend` | `sqlite` | initial backend for new sessions under dual-backend routing (switchable in the console) |
| `ownSearch` | `false` | serve search from the database's own FTS5 index instead of the official query package |
| `coldWindowReads` | `true` | windowed `readEvent`, storage-side cold history pages, and coalesced cold observation for huge cold sessions; falls back to official code whenever inapplicable |
| `coldWindowMinEvents` | `4096` | minimum stored event count for cold history pages and coalesced cold observation; shorter logs use the official path |
| `coldObservationCacheSize` | `2` | maximum unpinned cold observations retained (LRU) by the coalescing observer; `0` retains none once leases release |

## Cold windowed reads and cold observation on large logs

With `coldWindowReads: true` (default), the plugin wraps three official host methods inside scoped Cordis effects whenever those services exist; unloading the plugin, replacing the services, or setting `coldWindowReads: false` restores the original methods. Every wrapper is a read-only fast path that changes neither stored data nor error taxonomy or cancellation semantics: on any anomaly, unexpected shape, or decline condition it delegates to the captured official method with its original receiver.

* **`sessionQuery.readEvent`** — for a cold session (absent from `ctx.sessions`) whose `stat` reports `location.kind === 'sqlite'` and `formatStatus === 'current'`, when the context window does not reach the stored end, the wrapper calls only `handle.read(startSeq, length)` for `[seq - before, seq + after]` and builds snapshots with the official `snapshotSessionEvent`. Windows touching the stored end (where in-memory interrupted-turn closers may live) or missing seqs near the end delegate to official code. A seq provably far past the end (`seq - eventCount >= 1024`) throws `SESSION_QUERY_EVENT_NOT_FOUND` immediately instead of loading and deep-cloning the entire log for a miss. Live sessions slice `snapshotEvents(from, to)`. Invalid `before`/`after` values still go through the official `_readWindow` validator and fail with `SESSION_QUERY_INVALID_WINDOW`.
* **`historyController.events` (`page` and `events` Remote)** — only for `address.kind === 'session'` on a non-live session whose request passes local pre-validation with the exact `resolveHistoryRequest` rules, pages are cut by `readHistoryPage` inside the storage executor (on the worker thread by default with `storageThread: 'worker'`) following official `paginate` cut rules, returning only the final page's raw JSON lines for the main thread to `JSON.parse`, rather than shipping tens of thousands of parsed event objects across the worker boundary. The storage side requires a valid seal (`sliceIsTrusted()`), `ready` import state, stored row count equal to `session.event_count`, no pending writes, `cwd` present, `origin !== 'subagent'`, a last turn boundary that is not an unclosed `turn/start`, and at least `coldWindowMinEvents` events; the cut is located over a compact file-stamp-keyed index (1 byte kind + 8 bytes group start per event) and returned lines are checked for contiguous `seq`. Any mismatch (including a torn tail changing row counts) falls back to the official observation path, which owns `session/not-found`, `gateway/bad-request`, `session/agent-busy`, and closers.
* **`sessionQuery.observeSession`** — for cold SQLite `current` sessions with `eventCount >= coldWindowMinEvents`, concurrent `sessionData.open` calls are coalesced per `revision` (at most one in-flight load per revision). Projection state cells are pre-folded in ~20ms time slices with `setTimeout(0)` macrotask yields between slices, then official `getProjections` runs in batches to compute views and validate schemas, producing exactly the official synchronous fold result. Unpinned preparations are kept in a small LRU bounded by `coldObservationCacheSize`, invalidated on `revision` or `persistenceIdentity` change, and removed immediately on `session/created` so a cold event array is never retained alongside its live `Session`; leases count references through `retain` / `[Symbol.dispose]`.

Finally, whole-log paged assembly (`assemblePaged` / `loadSessionPaged`) no longer relies solely on `await`ing page promises: when `InlineExecutor` or prefetched pages resolve immediately, a pure microtask chain can run for seconds without yielding to the event loop, starving the WebSocket heartbeat timers (2s interval; ~4s without activity terminates the socket and a reconnecting `follow` resets the history window). Both line parsing and the page loop now yield to the timers phase via `setTimeout(0)` after a ~16ms budget, and `InlineExecutor` whole-log reads use 2048-event pages (worker pages remain 8192 events), keeping single main-thread stalls down to tens of milliseconds.

## Patch file

`cordis.patch.yml` disables the official JSONL persistence and mounts this one. The default patch enables hybrid mode and points at DSH's default `~/.dsh/sessions` root, so both SQLite and the official JSONL provider are mounted behind the router. Existing conversations stay on whichever backend holds them and remain listed, readable and appendable; enabling the plugin never scans or moves sessions automatically. Use the console's Conversion tab to manually convert selected conversations in either direction (JSONL → SQLite or SQLite → JSONL), and Settings to pick the format for new conversations; the two are independent.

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

With `hybrid: true` the plugin mounts the official JSONL provider alongside SQLite behind the dual-backend router; this requires an explicit `jsonlRoot`, and the official `session-persistence-jsonl` entry must stay mounted but `disabled: true` (`HybridSessionPersistence` occupies the single `sessionPersistence` slot while the plugin mounts the official provider inside an isolated scope to read and write the JSONL side). With `hybrid: false` (the default) the plugin still mounts both SQLite and the official JSONL provider whenever `jsonlRoot` is explicitly configured or the standard default layout is present (the SQLite root is named `sessions-sqlite` and a sibling `sessions` directory exists — which also matches a 0.1.32 patch that set only `root`), so both format cards in Settings can be switched and the Conversion tab can convert in either direction. Regardless of `hybrid`, the plugin **never migrates or converts existing conversations automatically on enable**: existing sessions stay on their original backend and remain listed, readable, and appendable, and changing the Settings format only affects where future sessions are created. Session data moves only when the operator selects conversations in the Conversion tab and starts a run, or explicitly runs the CLI `import`/`export`. Only a custom SQLite directory with no sibling `sessions` and no configured `jsonlRoot` (or a missing official JSONL provider package) falls back to a pure SQLite standalone mount, and only then is the other card disabled.

The plugin supports DSH `>=0.3.0-rc.2` (with no upper version bound) and has been verified on 0.3.0-rc.2 and 0.4.0-rc.2. Under 0.4 the SQLite backend supports official session deletion (`capabilities().delete = true` and `reserveDeletion`), notifies the official `session-search-sqlite` index through `session-persistence/flush`, and implements the new fork `parentSource.continuation` contract; the query and cold-read wrappers likewise apply to the 0.4 `sessionQuery` / `sessionController` services.

## Console preferences

The console writes `<stateDirectory>/console-settings.json`:

```json
{ "format": "sqlite", "stabilityFixes": true, "language": "zh" }
```

| key | effect |
| --- | --- |
| `format` | backend that receives new sessions; takes effect immediately; with both backends mounted either card can be selected at any time, and the other card is disabled only under a pure SQLite standalone mount |
| `stabilityFixes` | maps to `seal`; turning it off stops new seals (`SessionDatabase.retune` applies it to a cached handle) |
| `language` | console language only (`client/i18n.ts`); never changes stored data |

Writes are atomic: a `0600` temporary file renamed over the target, inside a `0700` directory. A write failure returns HTTP 500 with a `cannot write the preferences file:` prefix. The file is a partial-update surface — keys you omit keep their current value. The seed values are never written on their own, otherwise they would overwrite the profile's `newSessionBackend`.

## Latency journal

`src/metrics.ts` wraps real calls with `performance.now()`, keeps 8192 samples per operation in a 5-minute window, bucketed every 5 seconds, and reports p50/p95/p99/max per bucket. `src/metrics-journal.ts` writes the window to `<stateDirectory>/latency.json` (`0600`, `version: 1`) every 15 seconds and drops anything outside the window when reading it back. `lastObservedAt` is not restored, and a failed write is silent by design.

## Search

The optional own-search index is a contentless FTS5 table (`event_fts`, `content=''`, `rowid = seq + 1`, `contentless_delete=1`) inside every `session.db`. It indexes message text, tool calls and tool output, not reasoning or turn trailers.

* Enable it with `ownSearch: true` and remove `@deepseek-ai/dsh-session-query-sqlite`, so two search providers do not compete.
* CJK text is indexed as adjacent character pairs, and queries are ANDed pairs, because FTS5's `unicode61` tokenizer treats a run of Han characters as a single token.
* Cursors are opaque base64url JSON; a mismatched cursor fails with `SESSION_QUERY_STALE_CURSOR`.
* The table is maintained on every write even when own-search is off, so enabling it later costs nothing but a warmup `indexStore()` run.
* How many rows the index covers is recorded in the store's own `event_fts_state.built_rows`: every append advances it inside the transaction that wrote the events, so a conversation this plugin wrote is searched out of the index on the first query. Stores written by an earlier build have no such row and pay one full rebuild — which is also what records the count, so they are trusted from then on. The count only matches while the index is contiguous with the log: after a truncation, a length change or an outside rewrite it stops matching, and the reader rebuilds instead of answering "no match" out of a partial index.
