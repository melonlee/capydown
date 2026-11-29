import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { FileNode } from '../../src/renderer/src/types'

const { tree, wb, workspace, editor, store } = vi.hoisted(() => {
  const editor = { value: '', getValue() { return this.value }, loadDocument(content: string) { this.value = content }, focus: vi.fn() }
  return {
    editor,
    store: { editor, currentFileType: 'markdown', currentFilePath: '' },
    wb: { docPath: '', dirty: false, saving: false },
    workspace: { currentWorkspaceId: 'A', setCurrentWorkspace: vi.fn(() => true), closeCurrentWorkspace: vi.fn() },
    tree: {
      fileTree: [], currentWorkspacePath: '/A', selectNode: vi.fn(),
      readFileContent: vi.fn(), updateFileContent: vi.fn(), findNodeByPath: vi.fn(),
      findPath: vi.fn(), loadChildren: vi.fn(),
    },
  }
})
vi.mock('@renderer/stores', () => ({ useStore: () => store, useWorkspaceStore: () => workspace }))
vi.mock('@renderer/stores/fileTree', () => ({ useFileTreeStore: () => tree }))
vi.mock('@renderer/stores/workbench', () => ({ useWorkbenchStore: () => wb }))

const file = (path: string): FileNode => ({ id: path, path, name: path.split('/').pop()!, type: 'file' })

function deferred<T>(): { resolve: (result: T) => void, promise: Promise<T> } {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

describe('workspace document navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('ref', ref)
    vi.stubGlobal('useStorage', (_key: string, value: string[]) => ref(value))
    vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn() })
    vi.stubGlobal('toast', { error: vi.fn() })
    tree.fileTree = []
    tree.loadChildren.mockReset()
    tree.readFileContent.mockReset()
    tree.updateFileContent.mockReset()
    wb.docPath = '/A/current.md'
    wb.dirty = false
    wb.saving = false
    store.currentFilePath = wb.docPath
    store.currentFileType = 'markdown'
    editor.value = 'current'
  })
  afterEach(() => vi.unstubAllGlobals())

  it('never lets a late file read replace a later click', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    const slow = deferred<string>()
    tree.readFileContent.mockReturnValueOnce(slow.promise).mockResolvedValueOnce('fast')
    const previous = doc.openNode(file('/A/slow.md'))
    await doc.openNode(file('/A/fast.md'))
    slow.resolve('slow')
    await previous
    expect(wb.docPath).toBe('/A/fast.md')
    expect(editor.value).toBe('fast')
  })

  it('saves edits typed during an in-flight save before switching to the last selected workspace', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    const save = deferred<string>()
    tree.updateFileContent.mockReturnValueOnce(save.promise).mockResolvedValueOnce('/A/current.md')
    wb.dirty = true
    const first = doc.changeWorkspace('B')
    editor.value = 'updated while saving'
    const second = doc.changeWorkspace('C')
    save.resolve('/A/current.md')
    expect(await Promise.all([first, second])).toEqual([false, true])
    expect(tree.updateFileContent.mock.calls).toEqual([
      ['/A/current.md', 'current'],
      ['/A/current.md', 'updated while saving'],
    ])
    expect(workspace.setCurrentWorkspace.mock.calls).toEqual([['C']])
    expect(wb.dirty).toBe(false)
  })

  it('cancels a pending switch when the current workspace is reselected during a save', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    const save = deferred<string>()
    tree.updateFileContent.mockReturnValueOnce(save.promise)
    wb.dirty = true
    const pending = doc.changeWorkspace('B')
    expect(await doc.changeWorkspace('A')).toBe(true)
    save.resolve('/A/current.md')
    expect(await pending).toBe(false)
    expect(workspace.setCurrentWorkspace).not.toHaveBeenCalled()
    expect(wb.dirty).toBe(false)
  })

  it('retains the edited document when writing fails during a switch or close', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    tree.updateFileContent.mockResolvedValue('')
    wb.dirty = true
    expect(await doc.changeWorkspace('B')).toBe(false)
    expect(await doc.changeWorkspace(null)).toBe(false)
    expect(workspace.setCurrentWorkspace).not.toHaveBeenCalled()
    expect(workspace.closeCurrentWorkspace).not.toHaveBeenCalled()
    expect(wb.docPath).toBe('/A/current.md')
    expect(wb.dirty).toBe(true)
    expect(toast.error).toHaveBeenCalledWith('无法保存当前文件，已取消切换工作区')
  })

  it('reports only the latest failed switch when requests overlap', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    const save = deferred<string>()
    tree.updateFileContent.mockReturnValue(save.promise)
    wb.dirty = true
    const first = doc.changeWorkspace('B')
    const latest = doc.changeWorkspace('C')
    save.resolve('')

    expect(await Promise.all([first, latest])).toEqual([false, false])
    expect(workspace.setCurrentWorkspace).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('loads the first nested markdown file by directory level in parallel', async () => {
    const { useDocument } = await import('../../src/renderer/src/composables/useDocument')
    const doc = useDocument()
    const first = deferred<FileNode[]>()
    const second = deferred<FileNode[]>()
    tree.fileTree = [
      { id: '/A/first', path: '/A/first', name: 'first', type: 'folder' },
      { id: '/A/second', path: '/A/second', name: 'second', type: 'folder' },
    ]
    tree.loadChildren
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    tree.readFileContent.mockResolvedValue('nested')

    const opening = doc.openInitial()
    await Promise.resolve()
    expect(tree.loadChildren.mock.calls.map(([node]) => node.path)).toEqual(['/A/first', '/A/second'])

    first.resolve([file('/A/first/deep.md')])
    second.resolve([file('/A/second/other.md')])
    await opening
    expect(wb.docPath).toBe('/A/first/deep.md')
    expect(editor.value).toBe('nested')
  })
})
