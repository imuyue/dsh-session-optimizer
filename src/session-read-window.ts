/**
 * Bounded cold-history reads for large SQLite sessions.
 *
 * A cold conversation is normally observed through `sessionData.open`, which
 * decodes and validates the complete stored log, and every `readEvent` call
 * loads the complete logical corpus and deep-clones every event in it. On a
 * conversation with hundreds of thousands of events that makes opening the
 * session, paging history, and resolving one referenced event materialize
 * gigabytes of objects on the host's main heap. A supervisor heartbeat also
 * cancels the Web socket when a projection fold blocks the main thread for
 * several seconds; reconnecting `follow` then replaces the loaded history
 * window with a fresh tail page.
 *
 * This module keeps the official services in place and wraps three seams with
 * bounded, read-only fast paths that fall back to the official implementation
 * on any miss, anomaly, or error:
 *
 *  - `sessionQuery.readEvent` reads only `[seq - before, seq + after]` from a
 *    live session snapshot or a read handle instead of cloning the whole log;
 *  - `historyController.events` answers cold history pages through a storage
 *    executor callback that scans the log on the storage thread with the exact
 *    official `paginate` cut rules and returns only the page's JSON lines;
 *  - `sessionQuery.observeSession` coalesces concurrent cold loads for one
 *    revision, folds projection units in time-sliced batches that yield to the
 *    event loop, and keeps only a small bounded number of unpinned cold
 *    preparations, dropping a cold preparation as soon as its session becomes
 *    live.
 *
 * Every wrapper is installed through a Cordis `inject` scope and restored when
 * the scope disposes (service replacement or plugin unload). Nothing here
 * changes what is returned for a case it does not positively recognize, and
 * every fallback calls the captured official method with the original
 * receiver, so error taxonomy and cancellation behavior remain official.
 *
 * @module dsh-session-optimizer/session-read-window
 */

import type { Context } from '@deepseek-ai/cordis'
import { snapshotSessionEvent, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionHeader,
  SessionId,
  SessionLogOffset as SessionLogOffsetType,
  SessionSeqCursor,
} from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import type { ColdHistoryPageLines, ColdHistoryPageQuery } from './database.ts'

/** Plugin configuration that enables and bounds the fast paths. */
export interface SessionReadWindowOptions {
  /** When false, no wrapper is installed. */
  readonly enabled: boolean
  /** Minimum stored event count for cold windowed history and cold observation coalescing. */
  readonly minColdEvents: number
  /** Maximum unpinned cold preparations retained for reuse. */
  readonly preparedCacheSize: number
  /** Storage-thread cold history page reader supplied by the backend mount. */
  readonly readColdHistoryPage?: (
    sessionId: SessionId,
    query: ColdHistoryPageQuery,
    signal?: AbortSignal,
  ) => Promise<ColdHistoryPageLines | undefined>
  /** Official SessionQueryError class, for direct error construction on misses. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly queryErrorCtor?: new (message: string, code: any, options?: ErrorOptions) => Error
  /** Optional observer notified when a fast path delegates to the official method. */
  readonly onFallback?: (seam: string, reason: unknown) => void
}

/** Keeps a batched projection fold from blocking timers for long stretches. */
const PROJECTION_BATCH_BUDGET_MS = 50

/** Per-slice CPU budget when pre-folding one projection state cell. */
const STATE_FOLD_SLICE_BUDGET_MS = 20

/** Fallback upper bound of the readEvent context window when `_readWindow` is absent. */
const DEFAULT_READ_WINDOW_MAX = 50

/**
 * Yield to the timers phase on every slice boundary. Chained `setImmediate`
 * callbacks can run repeatedly inside one check phase and postpone interval
 * timers (including the WebSocket heartbeat); `setTimeout(0)` cannot.
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, 0) })
}

/** Read `AbortSignal.aborted` without TypeScript narrowing it across `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted
}

/** Whether a slice covers `[from, toInclusive]` in exact sequence order. */
export function isContiguousSlice(
  events: readonly SessionEvent[],
  from: number,
  toInclusive: number,
): boolean {
  if (toInclusive < from) return events.length === 0
  if (events.length !== toInclusive - from + 1) return false
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.seq !== from + index) return false
  }
  return true
}

/** History page request fields validated by {@link normalizePageRequest}. */
export interface PageRequestLike {
  readonly throughSeq?: number | undefined
  readonly beforeSeq?: number | undefined
  readonly maxMessages?: number | undefined
  readonly turnWindow?: { readonly minMessages: number; readonly minTurns: number } | null | undefined
}

