/**
 * 「用 Capydown 打开」的渲染进程部分：主进程交来一个 Markdown 文件路径后，
 * 文件在当前工作区内就直接打开；否则把它所在的文件夹作为工作区打开（Typora 式）。
 * 只读取文件，不会写入。
 */
import { useDocument } from '@renderer/composables/useDocument'
import { useStore, useWorkspaceStore } from '@renderer/stores'
import { useFileTreeStore } from '@renderer/stores/fileTree'
import { useWorkbenchStore } from '@renderer/stores/workbench'

export function useOpenWith(): { openExternalFile: (file: string) => Promise<void>, takePending: () => Promise<void> } {
  const store = useStore()
  const workspace = useWorkspaceStore()
  const fileTree = useFileTreeStore()
  const wb = useWorkbenchStore()
  const doc = useDocument()

  let queue = Promise.resolve()

  async function open(file: string): Promise<void> {
    const previous = workspace.currentWorkspaceId
    const target = await window.$api.resolveOpenTarget(file, workspace.currentWorkspace?.path ?? null)
    if (workspace.currentWorkspaceId !== previous) return
    if (!target) {
      toast.error(`无法打开：${file}`)
      return
    }
    if (target.switchWorkspace) {
      // 先把当前文档未保存的修改写回，再切换工作区；新工作区载入后优先打开这个文件
      const ws = await workspace.findOrAddWorkspace(target.workspace)
      if (!ws || workspace.currentWorkspaceId !== previous) return
      localStorage.setItem(`lb-last-file:${target.workspace}`, target.file)
      await doc.changeWorkspace(ws.id)
    }
    await fileTree.rootNodes()
    await nextTick()
    if (fileTree.currentWorkspacePath !== target.workspace || !store.editor || wb.docPath === target.file)
      return
    if (!await doc.openPath(target.file) && fileTree.currentWorkspacePath === target.workspace)
      toast.error(`未能打开 ${target.file.split(/[\\/]/).pop()}`)
  }

  /** 依次处理，避免同时打开多个文件时互相打断 */
  function openExternalFile(file: string): Promise<void> {
    queue = queue.then(() => open(file)).catch((e) => {
      console.error('[open-with]', e)
    })
    return queue
  }

  async function takePending(): Promise<void> {
    const files: string[] = await window.$api.takePendingOpenFiles?.() ?? []
    for (const f of files)
      openExternalFile(f)
  }

  return { openExternalFile, takePending }
}
