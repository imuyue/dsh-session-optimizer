# Limitations

> 简体中文：[docs/limitations.md](../limitations.md)

<!-- docs-nav -->
[Docs](../../README.en.md#documentation) · [Architecture](architecture.md) · [Configuration](configuration.md) · [CLI](cli.md) · [Console](console.md) · [Benchmarks](benchmarks.md) · **Limitations** · [Development](development.md)

Known edges, stated plainly. None of them is a surprise on the right workload, but all of them matter when choosing this backend.

## Cost model

* **A full read is not faster.** Reading every event touches the same payload the JSONL file holds, so the only saving is the redundant columns and the WAL replay (~10% in the reference measurement). The backend wins on *narrow* reads: header, page, tail, random window.
* **In absolute terms a full read grows with the conversation.** The reference conversation (47,374 events) is 669ms; a 56,537-event conversation stored in 84 MB took 1377ms with a 312MB peak heap — about 1.0s of it decompressing 223MB of JSON and about 0.3s parsing it line by line. SQL, indexes and seal folding are not the bottleneck. Chunking keeps window reads independent of file size, but a full read still pays for the whole payload.
* **Creating a session is slower.** A database is materialised on first write (~31 ms in the reference measurement) versus opening a file (<1 ms). Creating hundreds of short-lived conversations is cheaper on the JSONL side.
* **Cold observation wall time is still linear.** Every projection must fold once over the complete event sequence. The `observeSession` cold fast path slices whole-log loading and state folding into timer-yielding chunks (eliminating multi-second freezes and heartbeat disconnects), but a first uncached observation still reads and folds the entire log (about 6s wall time on a 173.6k-event sample, with single main-thread stalls under ~0.4s). The savings come from subsequent history pages and windowed `readEvent` calls never re-reading the whole log, plus coalescing concurrent observations and reusing `coldObservationCacheSize`.

## Memory

* The frame cache holds up to 8 MiB of decompressed chunks per process.
* A whole-conversation read materialises every decoded event in memory, exactly like the official backend; a 47k-event conversation needs a few hundred MB of transient objects (~1GB of heap for a measured 173.6k-event conversation).
* Unpinned cold snapshots retained by `coldObservationCacheSize` (default 2) each hold a full decoded event array (comparable in size to one whole-log read), which is why the default bound is 2 rather than dozens. Entries still pinned by active leases can temporarily exceed that bound, but they are dropped immediately on `session/created` (the session turning live) or on a `revision` change, so a cold event array is never retained alongside the live session log. Setting it to `0` disables retention after release at the cost of a fresh whole-log read on every cold `observeSession`.
* The compact cold-page cut index is cached per storage connection: 9 bytes per event (kind + `groupStart`), bounded to 4096 chunk entries, cleared whenever the file stamp changes, and freed when the connection closes; it never retains decoded event objects.
* `preparedSessionCacheSize` (default 5) keep-alive handles each hold their prepared statements and header.

## Correctness boundaries

* **Torn tails are truncated, never repaired.** If the tail rows fail validation (sequence gap, JSON parse error, redundant column mismatch), the read path serves the valid prefix and the write path deletes the rest. The bytes are gone from the store — by design, and a warning is logged.
* **The seal is a trust marker, not a repair tool.** A stale or invalid seal forces a full row-by-row decode; nothing is silently skipped.
* **Cold window wrappers are read-only fast paths and fall back to official code.** Windowed `readEvent` and storage-side cold pages never truncate, repair, or write the store and never delete provider session files. A stale or missing seal, row-count mismatch, pending writes, an unclosed final turn, a torn tail, non-`current` format status, a JSONL location, a subagent or cwd-less session, invalid parameters, or any unexpected wrapper exception delegates to the original official method (cold pages may then pay for one official full read and validation inside the observation). Enabling `coldWindowReads` never bypasses torn-tail refusal, unknown-event-type refusal, or official address validation.
* **One writer per session.** The lease is `flock`-based; a second host process opening the same session for writing gets `SessionAlreadyOwnedError`. There is no multi-writer mode.
* **The last write window is at risk.** `append` may sit in the 200 ms coalescing window; only `flush()` (or process shutdown through DSH) makes it durable.
* **Format version 4 only.** Sessions written by an older contract version are refused with an explicit error rather than upgraded in place.

## Chunking

* The chunk size is fixed at 512 KiB of uncompressed payload. Larger chunks save little space and cost window-read latency (1 MiB: 6.44 ms → 10.68 ms, 2 MB saved).
* Reading a window that is not in the frame cache costs a decompress: 1.26–1.55 ms per page in the Python reproduction, versus 0.78–0.91 ms for a plain row read.
* `auto_vacuum` must be set when the database is created; old files cannot gain it retroactively.

## Search

* Own search needs `ownSearch: true` **and** removal of `@deepseek-ai/dsh-session-query-sqlite`; two providers cannot share the slot.
* Only message text, tool calls and tool output are indexed. Reasoning and turn trailers are not.
* CJK is indexed as adjacent character pairs (FTS5 `unicode61` gives no word breaks), so a single-character query matches nothing.
* Cursors are per-index snapshots: an index rebuild invalidates them (`SESSION_QUERY_STALE_CURSOR`).

## Hybrid mode and conversion

* Dual-backend routing shares the single `sessionPersistence` slot, so the official JSONL entry must stay mounted but `disabled: true`. The two providers run concurrently inside their own isolated scopes with the router forwarding by ownership, but two *active service registrations* cannot compete for the root context's slot.
* The plugin does not provide and never runs automatic migration of existing sessions on enable; existing conversations stay on their original backends, and cross-backend conversion only happens when selected manually (or via CLI `import`/`export`).
* Conversion between backends requires a `cwd` the target host can express as an absolute path (`C:\APP\x` ↔ `/mnt/c/APP/x`, UNC ↔ `//server/share`). A path that cannot be expressed is a refusal, not a silent rewrite.
* Override mode moves the original log into `<sourceRoot>.replaced/<migrationId>/`; that directory is the only copy of the pre-conversion bytes and must be kept until the export has been verified.

## Platform

* Windows has no `flock`, so the lease is a lock file plus a liveness check; a lock left by a killed process is reclaimed once that process is gone. Because Windows refuses to rename a directory that contains an open lock marker, 0.4 session deletion clears the session directory's contents while holding the lease and the store hold, then releases the lock and removes the empty directory; on POSIX the directory is renamed to a `.deleting-*` residue name first, which listings always skip.
* **On Windows, while this process holds a connection — even `readOnly: true` — the database and its `-wal`/`-shm` cannot be renamed or deleted.** The system answers `EBUSY` (`EPERM` for a directory), and retrying cannot help because the handle is ours. Conversion, repair and "delete a session directory from outside" all call `releaseStore()` to drop the cached connection before touching files; going around it and calling `rm`/`rename` directly fails. This is not specific to this plugin: [SQLite itself](https://sqlite.org/forum/forumpost/0fb1970c064b4ea7?t=h) states it is never safe to rename a database file that is in use.
* Directory and file modes (`0700`/`0600`) are enforced with POSIX semantics. On Windows they are best-effort and depend on the filesystem ACLs.
* The plugin targets DSH `>=0.3.0-rc.2` (no upper bound; supports both the 0.3 and 0.4 lines, verified on 0.4.0-rc.2) and Node `>=24.22.3`. The database records `dsh_contract_version = 4`; a different contract is refused on open.

## Privacy and access

* Session content is stored as plain JSON inside the database. There is no encryption; the store is protected by file permissions only.
* The console registers only when the `connection` service exists and only answers `principal.kind === 'owner'`. It is a local surface, not an authenticated remote API.
