import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { expect, it, vi } from 'vitest'
import { textOf } from '../client/i18n.ts'
import type { MigrationJob } from '../client/types.ts'

type Node = { type: unknown; props: Record<string, unknown> }
const jsx = (type: unknown, props: Record<string, unknown>): Node => ({ type, props })
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const node = value as Node
  return [node, ...nodes(node.props.children)]
}

async function mount(initialJobs: MigrationJob[]) {
  let jobs = initialJobs
  let cursor = 0
  const state: unknown[] = []
  const effects: (() => void)[] = []
  const fetchMigrations = vi.fn(async () => ({ available: true, jobs, sqliteRoot: '/sqlite' }))
  const clearMigrations = vi.fn(async () => ({ cleared: 1, retainedRunning: 0 }))
  const react = {
    useState(initial: unknown) {
      const index = cursor++
      if (!(index in state)) state[index] = index === 0 ? jobs : initial
      return [state[index], (next: unknown) => { state[index] = typeof next === 'function' ? (next as (old: unknown) => unknown)(state[index]) : next }]
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      const index = cursor++
      const prior = state[index] as { deps: unknown[]; close?: () => void } | undefined
      if (!prior || deps.some((value, i) => !Object.is(value, prior.deps[i]))) {
        effects.push(() => { prior?.close?.(); state[index] = { deps, close: effect() } })
      }
    },
  }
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
      if (id === './api.ts') return { fetchMigrations, clearMigrations }
      if (id === './library.ts') return { announceLibraryChanged: vi.fn() }
      throw Error(id)
    },
  })
  const render = () => {
    cursor = 0
    const tree = module.exports.TransferTab({ text: textOf('zh'), locale: 'zh-CN' })
    while (effects.length) effects.shift()!()
    return tree
  }
  const card = (tree: Node) => {
    const entry = nodes(tree).find(node => typeof node.type === 'function' && node.type.name === 'JobCard')
    return entry === undefined ? undefined : (entry.type as (props: unknown) => Node)(entry.props)
  }
  render()
  // Let the fetch promise and its state-setting continuation settle before the
  // explicit rerender below (the tiny React harness does not auto-rerender).
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  await Promise.resolve()
  return { render, card, setJobs(value: MigrationJob[]) { jobs = value }, fetchMigrations, clearMigrations }
}

it('shows automatic scanning progress without manual conversion controls', async () => {
  const fixture = await mount([{
    id: 'scan-job', direction: 'jsonl_to_sqlite', mode: 'overwrite', sourceRoot: '/jsonl', targetRoot: '/sqlite',
    status: 'running', startedAt: 1700000000000, automatic: true,
    progress: { phase: 'scanning', completed: 4 },
    scanSkipped: 2,
    scanDeleted: 3,
    scanDeleteFailed: 1,
  }])
  const tree = fixture.card(fixture.render())!
  const all = nodes(tree)
  expect(all.some(node => node.props.children === '自动迁移')).toBe(true)
  expect(all.some(node => node.props.children === '正在扫描会话')).toBe(true)
  expect(all.some(node => node.props.children === '扫描时跳过 2 个会话')).toBe(true)
  expect(all.some(node => node.props.children === '已自动删除 3 个野会话')).toBe(true)
  expect(all.some(node => node.props.children === '1 个野会话删除失败')).toBe(true)
  expect(all.some(node => Array.isArray(node.props.children) && node.props.children.join('') === '4 / —')).toBe(true)
  expect(all.some(node => node.type === 'input' || node.type === 'select')).toBe(false)
  expect(all.some(node => node.type === 'button' && String(node.props.children).includes('开始转换'))).toBe(false)
  expect(fixture.fetchMigrations).toHaveBeenCalled()
})

it('shows live conversion counters, failures, and a running-session wait notice', async () => {
  const fixture = await mount([{
    id: 'convert-job', direction: 'jsonl_to_sqlite', mode: 'overwrite', sourceRoot: '/jsonl', targetRoot: '/sqlite',
    status: 'running', startedAt: 1700000000000, automatic: true,
    progress: { phase: 'converting', completed: 1, total: 3 },
    notice: '对话正在运行，结束后自动继续转换。',
    report: { migrationId: 'convert-job', mode: 'overwrite', sourceBackend: 'jsonl', targetBackend: 'sqlite', sourceRoot: '/jsonl', targetRoot: '/sqlite', startedAt: 1700000000000, status: 'running', items: [
      { sourceSession: 'a', targetSession: 'a', status: 'migrated', expected: 2, transferred: 2 },
      { sourceSession: 'b', targetSession: 'b', status: 'migrating', expected: 3, transferred: 1 },
      { sourceSession: 'c', targetSession: 'c', status: 'failed', expected: 1, transferred: 0, error: 'disk full' },
    ] },
  }])
  const all = nodes(fixture.card(fixture.render())!)
  expect(all.some(node => node.props.children === '正在转换会话')).toBe(true)
  expect(all.some(node => Array.isArray(node.props.children) && node.props.children.join('') === '1 / 3')).toBe(true)
  expect(all.some(node => node.props.children === '1 个失败')).toBe(true)
  expect(all.some(node => node.props.children === '对话正在运行，结束后自动继续转换。')).toBe(true)
  const progress = all.find(node => node.props.role === 'progressbar')!
  expect(progress.props['aria-valuenow']).toBe(1)
})

it('prevents clearing history while an automatic migration is running', async () => {
  const fixture = await mount([{
    id: 'active', direction: 'jsonl_to_sqlite', mode: 'overwrite', sourceRoot: '/jsonl', targetRoot: '/sqlite',
    status: 'running', startedAt: 1700000000000, automatic: true,
  }])
  const button = nodes(fixture.card(fixture.render())!).find(node => node.type === 'button')!
  expect(button.props.disabled).toBe(true)
  expect(fixture.clearMigrations).not.toHaveBeenCalled()
})