/** Validated page request with the official default message budget applied. */
export interface NormalizedPageRequest {
  readonly throughSeq: number | undefined
  readonly beforeSeq: number | undefined
  readonly maxMessages: number
  readonly turnWindow: ColdHistoryPageQuery['turnWindow']
}

/** Validate and normalize one history page request with the official rules. */
export function normalizePageRequest(request: PageRequestLike): NormalizedPageRequest | undefined {
  const throughSeq = request.throughSeq
  if (throughSeq !== undefined
    && (!Number.isSafeInteger(throughSeq) || throughSeq < -1 || Object.is(throughSeq, -0))) {
    return undefined
  }
  const beforeSeq = request.beforeSeq
  if (beforeSeq !== undefined
    && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 0 || Object.is(beforeSeq, -0))) {
    return undefined
  }
  if (request.maxMessages !== undefined
    && (!Number.isSafeInteger(request.maxMessages) || request.maxMessages <= 0)) {
    return undefined
  }
  const maxMessages = request.maxMessages ?? 50
  const turnWindow = request.turnWindow
  if (turnWindow !== undefined) {
    // Official `validateHistoryWindow` rejects null through property access.
    if (turnWindow === null || typeof turnWindow !== 'object') return undefined
    if (!Number.isSafeInteger(turnWindow.minMessages) || turnWindow.minMessages <= 0
      || turnWindow.minMessages > maxMessages) {
      return undefined
    }
    if (!Number.isSafeInteger(turnWindow.minTurns) || turnWindow.minTurns <= 0) {
      return undefined
    }
  }
  return { throughSeq, beforeSeq, maxMessages, turnWindow }
}

/** Structural view of one cold `SessionData` prepared by `sessionData.open`. */
interface ReadonlyDataLike {
  readonly header: SessionHeader
  readonly inheritedEventCount: SessionLogOffsetType
  readonly seq: number
  readonly persistedEventCount?: number
  snapshotEvents(): readonly SessionEvent[]
}

/** Structural view of one session projection registry. */
interface ProjectionRegistryLike {
  getProjections(data: unknown, keys?: readonly string[] | ReadonlySet<string>): ProjectionSnapshotLike
  readonly viewCells?: unknown
}

/** Structural shape of a projection snapshot. */
export interface ProjectionSnapshotLike {
  readonly asOfSeq: number
  readonly values: Readonly<Record<string, unknown>>
  readonly meta: Readonly<Record<string, unknown>>
  readonly error?: unknown
}

/** Structural view of one `SessionStateRegistry` cell (`state.ts`). */
interface StateCellLike {
  readonly state: unknown
  readonly observedSeq: number
  readonly failure?: { readonly error: unknown }
}

/** Structural view of one `SessionStateRegistry` generation entry. */
interface StateEntryLike {
  readonly def: {
    init(header: unknown, inheritedEventCount: unknown): unknown
    apply(state: unknown, event: SessionEvent): unknown
  }
  readonly cells: {
    get(view: object): StateCellLike | undefined
    set(view: object, cell: StateCellLike): unknown
  }
  readonly refs: number
}

/**
 * Fold selected `sessionData` state cells incrementally with macrotask yields.
 *
 * Official `cellFor`/`buildCell` folds a missing cell's entire 173k-event log in
 * one synchronous loop; some units (such as `messageFeedback`, whose `targets`
 * array copy is quadratic in assistant message count) spend seconds in that
 * single loop even when batches contain only that key. Seeding or extending the
 * exact `StateCell` prefix (`{ state, observedSeq }`, plus `failure` on a stopped
 * transition) in bounded time slices leaves a valid prefix cell in the state
 * registry's WeakMap: official `cellFor`/`advanceCell` then advances from that
 * watermark (zero steps once complete) and `getProjections` runs official view
 * projection and schema validation. Partial cells left after cancellation are
 * valid prefix states, and the WeakMap keys are not retained by this module.
 *
 * Internal registry shapes that are absent or unexpected simply skip pre-folding
 * for that key, delegating the fold to official `getProjections` unchanged.
 */
