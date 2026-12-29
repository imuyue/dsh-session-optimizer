import { describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { cloneWorkspaceAttacher, readWorkspaceMemberships } from '../src/migration-workspace.ts'

const source = 'session-source' as SessionId, copy = 'session-copy' as SessionId

describe('clone Workspace accounting', () => {
  it('attaches to the explicit source account through the public entity', async () => {
    const wrong = vi.fn(), attach = vi.fn(async () => {})
    const owner = { sessionIds: [source], attachSession: attach }
    const registry = { list: () => [{ sessionIds: ['unrelated' as SessionId], attachSession: wrong }, owner] }
    await cloneWorkspaceAttacher(() => registry)(source, copy)
    expect(attach).toHaveBeenCalledExactlyOnceWith(copy)
    expect(wrong).not.toHaveBeenCalled()
  })
  it('preserves an explicitly ungrouped source', async () => {
    const attach = vi.fn(async () => {})
    await cloneWorkspaceAttacher(() => ({ list: () => [{ sessionIds: [], attachSession: attach }] }))(source, copy)
    expect(attach).not.toHaveBeenCalled()
  })
  it('works in standalone hosts without a Workspace registry', async () => {
    await expect(cloneWorkspaceAttacher(() => undefined)(source, copy)).resolves.toBeUndefined()
  })
  it('resolves the current service at action time rather than retaining a retired registry', async () => {
    const attach = vi.fn(async () => {})
    let registry: { list: () => Array<{ sessionIds: SessionId[]; attachSession: typeof attach }> } | undefined
    const complete = cloneWorkspaceAttacher(() => registry)
    await complete(source, copy)
    registry = { list: () => [{ sessionIds: [source], attachSession: attach }] }
    await complete(source, copy)
    expect(attach).toHaveBeenCalledExactlyOnceWith(copy)
  })
  it('propagates official durability errors for the migration warning', async () => {
    const failure = Error('workspace durable write failed')
    const attachSession = async () => { throw failure }
    await expect(cloneWorkspaceAttacher(() => ({ list: () => [{ sessionIds: [source], attachSession }] }))(source, copy)).rejects.toBe(failure)
  })
})

describe('Workspace membership projections across 0.3 and 0.4 shapes', () => {
  const attachSession = async () => {}
  it('reads 0.4 workspace paths through the default environment main directory', () => {
    const mainDirectory = vi.fn((id: string) => {
      if (id === 'env-1') return '/work/zero-four'
      throw new Error('EnvironmentUnknownError')
    })
    const snapshot = readWorkspaceMemberships(() => ({
      environments: { mainDirectory },
      list: () => [
        { id: 'w1', defaultEnvironmentId: 'env-1', title: 'Project', createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [source], attachSession },
        { id: 'w2', defaultEnvironmentId: 'missing', title: 'Gone', createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [copy], attachSession },
      ],
    }), [source, copy])
    expect(mainDirectory.mock.calls.map(call => call[0])).toEqual(['env-1', 'missing'])
    expect(snapshot).toEqual({
      memberships: [
        { sessionId: source, workspaceId: 'w1' },
        { sessionId: copy, workspaceId: 'w2' },
      ],
      workspaces: [
        { workspaceId: 'w1', path: '/work/zero-four', title: 'Project', createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [source] },
      ],
    })
  })
  it('keeps reading the 0.3 workspace path field when no environments store exists', () => {
    const snapshot = readWorkspaceMemberships(() => ({
      list: () => [
        { id: 'w1', path: '/work/zero-three', title: 'Legacy', createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [source], attachSession },
      ],
    }), [source])
    expect(snapshot?.workspaces).toEqual([
      { workspaceId: 'w1', path: '/work/zero-three', title: 'Legacy', createdAt: '2026-01-01', updatedAt: '2026-01-02', sessionIds: [source] },
    ])
  })
})
