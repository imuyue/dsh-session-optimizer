import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
import { SessionDatabase, ensureSessionDirectory, type ColdHistoryPageLines, type SqliteSettings } from '../src/database.ts'
import { databasePath } from '../src/format.ts'
import { InlineExecutor, assemblePaged } from '../src/executor.ts'
import { WorkerExecutor } from '../src/worker-client.ts'
import {
  batchedProjectionSnapshot,
  installSessionReadWindows,
  isContiguousSlice,
  normalizePageRequest,
  type SessionReadWindowOptions,
} from '../src/session-read-window.ts'

const SETTINGS: SqliteSettings = { journalMode: 'wal', synchronous: 'full', busyTimeoutMs: 5000, readOnly: true, repair: false }
const roots: string[] = []
const cleanup: Array<() => void | Promise<void>> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanup.splice(0).reverse()) await fn()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Independent reference of official `paginate` cut rules for differential checks. */
function referencePaginate(
  events: readonly SessionEvent[],
  beforeSeq: number | undefined,
  maxMessages: number,
  throughSeq: number,
  turnWindow?: { readonly minMessages: number; readonly minTurns: number },
): { cut: number; events: SessionEvent[]; hasMore: boolean } {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1)
  let count = 0
  let turns = 0
  let cut = 0
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = events[index] as SessionEvent
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns += 1
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = index
        break
      }
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    if ((event as { surfaceOp?: unknown }).surfaceOp !== 'append') continue
    count += 1
    let groupStart = event.seq
    for (const source of event.sourceEventSeqs ?? []) if (source < groupStart) groupStart = source
    if (count >= maxMessages) {
      cut = groupStart
      break
    }
  }
  return { cut, events: events.slice(cut, end), hasMore: cut > 0 }
}

interface StoreFixture {
  root: string
  id: ReturnType<typeof SessionId>
  path: string
  header: SessionHeader
  events: SessionEvent[]
}

