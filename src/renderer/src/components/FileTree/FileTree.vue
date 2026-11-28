<script setup lang="ts">
import type { FileNode } from '@renderer/types'
import FileTreeNode from './FileTreeNode.vue'
import { useFileTreeStore } from '@renderer/stores/fileTree'
import emitter from '@renderer/utils/event'
import { Search, X } from 'lucide-vue-next'

interface Props {
  nodes: FileNode[]
  selectedId?: string | null
}

const props = withDefaults(defineProps<Props>(), {
  selectedId: null,
})

const emit = defineEmits<{
  select: [node: FileNode]
  createFile: [parentNode: FileNode | null]
  createFolder: [parentNode: FileNode | null]
  renameNode: [node: FileNode]
  deleteNode: [node: FileNode]
  moveNode: [sourceNode: FileNode, targetNode: FileNode]
  copyNode: [sourceNode: FileNode, targetNode: FileNode]
}>()

// 搜索功能
const tree = useFileTreeStore()
const searchQuery = ref('')
const isSearching = computed(() => searchQuery.value.trim() !== '')
watch([isSearching, () => tree.isLoading], ([searching, loading]) => {
  if (searching && !loading) void tree.indexWorkspace()
})

// 展开状态管理
const expandedIds = ref<Set<string>>(new Set())

// 选中的文件（例如从快速打开进入）所在的文件夹自动展开
function expandAncestors(nodes: FileNode[], targetId: string, trail: string[] = []): boolean {
  for (const n of nodes) {
    if (n.id === targetId) {
      trail.forEach(id => expandedIds.value.add(id))
      return true
    }
    if (n.children && expandAncestors(n.children, targetId, [...trail, n.id]))
      return true
  }
  return false
}

watch(() => [props.selectedId, props.nodes] as const, ([id]) => {
  if (id)
    expandAncestors(props.nodes, id)
}, { immediate: true })

function revealFolder(id: unknown) {
  if (typeof id === 'string' && expandAncestors(props.nodes, id))
    expandedIds.value.add(id)
}
onMounted(() => emitter.on('reveal-folder', revealFolder))
onUnmounted(() => emitter.off('reveal-folder', revealFolder))

// 拖拽状态
const draggingId = ref<string | null>(null)
const dragOverId = ref<string | null>(null)

// 右键菜单
const contextMenuPosition = ref({ x: 0, y: 0 })
const contextMenuNode = ref<FileNode | null>(null)
const showContextMenu = ref(false)

// 切换折叠状态
const toggleNode = (node: FileNode) => {
  const nodeId = node.id
  if (expandedIds.value.has(nodeId)) {
    expandedIds.value.delete(nodeId)
  } else {
    expandedIds.value.add(nodeId)
    const folder = isSearching.value ? tree.findNodeByPath(props.nodes, node.path) : node
    if (folder) void tree.loadChildren(folder)
  }
}

// 选择节点
const handleSelect = (node: FileNode) => {
  // 与 Typora 一致：单击文件夹整行即可展开 / 折叠
  if (node.type === 'folder')
    toggleNode(node)
  emit('select', node)
}

// 右键菜单
const handleContextMenu = (event: MouseEvent, node: FileNode) => {
  contextMenuPosition.value = { x: event.clientX, y: event.clientY }
  contextMenuNode.value = node
  showContextMenu.value = true
}

const closeContextMenu = () => {
  showContextMenu.value = false
  contextMenuNode.value = null
}

// 菜单操作
const handleCreateFile = () => {
  // 如果右键点击的是文件夹，则在该文件夹下创建；否则在根目录创建
  const parentNode = contextMenuNode.value?.type === 'folder' ? contextMenuNode.value : null
  emit('createFile', parentNode)
  closeContextMenu()
}

