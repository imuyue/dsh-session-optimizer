import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import {
  SessionAlreadyOwnedError,
  SessionPersistenceNotFoundError,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { afterEach, describe, expect, it } from 'vitest'
import * as Backend from '../src/index.ts'
import { catalogPath } from '../src/catalog.ts'
import { databasePath, DELETION_RESIDUE_INFIX, encodeSegment } from '../src/format.ts'
import { detachMigrationJournal } from '../src/migrate.ts'
import { scanSessions } from '../src/storage.ts'

const contexts: Context[] = []
const bases: string[] = []
const CWD = '/work/dsh04'

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose().catch(() => undefined)
  await detachMigrationJournal()
  for (const base of bases.splice(0)) await rm(base, { recursive: true, force: true })
})

function headerOf(id: string, seeded = false): SessionHeader {
  return {
    version: 4,
    id: SessionId(id),
    createdAt: 1_700_000_000_000,
    cwd: CWD,
    isSeeded: seeded,
    delegationDepth: 0,
  }
}

function turn(startingAt: number): SessionEvent[] {
  const number = (startingAt >> 1) + 1
  return [
    { type: 'turn/start', seq: startingAt, time: 1_700_000_000_000 + startingAt, data: { turn: number } },
    { type: 'turn/end', seq: startingAt + 1, time: 1_700_000_000_001 + startingAt, data: { turn: number, reason: { kind: 'completed' } } },
  ] as unknown as SessionEvent[]
}

function marker(seq: number): SessionEvent {
  return { type: 'session/end-seed', seq, time: 1_700_000_000_000 + seq, data: { inherited: true } } as unknown as SessionEvent
}

function parentLog(): SessionEvent[] {
  return [...turn(0), ...turn(2)]
}

async function mountSqlite(root: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Backend, { root, storageThread: 'inline', warmupSessions: 0 })
  contexts.push(ctx)
  return ctx
}

async function mountHybrid(fixture: { base: string; sqliteRoot: string; jsonlRoot: string; stateDirectory: string }, overrides: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Backend, {
    root: fixture.sqliteRoot,
    jsonlRoot: fixture.jsonlRoot,
    stateDirectory: fixture.stateDirectory,
    hybrid: true,
    newSessionBackend: 'sqlite',
    storageThread: 'inline',
    warmupSessions: 0,
    ...overrides,
  })
  contexts.push(ctx)
  return ctx
}

async function seedJsonl(root: string, id: string, events: readonly SessionEvent[]): Promise<void> {
  const ctx = new Context()
  try {
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    const handle = await ctx.sessionPersistence.create(headerOf(id), {})
    await handle.append([...events])
    await handle.flush()
    await handle.close()
  } finally {
    await ctx.fiber.dispose()
  }
}

async function seedSqlite(root: string, id: string, events: readonly SessionEvent[]): Promise<void> {
  const ctx = await mountSqlite(root)
  try {
    const handle = await ctx.sessionPersistence.create(headerOf(id), {})
    await handle.append([...events])
    await handle.flush()
    await handle.close()
  } finally {
    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
  }
}

async function newFixture(baseName: string): Promise<{ base: string; sqliteRoot: string; jsonlRoot: string; stateDirectory: string }> {
  const base = await mkdtemp(join(tmpdir(), baseName))
  bases.push(base)
  return {
    base,
    sqliteRoot: join(base, 'sessions-sqlite'),
    jsonlRoot: join(base, 'sessions-jsonl'),
    stateDirectory: join(base, 'state'),
  }
}

