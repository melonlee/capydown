import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { computed, reactive, ref, watch } from 'vue'
import { createPinia, defineStore, setActivePinia } from 'pinia'
import type { FileNode } from '../../src/renderer/src/types'
import type { useWorkspaceStore } from '../../src/renderer/src/stores/workspace'
import type { useFileTreeStore } from '../../src/renderer/src/stores/fileTree'

const file = (path: string, type: FileNode['type'] = 'file'): FileNode => ({
  id: path, name: path.split('/').pop()!, type, path,
})

function deferred<T>(): { resolve: (result: T) => void, promise: Promise<T> } {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

const read = vi.fn<(path: string, shallow: boolean) => Promise<FileNode[]>>()

async function stores(): Promise<{ workspace: ReturnType<typeof useWorkspaceStore>, tree: ReturnType<typeof useFileTreeStore> }> {
  const { useWorkspaceStore } = await import('../../src/renderer/src/stores/workspace')
  const { useFileTreeStore } = await import('../../src/renderer/src/stores/fileTree')
  return { workspace: useWorkspaceStore(), tree: useFileTreeStore() }
}

describe('workspace file tree', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    for (const [name, value] of Object.entries({ computed, reactive, ref, watch, defineStore }))
      vi.stubGlobal(name, value)
    vi.stubGlobal('localStorage', {
      getItem: () => JSON.stringify({
        workspaces: ['/A', '/B'].map(path => ({ path, id: path, name: path })),
        currentWorkspaceId: '/A',
        recentWorkspaceIds: [],
      }),
      setItem: vi.fn(),
    })
    read.mockReset()
    vi.stubGlobal('window', { $api: { readDirectoryTree: read } })
  })
  afterEach(() => vi.unstubAllGlobals())

  it('ignores a superseded read even after switching back to the same workspace', async () => {
    const first = deferred<FileNode[]>()
    const second = deferred<FileNode[]>()
    read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce([file('/A/current.md')])
    const { tree, workspace } = await stores()
    workspace.setCurrentWorkspace('/B')
    workspace.setCurrentWorkspace('/A')
    await tree.rootNodes()
    first.resolve([file('/A/obsolete.md')])
    second.resolve([file('/B/other.md')])
    await Promise.all([first.promise, second.promise])
    expect(tree.fileTree.map(n => n.path)).toEqual(['/A/current.md'])
    expect(read.mock.calls).toEqual([['/A', true], ['/B', true], ['/A', true]])
    expect(tree.readyWorkspace).toBe('/A')
    expect(tree.isLoading).toBe(false)
  })

  it('signals a successful reload when switching back to the already loaded workspace', async () => {
    read.mockResolvedValueOnce([file('/A/old.md')])
    const { tree, workspace } = await stores()
    await tree.rootNodes()
    const initialRevision = tree.readyWorkspaceRevision
    const pendingB = deferred<FileNode[]>()
    const pendingA = deferred<FileNode[]>()
    read.mockReturnValueOnce(pendingB.promise).mockReturnValueOnce(pendingA.promise)

    workspace.setCurrentWorkspace('/B')
    workspace.setCurrentWorkspace('/A')
    const currentLoad = tree.rootNodes()
    pendingB.resolve([file('/B/other.md')])
    pendingA.resolve([file('/A/current.md')])
    await currentLoad

    expect(tree.readyWorkspace).toBe('/A')
    expect(tree.readyWorkspaceRevision).toBe(initialRevision + 1)
    expect(tree.fileTree.map(node => node.path)).toEqual(['/A/current.md'])
  })

  it('restores a deep file via its own ancestors and reads a folder once for overlapping requests', async () => {
    const levels: Record<string, FileNode[]> = {
      '/A': [file('/A/docs', 'folder'), file('/A/other', 'folder')],
      '/A/docs': [file('/A/docs/sub', 'folder')],
      '/A/docs/sub': [file('/A/docs/sub/last.md')],
      '/A/other': [file('/A/other/extra.md')],
    }
    read.mockImplementation(async path => levels[path]!)
    const { tree } = await stores()
    await tree.rootNodes()
    expect(read).toHaveBeenCalledTimes(1)
    const path = '/A/docs/sub/last.md'
    const [one, two] = await Promise.all([tree.findPath(path), tree.findPath(path)])
    expect(one?.path).toBe(path)
    expect(two?.path).toBe(path)
    expect(read.mock.calls.map(call => call[0])).toEqual(['/A', '/A/docs', '/A/docs/sub'])
    await tree.indexWorkspace()
    expect(tree.findNodeByPath(tree.fileTree, '/A/other/extra.md')).toBeTruthy()
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('clears the old selection on close and suppresses a late root response', async () => {
    const pending = deferred<FileNode[]>()
    read.mockResolvedValueOnce([file('/A/open.md')]).mockReturnValueOnce(pending.promise)
    const { tree, workspace } = await stores()
    await tree.rootNodes()
    tree.selectNode(tree.fileTree[0])
    workspace.setCurrentWorkspace('/B')
    expect(tree.selectedNode).toBeNull()
    expect(tree.fileTree).toEqual([])
    workspace.closeCurrentWorkspace()
    pending.resolve([file('/B/late.md')])
    await pending.promise
    expect(tree.readyWorkspace).toBe('')
    expect(tree.fileTree).toEqual([])
    expect(tree.isLoading).toBe(false)
  })
})
