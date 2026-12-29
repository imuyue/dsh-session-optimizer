import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import { SessionAlreadyExistsError } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Backend from '../src/index.ts'
import { databasePath } from '../src/format.ts'
import { detachMigrationJournal } from '../src/migrate.ts'
import * as migrateModule from '../src/migrate.ts'
import { PAGE_TRANSFER_POLICY } from '../src/page-transfer.ts'
import { findJsonlArtifact, mountJsonl, releaseJsonlMount } from '../src/transfer.ts'

const bases: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose().catch(() => undefined)
  await detachMigrationJournal()
  await releaseJsonlMount('')
  Reflect.deleteProperty(globalThis, PAGE_TRANSFER_POLICY)
  for (const base of bases.splice(0)) await rm(base, { recursive: true, force: true })
})

async function seedJsonlSession(jsonlRoot: string, id: string, cwd: string): Promise<void> {
  const jsonl = await mountJsonl(jsonlRoot, 'jsonl.zstd')
  const header: SessionHeader = { version: 4, id: SessionId(id), createdAt: 1700000000000, cwd, isSeeded: false, delegationDepth: 0 } as SessionHeader
  const handle = await jsonl.persistence.create(header, {})
  await handle.append([
    { type: 'turn/start', seq: 0, time: 1700000000001, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: 1700000000002, surfaceOp: 'append', data: { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'old jsonl' }] } },
    { type: 'turn/end', seq: 2, time: 1700000000003, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as SessionEvent[])
  await handle.flush()
  await handle.close()
  await releaseJsonlMount(jsonlRoot)
}

async function writeTurnVia(persistence: { create(header: SessionHeader): Promise<{ append(e: readonly SessionEvent[]): Promise<void>; flush(): Promise<void>; close(): Promise<void> }> }, id: string, cwd: string): Promise<void> {
  const header = { version: 4, id: SessionId(id), createdAt: 1700000000000, cwd, isSeeded: false, delegationDepth: 0 } as SessionHeader
  const handle = await persistence.create(header)
  await handle.append([
    { type: 'turn/start', seq: 0, time: 1700000000001, data: { turn: 1 } },
    { type: 'turn/end', seq: 1, time: 1700000000002, data: { turn: 1, reason: { kind: 'completed' } } },
  ] as SessionEvent[])
  await handle.flush()
  await handle.close()
}