describe('0.4 SessionPersistence capabilities and deletion', () => {
  it('reserves, blocks concurrent writers, releases without deleting, and deletes with residue cleanup', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-delete-'))
    bases.push(base)
    const root = join(base, 'custom-sqlite')
    const ctx = await mountSqlite(root)
    const persistence = ctx.sessionPersistence

    expect(persistence.capabilities()).toEqual({ delete: true })
    expect((persistence as { persistenceId?: string }).persistenceId).toBe(JSON.stringify(['sqlite', root]))

    const first = await persistence.create(headerOf('s-a'))
    await first.append(turn(0))
    await first.flush()
    await first.close()
    const second = await persistence.create(headerOf('s-b'))
    await second.append(turn(0))
    await second.flush()
    await second.close()

    // An active writer in this process refuses a deletion reservation.
    const writer = await persistence.open(SessionId('s-b'), 'write')
    await expect(persistence.reserveDeletion(SessionId('s-b'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await writer.close()

    const reservation = await persistence.reserveDeletion(SessionId('s-a'))
    // While held: write opens are refused, reads/stat/list keep working.
    await expect(persistence.open(SessionId('s-a'), 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(persistence.reserveDeletion(SessionId('s-a'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await expect(persistence.create(headerOf('s-a'))).rejects.toThrow()
    expect((await persistence.stat(SessionId('s-a')))?.header.id).toBe('s-a')
    const reader = await persistence.open(SessionId('s-a'), 'read')
    expect((await reader.read(0)).events).toHaveLength(2)
    await reader.close()
    expect((await persistence.list()).map(snapshot => String(snapshot.header.id))).toContain('s-a')

    // Release without delete keeps the session intact and writable again.
    await reservation.release()
    await reservation.release()
    const reopened = await persistence.open(SessionId('s-a'), 'write')
    await reopened.close()

    const doomed = await persistence.reserveDeletion(SessionId('s-a'))
    await doomed.delete()
    expect(await persistence.stat(SessionId('s-a'))).toBeUndefined()
    expect((await persistence.list()).map(snapshot => String(snapshot.header.id))).not.toContain('s-a')
    await expect(persistence.open(SessionId('s-a'), 'read')).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)
    await expect(doomed.delete()).rejects.toThrow('already deleted')
    await doomed.release()
    const deletedDir = dirname(databasePath(root, CWD, SessionId('s-a')))
    expect(existsSync(deletedDir)).toBe(false)
    expect((await scanSessions(root)).some(entry => entry.path === databasePath(root, CWD, SessionId('s-a')))).toBe(false)

    // Async disposal releases a reservation without deleting.
    const kept = await persistence.reserveDeletion(SessionId('s-b'))
    await kept[Symbol.asyncDispose]()
    const readable = await persistence.open(SessionId('s-b'), 'read')
    await readable.close()

    // An unstored id takes only an in-process claim; create is refused until release, delete removes nothing.
    const ghost = await persistence.reserveDeletion(SessionId('ghost'))
    await expect(persistence.create(headerOf('ghost'))).rejects.toThrow()
    await ghost.delete()
    const created = await persistence.create(headerOf('ghost'))
    await created.flush()
    await created.close()
    expect(await persistence.stat(SessionId('ghost'))).toBeDefined()

    // A pending created session holds the write slot, so it cannot be reserved.
    const pending = await persistence.create(headerOf('s-pending'))
    await expect(persistence.reserveDeletion(SessionId('s-pending'))).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
    await pending.close()
  })

  it('lets a damaged session directory be removed as the repair path', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-repair-delete-'))
    bases.push(base)
    const root = join(base, 'custom-sqlite')
    const ctx = await mountSqlite(root)
    const persistence = ctx.sessionPersistence
    const id = SessionId('damaged-session')
    const path = databasePath(root, CWD, id)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, 'not a sqlite database')

    const reservation = await persistence.reserveDeletion(id)
    await reservation.delete()
    expect(existsSync(dirname(path))).toBe(false)
    expect(await persistence.stat(id)).toBeUndefined()
  })

  it('skips deletion residue directories in listings', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-residue-'))
    bases.push(base)
    const root = join(base, 'custom-sqlite')
    const ctx = await mountSqlite(root)
    const parent = dirname(databasePath(root, CWD, SessionId('residue-session')))
    const residue = join(dirname(parent), `${encodeSegment('residue-session')}${DELETION_RESIDUE_INFIX}deadbeef`)
    await mkdir(residue, { recursive: true })
    await writeFile(join(residue, 'session.db'), 'residue')
    expect((await scanSessions(root)).some(entry => entry.directory.includes(DELETION_RESIDUE_INFIX))).toBe(false)
    expect(await ctx.sessionPersistence.list()).toEqual([])
  })

  it('reports durable writes through coalesced session-persistence/flush notifications', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-flush-'))
    bases.push(base)
    const root = join(base, 'custom-sqlite')
    const ctx = await mountSqlite(root)
    const batches: Array<readonly SessionId[]> = []
    ctx.on('session-persistence/flush', ids => { batches.push(ids) })
    const handle = await ctx.sessionPersistence.create(headerOf('flush-a'))
    await handle.append(turn(0))
    await handle.flush()
    ctx.sessionPersistence.drainFlushed()
    expect(batches.flat().map(String)).toContain('flush-a')
    await handle.close()
  })
})

describe('0.4 fork continuation contract', () => {
  it('copies the parent stored prefix after flushing its writer and appends the continuation', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-fork-'))
    bases.push(base)
    const ctx = await mountSqlite(join(base, 'custom-sqlite'))
    const persistence = ctx.sessionPersistence

    const parent = await persistence.create(headerOf('parent'))
    await parent.append(parentLog()) // buffered while the parent writer stays open
    const continuation = [marker(2), ...turn(3).slice(0, 1), { type: 'turn/end', seq: 4, time: 1_700_000_000_004, data: { turn: 2, reason: { kind: 'completed' } } } as unknown as SessionEvent]
    const child = await persistence.create(headerOf('child', true), {
      inheritedEventCount: 2 as never,
      parentSource: { sessionId: SessionId('parent'), endSeq: 2 as never, continuation },
    })
    expect(child.inheritedEventCount).toBe(2)
    const log = await child.read(0)
    expect(log.events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4])
    expect(log.events.map(event => event.type)).toEqual(['turn/start', 'turn/end', 'session/end-seed', 'turn/start', 'turn/end'])
    await child.close()
    await parent.close()
  })

  it('refuses mismatched seeded cuts, missing prefixes, non-contiguous continuations and missing parents', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-dsh04-fork-errors-'))
    bases.push(base)
    const ctx = await mountSqlite(join(base, 'custom-sqlite'))
    const persistence = ctx.sessionPersistence
    const parent = await persistence.create(headerOf('parent'))
    await parent.append(parentLog())
    await parent.flush()
    await parent.close()

    await expect(persistence.create(headerOf('cut-mismatch', true), {
      inheritedEventCount: 2 as never,
      parentSource: { sessionId: SessionId('parent'), endSeq: 3 as never, continuation: [] },
    })).rejects.toMatchObject({ name: 'HarnessError', code: 'SESSION_FORK_INHERITED_COUNT_MISMATCH' })

    await expect(persistence.create(headerOf('too-long', true), {
      inheritedEventCount: 5 as never,
      parentSource: { sessionId: SessionId('parent'), endSeq: 5 as never, continuation: [marker(5)] },
    })).rejects.toMatchObject({ name: 'HarnessError', code: 'SESSION_FORK_PREFIX_NOT_PERSISTED' })

    await expect(persistence.create(headerOf('bad-continuation', true), {
      inheritedEventCount: 2 as never,
      parentSource: { sessionId: SessionId('parent'), endSeq: 2 as never, continuation: [{ type: 'turn/start', seq: 9, time: 1, data: { turn: 1 } } as unknown as SessionEvent] },
    })).rejects.toThrow('append seq mismatch')

    await expect(persistence.create(headerOf('orphan', true), {
      inheritedEventCount: 1 as never,
      parentSource: { sessionId: SessionId('missing-parent'), endSeq: 1 as never, continuation: [marker(1)] },
    })).rejects.toBeInstanceOf(SessionPersistenceNotFoundError)

    // Failed creates leave no claim or stored artifact behind.
    const retry = await persistence.create(headerOf('orphan'))
    await retry.close()
  })
})

