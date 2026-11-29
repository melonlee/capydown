import type { FileNode } from '@renderer/types'
import { defineStore } from 'pinia'
import { useWorkspaceStore } from './workspace'
import * as path from 'path-browserify'

export const useFileTreeStore = defineStore('fileTree', () => {
  // 文件树数据
  const fileTree = ref<FileNode[]>([])
  
  // 当前选中的节点
  const selectedNode = ref<FileNode | null>(null)
  
  // 加载状态
  const isLoading = ref(false)
  
  // 错误信息
  const error = ref<string | null>(null)

  // 获取 workspace store
  const workspaceStore = useWorkspaceStore()

  // 获取当前工作区路径
  const currentWorkspacePath = computed(() => {
    return workspaceStore.currentWorkspace?.path || ''
  })

  const readyWorkspace = ref('')
  const readyWorkspaceRevision = ref(0)
  const indexing = ref(false)
  let generation = 0
  const pending = new Map<string, Promise<FileNode[]>>()
  let indexRequest: Promise<void> | undefined

  // 所有读取只列出一层。共享正在进行的读取，旧工作区返回的数据会被丢弃。
  function readLevel(folder?: FileNode): Promise<FileNode[]> {
    const dir = folder?.path || currentWorkspacePath.value
    const existing = pending.get(dir)
    if (existing)
      return existing
    const active = generation
    const request = window.$api.readDirectoryTree(dir, true).then((nodes: FileNode[]) => {
      if (active !== generation)
        return []
      // 保留同一目录对象，刷新根目录时并行完成的展开操作也能更新可见节点。
      const oldNodes = new Map((folder ? folder.children ?? [] : fileTree.value).map(n => [n.path, n]))
      const children = nodes.map(node => {
        const old = oldNodes.get(node.path)
        return old?.type === node.type ? old : node
      })
      if (folder) {
        folder.children = children
        return folder.children
      }
      fileTree.value = children
      readyWorkspace.value = dir
      readyWorkspaceRevision.value++
      return fileTree.value
    }).finally(() => {
      if (pending.get(dir) === request)
        pending.delete(dir)
    })
    pending.set(dir, request)
    return request
  }

  async function loadChildren(folder: FileNode, reportError = true, refresh = false): Promise<FileNode[]> {
    if (folder.children && !refresh)
      return folder.children
    const active = generation
    try {
      return await readLevel(folder)
    }
    catch {
      if (reportError && active === generation)
        toast.error(`无法读取文件夹：${folder.name}`)
      return []
    }
  }

  // 搜索时补齐整个目录。刷新时仅补齐先前已打开的目录，限制并发 IPC 数量。
  async function walkFolders(roots: FileNode[], active: number, refresh: boolean) {
    const include = (node: FileNode) => node.type === 'folder' && (!refresh || !!node.children)
    const queue = roots.filter(include)
    for (let offset = 0; offset < queue.length && active === generation;) {
      const batch = queue.slice(offset, offset + 8)
      offset += batch.length
      const levels = await Promise.all(batch.map(folder => loadChildren(folder, false, refresh)))
      for (const nodes of levels) {
        for (const node of nodes) {
          if (include(node))
            queue.push(node)
        }
      }
    }
  }

  async function loadFileTree() {
    const workspacePath = currentWorkspacePath.value
    const active = ++generation
    pending.clear()
    indexRequest = undefined
    indexing.value = false
    error.value = null
    const refresh = !!workspacePath && readyWorkspace.value === workspacePath
    if (!refresh) {
      readyWorkspace.value = ''
      fileTree.value = []
      selectedNode.value = null
    }
    isLoading.value = !!workspacePath
    if (!workspacePath)
      return false
    try {
      const root = await readLevel()
      if (refresh && active === generation)
        await walkFolders(root, active, true)
      return active === generation
    }
    catch (e) {
      if (active === generation) {
        error.value = '无法读取工作区，请检查文件夹后刷新'
        console.error('loadFileTree error', e)
      }
      return false
    }
    finally {
      if (active === generation)
        isLoading.value = false
    }
  }

  async function rootNodes() {
    const workspacePath = currentWorkspacePath.value
    const request = pending.get(workspacePath)
    if (request)
      return request
    // A caller can arrive in the same tick as the workspace watcher. Ensure
    // it waits for the new root instead of observing the previous workspace's
    // in-memory tree.
    if (workspacePath && readyWorkspace.value !== workspacePath)
      return readLevel()
    return fileTree.value
  }

  function indexWorkspace() {
    if (!indexRequest) {
      const active = generation
      indexing.value = true
      indexRequest = rootNodes().then(nodes => walkFolders(nodes, active, false))
        .catch(() => {}) // 根目录读取错误由 loadFileTree 展示
        .finally(() => {
          if (generation === active)
            indexing.value = false
        })
    }
    return indexRequest
  }

  // 恢复上次文档 / 系统打开文件时只展开其祖先目录。
  async function findPath(target: string): Promise<FileNode | null> {
    const active = generation
    let nodes = await rootNodes()
    while (active === generation) {
      const node = nodes.find(n => n.path === target || (n.type === 'folder'
        && (target.startsWith(n.path + '/') || target.startsWith(n.path + '\\'))))
      if (!node || node.path === target)
        return node ?? null
      nodes = await loadChildren(node)
    }
    return null
  }

  watch(currentWorkspacePath, () => { void loadFileTree() }, { immediate: true, flush: 'sync' })

  // 选择节点
  const selectNode = (node: FileNode | null) => {
    selectedNode.value = node
  }

  // 获取当前工作区路径（用于创建文件/文件夹时的默认路径）
  const getWorkspacePath = () => {
    return currentWorkspacePath.value
  }

  // 创建文件
  const createFile = async (parentPath: string, fileName: string) => {
    if (!currentWorkspacePath.value) {
      toast.error('请先打开一个工作区')
      return ''
    }

    try {
      const content = `# ${fileName.replace('.md', '')}\n\n`
      const fullFileName = fileName.endsWith('.md') ? fileName : `${fileName}.md`
      const result = await window.$api.createFile(parentPath, fullFileName, content)
      if (result) {
        await loadFileTree()
        toast.success('文件创建成功')
        return result
      } else {
        toast.error('文件创建失败，文件可能已存在')
        return ''
      }
    } catch (e) {
      console.error('createFile error', e)
      toast.error('文件创建失败')
      return ''
    }
  }

  // 创建文件夹
  const createFolder = async (parentPath: string, folderName: string) => {
    if (!currentWorkspacePath.value) {
      toast.error('请先打开一个工作区')
      return ''
    }

    try {
      const result = await window.$api.createFolder(parentPath, folderName)
      if (result) {
        await loadFileTree()
        toast.success('文件夹创建成功')
        return result
      } else {
        toast.error('文件夹创建失败，文件夹可能已存在')
        return ''
      }
    } catch (e) {
      console.error('createFolder error', e)
      toast.error('文件夹创建失败')
      return ''
    }
  }

  // 重命名节点
  const renameNode = async (node: FileNode, newName: string) => {
    try {
      let result = ''
      if (node.type === 'file') {
        const fullName = newName.endsWith('.md') ? newName : `${newName}.md`
        result = await window.$api.renameFile(node.path, fullName)
      } else {
        result = await window.$api.renameFolder(node.path, newName)
      }
      
      if (result) {
        await loadFileTree()
        toast.success(`${node.type === 'file' ? '文件' : '文件夹'}重命名成功`)
        return result
      } else {
        toast.error('重命名失败，名称可能已存在')
        return ''
      }
    } catch (e) {
      console.error('renameNode error', e)
      toast.error('重命名失败')
      return ''
    }
  }

  // 删除节点
  const deleteNode = async (node: FileNode) => {
    try {
      let result = ''
      if (node.type === 'file') {
        result = await window.$api.removeFile(node.path)
      } else {
        result = await window.$api.removeFolder(node.path)
      }
      
      if (result) {
        // 如果删除的是当前选中的节点，清空选中状态
        if (selectedNode.value?.id === node.id) {
          selectedNode.value = null
        }
        await loadFileTree()
        toast.success(`${node.type === 'file' ? '文件' : '文件夹'}删除成功`)
        return result
      } else {
        toast.error('删除失败')
        return ''
      }
    } catch (e) {
      console.error('deleteNode error', e)
      toast.error('删除失败')
      return ''
    }
  }

  // 移动节点
  const moveNode = async (sourceNode: FileNode, targetNode: FileNode) => {
    try {
      // 目标必须是文件夹
      if (targetNode.type !== 'folder') {
        toast.error('只能移动到文件夹中')
        return ''
      }

      // 不能移动到自己内部
      if (sourceNode.id === targetNode.id) {
        return ''
      }

      // 不能移动到自己的子目录
      if (isDescendant(sourceNode, targetNode)) {
        toast.error('不能移动到自己的子目录')
        return ''
      }

      const targetPath = path.join(targetNode.path, path.basename(sourceNode.path))
      const result = await window.$api.moveFileOrFolder(sourceNode.path, targetPath)
      
      if (result) {
        await loadFileTree()
        toast.success('移动成功')
        return result
      } else {
        toast.error('移动失败，目标位置可能已存在同名文件')
        return ''
      }
    } catch (e) {
      console.error('moveNode error', e)
      toast.error('移动失败')
      return ''
    }
  }

  // 复制文件
  const copyNode = async (sourceNode: FileNode, targetNode: FileNode) => {
    try {
      // 只支持复制文件
      if (sourceNode.type !== 'file') {
        toast.error('当前只支持复制文件')
        return ''
      }

      // 目标必须是文件夹
      if (targetNode.type !== 'folder') {
        toast.error('只能复制到文件夹中')
        return ''
      }

      const fileName = path.basename(sourceNode.path)
      const targetPath = path.join(targetNode.path, fileName)
      const result = await window.$api.copyFile(sourceNode.path, targetPath)
      
      if (result) {
        await loadFileTree()
        toast.success('复制成功')
        return result
      } else {
        toast.error('复制失败，目标位置可能已存在同名文件')
        return ''
      }
    } catch (e) {
      console.error('copyNode error', e)
      toast.error('复制失败')
      return ''
    }
  }

  // 判断 node1 是否是 node2 的祖先节点
  const isDescendant = (ancestor: FileNode, node: FileNode): boolean => {
    if (!ancestor.children) return false
    
    for (const child of ancestor.children) {
      if (child.id === node.id) return true
      if (isDescendant(child, node)) return true
    }
    
    return false
  }

  // 根据路径查找节点
  const findNodeByPath = (nodes: FileNode[], targetPath: string): FileNode | null => {
    for (const node of nodes) {
      if (node.path === targetPath) return node
      if (node.children) {
        const found = findNodeByPath(node.children, targetPath)
        if (found) return found
      }
    }
    return null
  }

  // 读取文件内容
  const readFileContent = async (filePath: string) => {
    return window.$api.readFile(filePath)
  }

  // 更新文件内容
  const updateFileContent = async (filePath: string, content: string) => {
    try {
      const result = await window.$api.updateFile(filePath, content)
      if (result) {
        return result
      } else {
        toast.error('保存文件失败')
        return ''
      }
    } catch (e) {
      console.error('updateFileContent error', e)
      toast.error('保存文件失败')
      return ''
    }
  }

  return {
    fileTree,
    selectedNode,
    readyWorkspace,
    readyWorkspaceRevision,
    indexing,
    indexWorkspace,
    loadChildren,
    rootNodes,
    findPath,
    currentWorkspacePath,
    isLoading,
    error,
    getWorkspacePath,
    loadFileTree,
    selectNode,
    createFile,
    createFolder,
    renameNode,
    deleteNode,
    moveNode,
    copyNode,
    findNodeByPath,
    readFileContent,
    updateFileContent,
  }
})

