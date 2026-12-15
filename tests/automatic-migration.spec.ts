import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent, type SessionHeader, type SessionOrigin } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, expect, it, vi } from 'vitest'
import * as SqliteSessionPersistence from '../src/index.ts'
import { SessionBackendCatalog } from '../src/catalog.ts'
import { detachMigrationJournal, startAutomaticMigration, type MigrationHost } from '../src/migrate.ts'
import { findJsonlArtifact, mountJsonl, releaseJsonlMount } from '../src/transfer.ts'

const bases: string[] = []
const contexts: Context[] = []
const roots: string[] = []
const visibleIds = new Set<string>()
const archivedIds = new Set<string>()
afterEach(async () => {
  await detachMigrationJournal()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) await releaseJsonlMount(root)
  for (const base of bases.splice(0)) await rm(base, { recursive: true, force: true })
  visibleIds.clear()
  archivedIds.clear()
  vi.useRealTimers()
})

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'dso-auto-migration-'))
  bases.push(base)
  const jsonlRoot = join(base, 'sessions-jsonl'), sqliteRoot = join(base, 'sessions-sqlite')
  roots.push(jsonlRoot)
  const jsonl = await mountJsonl(jsonlRoot, 'jsonl.zstd')
  const ctx = new Context()
  await ctx.plugin(SqliteSessionPersistence, { root: sqliteRoot, storageThread: 'inline', warmupSessions: 0 })
  contexts.push(ctx)
  const catalog = await SessionBackendCatalog.open(join(base, 'state'))
  const host: MigrationHost = {
    catalog,
    migrationSessionIds: async () => new Set([...visibleIds, ...archivedIds]),
    jsonl: { id: 'jsonl', root: jsonlRoot, persistence: jsonl.persistence, compression: 'zstd' },
    sqlite: { id: 'sqlite', root: sqliteRoot, persistence: ctx.sessionPersistence },
  }
  return { base, jsonlRoot, sqliteRoot, jsonl, ctx, catalog, host }
}

function header(id: string, cwd: string | undefined, origin?: SessionOrigin, parentSession?: string): SessionHeader {
  return {
    version: 4,
    id: SessionId(id),
    createdAt: 1_700_000_000_000,
    ...(cwd === undefined ? {} : { cwd }),
    ...(origin === undefined ? {} : { origin }),
    ...(parentSession === undefined ? {} : { parentSession: SessionId(parentSession) }),
    isSeeded: false,
    delegationDepth: 0,
  }
}
async function seed(persistence: SessionPersistence, id: string, cwd: string | undefined, origin?: SessionOrigin, parentSession?: string): Promise<void> {
  const handle = await persistence.create(header(id, cwd, origin, parentSession), {})
  try {
    const events = [
      { type: 'turn/start', seq: 0, time: 1_700_000_000_001, data: { turn: 1 } },
      { type: 'turn/end', seq: 1, time: 1_700_000_000_002, data: { turn: 1, reason: { kind: 'completed' } } },
    ] as unknown as SessionEvent[]
    await handle.append(events)
    await handle.flush()
  } finally { await handle.close() }
}
async function settled(job: ReturnType<typeof startAutomaticMigration>): Promise<void> {
  // The inflated scan plus 32 staged migrations can take tens of seconds on a
  // shared Windows runner; keep the assertion and leave ample deadline room.
  await vi.waitFor(() => expect(job.status).not.toBe('running'), { timeout: 90_000 })
}