describe('0.4 hybrid routing: cross-backend forks, deletion and store identity', () => {
  it('creates a SQLite child from a JSONL parent by reading the parent prefix through the official member', async () => {
    const fixture = await newFixture('dso-dsh04-hybrid-fork-jsonl-')
    await seedJsonl(fixture.jsonlRoot, 'jsonl-parent', parentLog())
    const ctx = await mountHybrid(fixture, { newSessionBackend: 'sqlite' })
    const hybrid = ctx.sessionPersistence
    const continuation = [marker(2), ...turn(3)]
    const child = await hybrid.create(headerOf('sqlite-child', true), {
      inheritedEventCount: 2 as never,
      parentSource: { sessionId: SessionId('jsonl-parent'), endSeq: 2 as never, continuation },
    })
    const log = await child.read(0)
    expect(log.events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4])
    await child.close()
    expect((await hybrid.stat(SessionId('sqlite-child')))?.location?.kind).toBe('sqlite')
    const catalog = JSON.parse(await readFile(catalogPath(fixture.stateDirectory), 'utf8')) as { sessions: Record<string, { backend: string }> }
    expect(catalog.sessions['sqlite-child']?.backend).toBe('sqlite')
  })

  it('routes a fork of a SQLite parent to SQLite even when new sessions target JSONL', async () => {
    const fixture = await newFixture('dso-dsh04-hybrid-fork-sqlite-')
    await seedSqlite(fixture.sqliteRoot, 'sqlite-parent', parentLog())
    const ctx = await mountHybrid(fixture, { newSessionBackend: 'jsonl' })
    const hybrid = ctx.sessionPersistence
    const continuation = [marker(2), ...turn(3)]
    const child = await hybrid.create(headerOf('sqlite-fork-child', true), {
      inheritedEventCount: 2 as never,
      parentSource: { sessionId: SessionId('sqlite-parent'), endSeq: 2 as never, continuation },
    })
    const log = await child.read(0)
    expect(log.events.map(event => event.seq)).toEqual([0, 1, 2, 3, 4])
    await child.close()
    expect((await hybrid.stat(SessionId('sqlite-fork-child')))?.location?.kind).toBe('sqlite')
    expect(await hybrid.stat(SessionId('sqlite-parent'))).toBeDefined()
  })

  it('delegates deletion to the owning member and forgets the catalog route', async () => {
    const fixture = await newFixture('dso-dsh04-hybrid-delete-')
    await seedJsonl(fixture.jsonlRoot, 'jsonl-delete', parentLog())
    const ctx = await mountHybrid(fixture, { newSessionBackend: 'sqlite' })
    const hybrid = ctx.sessionPersistence
    expect(hybrid.capabilities()).toEqual({ delete: true })
    expect(typeof (hybrid as { persistenceId?: string }).persistenceId).toBe('string')

    const sqliteHandle = await hybrid.create(headerOf('sqlite-delete'))
    await sqliteHandle.append(turn(0))
    await sqliteHandle.flush()
    await sqliteHandle.close()
    const sqliteReservation = await hybrid.reserveDeletion(SessionId('sqlite-delete'))
    await sqliteReservation.delete()
    expect(await hybrid.stat(SessionId('sqlite-delete'))).toBeUndefined()
    expect(existsSync(databasePath(fixture.sqliteRoot, CWD, SessionId('sqlite-delete')))).toBe(false)
    let catalog = JSON.parse(await readFile(catalogPath(fixture.stateDirectory), 'utf8')) as { sessions: Record<string, unknown> }
    expect(catalog.sessions['sqlite-delete']).toBeUndefined()

    const jsonlReservation = await hybrid.reserveDeletion(SessionId('jsonl-delete'))
    await jsonlReservation.delete()
    expect(await hybrid.stat(SessionId('jsonl-delete'))).toBeUndefined()
    catalog = JSON.parse(await readFile(catalogPath(fixture.stateDirectory), 'utf8')) as { sessions: Record<string, unknown> }
    expect(catalog.sessions['jsonl-delete']).toBeUndefined()

    const reloaded = await mountHybrid(fixture, { newSessionBackend: 'sqlite' })
    expect(await reloaded.sessionPersistence.stat(SessionId('sqlite-delete'))).toBeUndefined()
    expect(await reloaded.sessionPersistence.stat(SessionId('jsonl-delete'))).toBeUndefined()
  })

  it('drains coalesced flush notifications on the router and keeps a stable persistence identity', async () => {
    const fixture = await newFixture('dso-dsh04-hybrid-flush-')
    const ctx = await mountHybrid(fixture)
    const hybrid = ctx.sessionPersistence
    const firstId = (hybrid as { persistenceId?: string }).persistenceId
    expect(typeof firstId).toBe('string')
    const batches: Array<readonly SessionId[]> = []
    ctx.on('session-persistence/flush', ids => { batches.push(ids) })
    const handle = await hybrid.create(headerOf('hybrid-flush'))
    await handle.append(turn(0))
    await handle.flush()
    hybrid.drainFlushed()
    expect(batches.flat().map(String)).toContain('hybrid-flush')
    await handle.close()

    contexts.splice(contexts.indexOf(ctx), 1)
    await ctx.fiber.dispose()
    const remounted = await mountHybrid(fixture)
    expect((remounted.sessionPersistence as { persistenceId?: string }).persistenceId).toBe(firstId)
  })
})