async function prepareProjectionCells(
  sessionDataService: unknown,
  data: unknown,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  if (sessionDataService === null || typeof sessionDataService !== 'object' || data === null || typeof data !== 'object') return
  const states = (sessionDataService as { readonly states?: unknown }).states
  if (states === null || typeof states !== 'object') return
  const entries = (states as { readonly entries?: unknown }).entries
  if (!(entries instanceof Map)) return
  const candidate = data as ReadonlyDataLike & {
    readonly readonlyView?: () => ReadonlyDataLike
    readonly getState?: (key: string) => unknown
  }
  if (typeof candidate.seq !== 'number' || !Number.isSafeInteger(candidate.seq) || typeof candidate.snapshotEvents !== 'function') return
  const view = typeof candidate.readonlyView === 'function' ? candidate.readonlyView() : candidate
  if (view === null || typeof view !== 'object') return
  const viewKey = view as unknown as object
  const endCursor = candidate.seq === 0 ? -1 : candidate.seq - 1

  for (const key of keys) {
    if (isAborted(signal)) throw signal?.reason
    const entry = (entries as Map<string, StateEntryLike>).get(key)
    if (entry === undefined || entry.refs <= 0 || entry.cells === undefined
      || typeof entry.cells.get !== 'function' || typeof entry.cells.set !== 'function'
      || typeof entry.def?.init !== 'function' || typeof entry.def?.apply !== 'function') continue
    try {
      const existing = entry.cells.get(viewKey)
      let state: unknown
      let observedSeq: number
      if (existing !== undefined) {
        if (typeof existing.observedSeq !== 'number') continue
        if (existing.failure !== undefined || existing.observedSeq >= endCursor) continue
        state = existing.state
        observedSeq = existing.observedSeq
      } else {
        state = entry.def.init(candidate.header, candidate.inheritedEventCount)
        observedSeq = -1
      }
      const events = view.snapshotEvents()
      if (!Array.isArray(events) || events.length !== candidate.seq) continue
      const nextSeq = observedSeq + 1
      let failure: { readonly error: unknown } | undefined
      let sliceStart = performance.now()
      let steps = 0
      for (let seq = nextSeq; seq <= endCursor; seq += 1) {
        const event = events[seq]
        if (event === undefined || event.seq !== seq) throw new Error('non-contiguous sequence in cold data snapshot')
        try {
          state = entry.def.apply(state, event)
        } catch (error: unknown) {
          failure = { error }
          entry.cells.set(viewKey, { state, observedSeq, failure })
          break
        }
        observedSeq = event.seq
        steps += 1
        if (steps >= 16 && performance.now() - sliceStart >= STATE_FOLD_SLICE_BUDGET_MS) {
          entry.cells.set(viewKey, { state, observedSeq })
          if (isAborted(signal)) throw signal?.reason
          await yieldToEventLoop()
          sliceStart = performance.now()
          steps = 0
        }
      }
      if (failure === undefined) entry.cells.set(viewKey, { state, observedSeq })
    } catch {
      if (isAborted(signal)) throw signal?.reason
      // Leave official `getProjections` to fold (or advance) this key normally.
    }
  }
}

/**
 * Fold every active projection unit over `data` in time-sliced batches.
 *
 * The official `getProjections` folds all registered units synchronously in one
 * call, which can block the event loop for seconds on a long cold log and make
 * the host miss its WebSocket heartbeat. When `sessionDataService` exposes the
 * official state registry, heavy state cells are first extended to the log end
 * in yielding slices so `getProjections` does not re-enter a multi-second
 * synchronous fold. Unit batches preserve the registry's registration order and
 * merge into the same snapshot shape.
 * @param projections - host projection registry.
 * @param data - opened read-only session data.
 * @param signal - cancellation checked between batches and slices.
 * @param sessionDataService - host `sessionData` service for state-cell pre-fold.
 * @returns the merged snapshot, or `undefined` when the registry cannot be batched.
 */