it('migrates valid roots and subagent trees, then preserves wild sessions', async () => {
  const f = await fixture()
  const activeIds = Array.from({ length: 29 }, (_, i) => `active-${String(i + 1).padStart(2, '0')}`)
  for (const id of activeIds) {
    await seed(f.jsonl.persistence, id, f.base)
    visibleIds.add(id)
  }
  // Archived histories stay eligible even if their old header no longer has cwd.
  await seed(f.jsonl.persistence, 'archived-session', undefined)
  archivedIds.add('archived-session')
  await seed(f.jsonl.persistence, 'wild-no-cwd', undefined)
  // A child of a valid main session follows its parent even though it is not a
  // sidebar root. A child whose parent is not in DSH's identity set is a wild log.
  await seed(f.jsonl.persistence, 'child-of-active', f.base, 'subagent', 'active-01')
  await seed(f.jsonl.persistence, 'grandchild-of-active', f.base, 'subagent', 'child-of-active')
  await seed(f.jsonl.persistence, 'wild-subagent', f.base, 'subagent', 'missing-main')
  await mkdir(join(f.jsonlRoot, 'project', 'orphan-directory'), { recursive: true })
  await writeFile(join(f.jsonlRoot, 'project', 'orphan-directory', 'notes.txt'), 'not a DSH session')
  const wildArtifacts = await Promise.all(['wild-no-cwd', 'wild-subagent'].map(id => findJsonlArtifact(f.jsonlRoot, id)))
  expect(wildArtifacts.every(artifact => artifact !== undefined)).toBe(true)

  const persistence = f.jsonl.persistence
  const originalList = persistence.list.bind(persistence)
  const real = await originalList()
  const template = real[0]!
  const extras = Array.from({ length: 811 - real.length }, (_, i) => ({
    ...template,
    header: { ...template.header, id: SessionId(`wild-${String(i).padStart(4, '0')}`) },
  }))
  const inflated = new Proxy(persistence, {
    get(target, key, receiver) {
      if (key === 'list') return async (options?: Parameters<SessionPersistence['list']>[0]) => [...await originalList(options), ...extras]
      const value = Reflect.get(target, key, receiver) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as SessionPersistence
  const host: MigrationHost = { ...f.host, jsonl: { ...f.host.jsonl, persistence: inflated } }

  const job = startAutomaticMigration(host)
  await settled(job)

  expect(job.status).toBe('completed')
  expect(job.automatic).toBe(true)
  expect(job.progress).toMatchObject({ phase: 'converting', completed: 32, total: 32 })
  expect(job.scanSkipped).toBe(779)
  expect(job.report?.items.map(item => item.sourceSession).sort()).toEqual([...activeIds, 'archived-session', 'child-of-active', 'grandchild-of-active'].sort())
  expect(job.report?.items.filter(item => item.status === 'migrated')).toHaveLength(32)
  for (const id of [...activeIds, 'archived-session', 'child-of-active', 'grandchild-of-active']) {
    expect(await f.ctx.sessionPersistence.stat(SessionId(id))).toBeDefined()
    expect(await f.jsonl.persistence.stat(SessionId(id))).toBeUndefined()
  }
  expect(await f.ctx.sessionPersistence.stat(SessionId('wild-no-cwd'))).toBeUndefined()
  expect(await f.ctx.sessionPersistence.stat(SessionId('wild-subagent'))).toBeUndefined()
  // Wild means outside this profile's migration selection, not disposable:
  // the provider still holds both histories and their bytes stay on disk.
  expect(await f.jsonl.persistence.stat(SessionId('wild-no-cwd'))).toBeDefined()
  expect(await f.jsonl.persistence.stat(SessionId('wild-subagent'))).toBeDefined()
  for (const artifact of wildArtifacts) {
    expect(existsSync(artifact!.path)).toBe(true)
    expect(existsSync(dirname(artifact!.path))).toBe(true)
  }
  expect(await f.ctx.sessionPersistence.stat(SessionId('orphan-directory'))).toBeUndefined()
  expect(existsSync(join(f.jsonlRoot, 'project', 'orphan-directory', 'notes.txt'))).toBe(true)
  expect(existsSync(join(`${f.jsonlRoot}.replaced`, job.id))).toBe(true)
}, 120_000)

it('keeps an effective SQLite copy and wild sessions, and returns the same running job', async () => {
  const f = await fixture()
  await seed(f.jsonl.persistence, 'already-sqlite', f.base)
  visibleIds.add('already-sqlite')
  await seed(f.ctx.sessionPersistence, 'already-sqlite', f.base)
  f.catalog.route('already-sqlite', 'sqlite')
  await f.catalog.save()
  await seed(f.jsonl.persistence, 'wild-next-to-effective', f.base)

  const first = startAutomaticMigration(f.host)
  const second = startAutomaticMigration(f.host)
  expect(second).toBe(first)
  await settled(first)

  expect(first.status).toBe('completed')
  expect(first.report?.items).toEqual([])
  expect(first.scanSkipped).toBe(2)
  expect((await f.ctx.sessionPersistence.stat(SessionId('already-sqlite')))?.header.id).toBe('already-sqlite')
  expect(await f.jsonl.persistence.stat(SessionId('already-sqlite'))).toBeDefined()
  expect(await f.jsonl.persistence.stat(SessionId('wild-next-to-effective'))).toBeDefined()
  expect(await findJsonlArtifact(f.jsonlRoot, 'wild-next-to-effective')).toBeDefined()
  expect(await f.ctx.sessionPersistence.stat(SessionId('wild-next-to-effective'))).toBeUndefined()
})

it('keeps children of valid SQLite parents and archived subagents', async () => {
  const f = await fixture()
  await seed(f.ctx.sessionPersistence, 'parent-in-sqlite', f.base)
  f.catalog.route('parent-in-sqlite', 'sqlite')
  await f.catalog.save()
  visibleIds.add('parent-in-sqlite')
  await seed(f.jsonl.persistence, 'child-of-sqlite-parent', f.base, 'subagent', 'parent-in-sqlite')
  await seed(f.jsonl.persistence, 'archived-subagent', f.base, 'subagent', 'missing-main')
  archivedIds.add('archived-subagent')

  const job = startAutomaticMigration(f.host)
  await settled(job)

  expect(job.status).toBe('completed')
  expect(job.report?.items.map(item => item.sourceSession).sort()).toEqual(['archived-subagent', 'child-of-sqlite-parent'])
  for (const id of ['archived-subagent', 'child-of-sqlite-parent']) {
    expect(await f.ctx.sessionPersistence.stat(SessionId(id))).toBeDefined()
    expect(await f.jsonl.persistence.stat(SessionId(id))).toBeUndefined()
  }
})

it('preserves provider sessions when DSH reports no valid identities', async () => {
  const f = await fixture()
  await seed(f.jsonl.persistence, 'unowned-session', f.base)

  const job = startAutomaticMigration(f.host)
  await settled(job)

  expect(job.status).toBe('completed')
  expect(job.report?.items).toEqual([])
  expect(job.scanSkipped).toBe(1)
  expect(await f.jsonl.persistence.stat(SessionId('unowned-session'))).toBeDefined()
  expect(await findJsonlArtifact(f.jsonlRoot, 'unowned-session')).toBeDefined()
})

it('preserves provider sessions when the identity set belongs to a different root', async () => {
  const f = await fixture()
  await seed(f.jsonl.persistence, 'other-profile-session', f.base)
  // A normal profile has at least one visible identity, but none of its ids
  // exist in this JSONL root. A size-only guard would treat every log as wild.
  visibleIds.add('visible-in-another-root')

  const job = startAutomaticMigration(f.host)
  await settled(job)

  expect(job.status).toBe('completed')
  expect(job.report?.items).toEqual([])
  expect(job.scanSkipped).toBe(1)
  expect(await f.jsonl.persistence.stat(SessionId('other-profile-session'))).toBeDefined()
  expect(await findJsonlArtifact(f.jsonlRoot, 'other-profile-session')).toBeDefined()
  expect(await f.ctx.sessionPersistence.stat(SessionId('other-profile-session'))).toBeUndefined()
})

it('waits for the owning session to become idle before replacing the source', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await seed(f.jsonl.persistence, 'busy-session', f.base)
  visibleIds.add('busy-session')
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  f.host.prepareSession = async (_id, notice) => {
    notice?.('对话正在运行、排队或等待输入，结束后自动继续转换。')
    await gate
    notice?.()
  }

  const job = startAutomaticMigration(f.host)
  await vi.waitFor(() => expect(job.progress?.phase).toBe('converting'))
  await vi.waitFor(() => expect(job.notice).toContain('自动继续转换'))
  expect(job.status).toBe('running')
  expect(await f.ctx.sessionPersistence.stat(SessionId('busy-session'))).toBeUndefined()
  release()
  await vi.waitFor(() => expect(job.status).toBe('completed'), { timeout: 10_000 })
  expect(await f.ctx.sessionPersistence.stat(SessionId('busy-session'))).toBeDefined()
  expect(await f.jsonl.persistence.stat(SessionId('busy-session'))).toBeUndefined()
})