const handleCreateFolder = () => {
  // 如果右键点击的是文件夹，则在该文件夹下创建；否则在根目录创建
  const parentNode = contextMenuNode.value?.type === 'folder' ? contextMenuNode.value : null
  emit('createFolder', parentNode)
  closeContextMenu()
}

const handleRename = () => {
  if (contextMenuNode.value) {
    emit('renameNode', contextMenuNode.value)
  }
  closeContextMenu()
}

const handleDelete = () => {
  if (contextMenuNode.value) {
    emit('deleteNode', contextMenuNode.value)
  }
  closeContextMenu()
}

// 拖拽处理
const handleDragStart = (_event: DragEvent, node: FileNode) => {
  draggingId.value = node.id
}

const handleDragOver = (_event: DragEvent, node: FileNode) => {
  dragOverId.value = node.id
}

const handleDrop = async (event: DragEvent, targetNode: FileNode) => {
  const sourceId = event.dataTransfer!.getData('nodeId')
  
  if (!sourceId || sourceId === targetNode.id) {
    draggingId.value = null
    dragOverId.value = null
    return
  }

  // 找到源节点
  const sourceNode = findNodeById(props.nodes, sourceId)
  if (!sourceNode) return

  // 判断是移动还是复制
  if (event.ctrlKey || event.metaKey) {
    emit('copyNode', sourceNode, targetNode)
  } else {
    emit('moveNode', sourceNode, targetNode)
  }

  draggingId.value = null
  dragOverId.value = null
}

// 递归查找节点
const findNodeById = (nodes: FileNode[], id: string): FileNode | null => {
  for (const node of nodes) {
    if (node.id === id) return node
    if (node.children) {
      const found = findNodeById(node.children, id)
      if (found) return found
    }
  }
  return null
}

// 搜索过滤
const filteredNodes = computed(() => {
  if (!isSearching.value) return props.nodes
  return filterNodes(props.nodes, searchQuery.value.toLowerCase())
})

const filterNodes = (nodes: FileNode[], query: string): FileNode[] => {
  const result: FileNode[] = []
  
  for (const node of nodes) {
    const nameMatch = node.name.toLowerCase().includes(query)
    let filteredChildren: FileNode[] = []
    
    if (node.children) {
      filteredChildren = filterNodes(node.children, query)
    }
    
    if (nameMatch || filteredChildren.length > 0) {
      result.push({
        ...node,
        children: filteredChildren.length > 0 ? filteredChildren : node.children,
      })
      
      // 自动展开匹配的节点
      if (node.type === 'folder' && (nameMatch || filteredChildren.length > 0)) {
        expandedIds.value.add(node.id)
      }
    }
  }
  
  return result
}

const clearSearch = () => {
  searchQuery.value = ''
}

// 点击空白处关闭右键菜单
onMounted(() => {
  document.addEventListener('click', closeContextMenu)
})

onUnmounted(() => {
  document.removeEventListener('click', closeContextMenu)
})

// 暴露给父组件的方法
defineExpose({
  expandNode: (nodeId: string) => expandedIds.value.add(nodeId),
  collapseNode: (nodeId: string) => expandedIds.value.delete(nodeId),
  expandAll: () => {
    const expandAll = (nodes: FileNode[]) => {
      nodes.forEach(node => {
        if (node.type === 'folder') {
          expandedIds.value.add(node.id)
          if (node.children) expandAll(node.children)
        }
      })
    }
    expandAll(props.nodes)
  },
  collapseAll: () => expandedIds.value.clear(),
})
</script>

