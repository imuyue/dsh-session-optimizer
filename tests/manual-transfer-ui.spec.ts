import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import { textOf } from '../client/i18n.ts'
import * as pagination from '../client/transfer-pagination.ts'
import * as contract from '../client/transfer-contract.ts'

type Node = { type: unknown; props: Record<string, unknown> }

function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const node = value as Node
  return [node, ...nodes(node.props.children)]
}
function words(value: unknown): string {
  if (Array.isArray(value)) return value.map(words).join(' ')
  if (value === null || value === undefined || typeof value === 'boolean') return ''
  if (typeof value !== 'object') return String(value)
  const node = value as Node
  return words(node.props.children)
}
const jsx = (type: unknown, props: Record<string, unknown>): Node => ({ type, props })
const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve()
  await new Promise<void>(resolve => setImmediate(resolve))
}

interface Fixture {
  roots: unknown[]
  migrations: () => { available: boolean; jobs: unknown[]; sqliteRoot?: string }
  listings: (options: { backend: 'jsonl' | 'sqlite'; root: string }) => { backend: 'jsonl' | 'sqlite'; root: string; encoding: 'zstd' | 'none'; total: number; offset: number; limit: number; sessions: Array<{ id: string; title: string }> }
}

/**
 * A minimal React hook runtime with the real ordering and dependency checks:
 * each hook occupies one stable slot across renders, memoized values keep identity
 * while their deps are unchanged, and effects run after the render that scheduled them.
 */
function createHarness(fixture: Fixture) {
  const slots: Array<Record<string, unknown>> = []
  const effects: Array<() => void> = []
  let cursor = 0
  const depsChanged = (slot: Record<string, unknown>, deps: readonly unknown[]): boolean => {
    const previous = slot.deps as readonly unknown[] | undefined
    return previous === undefined || deps.length !== previous.length || deps.some((value, index) => !Object.is(value, previous[index]))
  }
  const react = {
    useState(initial: unknown) {
      const index = cursor++
      const slot = slots[index] ?? (slots[index] = { value: typeof initial === 'function' ? (initial as () => unknown)() : initial })
      return [slot.value, (next: unknown) => { slot.value = typeof next === 'function' ? (next as (old: unknown) => unknown)(slot.value) : next }]
    },
    useRef(initial: unknown) {
      const index = cursor++
      const slot = slots[index] ?? (slots[index] = { current: initial })
      return slot
    },
    useMemo(factory: () => unknown, deps: readonly unknown[]) {
      const index = cursor++
      const slot = slots[index]
      if (slot !== undefined && !depsChanged(slot, deps)) return slot.value
      const value = factory()
      slots[index] = { deps, value }
      return value
    },
    useCallback(fn: unknown, deps: readonly unknown[]) {
      const index = cursor++
      const slot = slots[index]
      if (slot !== undefined && !depsChanged(slot, deps)) return slot.value
      slots[index] = { deps, value: fn }
      return fn
    },
    useEffect(effect: () => void | (() => void), deps: readonly unknown[]) {
      const index = cursor++
      const slot = slots[index]
      if (slot !== undefined && !depsChanged(slot, deps)) return
      slots[index] = { deps, close: slot?.close }
      effects.push(() => {
        const prior = slots[index]!
        if (typeof prior.close === 'function') (prior.close as () => void)()
        prior.close = effect()
      })
    },
  }
  const startMigration = vi.fn(async () => ({}))
  const fetchSource = vi.fn(async (options: { backend: 'jsonl' | 'sqlite'; root: string }) => fixture.listings(options))
  const fetchMigrations = vi.fn(async () => fixture.migrations())
  const fetchRoots = vi.fn(async () => fixture.roots)
  const module = { exports: {} as { TransferTab: (props: unknown) => Node } }
  const code = ts.transpileModule(readFileSync(new URL('../client/TransferTab.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2024, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  runInNewContext(code, {
    module,
    exports: module.exports,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    window: { setTimeout: () => 1 },
    require(id: string) {
      if (id === 'react') return react
      if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: Symbol.for('fragment') }
      if (id === './api.ts') return { fetchRoots, fetchSource, fetchMigrations, clearMigrations: vi.fn(async () => ({ cleared: 0, retainedRunning: 0 })), startMigration }
      if (id === './TransferSessionRows.tsx') return { TransferSessionRows: () => null }
      if (id === './library.ts') return { announceLibraryChanged: vi.fn() }
      if (id === './transfer-pagination.ts') return pagination
      if (id === './transfer-contract.ts') return contract
      throw new Error(`unexpected dependency: ${id}`)
    },
  })
  const render = (): Node => {
    cursor = 0
    const tree = module.exports.TransferTab({ text: textOf('zh'), locale: 'zh-CN' })
    while (effects.length > 0) effects.shift()!()
    return tree
  }
  return { render, startMigration, fetchSource, fetchMigrations, fetchRoots }
}