export async function batchedProjectionSnapshot(
  projections: ProjectionRegistryLike | undefined,
  data: unknown,
  signal?: AbortSignal,
  sessionDataService?: unknown,
): Promise<ProjectionSnapshotLike | undefined> {
  if (projections === undefined || typeof projections.getProjections !== 'function') return undefined
  const viewCells = projections.viewCells
  if (!(viewCells instanceof Map)) {
    if (isAborted(signal)) throw signal?.reason
    return projections.getProjections(data)
  }
  const keys: string[] = []
  for (const registration of viewCells.values()) {
    if (registration === null || typeof registration !== 'object') continue
    const record = registration as { readonly refs?: unknown; readonly def?: { readonly key?: unknown } }
    if (record.refs === 0) continue
    if (typeof record.def?.key === 'string') keys.push(record.def.key)
  }
  if (keys.length === 0) {
    if (isAborted(signal)) throw signal?.reason
    return projections.getProjections(data, [])
  }
  const values: Record<string, unknown> = {}
  const meta: Record<string, unknown> = {}
  let failure: { readonly error: unknown } | undefined
  let index = 0
  let asOfSeq: number | undefined
  while (index < keys.length) {
    if (isAborted(signal)) throw signal?.reason
    const batch: string[] = []
    const started = performance.now()
    while (index < keys.length && (batch.length === 0 || performance.now() - started < PROJECTION_BATCH_BUDGET_MS)) {
      batch.push(keys[index] as string)
      index += 1
    }
    if (sessionDataService !== undefined) {
      await prepareProjectionCells(sessionDataService, data, batch, signal)
    }
    const part = projections.getProjections(data, batch)
    if (asOfSeq === undefined) asOfSeq = part.asOfSeq
    Object.assign(values, part.values)
    Object.assign(meta, part.meta)
    if ('error' in part) {
      failure = { error: part.error }
      break
    }
    if (index < keys.length) await yieldToEventLoop()
  }
  return {
    asOfSeq: asOfSeq ?? -1,
    values,
    meta,
    ...(failure === undefined ? {} : { error: failure.error }),
  }
}

/** Structural view of a live `Session` in `ctx.sessions`. */
interface LiveSessionLike {
  readonly header: SessionHeader
  readonly seq: number
  readonly inheritedEventCount: SessionLogOffsetType
  snapshotEvents(fromSeq?: SessionLogOffsetType, toSeqExclusive?: SessionLogOffsetType): readonly SessionEvent[]
}

/** Structural view of `SessionDataService.open`. */
interface SessionDataServiceLike {
  open(id: SessionId, options: { readonly mode: 'read'; readonly signal?: AbortSignal }): Promise<unknown>
}

/** Request shape accepted by `sessionQuery.readEvent`. */
export interface ReadEventRequestLike {
  readonly sessionId: SessionId
  readonly seq: number
  readonly before?: number | undefined
  readonly after?: number | undefined
}