<template>
  <div class="file-tree">
    <!-- 搜索栏 -->
    <div class="search-bar">
      <div class="search-input-wrapper">
        <Search class="search-icon size-4" />
        <input
          v-model="searchQuery"
          type="text"
          placeholder="搜索文件..."
          class="search-input"
        >
        <button
          v-if="isSearching"
          class="clear-btn"
          @click="clearSearch"
        >
          <X class="size-4" />
        </button>
      </div>
    </div>

    <!-- 文件树 -->
    <div class="tree-container">
      <FileTreeNode
        v-for="node in filteredNodes"
        :key="node.id"
        :node="node"
        :is-expanded="expandedIds.has(node.id)"
        :is-selected="selectedId === node.id"
        :is-dragging="draggingId === node.id"
        :expanded-ids="expandedIds"
        :selected-id="selectedId"
        :dragging-id="draggingId"
        @toggle="toggleNode"
        @select="handleSelect"
        @context-menu="handleContextMenu"
        @drag-start="handleDragStart"
        @drag-over="handleDragOver"
        @drop="handleDrop"
      />
      
      <div v-if="tree.error || !filteredNodes.length || (isSearching && tree.indexing)" class="empty-state" role="status">
        <p v-if="tree.error">{{ tree.error }}</p>
        <p v-else-if="tree.isLoading">正在读取文件夹…</p>
        <p v-else-if="isSearching && tree.indexing">正在搜索子文件夹…</p>
        <p v-else-if="isSearching">没有找到匹配的文件</p>
        <p v-else>暂无文件</p>
      </div>
    </div>

    <!-- 右键菜单 -->
    <Teleport to="body">
      <div
        v-if="showContextMenu"
        class="context-menu"
        :style="{
          left: `${contextMenuPosition.x}px`,
          top: `${contextMenuPosition.y}px`,
        }"
        @click.stop
      >
        <div class="context-menu-item" @click="handleCreateFile">
          <Plus class="size-4" />
          <span>新建文件</span>
        </div>
        <div class="context-menu-item" @click="handleCreateFolder">
          <FolderPlus class="size-4" />
          <span>新建文件夹</span>
        </div>
        <div class="context-menu-divider" />
        <div class="context-menu-item" @click="handleRename">
          <span>重命名</span>
        </div>
        <div class="context-menu-item danger" @click="handleDelete">
          <span>删除</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.file-tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  background-color: transparent;
}

.search-bar {
  padding: 4px 10px 6px;
  flex-shrink: 0;
}

.search-input-wrapper {
  position: relative;
  display: flex;
  align-items: center;
}

.search-icon {
  position: absolute;
  left: 8px;
  color: var(--lb-faint);
  pointer-events: none;
}

.search-input {
  width: 100%;
  height: 28px;
  padding: 0 28px 0 28px;
  font-size: 12.5px;
  border: 1px solid transparent;
  border-radius: 6px;
  outline: none;
  transition: border-color 0.15s ease, background-color 0.15s ease;
  background-color: var(--lb-hover);
  color: var(--lb-fg);
}

.search-input:focus {
  border-color: var(--lb-border-strong);
  background-color: var(--lb-bg);
}

.search-input::placeholder {
  color: var(--lb-faint);
}

.clear-btn {
  position: absolute;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  background: none;
  border: none;
  cursor: pointer;
  color: var(--lb-faint);
  border-radius: 4px;
}

.clear-btn:hover {
  background-color: var(--lb-hover);
  color: var(--lb-fg);
}

.tree-container {
  flex: 1;
  overflow-y: auto;
  padding: 2px 0 24px;
}

.empty-state {
  padding: 24px;
  text-align: center;
  color: var(--lb-muted);
  font-size: 13px;
}

/* 右键菜单 */
.context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 180px;
  padding: 4px;
  background-color: var(--lb-popover-bg);
  border: 1px solid var(--lb-border);
  border-radius: 8px;
  box-shadow: var(--lb-shadow);
  color: var(--lb-fg);
}

.context-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  font-size: 13px;
  cursor: pointer;
  border-radius: 5px;
  color: var(--lb-fg);
}

.context-menu-item:hover {
  background-color: var(--lb-active);
}

.context-menu-item.danger {
  color: var(--lb-fg-strong);
}

.context-menu-divider {
  height: 1px;
  margin: 4px 0;
  background-color: var(--lb-border);
}
</style>