async function makeStore(
  turns: number,
  options: { seal?: boolean; origin?: string; cwd?: string | undefined; compact?: boolean; extraTail?: (push: (e: object) => void) => void } = {},
): Promise<StoreFixture> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cold-window-'))
  roots.push(root)
  const id = SessionId('cold-window-test')
  const cwd = options.cwd === undefined && !('cwd' in options) ? join(root, 'work') : options.cwd
  const header: SessionHeader = {
    version: 4,
    id,
    createdAt: 1700000000000,
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.origin === undefined ? {} : { origin: options.origin as SessionHeader['origin'] }),
    isSeeded: false,
  } as SessionHeader
  const events: SessionEvent[] = []
  const push = (event: object): void => {
    events.push({ ...event, seq: events.length, time: 1700000000000 + events.length } as SessionEvent)
  }
  for (let turn = 1; turn <= turns; turn++) {
    push({ type: 'turn/start', data: { turn } })
    push({ type: 'user/message', surfaceOp: 'append', data: { id: `u${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `q${turn}` }] } })
    push({ type: 'assistant/message', surfaceOp: 'replace', sourceEventSeqs: [events.length - 1], data: { message: { id: `r${turn}`, role: 'assistant', content: [{ type: 'text', text: 'ignored' }] } } })
    push({ type: 'tool/call', data: { turn, name: 'noop' } })
    push({ type: 'assistant/message', surfaceOp: 'append', sourceEventSeqs: [events.length - 2, events.length], data: { turn, message: { id: `a${turn}`, role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'text', text: `a${turn}` }] }, stream: [] } })
    push({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
  }
  options.extraTail?.(push)
  const path = databasePath(root, header.cwd ?? join(root, 'work'), id)
  ensureSessionDirectory(dirname(path))
  const db = SessionDatabase.open(path, { ...SETTINGS, readOnly: false, seal: options.seal ?? true })
  try {
    db.appendImported(header, events, 0)
    db.markReady()
    if (options.compact !== false) db.compact()
    if (options.seal ?? true) db.reseal()
  } finally {
    db.close()
  }
  return { root, id, path, header, events }
}

async function flushEffects(): Promise<void> {
  await new Promise(resolve => { setTimeout(resolve, 30) })
}

function disposeLease(lease: unknown): void {
  const fn = (lease as { [key: symbol]: unknown })[Symbol.dispose as symbol]
  if (typeof fn === 'function') (fn as () => void).call(lease)
}

function makeQueryService(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    readEvent: vi.fn(async () => ({ official: 'readEvent' })),
    observeSession: vi.fn(async () => ({ official: 'observeSession' })),
    _readWindow: (name: 'before' | 'after', value: number | undefined): number => {
      if (value === undefined) return 0
      if (!Number.isInteger(value) || value < 0 || value > 50) {
        throw new SessionQueryError(`${name} must be an integer between 0 and 50`, 'SESSION_QUERY_INVALID_WINDOW')
      }
      return value
    },
    ...overrides,
  }
}

function coldStat(id: string, eventCount: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    header: { version: 4, id, createdAt: 1, cwd: '/work', isSeeded: false },
    formatStatus: 'current',
    location: { kind: 'sqlite', path: '/tmp/session.db' },
    eventCount,
    revision: 7,
    ...overrides,
  }
}

describe('normalizePageRequest and isContiguousSlice', () => {
  it('applies official defaults and rejects invalid bounds including null turnWindow', () => {
    expect(normalizePageRequest({})).toEqual({ throughSeq: undefined, beforeSeq: undefined, maxMessages: 50, turnWindow: undefined })
    expect(normalizePageRequest({ turnWindow: null }) as unknown).toBeUndefined()
    expect(normalizePageRequest({ maxMessages: 0 })).toBeUndefined()
    expect(normalizePageRequest({ beforeSeq: -1 })).toBeUndefined()
    expect(normalizePageRequest({ beforeSeq: -0 })).toBeUndefined()
    expect(normalizePageRequest({ throughSeq: -2 })).toBeUndefined()
    expect(normalizePageRequest({ maxMessages: 10, turnWindow: { minMessages: 11, minTurns: 1 } })).toBeUndefined()
    expect(normalizePageRequest({ turnWindow: { minMessages: 51, minTurns: 1 } })).toBeUndefined()
    expect(normalizePageRequest({ maxMessages: 20, turnWindow: { minMessages: 20, minTurns: 2 } })).toEqual({
      throughSeq: undefined,
      beforeSeq: undefined,
      maxMessages: 20,
      turnWindow: { minMessages: 20, minTurns: 2 },
    })
  })

  it('checks contiguous slices', () => {
    const events = [{ seq: 5 }, { seq: 6 }] as SessionEvent[]
    expect(isContiguousSlice(events, 5, 6)).toBe(true)
    expect(isContiguousSlice(events, 5, 7)).toBe(false)
    expect(isContiguousSlice([], 3, 2)).toBe(true)
  })
})

describe('SessionDatabase.readHistoryPage', () => {
  it('matches reference paginate cuts across a matrix of window arguments', async () => {
    const f = await makeStore(40, { seal: true, compact: true })
    const db = SessionDatabase.open(f.path, SETTINGS)
    try {
      const total = f.events.length
      let served = 0
      let comparisons = 0
      for (const beforeSeq of [undefined, 0, 1, 17, 90, total, total + 50]) {
        for (const throughSeq of [undefined, -1, 0, 25, total - 1]) {
          for (const maxMessages of [1, 3, 11, 200]) {
            for (const turnWindow of [undefined, { minMessages: 1, minTurns: 1 }, { minMessages: 2, minTurns: 3 }]) {
              const out = db.readHistoryPage({ beforeSeq, throughSeq, maxMessages, turnWindow, minEvents: 10 })
              comparisons += 1
              if (out === undefined) continue
              served += 1
              const cursor = throughSeq === undefined ? total - 1 : throughSeq === -1 ? -1 : throughSeq
              expect(out.headerId).toBe(f.id)
              expect(out.cursor).toBe(cursor)
              if (cursor > total - 1) {
                // Caller must see cutExceeds via official fallback.
                continue
              }
              const expected = referencePaginate(f.events, beforeSeq, maxMessages, cursor, turnWindow)
              const parsed = out.lines.map(line => JSON.parse(line) as SessionEvent)
              expect(parsed).toEqual(expected.events)
              expect(out.firstSeq).toBe(expected.cut)
              expect(out.hasMore).toBe(expected.hasMore)
              expect(out.firstSeq + out.lines.length).toBe(Math.max(0, Math.min(cursor + 1, beforeSeq ?? cursor + 1)))
            }
          }
        }
      }
      expect(comparisons).toBeGreaterThan(400)
      expect(served).toBeGreaterThan(comparisons * 0.9)
    } finally {
      db.close()
    }
  })

  it('walks to seq 0 through historyController.events with no gaps and no full-log read', async () => {
    const f = await makeStore(60, { seal: true, compact: true })
    const db = SessionDatabase.open(f.path, SETTINGS)
    const ctx = new Context()
    const query = makeQueryService()
    const historyEvents = vi.fn(async () => ({ official: 'history' }))
    const persistence = {
      stat: vi.fn(async () => coldStat(f.id, f.events.length)),
      readColdHistoryPage: async (_id: string, queryArgs: { maxMessages: number; beforeSeq?: number; throughSeq?: number; turnWindow?: { minMessages: number; minTurns: number } }, _signal?: AbortSignal) =>
        db.readHistoryPage({ ...queryArgs, minEvents: 10 }),
    }
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', persistence)
    ctx.provide('sessions', { get: () => undefined })
    ctx.provide('sessionController', { historyController: { events: historyEvents } })
    cleanup.push(async () => { await ctx.fiber.dispose(); db.close() })

    installSessionReadWindows(ctx, {
      enabled: true,
      minColdEvents: 10,
      preparedCacheSize: 2,
      queryErrorCtor: SessionQueryError,
      readColdHistoryPage: (_id, q, sig) => persistence.readColdHistoryPage(_id, q as { maxMessages: number }, sig) as Promise<ColdHistoryPageLines | undefined>,
    })
    await flushEffects()

    const collected: number[] = []
    let beforeSeq: number | undefined
    let pages = 0
    for (;;) {
      const page = await (ctx.get('sessionController') as { historyController: { events(r: unknown, s?: AbortSignal): Promise<{ cursor: number; records: Array<{ event: SessionEvent }>; hasMore: boolean }> } })
        .historyController.events({ address: { kind: 'session', sessionId: f.id }, maxMessages: 9, beforeSeq, turnWindow: { minMessages: 2, minTurns: 2 } }, undefined)
      pages += 1
      const pageSeqs = page.records.map(record => record.event.seq)
      for (let i = 1; i < pageSeqs.length; i += 1) expect(pageSeqs[i]).toBe((pageSeqs[i - 1] as number) + 1)
      // Like the client: prepend each older page to the front of the window.
      collected.unshift(...pageSeqs)
      if (!page.hasMore) break
      beforeSeq = pageSeqs[0]
      if (pages > 500) throw new Error('pagination did not terminate')
    }
    expect(historyEvents).not.toHaveBeenCalled()
    expect(collected).toEqual(Array.from({ length: f.events.length }, (_, i) => i))
    expect(pages).toBeGreaterThan(10)
  })

  it.each(['inline', 'worker'] as const)('serves executor readHistoryPage over %s transport', async kind => {
    const f = await makeStore(80, { seal: true, compact: true })
    const exec = kind === 'worker' ? new WorkerExecutor(1) : new InlineExecutor(1)
    cleanup.push(() => exec.close())
    expect(exec.readHistoryPage).toBeDefined()
    let beforeSeq: number | undefined
    const seen: number[] = []
    for (let pageNo = 0; pageNo < 200; pageNo += 1) {
      const out = await exec.readHistoryPage!(f.path, SETTINGS, { maxMessages: 10, beforeSeq, turnWindow: { minMessages: 2, minTurns: 2 } })
      expect(out).toBeDefined()
      const lines = out!.lines.map(l => JSON.parse(l) as SessionEvent)
      expect(lines[0]?.seq).toBe(out!.firstSeq)
      const cursor = out!.cursor
      const expected = referencePaginate(f.events, beforeSeq, 10, cursor, { minMessages: 2, minTurns: 2 })
      expect(lines).toEqual(expected.events)
      seen.unshift(...lines.map(e => e.seq))
      if (!out!.hasMore) break
      beforeSeq = out!.firstSeq
    }
    expect(seen).toEqual(f.events.map(e => e.seq))
  })

  it('assemblePaged yields macrotasks even when every page promise is already resolved', async () => {
    // Pre-build pages before starting the timer so serialization cost is outside the measurement.
    const total = 30_000
    const filler = 'x'.repeat(4000)
    const pageEvents = 2048
    const pages = new Map<number, { firstSeq: number; count: number; format: 'lines'; lines: string[] }>()
    for (let from = 0; from < total; from += pageEvents) {
      const to = Math.min(total, from + pageEvents)
      pages.set(from, { firstSeq: from, count: to - from, format: 'lines', lines: Array.from({ length: to - from }, (_, i) => JSON.stringify({ seq: from + i, type: 'tool/call', time: 1, data: { filler } })) })
    }
    const meta = { header: { version: 4, id: 'big', createdAt: 1 }, eventCount: total } as never
    let lastTick = Date.now()
    let maxGap = 0
    let ticks = 0
    const iv = setInterval(() => { const now = Date.now(); maxGap = Math.max(maxGap, now - lastTick); lastTick = now; ticks += 1 }, 10)
    try {
      await assemblePaged('/tmp/nonexistent.db', meta, (from) => Promise.resolve(pages.get(from)), undefined, pageEvents)
    } catch {
      // Synthetic tool/call payloads are intentionally minimal; stored-event validation at the end may reject them.
    } finally {
      clearInterval(iv)
    }
    expect(ticks).toBeGreaterThanOrEqual(2)
    expect(maxGap).toBeLessThan(200)
  })

  it('declines untrusted-seal, open-turn, subagent, cwd-less, and invalid queries', async () => {
    const staleSeal = await makeStore(10, { seal: true })
    // Append a small batch with sealing off: header count/revision moves past the
    // stored seal marker, so sliceIsTrusted() must refuse to vouch for the log.
    const extra = Array.from({ length: 5 }, (_, i) => ({ type: 'turn/start', seq: staleSeal.events.length + i, time: 1700000000500 + i, data: { turn: 100 + i } })) as SessionEvent[]
    const patcher = SessionDatabase.open(staleSeal.path, { ...SETTINGS, readOnly: false, seal: false })
    try {
      patcher.appendBatch(staleSeal.header, extra, true, 0)
    } finally {
      patcher.close()
    }
    const dbStale = SessionDatabase.open(staleSeal.path, SETTINGS)
    try {
      expect(dbStale.readHistoryPage({ maxMessages: 5 })).toBeUndefined()
    } finally {
      dbStale.close()
    }

    const openTurn = await makeStore(10, { seal: true, extraTail: push => push({ type: 'turn/start', data: { turn: 99 } }) })
    const dbOpen = SessionDatabase.open(openTurn.path, SETTINGS)
    try {
      expect(dbOpen.readHistoryPage({ maxMessages: 5 })).toBeUndefined()
    } finally {
      dbOpen.close()
    }

    const sub = await makeStore(10, { origin: 'subagent' })
    const dbSub = SessionDatabase.open(sub.path, SETTINGS)
    try {
      expect(dbSub.readHistoryPage({ maxMessages: 5 })).toBeUndefined()
    } finally {
      dbSub.close()
    }

    const noCwd = await makeStore(10, { cwd: undefined })
    const dbNoCwd = SessionDatabase.open(noCwd.path, SETTINGS)
    try {
      expect(dbNoCwd.readHistoryPage({ maxMessages: 5 })).toBeUndefined()
    } finally {
      dbNoCwd.close()
    }

    const f = await makeStore(10, { seal: true })
    const db = SessionDatabase.open(f.path, SETTINGS)
    try {
      expect(db.readHistoryPage({ maxMessages: 0 })).toBeUndefined()
      expect(db.readHistoryPage({ maxMessages: 5, beforeSeq: -1 })).toBeUndefined()
      expect(db.readHistoryPage({ maxMessages: 5, throughSeq: -2 })).toBeUndefined()
      expect(db.readHistoryPage({ maxMessages: 5, minEvents: 100000 })).toBeUndefined()
    } finally {
      db.close()
    }
  })
})

describe('sessionQuery.readEvent wrapper', () => {
  async function mount(opts: {
    statValue?: unknown
    live?: unknown
    readImpl?: (offset: number, length: number) => Promise<{ eventState: string; events: SessionEvent[] }>
    options?: Partial<SessionReadWindowOptions>
  } = {}) {
    const ctx = new Context()
    const query = makeQueryService()
    const originalReadEvent = query.readEvent
    const readCalls: Array<[number, number]> = []
    const close = vi.fn(async () => undefined)
    const handle = {
      header: { version: 4, id: 's1', createdAt: 1, cwd: '/w', isSeeded: false },
      inheritedEventCount: 0,
      read: vi.fn(async (offset: number, length: number) => {
        readCalls.push([offset, length])
        return opts.readImpl !== undefined ? opts.readImpl(offset, length) : { eventState: 'detached', events: [] }
      }),
      close,
    }
    const persistence = {
      stat: vi.fn(async () => opts.statValue),
      open: vi.fn(async () => handle),
    }
    const sessions = { get: vi.fn(() => opts.live) }
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', persistence)
    ctx.provide('sessions', sessions)
    installSessionReadWindows(ctx, {
      enabled: true,
      minColdEvents: 10,
      preparedCacheSize: 2,
      queryErrorCtor: SessionQueryError,
      ...opts.options,
    })
    cleanup.push(() => ctx.fiber.dispose())
    await flushEffects()
    return { ctx, query, originalReadEvent, persistence, sessions, handle, readCalls, close }
  }

  it('serves cold windows via bounded handle.read and never calls official readEvent', async () => {
    const events = Array.from({ length: 5000 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: { turn: seq } })) as SessionEvent[]
    const stat = coldStat('s1', 5000)
    const m = await mount({
      statValue: stat,
      readImpl: async (offset, length) => ({ eventState: 'detached', events: events.slice(offset, offset + length) }),
    })
    const res = await (m.query.readEvent as (r: unknown) => Promise<{ startSeq: number; endSeq: number; target: SessionEvent; events: SessionEvent[] }>)({ sessionId: 's1', seq: 1000, before: 3, after: 4 })
    expect(m.readCalls).toEqual([[997, 8]])
    expect(res.startSeq).toBe(997)
    expect(res.endSeq).toBe(1004)
    expect(res.events.map(e => e.seq)).toEqual([997, 998, 999, 1000, 1001, 1002, 1003, 1004])
    expect(res.events[3]).toBe(res.target)
    expect(res.target.seq).toBe(1000)
    expect(m.originalReadEvent).not.toHaveBeenCalled()
    expect(m.handle.close).toHaveBeenCalled()
    expect(m.persistence.open).toHaveBeenCalledTimes(1)
  })

  it('serves live windows via snapshotEvents and rejects far-missing seq without opening handle', async () => {
    const events = Array.from({ length: 3000 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: { turn: seq } })) as SessionEvent[]
    const live = {
      header: { version: 4, id: 's1', createdAt: 1, cwd: '/w', isSeeded: false },
      seq: 3000,
      inheritedEventCount: 0,
      snapshotEvents: vi.fn((from: number, to: number) => events.slice(from, to)),
    }
    const m = await mount({ live })
    const res = await (m.query.readEvent as (r: unknown) => Promise<{ startSeq: number; endSeq: number; events: SessionEvent[] }>)({ sessionId: 's1', seq: 12, before: 2, after: 2 })
    expect(res.startSeq).toBe(10)
    expect(res.endSeq).toBe(14)
    expect(res.events.map(e => e.seq)).toEqual([10, 11, 12, 13, 14])
    expect(live.snapshotEvents).toHaveBeenCalledWith(10, 15)
    expect(m.persistence.open).not.toHaveBeenCalled()

    // Cold far-missing seq rejects without handle open.
    const coldM = await mount({ statValue: coldStat('s2', 3000) })
    await expect((coldM.query.readEvent as (r: unknown) => Promise<unknown>)({ sessionId: 's2', seq: 5000 })).rejects.toMatchObject({ code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
    expect(coldM.persistence.open).not.toHaveBeenCalled()
  })

  it('delegates tail-touching windows, non-SQLite stats, and invalid window bounds to official code', async () => {
    const official = vi.fn(async () => ({ official: true }))
    const events = Array.from({ length: 100 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: {} })) as SessionEvent[]
    const m = await mount({
      statValue: coldStat('s1', 100),
      readImpl: async (o, l) => ({ eventState: 'detached', events: events.slice(o, o + l) }),
    })
    // Replace captured original via a fresh install that records fallback calls.
    const ctx = new Context()
    const q = makeQueryService({ readEvent: official })
    const p = { stat: vi.fn(async () => coldStat('s1', 100)), open: m.persistence.open }
    ctx.provide('sessionQuery', q)
    ctx.provide('sessionPersistence', p)
    ctx.provide('sessions', { get: () => undefined })
    installSessionReadWindows(ctx, { enabled: true, minColdEvents: 10, preparedCacheSize: 1, queryErrorCtor: SessionQueryError })
    cleanup.push(() => ctx.fiber.dispose())
    await flushEffects()
    const call = q.readEvent as unknown as (r: unknown, s?: AbortSignal) => Promise<unknown>

    // Window reaches stored end: official closers may apply.
    expect(await call({ sessionId: 's1', seq: 99, after: 5 })).toEqual({ official: true })
    expect(official).toHaveBeenCalledTimes(1)

    // Invalid window surfaces official code.
    await expect(call({ sessionId: 's1', seq: 10, before: 999 })).rejects.toMatchObject({ code: 'SESSION_QUERY_INVALID_WINDOW' })

    // Non-SQLite store falls back.
    p.stat.mockResolvedValueOnce(coldStat('s1', 100, { location: { kind: 'jsonl' } }) as never)
    expect(await call({ sessionId: 's1', seq: 10, before: 2, after: 2 })).toEqual({ official: true })
  })

  it('is not installed when coldWindowReads is disabled and restores methods on dispose', async () => {
    const ctx = new Context()
    const query = makeQueryService()
    const origRead = query.readEvent
    const origObs = query.observeSession
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', { stat: async () => undefined })
    installSessionReadWindows(ctx, { enabled: false, minColdEvents: 10, preparedCacheSize: 1 })
    await flushEffects()
    expect(query.readEvent).toBe(origRead)
    expect(query.observeSession).toBe(origObs)
    await ctx.fiber.dispose()

    const ctx2 = new Context()
    const query2 = makeQueryService()
    const origRead2 = query2.readEvent
    ctx2.provide('sessionQuery', query2)
    ctx2.provide('sessionPersistence', { stat: async () => undefined })
    installSessionReadWindows(ctx2, { enabled: true, minColdEvents: 10, preparedCacheSize: 1 })
    await flushEffects()
    expect(query2.readEvent).not.toBe(origRead2)
    await ctx2.fiber.dispose()
    expect(query2.readEvent).toBe(origRead2)
  })
})

describe('sessionQuery.observeSession wrapper', () => {
  it('coalesces concurrent cold opens, counts retain refs, and caches bounded observations', async () => {
    const ctx = new Context()
    const events = Array.from({ length: 5000 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: { turn: seq } })) as SessionEvent[]
    const fakeData = {
      header: { version: 4, id: 's1', createdAt: 1, cwd: '/w', isSeeded: false },
      inheritedEventCount: 0,
      seq: events.length,
      persistedEventCount: events.length,
      snapshotEvents: () => events,
    }
    const open = vi.fn(async () => {
      await new Promise(resolve => { setTimeout(resolve, 20) })
      return fakeData
    })
    const officialObserve = vi.fn(async () => ({ official: true }))
    const query = makeQueryService({ observeSession: officialObserve })
    const persistence = { stat: vi.fn(async () => coldStat('s1', 5000)) }
    const sessions = { get: vi.fn(() => undefined) }
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', persistence)
    ctx.provide('sessionData', { open })
    ctx.provide('sessionProjections', { getProjections: () => ({ asOfSeq: 4999, values: { k: 1 }, meta: {} }), viewCells: new Map() })
    ctx.provide('sessions', sessions)
    installSessionReadWindows(ctx, { enabled: true, minColdEvents: 100, preparedCacheSize: 2, queryErrorCtor: SessionQueryError })
    cleanup.push(() => ctx.fiber.dispose())
    await flushEffects()

    interface TestObservation {
      source: string
      cursor: number
      persistedEventCount: number
      events: readonly SessionEvent[]
      data?: { generation?: number }
      retain(): TestObservation
      [Symbol.dispose](): void
    }
    const observe = query.observeSession as unknown as (id: string, o?: { projectionMode?: 'all' | 'none'; signal?: AbortSignal }) => Promise<TestObservation>
    const leases = await Promise.all([observe('s1'), observe('s1'), observe('s1', { projectionMode: 'all' })])
    expect(open).toHaveBeenCalledTimes(1)
    expect(leases[0]?.source).toBe('prepared')
    expect(leases[0]?.cursor).toBe(4999)
    expect(leases[0]?.persistedEventCount).toBe(5000)
    expect(leases[0]?.events).toHaveLength(5000)
    expect(officialObserve).not.toHaveBeenCalled()

    // Cached follow-up does not reopen data.
    const lease4 = await observe('s1', { projectionMode: 'none' })
    expect(open).toHaveBeenCalledTimes(1)
    expect('projections' in (lease4 as object)).toBe(false)
    const retained = leases[0]!.retain()
    const retainedChild = retained.retain()
    disposeLease(retainedChild)
    // Dispose two leases; retained and one original still pin the entry.
    disposeLease(leases[0])
    disposeLease(leases[0]) // idempotent
    expect(() => leases[0]?.retain()).toThrow()
    disposeLease(retained)
    disposeLease(lease4)
    disposeLease(leases[1])
    disposeLease(leases[2])

    // Once session becomes live, observeSession delegates to official path.
    sessions.get.mockReturnValue({ id: 's1', seq: 10 } as never)
    expect(await observe('s1')).toEqual({ official: true })
    expect(officialObserve).toHaveBeenCalled()
  })

  it('drops cold cache entries on session/created and serves small logs via official observeSession', async () => {
    const ctx = new Context()
    const events = Array.from({ length: 5000 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: { turn: seq } })) as SessionEvent[]
    let generation = 0
    const open = vi.fn(async () => {
      generation += 1
      return { header: { id: 's1', version: 4, createdAt: 1, cwd: '/w', isSeeded: false }, inheritedEventCount: 0, seq: events.length, persistedEventCount: events.length, generation, snapshotEvents: () => events }
    })
    const officialObserve = vi.fn(async () => ({ official: true }))
    const query = makeQueryService({ observeSession: officialObserve })
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', { stat: vi.fn(async () => coldStat('s1', 5000)) })
    ctx.provide('sessionData', { open })
    ctx.provide('sessionProjections', { getProjections: () => ({ asOfSeq: 4999, values: {}, meta: {} }), viewCells: new Map() })
    ctx.provide('sessions', { get: () => undefined })
    installSessionReadWindows(ctx, { enabled: true, minColdEvents: 100, preparedCacheSize: 2, queryErrorCtor: SessionQueryError })
    cleanup.push(() => ctx.fiber.dispose())
    await flushEffects()

    interface CachedObservation {
      data: { generation: number }
      [Symbol.dispose](): void
    }
    const observe = query.observeSession as unknown as (id: string, o?: { projectionMode?: 'all' | 'none' }) => Promise<CachedObservation>
    const a = await observe('s1', { projectionMode: 'none' })
    expect(open).toHaveBeenCalledTimes(1)
    ;(ctx as unknown as { emit(name: string, payload: unknown): void }).emit('session/created', { id: 's1' })
    const b = await observe('s1', { projectionMode: 'none' })
    expect(open).toHaveBeenCalledTimes(2)
    expect(b.data.generation).not.toBe(a.data.generation)
    disposeLease(a)
    disposeLease(b)

    // Small log (below minColdEvents) delegates.
    const small = 'small-session'
    const statMock = ctx.get('sessionPersistence') as unknown as { stat: ReturnType<typeof vi.fn> }
    statMock.stat.mockResolvedValueOnce(coldStat(small, 50) as never)
    await observe(small)
    expect(officialObserve).toHaveBeenCalledWith(small, undefined)
  })

  it('supports preparedCacheSize 0 by coalescing in-flight loads without retaining after release', async () => {
    const ctx = new Context()
    const events = Array.from({ length: 200 }, (_, seq) => ({ seq, type: 'turn/start', time: seq, data: { turn: seq } })) as SessionEvent[]
    const open = vi.fn(async () => {
      await new Promise(resolve => { setTimeout(resolve, 10) })
      return { header: { id: 's0', version: 4, createdAt: 1, cwd: '/w', isSeeded: false }, inheritedEventCount: 0, seq: events.length, persistedEventCount: events.length, snapshotEvents: () => events }
    })
    const query = makeQueryService()
    ctx.provide('sessionQuery', query)
    ctx.provide('sessionPersistence', { stat: vi.fn(async () => coldStat('s0', 200)) })
    ctx.provide('sessionData', { open })
    ctx.provide('sessionProjections', { getProjections: () => ({ asOfSeq: 199, values: {}, meta: {} }), viewCells: new Map() })
    ctx.provide('sessions', { get: () => undefined })
    installSessionReadWindows(ctx, { enabled: true, minColdEvents: 10, preparedCacheSize: 0, queryErrorCtor: SessionQueryError })
    cleanup.push(() => ctx.fiber.dispose())
    await flushEffects()

    interface Lease { [Symbol.dispose](): void }
    const observe = query.observeSession as unknown as (id: string) => Promise<Lease>
    const leases = await Promise.all([observe('s0'), observe('s0'), observe('s0')])
    expect(open).toHaveBeenCalledTimes(1)
    for (const lease of leases) disposeLease(lease)
    // After every lease releases with capacity 0, next observation reloads.
    const again = await observe('s0')
    expect(open).toHaveBeenCalledTimes(2)
    disposeLease(again)
  })
})

describe('batchedProjectionSnapshot with state registry pre-fold', () => {
  it('produces the exact official fold result while yielding timers during a heavy quadratic fold', async () => {
    // Build a realistic SessionStateRegistry-shaped object: entries -> { def, cells: WeakMap, refs }.
    const N = 3000
    const events = Array.from({ length: N }, (_, seq) => ({
      seq,
      type: seq % 5 === 0 ? 'assistant/message' : 'turn/start',
      time: seq,
      ...(seq % 5 === 0 ? { surfaceOp: 'append', data: { message: { id: `m${seq}` } } } : { data: { turn: seq } }),
    })) as SessionEvent[]
    const slowDef = {
      init: () => ({ targets: [] as string[], sum: 0 }),
      apply: (state: { targets: string[]; sum: number }, event: SessionEvent) => {
        if (event.type !== 'assistant/message') return state
        // Simulate O(N^2) work like messageFeedback's array spread.
        const id = (event as unknown as { data: { message: { id: string } } }).data.message.id
        const start = performance.now()
        while (performance.now() - start < 0.4) { /* busy */ }
        return { targets: [...state.targets, id], sum: state.sum + event.seq }
      },
    }
    const fastDef = {
      init: () => 0,
      apply: (state: number, event: SessionEvent) => state + event.seq,
    }
    interface MockCell { state: unknown; observedSeq: number; failure?: { error: unknown } }
    interface MockStateDef { init(h: unknown, iec: number): unknown; apply(s: unknown, e: SessionEvent): unknown }
    const cellsA = new WeakMap<object, MockCell>()
    const cellsB = new WeakMap<object, MockCell>()
    const entries = new Map<string, { def: MockStateDef; cells: WeakMap<object, MockCell>; refs: number }>([
      ['slowUnit', { def: slowDef as MockStateDef, cells: cellsA, refs: 1 }],
      ['fastUnit', { def: fastDef as MockStateDef, cells: cellsB, refs: 1 }],
    ])
    const stateService = { states: { entries } }

    const makeData = () => {
      const d = {
        header: { id: 'x', version: 4, createdAt: 1 },
        inheritedEventCount: 0,
        seq: events.length,
        snapshotEvents: () => events,
        getState(key: string) {
          const entry = entries.get(key)
          if (entry === undefined) return undefined
          const view = d
          let cell = entry.cells.get(view)
          if (cell === undefined) {
            let state: unknown = entry.def.init(d.header, d.inheritedEventCount)
            let observedSeq = -1
            for (const e of events) { state = entry.def.apply(state, e); observedSeq = e.seq }
            cell = { state, observedSeq }
            entry.cells.set(view, cell)
          } else if (cell.failure === undefined && cell.observedSeq < d.seq - 1) {
            for (let seq = cell.observedSeq + 1; seq < d.seq; seq++) {
              try { cell = { state: entry.def.apply(cell.state, events[seq]!), observedSeq: seq }; entry.cells.set(view, cell) }
              catch (error) { cell = { state: cell.state, observedSeq: cell.observedSeq, failure: { error } }; entry.cells.set(view, cell); break }
            }
          }
          const current = entry.cells.get(view)!
          return { value: current.state, meta: { seq: current.observedSeq, error: current.failure !== undefined }, error: current.failure?.error }
        },
      }
      return d
    }

    const viewCells = new Map([
      ['slowUnit', { refs: 1, def: { key: 'slowUnit', stateVersion: 1, view: (s: unknown) => s } }],
      ['fastUnit', { refs: 1, def: { key: 'fastUnit', stateVersion: 1, view: (s: unknown) => s } }],
    ])
    const projections = {
      viewCells,
      getProjections(subject: unknown, keys?: readonly string[]) {
        const data = subject as ReturnType<typeof makeData>
        const values: Record<string, unknown> = {}
        const meta: Record<string, unknown> = {}
        const selected = keys === undefined ? undefined : new Set(keys)
        for (const [key, reg] of viewCells) {
          if (selected !== undefined && !selected.has(key)) continue
          const entry = data.getState(key)
          if (entry === undefined) continue
          meta[key] = { ...entry.meta, stateVersion: reg.def.stateVersion }
          values[key] = reg.def.view(entry.value)
        }
        return { asOfSeq: data.seq - 1, values, meta }
      },
    }

    let timerTicks = 0
    let lastTick = Date.now()
    let maxTickGap = 0
    const iv = setInterval(() => { const now = Date.now(); maxTickGap = Math.max(maxTickGap, now - lastTick); lastTick = now; timerTicks += 1 }, 10)
    const dataA = makeData()
    const snapA = await batchedProjectionSnapshot(projections, dataA, undefined, stateService)
    clearInterval(iv)
    const snapB = projections.getProjections(makeData())

    expect(snapA).toBeDefined()
    expect(snapA?.asOfSeq).toBe(snapB.asOfSeq)
    expect(snapA?.values).toEqual(snapB.values)
    expect(snapA?.meta).toEqual(snapB.meta)
    expect(timerTicks).toBeGreaterThan(3)
    expect(maxTickGap).toBeLessThan(200)
  })
})
