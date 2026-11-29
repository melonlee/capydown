/**
 * 当前文档的打开 / 保存。
 *
 * - 打开文件只把内容载入编辑器，不写盘（文件保持逐字节不变）
 * - 只有用户编辑后才自动保存；切换文件、关闭工作区前会先把未保存的内容写回原文件
 */
import type { MarkdownEditor } from '@renderer/editor'
import type { FileNode } from '@renderer/types'
import { useStore, useWorkspaceStore } from '@renderer/stores'
import { useFileTreeStore } from '@renderer/stores/fileTree'
import { useWorkbenchStore } from '@renderer/stores/workbench'
import emitter from '../utils/event'

let navigation = 0
let pendingWorkspaceChange: number | undefined
let saving: Promise<boolean> | undefined
const SAVE_DELAY = 600
let saveTimer: ReturnType<typeof setTimeout> | undefined

/** 每载入一次文件 +1，供界面刷新预览 / 大纲 / 字数 */
export const loadedTick = ref(0)

export type OpenFileType = 'markdown' | 'image' | 'pdf' | 'other'

export function fileTypeOf(filename: string): OpenFileType {
  const ext = filename.split('.').pop()?.toLowerCase() || ''
  if (ext === 'md' || ext === 'markdown')
    return 'markdown'
  if (['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'ico'].includes(ext))
    return 'image'
  if (ext === 'pdf')
    return 'pdf'
  return 'other'
}

const recentFiles = useStorage<string[]>('lb-recent-files', [])

export function useDocument() {
  const store = useStore()
  const fileTree = useFileTreeStore()
  const wb = useWorkbenchStore()
  const workspace = useWorkspaceStore()

  const editor = () => store.editor as unknown as MarkdownEditor | null

  async function writeDirtyDocument() {
    const ed = editor()
    const path = wb.docPath
    if (!ed || !path || store.currentFileType !== 'markdown')
      return true
    while (wb.dirty && wb.docPath === path && editor() === ed) {
      const content = ed.getValue()
      if (!await fileTree.updateFileContent(path, content))
        return false
      if (wb.docPath === path && editor() === ed && ed.getValue() === content)
        wb.dirty = false
    }
    return true
  }

  function flushSave(): Promise<boolean> {
    clearTimeout(saveTimer)
    if (saving)
      return saving
    if (!wb.dirty)
      return Promise.resolve(true)
    wb.saving = true
    saving = writeDirtyDocument().finally(() => {
      wb.saving = false
      saving = undefined
    })
    return saving
  }

  function markDirty() {
    if (!wb.docPath || store.currentFileType !== 'markdown')
      return
    wb.dirty = true
    clearTimeout(saveTimer)
    saveTimer = setTimeout(flushSave, SAVE_DELAY)
  }

  function remember(path: string) {
    recentFiles.value = [path, ...recentFiles.value.filter(p => p !== path)].slice(0, 30)
    const ws = fileTree.currentWorkspacePath
    if (ws)
      localStorage.setItem(`lb-last-file:${ws}`, path)
  }

  async function loadNode(node: FileNode, request: number) {
    const ed = editor()
    if (!ed || node.type !== 'file' || request !== navigation)
      return false
    const type = fileTypeOf(node.name)
    fileTree.selectNode(node)
    try {
      const content = type === 'markdown' || type === 'other' ? await fileTree.readFileContent(node.path) : ''
      if (request !== navigation || ed !== editor())
        return false
      if (wb.dirty && !await flushSave()) {
        if (request === navigation)
          fileTree.selectNode(fileTree.findNodeByPath(fileTree.fileTree, wb.docPath))
        return false
      }
      if (request !== navigation || ed !== editor())
        return false
      store.currentFileType = type
      store.currentFilePath = node.path
      wb.docPath = node.path
      ed.loadDocument(content)
      wb.dirty = false
      if (type === 'markdown')
        remember(node.path)
      loadedTick.value++
      if (type === 'markdown' || type === 'other')
        ed.focus()
      return true
    }
    catch {
      if (request === navigation) {
        fileTree.selectNode(fileTree.findNodeByPath(fileTree.fileTree, wb.docPath))
        toast.error(`无法读取文件：${node.name}`)
      }
      return false
    }
  }

  async function openNode(node: FileNode): Promise<boolean> {
    if (node.type !== 'file')
      return false
    const request = ++navigation
    if (node.path === wb.docPath) {
      fileTree.selectNode(node)
      return true
    }
    return loadNode(node, request)
  }

  async function openPath(path: string, revealFolder = false) {
    const request = ++navigation
    if (path && path === wb.docPath) {
      fileTree.selectNode(fileTree.findNodeByPath(fileTree.fileTree, path))
      return true
    }
    if (revealFolder && path === fileTree.currentWorkspacePath) {
      wb.sidebarTab = 'files'
      wb.sidebarOpen = true
      return true
    }
    const node = await fileTree.findPath(path)
    if (request !== navigation)
      return false
    if (revealFolder && node?.type === 'folder') {
      wb.sidebarTab = 'files'
      wb.sidebarOpen = true
      fileTree.selectNode(node)
      emitter.emit('reveal-folder', node.id)
      await fileTree.loadChildren(node)
      return true
    }
    return node ? loadNode(node, request) : false
  }

  async function openInitial() {
    const request = ++navigation
    const last = localStorage.getItem(`lb-last-file:${fileTree.currentWorkspacePath}`)
    const lastNode = last && await fileTree.findPath(last)
    if (lastNode && await loadNode(lastNode, request))
      return
    // 优先打开根目录下的文章，没有文章时按层级并行查找，避免深目录逐个等待。
    let level = [...fileTree.fileTree]
    while (request === navigation) {
      const first = level.find(n => n.type === 'file' && fileTypeOf(n.name) === 'markdown')
      if (first) {
        await loadNode(first, request)
        return
      }
      const folders = level.filter(n => n.type === 'folder')
      if (!folders.length)
        return
      const nextLevel: FileNode[] = []
      for (let offset = 0; offset < folders.length && request === navigation;) {
        const batch = folders.slice(offset, offset + 8)
        offset += batch.length
        const levels = await Promise.all(batch.map(folder => fileTree.loadChildren(folder, false)))
        for (const children of levels) {
          const first = children.find(n => n.type === 'file' && fileTypeOf(n.name) === 'markdown')
          if (first) {
            await loadNode(first, request)
            return
          }
          nextLevel.push(...children)
        }
      }
      level = nextLevel
    }
  }

  async function changeWorkspace(id: string | null) {
    if (id === workspace.currentWorkspaceId) {
      // 保存期间重新选择原工作区，取消之前尚未生效的切换。
      if (navigation === pendingWorkspaceChange)
        ++navigation
      return true
    }
    const request = ++navigation
    pendingWorkspaceChange = request
    try {
      if (wb.dirty && !await flushSave()) {
        if (request === navigation)
          toast.error('无法保存当前文件，已取消切换工作区')
        return false
      }
      if (request !== navigation) return false
      if (id)
        return !!workspace.setCurrentWorkspace(id)
      workspace.closeCurrentWorkspace()
      return true
    }
    finally {
      if (pendingWorkspaceChange === request)
        pendingWorkspaceChange = undefined
    }
  }

  function resetDocument() {
    ++navigation
    clearTimeout(saveTimer)
    wb.dirty = false
    wb.docPath = ''
    store.currentFilePath = ''
    store.currentFileType = 'markdown'
    editor()?.loadDocument('')
    loadedTick.value++
  }

  /** 文件被重命名 / 移动后，更新当前文档路径 */
  function pathChanged(oldPath: string, newPath: string) {
    if (wb.docPath === oldPath) {
      wb.docPath = newPath
      store.currentFilePath = newPath
      remember(newPath)
    }
    else if (wb.docPath.startsWith(`${oldPath}/`)) {
      wb.docPath = newPath + wb.docPath.slice(oldPath.length)
      store.currentFilePath = wb.docPath
    }
    recentFiles.value = recentFiles.value.map(p => p === oldPath ? newPath : p)
  }

  /** 当前文件被删除 */
  function closeIfDeleted(path: string) {
    if (wb.docPath === path || wb.docPath.startsWith(`${path}/`)) {
      resetDocument()
    }
  }

  return { flushSave, markDirty, openNode, openPath, openInitial, changeWorkspace, resetDocument, pathChanged, closeIfDeleted, recentFiles }
}