async function mountWithConsole(config: Record<string, unknown>): Promise<{ ctx: Context; routes: Map<string, { fetch(request: Request): Promise<Response> }>; settings: (body?: unknown) => Promise<{ status: number; json: any }> }> {
  const ctx = new Context()
  contexts.push(ctx)
  const routes = new Map<string, { fetch(request: Request): Promise<Response> }>()
  const fetchRegistry = {
    ctx,
    [Service.tracker]: { property: 'ctx' },
    register(route: { path: string; fetch(request: Request): Promise<Response> }) {
      routes.set(route.path, route)
      const dispose = async () => { if (routes.get(route.path) === route) routes.delete(route.path) }
      this.ctx.effect(() => dispose)
      return dispose
    },
  }
  ctx.provide('connection', { ctx, [Service.tracker]: { property: 'ctx' }, fetch: fetchRegistry })
  await ctx.plugin(Backend, config)
  await vi.waitFor(() => expect(routes.has('/api/session-optimizer/settings')).toBe(true), { timeout: 10_000 })
  const settings = async (body?: unknown): Promise<{ status: number; json: any }> => {
    const route = routes.get('/api/session-optimizer/settings')!
    const res = await route.fetch(new Request('http://host/api/session-optimizer/settings', body === undefined
      ? {}
      : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: res.status, json: await res.json() }
  }
  return { ctx, routes, settings }
}

describe('settings format switch between SQLite and JSONL', () => {
  it('unlocks JSONL on a 0.1.32-style patch (root only, sibling sessions dir) without migrating old JSONL sessions', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-format-switch-'))
    bases.push(base)
    const sqliteRoot = join(base, 'sessions-sqlite')
    const jsonlRoot = join(base, 'sessions')
    const cwd = join(base, 'work')
    await seedJsonlSession(jsonlRoot, 'legacy-jsonl-session', cwd)
    const legacyArtifact = await findJsonlArtifact(jsonlRoot, 'legacy-jsonl-session')
    expect(legacyArtifact).toBeDefined()

    // Even with the test-level automatic-migration override forced on, hybrid:false must not auto-migrate.
    const prevEnv = process.env.DSH_AUTO_MIGRATION_TEST
    process.env.DSH_AUTO_MIGRATION_TEST = '1'
    const autoSpy = vi.spyOn(migrateModule, 'startAutomaticMigration')
    try {
      const stateDirectory = join(base, 'state')
      const { ctx, settings } = await mountWithConsole({ root: sqliteRoot, stateDirectory, storageThread: 'inline', warmupSessions: 0, hybrid: false })
      expect(autoSpy).not.toHaveBeenCalled()

      // The pre-existing JSONL conversation is visible and readable, not hidden and not moved.
      const statBefore = await ctx.sessionPersistence.stat(SessionId('legacy-jsonl-session'))
      expect(statBefore?.location?.kind).toBe('jsonl')
      const listedBefore = await ctx.sessionPersistence.list()
      expect(listedBefore.some(s => String(s.header.id) === 'legacy-jsonl-session')).toBe(true)
      const openLegacy = await ctx.sessionPersistence.open(SessionId('legacy-jsonl-session'), 'read')
      const legacyEvents = await openLegacy.read(0)
      expect(legacyEvents.events.length).toBe(3)
      await openLegacy.close()
      expect(existsSync(databasePath(sqliteRoot, cwd, SessionId('legacy-jsonl-session')))).toBe(false)
      expect(await findJsonlArtifact(jsonlRoot, 'legacy-jsonl-session')).toBeDefined()

      // Settings offers both cards enabled: POST to jsonl is accepted, not a 400.
      const initial = await settings()
      expect(initial.status).toBe(200)
      expect(initial.json.formats).toEqual(['sqlite', 'jsonl'])
      expect(initial.json.preferences.format).toBe('sqlite')

      const toJsonl = await settings({ format: 'jsonl' })
      expect(toJsonl.status).toBe(200)
      expect(toJsonl.json.format).toBe('jsonl')

      await writeTurnVia(ctx.sessionPersistence, 'made-in-jsonl', cwd)
      expect(await findJsonlArtifact(jsonlRoot, 'made-in-jsonl')).toBeDefined()
      expect(existsSync(databasePath(sqliteRoot, cwd, SessionId('made-in-jsonl')))).toBe(false)

      // Switching the default for new sessions must not mint a duplicate id that SQLite already owns.
      await writeTurnVia(ctx.sessionPersistence, 'sqlite-owned-id', cwd)
      await expect(writeTurnVia(ctx.sessionPersistence, 'sqlite-owned-id', cwd)).rejects.toBeInstanceOf(SessionAlreadyExistsError)
      // Switch back to SQLite: a brand-new session lands in SQLite, earlier JSONL sessions stay put.
      await writeTurnVia(ctx.sessionPersistence, 'jsonl-owned-before-switch', cwd)
      const backToSqlite = await settings({ format: 'sqlite' })
      expect(backToSqlite.status).toBe(200)
      expect(backToSqlite.json.format).toBe('sqlite')
      await writeTurnVia(ctx.sessionPersistence, 'made-back-in-sqlite', cwd)

      expect(existsSync(databasePath(sqliteRoot, cwd, SessionId('made-back-in-sqlite')))).toBe(true)
      expect(await findJsonlArtifact(jsonlRoot, 'made-back-in-sqlite')).toBeUndefined()
      expect(await findJsonlArtifact(jsonlRoot, 'jsonl-owned-before-switch')).toBeDefined()
      expect(existsSync(databasePath(sqliteRoot, cwd, SessionId('jsonl-owned-before-switch')))).toBe(false)

      const allIds = (await ctx.sessionPersistence.list()).map(s => String(s.header.id))
      for (const expected of ['legacy-jsonl-session', 'made-in-jsonl', 'jsonl-owned-before-switch', 'made-back-in-sqlite']) {
        expect(allIds).toContain(expected)
      }

      // Restart: persisted choice survives; a saved 'jsonl' choice is also honoured rather than coerced to sqlite.
      await settings({ format: 'jsonl' })
      await ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(ctx), 1)
      const remounted = await mountWithConsole({ root: sqliteRoot, stateDirectory, storageThread: 'inline', warmupSessions: 0 })
      const afterRestart = await remounted.settings()
      expect(afterRestart.json.preferences.format).toBe('jsonl')
      expect(afterRestart.json.formats).toEqual(['sqlite', 'jsonl'])
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_AUTO_MIGRATION_TEST
      else process.env.DSH_AUTO_MIGRATION_TEST = prevEnv
    }
  })

  it('does not run automatic migration on hybrid:false + jsonlRoot while still switching formats, unlike hybrid:true', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-hybrid-flag-'))
    bases.push(base)
    const jsonlRoot = join(base, 'jsonl-store')
    await seedJsonlSession(jsonlRoot, 'keep-in-jsonl', join(base, 'w'))
    const autoSpy = vi.spyOn(migrateModule, 'startAutomaticMigration')

    const prevEnv = process.env.DSH_AUTO_MIGRATION_TEST
    process.env.DSH_AUTO_MIGRATION_TEST = '1'
    try {
      const offMount = await mountWithConsole({
        root: join(base, 'sessions-sqlite'), jsonlRoot, stateDirectory: join(base, 'state-off'),
        hybrid: false, storageThread: 'inline', warmupSessions: 0,
      })
      expect(autoSpy).not.toHaveBeenCalled()
      const got = await offMount.settings()
      expect(got.json.formats).toEqual(['sqlite', 'jsonl'])
      expect((await offMount.ctx.sessionPersistence.stat(SessionId('keep-in-jsonl')))?.location?.kind).toBe('jsonl')
      await offMount.ctx.fiber.dispose()
      contexts.splice(contexts.indexOf(offMount.ctx), 1)

      // Control: an explicit hybrid:true mount calls startAutomaticMigration (spy intercepts).
      await mountWithConsole({
        root: join(base, 'sessions-sqlite'), jsonlRoot, stateDirectory: join(base, 'state-on'),
        hybrid: true, storageThread: 'inline', warmupSessions: 0,
      })
      expect(autoSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_AUTO_MIGRATION_TEST
      else process.env.DSH_AUTO_MIGRATION_TEST = prevEnv
    }
  })

  it('keeps pure standalone mount for non-standard custom roots without a JSONL root', async () => {
    const base = await mkdtemp(join(tmpdir(), 'dso-pure-standalone-'))
    bases.push(base)
    const { ctx, settings } = await mountWithConsole({ root: join(base, 'custom-sqlite-root'), storageThread: 'inline', warmupSessions: 0 })
    expect(ctx.sessionPersistence.name).toBe('session-persistence-optimizer')
    const got = await settings()
    expect(got.json.formats).toEqual(['sqlite'])
    const refused = await settings({ format: 'jsonl' })
    expect(refused.status).toBe(400)
  })
})