const JSONL_ROWS = [
  { id: 'j1', title: 'JSONL One' },
  { id: 'j2', title: 'JSONL Two' },
]
const SQLITE_ROWS = [{ id: 's1', title: 'SQLite One' }]

function fixture(overrides: Partial<Fixture> = {}): Fixture {
  return {
    roots: [
      { path: '/jsonl', backend: 'jsonl', encoding: 'zstd', sessions: 2, source: 'configured' },
      { path: '/sqlite', backend: 'sqlite', encoding: 'none', sessions: 1, source: 'configured' },
    ],
    migrations: () => ({ available: true, jobs: [], sqliteRoot: '/sqlite' }),
    listings: ({ backend, root }) => backend === 'jsonl'
      ? { backend, root, encoding: 'zstd', total: JSONL_ROWS.length, offset: 0, limit: 50, sessions: JSONL_ROWS }
      : { backend, root, encoding: 'none', total: SQLITE_ROWS.length, offset: 0, limit: 50, sessions: SQLITE_ROWS },
    ...overrides,
  }
}

const buttonByText = (tree: Node, text: string): Node => nodes(tree).find(node => node.type === 'button' && words(node.props.children) === text)!
const statusBox = (tree: Node, label: string): Node => nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === label)!

it('restores the manual conversation converter view with no automatic-migration controls or wording', async () => {
  const app = createHarness(fixture())
  app.render()
  await flush()
  app.render()
  app.render()
  await flush()
  const tree = app.render()

  const text = words(tree)
  expect(text).toContain('JSONL → SQLite')
  expect(text).toContain('SQLite → JSONL')
  expect(text).toContain('转换后覆盖原对话')
  expect(text).toContain('转换后创建新对话')
  expect(text).toContain('完成后校验')
  expect(text).toContain('本进程还没有运行过转换。')
  expect(text).not.toContain('自动迁移')
  expect(text).not.toContain('自动扫描')
  expect(nodes(tree).some(node => node.props['data-automatic'] !== undefined)).toBe(false)
  expect(buttonByText(tree, 'JSONL → SQLite').props['data-active']).toBe('true')
  expect(app.fetchSource).toHaveBeenCalledWith(
    expect.objectContaining({ backend: 'jsonl', root: '/jsonl', offset: 0, limit: 50 }),
    expect.anything(),
  )
  const submit = nodes(tree).find(node => node.type === 'button' && node.props['data-primary'] === 'true')!
  expect(submit.props.disabled).toBe(true)
})

it('submits only operator-selected conversations in the chosen direction and mode', async () => {
  const app = createHarness(fixture())
  app.render()
  await flush()
  app.render()
  app.render()
  await flush()
  app.render()

  // JSONL -> SQLite, overwrite mode, both selected rows.
  let tree = app.render()
  const selectAll = statusBox(tree, '选择全部对话')
  ;(selectAll.props.onChange as () => void)()
  tree = app.render()
  const submit = nodes(tree).find(node => node.type === 'button' && node.props['data-primary'] === 'true')!
  expect(words(submit.props.children)).toBe('转换 2 个对话')
  expect(submit.props.disabled).toBe(false)
  ;(submit.props.onClick as () => void)()
  await flush()
  expect(app.startMigration).toHaveBeenCalledTimes(1)
  expect(app.startMigration).toHaveBeenNthCalledWith(1, {
    direction: 'jsonl_to_sqlite',
    mode: 'overwrite',
    jsonlRoot: '/jsonl',
    sessions: ['j1', 'j2'],
    verify: true,
  })

  // Switch to SQLite -> JSONL, clone mode, one selected row.
  tree = app.render()
  ;(buttonByText(tree, 'SQLite → JSONL').props.onClick as () => void)()
  app.render() // pick the sqlite root
  app.render() // start fetching it (aborts the stale jsonl-root request)
  await flush()
  tree = app.render()
  expect(app.fetchSource).toHaveBeenLastCalledWith(
    expect.objectContaining({ backend: 'sqlite', root: '/sqlite', offset: 0, limit: 50 }),
    expect.anything(),
  )
  expect(buttonByText(tree, 'SQLite → JSONL').props['data-active']).toBe('true')

  const radios = nodes(tree).filter(node => node.type === 'input' && node.props.type === 'radio')
  expect(radios).toHaveLength(2)
  ;(radios[1]!.props.onChange as () => void)()
  tree = app.render()
  ;(statusBox(tree, '选择全部对话').props.onChange as () => void)()
  tree = app.render()
  const submitSqlite = nodes(tree).find(node => node.type === 'button' && node.props['data-primary'] === 'true')!
  expect(words(submitSqlite.props.children)).toBe('转换 1 个对话')
  ;(submitSqlite.props.onClick as () => void)()
  await flush()
  expect(app.startMigration).toHaveBeenCalledTimes(2)
  expect(app.startMigration).toHaveBeenNthCalledWith(2, {
    direction: 'sqlite_to_jsonl',
    mode: 'clone',
    sqliteRoot: '/sqlite',
    sessions: ['s1'],
    verify: true,
  })
})
