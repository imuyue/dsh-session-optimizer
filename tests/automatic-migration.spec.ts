import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { afterEach, expect, it, vi } from 'vitest'
import * as SqliteSessionPersistence from '../src/index.ts'
import { SessionBackendCatalog } from '../src/catalog.ts'
import { detachMigrationJournal, startAutomaticMigration, type MigrationHost } from '../src/migrate.ts'
import { mountJsonl, releaseJsonlMount } from '../src/transfer.ts'

const bases: string[] = []
const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  await detachMigrationJournal()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) await releaseJsonlMount(root)
  for (const base of bases.splice(0)) await rm(base, { recursive: true, force: true })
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
    jsonl: { id: 'jsonl', root: jsonlRoot, persistence: jsonl.persistence, compression: 'zstd' },
    sqlite: { id: 'sqlite', root: sqliteRoot, persistence: ctx.sessionPersistence },
  }
  return { base, jsonlRoot, sqliteRoot, jsonl, ctx, catalog, host }
}

function header(id: string, cwd: string | undefined): SessionHeader {
  return {
    version: 4,
    id: SessionId(id),
    createdAt: 1_700_000_000_000,
    ...(cwd === undefined ? {} : { cwd }),
    isSeeded: false,
    delegationDepth: 0,
  }
}
async function seed(persistence: SessionPersistence, id: string, cwd: string | undefined): Promise<void> {
  const handle = await persistence.create(header(id, cwd), {})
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
  await vi.waitFor(() => expect(job.status).not.toBe('running'), { timeout: 10_000 })
}

it('migrates only materialized, provider-listed, strict and visible sessions', async () => {
  const f = await fixture()
  await seed(f.jsonl.persistence, 'valid-session', f.base)
  await seed(f.jsonl.persistence, 'missing-cwd', undefined)
  await mkdir(join(f.jsonlRoot, 'project', 'orphan-directory'), { recursive: true })
  await writeFile(join(f.jsonlRoot, 'project', 'orphan-directory', 'notes.txt'), 'not a DSH session')

  const job = startAutomaticMigration(f.host)
  await settled(job)

  expect(job.status).toBe('completed')
  expect(job.automatic).toBe(true)
  expect(job.progress).toMatchObject({ phase: 'converting', completed: 1, total: 1 })
  expect(job.scanSkipped).toBe(1)
  expect(job.report?.items.map(item => item.sourceSession)).toEqual(['valid-session'])
  expect(job.report?.items[0]).toMatchObject({ status: 'migrated', transferred: 2 })
  expect(await f.ctx.sessionPersistence.stat(SessionId('valid-session'))).toBeDefined()
  expect(await f.ctx.sessionPersistence.stat(SessionId('missing-cwd'))).toBeUndefined()
  expect(await f.ctx.sessionPersistence.stat(SessionId('orphan-directory'))).toBeUndefined()
  expect(await f.jsonl.persistence.stat(SessionId('valid-session'))).toBeUndefined()
})

it('keeps an existing effective SQLite copy and returns the same running job', async () => {
  const f = await fixture()
  await seed(f.jsonl.persistence, 'already-sqlite', f.base)
  await seed(f.ctx.sessionPersistence, 'already-sqlite', f.base)
  f.catalog.route('already-sqlite', 'sqlite')
  await f.catalog.save()

  const first = startAutomaticMigration(f.host)
  const second = startAutomaticMigration(f.host)
  expect(second).toBe(first)
  await settled(first)

  expect(first.status).toBe('completed')
  expect(first.report?.items).toEqual([])
  expect(first.scanSkipped).toBe(1)
  expect((await f.ctx.sessionPersistence.stat(SessionId('already-sqlite')))?.header.id).toBe('already-sqlite')
  expect(await f.jsonl.persistence.stat(SessionId('already-sqlite'))).toBeDefined()
})

it('waits for the owning session to become idle before replacing the source', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await seed(f.jsonl.persistence, 'busy-session', f.base)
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