/** Structural view of the `sessionQuery` service methods wrapped here. */
interface SessionQueryShape {
  observeSession(sessionId: SessionId, options?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' }): Promise<unknown>
  readEvent(request: ReadEventRequestLike, signal?: AbortSignal): Promise<unknown>
  _readWindow?: (name: 'before' | 'after', value: number | undefined) => number
}

/** Structural view of the history controller whose `events` method is wrapped. */
interface HistoryControllerShape {
  events(request: unknown, signal?: AbortSignal): Promise<unknown>
}

/** Structural view of the session controller carrying the history controller. */
interface SessionControllerShape {
  readonly historyController?: unknown
}

/** One reusable cold preparation owned by this module. */
interface ColdPreparedEntry {
  readonly sessionId: SessionId
  readonly revision: unknown
  readonly persistenceIdentity: unknown
  readonly data: ReadonlyDataLike
  readonly events: readonly SessionEvent[]
  readonly persistedEventCount: SessionLogOffsetType
  refs: number
  projections: ProjectionSnapshotLike | undefined
  projectionsPromise: Promise<ProjectionSnapshotLike | undefined> | undefined
}

/**
 * Install bounded cold-history wrappers on the host's query and history
 * services. Installation is scoped to the injected services and restores each
 * original method when the scope disposes or the method is replaced.
 * @param ctx - plugin context carrying the injected services.
 * @param options - bounds and enable switch from plugin configuration.
 */
export function installSessionReadWindows(ctx: Context, options: SessionReadWindowOptions): void {
  if (!options.enabled) return
  const minColdEvents = Math.max(1, options.minColdEvents)
  const preparedCacheSize = Math.max(0, options.preparedCacheSize)
  const queryErrorCtor = options.queryErrorCtor
  const note = (seam: string, reason: unknown): void => { options.onFallback?.(seam, reason) }

  ctx.inject(['sessionQuery', 'sessionPersistence'], (queryCtx) => {
    const query = queryCtx.get('sessionQuery') as unknown as SessionQueryShape | undefined
    const persistence = queryCtx.get('sessionPersistence') as unknown as SessionPersistence | undefined
    if (query === undefined || persistence === undefined) return
    if (typeof query.readEvent !== 'function' || typeof query.observeSession !== 'function') return

    const originalReadEvent = query.readEvent
    const originalObserveSession = query.observeSession
    const liveSession = (sessionId: SessionId): LiveSessionLike | undefined => {
      const sessions = queryCtx.get('sessions') as { get(id: string): unknown } | undefined
      const candidate = sessions?.get(sessionId)
      if (candidate === null || typeof candidate !== 'object') return undefined
      return candidate as LiveSessionLike
    }
    const isUsableLive = (live: LiveSessionLike | undefined): live is LiveSessionLike => (
      live !== undefined
      && typeof live.seq === 'number'
      && Number.isSafeInteger(live.seq)
      && typeof live.snapshotEvents === 'function'
    )
    const delegateReadEvent = (request: ReadEventRequestLike, signal?: AbortSignal): Promise<unknown> =>
      Reflect.apply(originalReadEvent, query, [request, signal]) as Promise<unknown>
    const delegateObserveSession = (
      sessionId: SessionId,
      observeOptions?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' },
    ): Promise<unknown> =>
      Reflect.apply(originalObserveSession, query, [sessionId, observeOptions]) as Promise<unknown>

    const readBounds = (name: 'before' | 'after', value: number | undefined): number | undefined => {
      if (typeof query._readWindow === 'function') {
        // The official validator produces the exact SESSION_QUERY_INVALID_WINDOW error.
        return query._readWindow(name, value)
      }
      if (value === undefined) return 0
      if (!Number.isInteger(value) || value < 0 || value > DEFAULT_READ_WINDOW_MAX) return undefined
      return value
    }

    const wrappedReadEvent = async (request: ReadEventRequestLike, signal?: AbortSignal): Promise<unknown> => {
      if (request === null || typeof request !== 'object' || typeof request.sessionId !== 'string') {
        return delegateReadEvent(request, signal)
      }
      const seq = request.seq
      if (!Number.isSafeInteger(seq) || seq < 0) return delegateReadEvent(request, signal)
      const before = readBounds('before', request.before)
      const after = readBounds('after', request.after)
      if (before === undefined || after === undefined) return delegateReadEvent(request, signal)
      if (isAborted(signal)) return delegateReadEvent(request, signal)
      try {
        const live = liveSession(request.sessionId)
        if (isUsableLive(live)) {
          const total = live.seq
          if (seq >= total) {
            note('readEvent:live-target-missing', seq)
            return delegateReadEvent(request, signal)
          }
          const startSeq = Math.max(0, seq - before)
          const endSeq = Math.min(total - 1, seq + after)
          const window = live.snapshotEvents(SessionLogOffset(startSeq), SessionLogOffset(endSeq + 1))
          if (!isContiguousSlice(window, startSeq, endSeq)) {
            note('readEvent:live-slice-shape', { startSeq, endSeq })
            return delegateReadEvent(request, signal)
          }
          const target = window[seq - startSeq]
          if (target === undefined || target.seq !== seq) return delegateReadEvent(request, signal)
          const targetSnapshot = snapshotSessionEvent(target)
          return {
            session: structuredClone(live.header),
            inheritedEventCount: live.inheritedEventCount,
            target: targetSnapshot,
            events: window.map(event => event.seq === seq ? targetSnapshot : snapshotSessionEvent(event)),
            startSeq,
            endSeq,
          }
        }
        if (live !== undefined) return delegateReadEvent(request, signal)
        const snapshot = await persistence.stat(request.sessionId, signal === undefined ? undefined : { signal })
        if (snapshot === undefined || snapshot.header.id !== request.sessionId
          || snapshot.formatStatus !== 'current'
          || snapshot.location?.kind !== 'sqlite'
          || typeof snapshot.eventCount !== 'number' || !Number.isSafeInteger(snapshot.eventCount)
          || snapshot.eventCount < 0) {
          note('readEvent:stat-ineligible', { id: request.sessionId, found: snapshot !== undefined })
          return delegateReadEvent(request, signal)
        }
        const total = snapshot.eventCount
        if (seq >= total && queryErrorCtor !== undefined && seq - total >= 1024) {
          // Far past the stored end no interrupted-turn closer reaches this seq;
          // answering directly avoids loading and cloning the whole log on a miss.
          throw new queryErrorCtor(
            `session "${request.sessionId}" has no event at seq ${String(seq)}`,
            'SESSION_QUERY_EVENT_NOT_FOUND',
          )
        }
        // A window reaching the stored end may include synthetic interrupted-turn
        // closers; let the official path compute those.
        if (seq >= total || seq + after >= total) {
          note('readEvent:tail-or-missing', seq)
          return delegateReadEvent(request, signal)
        }
        const startSeq = Math.max(0, seq - before)
        const endSeq = seq + after
        const handle = await persistence.open(request.sessionId, 'read', signal === undefined ? undefined : { signal })
        try {
          const result = await handle.read(startSeq, endSeq - startSeq + 1, signal === undefined ? undefined : { signal })
          const window = result.events
          if (isAborted(signal) || !isContiguousSlice(window, startSeq, endSeq)) {
            note('readEvent:window-shape', { startSeq, endSeq, len: window.length })
            return delegateReadEvent(request, signal)
          }
          const target = window[seq - startSeq]
          if (target === undefined || target.seq !== seq) {
            note('readEvent:target-mismatch', { seq, got: target?.seq })
            return delegateReadEvent(request, signal)
          }
          const targetSnapshot = snapshotSessionEvent(target)
          return {
            session: structuredClone(handle.header),
            inheritedEventCount: handle.inheritedEventCount,
            target: targetSnapshot,
            events: window.map(event => event.seq === seq ? targetSnapshot : snapshotSessionEvent(event)),
            startSeq,
            endSeq,
          }
        } finally {
          await handle.close().catch(() => undefined)
        }
      } catch (error: unknown) {
        if (queryErrorCtor !== undefined && error instanceof queryErrorCtor) throw error
        note('readEvent', error)
        // Cancellation must surface with the official query taxonomy.
        return delegateReadEvent(request, signal)
      }
    }

    // ---- coalesced, batched cold observations ----
    const cache = new Map<string, ColdPreparedEntry>()
    const inflight = new Map<string, Promise<ColdPreparedEntry | undefined>>()
    const persistenceIdentity = (persistence as unknown as { identity?: unknown }).identity
    const evictBeyondCapacity = (keep?: ColdPreparedEntry): void => {
      if (cache.size <= preparedCacheSize) return
      for (const [id, candidate] of cache) {
        if (cache.size <= preparedCacheSize) return
        if (candidate === keep || candidate.refs > 0) continue
        cache.delete(id)
      }
    }
    const makeLease = (
      entry: ColdPreparedEntry,
      projections: ProjectionSnapshotLike | undefined,
    ): Record<string | symbol, unknown> => {
      entry.refs += 1
      let disposed = false
      return {
        source: 'prepared',
        header: entry.data.header,
        inheritedEventCount: entry.data.inheritedEventCount,
        persistedEventCount: entry.persistedEventCount,
        events: entry.events,
        cursor: entry.events.at(-1)?.seq ?? -1,
        revision: entry.revision,
        ...(projections === undefined ? {} : { projections }),
        data: entry.data,
        retain: () => {
          if (disposed) throw new Error(`session observation "${entry.sessionId}" is disposed`)
          return makeLease(entry, projections)
        },
        [Symbol.dispose]: () => {
          if (disposed) return
          disposed = true
          entry.refs -= 1
          evictBeyondCapacity()
        },
      }
    }
    const loadEntry = async (
      sessionId: SessionId,
      revision: unknown,
      signal: AbortSignal | undefined,
    ): Promise<ColdPreparedEntry | undefined> => {
      const service = queryCtx.get('sessionData') as unknown as SessionDataServiceLike | undefined
      if (service === undefined || typeof service.open !== 'function') {
        note('observeSession:no-session-data', undefined)
        return undefined
      }
      const data = await service.open(sessionId, signal === undefined ? { mode: 'read' } : { mode: 'read', signal })
      if (liveSession(sessionId) !== undefined || isAborted(signal)) return undefined
      if (data === null || typeof data !== 'object') return undefined
      const candidate = data as Partial<ReadonlyDataLike>
      if (typeof candidate.snapshotEvents !== 'function' || candidate.header === undefined
        || typeof candidate.inheritedEventCount !== 'number') return undefined
      const readonly = candidate as ReadonlyDataLike
      const events = readonly.snapshotEvents()
      if (!Array.isArray(events)) return undefined
      const persisted = (readonly as { persistedEventCount?: unknown }).persistedEventCount
      const persistedEventCount = SessionLogOffset(typeof persisted === 'number' ? persisted : readonly.seq)
      const entry: ColdPreparedEntry = {
        sessionId,
        revision,
        persistenceIdentity,
        data: readonly,
        events,
        persistedEventCount,
        refs: 0,
        projections: undefined,
        projectionsPromise: undefined,
      }
      cache.set(sessionId, entry)
      // Keep the entry about to be leased even when `preparedCacheSize` is 0;
      // releasing its last lease evicts it.
      evictBeyondCapacity(entry)
      return entry
    }
    const wrappedObserveSession = async (
      sessionId: SessionId,
      observeOptions?: { readonly signal?: AbortSignal; readonly projectionMode?: 'all' | 'none' },
    ): Promise<unknown> => {
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return delegateObserveSession(sessionId, observeOptions)
      }
      const projectionMode = observeOptions?.projectionMode ?? 'all'
      if (projectionMode !== 'all' && projectionMode !== 'none') {
        return delegateObserveSession(sessionId, observeOptions)
      }
      const signal = observeOptions?.signal
      if (isAborted(signal)) return delegateObserveSession(sessionId, observeOptions)
      if (liveSession(sessionId) !== undefined) return delegateObserveSession(sessionId, observeOptions)
      try {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          if (isAborted(signal) || liveSession(sessionId) !== undefined) {
            return delegateObserveSession(sessionId, observeOptions)
          }
          const snapshot = await persistence.stat(
            sessionId,
            signal === undefined ? undefined : { signal },
          )
          if (snapshot === undefined || snapshot.header.id !== sessionId
            || snapshot.formatStatus !== 'current'
            || snapshot.location?.kind !== 'sqlite'
            || typeof snapshot.eventCount !== 'number' || !Number.isSafeInteger(snapshot.eventCount)
            || snapshot.eventCount < minColdEvents) {
            note('observeSession:stat-ineligible', { eventCount: snapshot?.eventCount, kind: snapshot?.location?.kind })
            return delegateObserveSession(sessionId, observeOptions)
          }
          const cached = cache.get(sessionId)
          if (cached !== undefined
            && (cached.revision !== snapshot.revision || cached.persistenceIdentity !== persistenceIdentity)) {
            if (cached.refs === 0) cache.delete(sessionId)
          }
          const entry = cache.get(sessionId)
          if (entry !== undefined
            && entry.revision === snapshot.revision
            && entry.persistenceIdentity === persistenceIdentity) {
            cache.delete(sessionId)
            cache.set(sessionId, entry)
            if (projectionMode === 'none') return makeLease(entry, undefined)
            if (entry.projections !== undefined) return makeLease(entry, entry.projections)
            let pending = entry.projectionsPromise
            if (pending === undefined) {
              const projectionsService = queryCtx.get('sessionProjections') as unknown as ProjectionRegistryLike | undefined
              pending = batchedProjectionSnapshot(projectionsService, entry.data, signal, queryCtx.get('sessionData'))
              entry.projectionsPromise = pending
              const clear = (): void => {
                if (entry.projectionsPromise === pending) entry.projectionsPromise = undefined
              }
              pending.then(clear, clear)
            }
            let computed: ProjectionSnapshotLike | undefined
            try {
              computed = await pending
            } catch (error: unknown) {
              note('observeSession:projections', error)
              return delegateObserveSession(sessionId, observeOptions)
            }
            if (computed === undefined || 'error' in computed) {
              note('observeSession:projections-shape', computed)
              return delegateObserveSession(sessionId, observeOptions)
            }
            entry.projections = computed
            return makeLease(entry, computed)
          }
          const existing = inflight.get(sessionId)
          if (existing !== undefined) {
            try { await existing } catch { /* re-stat and fall back on the next iteration */ }
            continue
          }
          const loading = loadEntry(sessionId, snapshot.revision, signal)
          inflight.set(sessionId, loading)
          const clearInflight = (): void => {
            if (inflight.get(sessionId) === loading) inflight.delete(sessionId)
          }
          loading.then(clearInflight, clearInflight)
          const loaded = await loading
          if (loaded === undefined) {
            note('observeSession:load-declined', undefined)
            return delegateObserveSession(sessionId, observeOptions)
          }
        }
        note('observeSession:attempts-exhausted', undefined)
        return delegateObserveSession(sessionId, observeOptions)
      } catch (error: unknown) {
        note('observeSession', error)
        return delegateObserveSession(sessionId, observeOptions)
      }
    }

    query.readEvent = wrappedReadEvent
    query.observeSession = wrappedObserveSession
    // Drop a cold preparation as soon as its session becomes live so both the
    // cold event array and the live Session are never retained together.
    const dropOnCreated = (session: { readonly id?: unknown } | undefined): void => {
      if (typeof session?.id === 'string') cache.delete(session.id)
    }
    const removeCreatedListener = (queryCtx as unknown as {
      on(name: string, listener: (session: { readonly id?: unknown }) => void, options?: { readonly global?: boolean }): () => void
    }).on('session/created', dropOnCreated, { global: true })
    queryCtx.effect(() => () => {
      removeCreatedListener()
      inflight.clear()
      cache.clear()
      if (query.readEvent === wrappedReadEvent) query.readEvent = originalReadEvent
      if (query.observeSession === wrappedObserveSession) query.observeSession = originalObserveSession
    }, 'session-read-window: query service')
  })

  ctx.inject(['sessionController', 'sessionPersistence'], (controllerCtx) => {
    const controller = controllerCtx.get('sessionController') as unknown as SessionControllerShape | undefined
    const history = controller?.historyController as unknown as HistoryControllerShape | undefined
    const persistence = controllerCtx.get('sessionPersistence') as unknown as SessionPersistence | undefined
    if (history === undefined || persistence === undefined || typeof history.events !== 'function') return
    const originalEvents = history.events
    const pageReader = options.readColdHistoryPage

    const coldPage = async (request: unknown, signal?: AbortSignal): Promise<unknown> => {
      const delegate = (): Promise<unknown> => Reflect.apply(originalEvents, history, [request, signal]) as Promise<unknown>
      if (pageReader === undefined) return delegate()
      if (request === null || typeof request !== 'object') return delegate()
      const record = request as PageRequestLike & { readonly address?: { readonly kind?: unknown; readonly sessionId?: unknown } }
      const address = record.address
      if (address === undefined || address.kind !== 'session' || typeof address.sessionId !== 'string') return delegate()
      const sessionId = address.sessionId as SessionId
      const spec = normalizePageRequest(record)
      if (spec === undefined || isAborted(signal)) return delegate()
      const sessions = controllerCtx.get('sessions') as { get(id: string): unknown } | undefined
      if (sessions?.get(sessionId) !== undefined) return delegate()
      // Behind a hybrid router a cataloged JSONL session must not be served from
      // a co-located SQLite copy; let the router pick its owning backend.
      const routedTo = (persistence as unknown as { routedTo?: (id: string) => string | undefined }).routedTo
      if (typeof routedTo === 'function' && routedTo.call(persistence, sessionId) === 'jsonl') return delegate()
      try {
        const raw = await pageReader(
          sessionId,
          {
            throughSeq: spec.throughSeq,
            beforeSeq: spec.beforeSeq,
            maxMessages: spec.maxMessages,
            turnWindow: spec.turnWindow,
            minEvents: minColdEvents,
          },
          signal,
        )
        if (raw === undefined) {
          note('historyEvents:reader-declined', { beforeSeq: spec.beforeSeq, throughSeq: spec.throughSeq })
          return delegate()
        }
        const end = Math.max(0, Math.min(raw.cursor + 1, spec.beforeSeq ?? raw.cursor + 1))
        if (!Number.isSafeInteger(raw.firstSeq) || raw.firstSeq < 0
          || raw.firstSeq + raw.lines.length !== end
          || raw.hasMore !== (raw.firstSeq > 0)) {
          note('historyEvents:page-bounds', { firstSeq: raw.firstSeq, n: raw.lines.length, end, hasMore: raw.hasMore })
          return delegate()
        }
        const events: SessionEvent[] = new Array(raw.lines.length)
        for (let index = 0; index < raw.lines.length; index += 1) {
          const parsed: unknown = JSON.parse(raw.lines[index] as string)
          if (parsed === null || typeof parsed !== 'object' || (parsed as { seq?: unknown }).seq !== raw.firstSeq + index) {
            note('historyEvents:line-seq', { index, firstSeq: raw.firstSeq })
            return delegate()
          }
          events[index] = parsed as SessionEvent
        }
        if (isAborted(signal)) return delegate()
        return {
          cursor: raw.cursor as SessionSeqCursor,
          records: events.map(event => ({ type: 'event' as const, event })),
          hasMore: raw.hasMore,
        }
      } catch (error: unknown) {
        note('historyEvents', error)
        // A pure read path can always be replayed by the official implementation;
        // it owns validation, closers, torn-tail detection, and error taxonomy.
        return delegate()
      }
    }

    history.events = coldPage
    controllerCtx.effect(() => () => {
      if (history.events === coldPage) history.events = originalEvents
    }, 'session-read-window: history controller')
  })
}
