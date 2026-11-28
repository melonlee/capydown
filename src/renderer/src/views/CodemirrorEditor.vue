<script setup lang="ts">
/**
 * 主工作台（Typora 式）：
 *   标题栏 ─ 侧边栏（文件 / 大纲）─ 单栏实时预览编辑器 ─ 可开关的公众号预览面板
 * 所有操作都通过 runCommand(id) 进入：菜单、快捷键、命令面板共用一套命令表（src/shared/commands.ts）。
 */
import type { PaletteItem, PaletteMode } from '@renderer/components/workbench/CommandPalette.vue'
import type { FileNode } from '@renderer/types'
import CssEditor from '@renderer/components/CodemirrorEditor/CssEditor.vue'
import FileTreePanel from '@renderer/components/CodemirrorEditor/FileTreePanel.vue'
import InsertFormDialog from '@renderer/components/CodemirrorEditor/InsertFormDialog.vue'
import RightSlider from '@renderer/components/CodemirrorEditor/RightSlider.vue'
import UploadImgDialog from '@renderer/components/CodemirrorEditor/UploadImgDialog.vue'
import PublishDialog from '@renderer/components/PublishDialog.vue'
import RunLoading from '@renderer/components/RunLoading.vue'
import CommandPalette from '@renderer/components/workbench/CommandPalette.vue'
import InsertMenu from '@renderer/components/workbench/InsertMenu.vue'
import OutlinePanel from '@renderer/components/workbench/OutlinePanel.vue'
import SelectionToolbar from '@renderer/components/workbench/SelectionToolbar.vue'
import SidebarActions from '@renderer/components/workbench/SidebarActions.vue'
import StatusBar from '@renderer/components/workbench/StatusBar.vue'
import TitleBar from '@renderer/components/workbench/TitleBar.vue'
import ProofreadPanel from '@renderer/components/workbench/ProofreadPanel.vue'
import WeChatPanel from '@renderer/components/workbench/WeChatPanel.vue'
import { loadedTick, useDocument } from '@renderer/composables/useDocument'
import { bindProofreadEditor, useProofread } from '@renderer/composables/useProofread'
import { registerWeChatHtmlProvider, useWeChatCopy } from '@renderer/composables/useWeChatCopy'
import { computeTextStats, extractOutline, type FormatCommand, MarkdownEditor } from '@renderer/editor'
import { activeOutlineIndex } from '@renderer/editor/markdown-utils'
import { documentAnchorLine, resolveDocumentLink } from '@renderer/editor/document-links'
import { runTableCommand, tableContext } from '@renderer/editor/table-commands'
import { tableActionFor, type TableAvailability, type TableCommand } from '../../../shared/table-actions'
import { useDisplayStore, useStore, useWorkspaceStore } from '@renderer/stores'
import { useFileTreeStore } from '@renderer/stores/fileTree'
import { useWorkbenchStore } from '@renderer/stores/workbench'
import { checkImage, toBase64 } from '@renderer/utils'
import emitter from '@renderer/utils/event'
import fileApi from '@renderer/utils/file'
import { loadLocalImage } from '@renderer/utils/local-image'
import { buildPrintHtml } from '@renderer/utils/export-document'
import DOMPurify from 'dompurify'
import mermaid from 'mermaid'
import * as path from 'path-browserify'
import { APP_DISPLAY_NAME } from '../../../shared/brand'
import { markAppReady } from '@renderer/utils/boot'
import { acceleratorFor, APP_COMMANDS, COMMAND_MAP, formatAccelerator, matchShortcut, parseAccelerator } from '../../../shared/commands'

const store = useStore()
const display = useDisplayStore()
const fileTree = useFileTreeStore()
const workspace = useWorkspaceStore()
const wb = useWorkbenchStore()
const doc = useDocument()
const { copy: copyToWeChat } = useWeChatCopy()
registerWeChatHtmlProvider()

const isMac = /Mac/i.test(navigator.userAgent)
const editorHost = ref<HTMLElement>()
const mainEl = ref<HTMLElement>()
const insertMenu = ref<InstanceType<typeof InsertMenu>>()
/** 给浮动工具栏 / 插入菜单用的编辑器引用（editor 变量本身不是响应式的） */
const editorRef = shallowRef<MarkdownEditor | null>(null)
const wechatPanel = ref<InstanceType<typeof WeChatPanel>>()
let editor: MarkdownEditor | null = null
const tableActions = shallowRef<TableAvailability | null>(null)

function updateTableActions(): void {
  tableActions.value = editor && store.currentFileType === 'markdown' && !wb.sourceMode
    ? tableContext(editor.view.state)?.can ?? null
    : null
}

// ------------------------------------------------------------------ 编辑器里的图片 / 表格 / mermaid

function resolveImage(src: string): string | Promise<string> {
  const docFile = store.currentFilePath || wb.docPath
  return loadLocalImage(src, docFile ? path.dirname(docFile) : fileTree.currentWorkspacePath)
}

async function openEditorLink(href: string): Promise<void> {
  if (/^(https?:|mailto:)/i.test(href)) {
    window.open(href, '_blank', 'noopener')
    return
  }
  const origin = wb.docPath
  const target = resolveDocumentLink(href, origin, fileTree.currentWorkspacePath)
  if (!target) {
    toast.info('无法在当前工作区打开这个链接')
    return
  }
  if (target.path !== origin && !await doc.openPath(target.path, true)) {
    if (wb.docPath === origin)
      toast.info('未找到链接指向的文件或文件夹')
    return
  }
  if (target.fragment && editor && wb.docPath === target.path) {
    const line = documentAnchorLine(editor.view.state, target.fragment)
    if (line !== undefined)
      editor.scrollToLine(line)
    else
      toast.info(`未找到锚点 #${target.fragment}`)
  }
}

function onDocumentLink(href: unknown) {
  if (typeof href === 'string')
    void openEditorLink(href)
}

let mermaidSeq = 0
const MERMAID_LIGHT_INIT = JSON.stringify({ theme: 'neutral' })
const MERMAID_NIGHT_INIT = JSON.stringify({
  theme: 'base',
  themeVariables: {
    darkMode: true,
    background: '#1e1e1e',
    primaryColor: '#2a2a2a',
    primaryTextColor: '#e0e0e0',
    primaryBorderColor: '#777777',
    secondaryColor: '#262626',
    tertiaryColor: '#232323',
    lineColor: '#9a9a9a',
    textColor: '#d0d0d0',
    noteBkgColor: '#2a2a2a',
    noteTextColor: '#d0d0d0',
  },
})
async function renderMermaid(code: string) {
  // 编辑区里的图表用灰阶 neutral 主题（与界面一致）；公众号输出的 mermaid 不受影响。
  // 用户自己写了 %%{init}%% 指令时尊重用户设置。
  const init = wb.effectiveTheme === 'night' ? MERMAID_NIGHT_INIT : MERMAID_LIGHT_INIT
  const themed = /^\s*%%\{/.test(code) ? code : `%%{init: ${init}}%%\n${code}`
  await mermaid.parse(themed)
  const { svg } = await mermaid.render(`lb-mmd-${++mermaidSeq}`, themed)
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ['foreignObject'] })
}

// ------------------------------------------------------------------ 派生信息：预览、大纲、字数

const refreshAll = useDebounceFn(() => {
  if (!editor)
    return
  if (wb.wechatOpen)
    store.editorRefresh()
  const text = editor.getValue()
  wb.stats = computeTextStats(text)
  wb.outline = extractOutline(text)
  updateActiveHeading('cursor')
}, 250)

function updateActiveHeading(source: 'cursor' | 'scroll') {
  if (!editor)
    return
  const line = source === 'cursor' ? editor.cursorLine() : editor.topVisibleLine()
  wb.activeHeading = activeOutlineIndex(wb.outline, line)
}

let selectionFrame = 0
function onSelectionChange() {
  cancelAnimationFrame(selectionFrame)
  selectionFrame = requestAnimationFrame(() => {
    if (!editor)
      return
    updateTableActions()
    const sel = editor.somethingSelected() ? editor.getSelection() : ''
    wb.selectionStats = sel ? computeTextStats(sel) : null
    updateActiveHeading('cursor')
  })
}

let scrollFrame = 0
function onScroll() {
  cancelAnimationFrame(scrollFrame)
  scrollFrame = requestAnimationFrame(() => {
    if (!editor)
      return
    if (!editor.view.hasFocus)
      updateActiveHeading('scroll')
    // 公众号预览跟随编辑区滚动
    const el = wechatPanel.value?.scroller
    if (wb.wechatOpen && el)
      el.scrollTop = editor.scrollRatio() * (el.scrollHeight - el.clientHeight)
  })
}

watch(loadedTick, async () => {
  updateTableActions()
  await nextTick()
  refreshAll()
})

// ------------------------------------------------------------------ 图片上传（粘贴 / 拖入 / 对话框）

const isImgLoading = ref(false)

function beforeUpload(file: File) {
  const checkResult = checkImage(file)
  if (!checkResult.ok) {
    toast.error(checkResult.msg!)
    return false
  }
  const imgHost = localStorage.getItem(`imgHost`) || `default`
  localStorage.setItem(`imgHost`, imgHost)
  const config = localStorage.getItem(`${imgHost}Config`)
  if (!(imgHost === `default` || config)) {
    toast.error(`请先配置 ${imgHost} 图床参数`)
    return false
  }
  return true
}

function uploaded(imageUrl: string) {
  if (!imageUrl) {
    toast.error(`上传图片未知异常`)
    return
  }
  display.toggleShowUploadImgDialog(false)
  editor?.replaceSelection(`\n![](${imageUrl})\n`)
  toast.success(`图片上传成功`)
}

/** 默认图床 = 本地：像 Typora 一样把图片复制到「文档所在目录/assets/」，写入相对路径 */
function isLocalImageHost() {
  const host = localStorage.getItem(`imgHost`) || `default`
  return host === `default`
}

async function saveImageLocally(file: File, base64: string): Promise<string> {
  const docPath = store.currentFilePath || wb.docPath
  if (!docPath || !/\.(md|markdown)$/i.test(docPath))
    throw new Error(`请先打开一篇 Markdown 文档再插入图片`)
  return window.$api.saveImageAsset(docPath, file.name, file.type, base64)
}

function uploadImage(file: File, cb?: (url: any) => void) {
  isImgLoading.value = true
  toBase64(file)
    .then(base64Content => isLocalImageHost() ? saveImageLocally(file, base64Content) : fileApi.fileUpload(base64Content, file))
    .then((url) => {
      if (cb) {
        cb(url)
      }
      else if (isLocalImageHost()) {
        display.toggleShowUploadImgDialog(false)
        editor?.replaceSelection(`![](${url})`)
        toast.success(`图片已保存到 ${url}`, { duration: 1600 })
      }
      else {
        uploaded(url)
      }
    })
    .catch(err => toast.error(String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')))
    .finally(() => (isImgLoading.value = false))
}

function onPasteFiles(files: File[]) {
  if (isImgLoading.value)
    return true
  for (const f of files) {
    if (beforeUpload(f))
      uploadImage(f)
  }
  return true
}

/** 拖入图片：上传；拖入包含 .md 与图片的文件夹：上传其中的本地图片并替换链接（原有功能） */
function onDropFiles(evt: DragEvent) {
  const items = Array.from(evt.dataTransfer?.items ?? [])
  if (!items.length)
    return false
  const pos = editor?.view.posAtCoords({ x: evt.clientX, y: evt.clientY })
  if (pos != null)
    editor?.view.dispatch({ selection: { anchor: pos } })
  for (const item of items) {
    if (item.kind !== 'file')
      continue
    // getAsFileSystemHandle 可能不存在或被拒绝（非真实文件系统拖放），此时按普通文件处理
    let handlePromise: Promise<any> | undefined
    try {
      handlePromise = (item as any).getAsFileSystemHandle?.()
    }
    catch {}
    const file = item.getAsFile()
    Promise.resolve(handlePromise).catch(() => null).then(async (handle: any) => {
      if (handle?.kind === 'directory') {
        const list = await readDirectoryHandle(handle)
        const md = await readFirstMarkdown(list)
        if (md)
          uploadMarkdownImages(md, list)
      }
      else if (file && file.type.startsWith('image/') && beforeUpload(file)) {
        uploadImage(file)
      }
    })
  }
  return true
}

async function readDirectoryHandle(root: any) {
  const result: { path: string, file?: File }[] = []
  try {
    const dirs: { handle: any, prefix: string }[] = [{ handle: root, prefix: `${root.name}/` }]
    for (const { handle: dir, prefix } of dirs) {
      for await (const [, handle] of dir) {
        if (handle.kind === `file`)
          result.push({ path: prefix + handle.name, file: await handle.getFile() })
        else
          dirs.push({ handle, prefix: `${prefix}${handle.name}/` })
      }
    }
  }
  catch (err) {
    console.error(err)
  }
  return result
}

function readFirstMarkdown(list: { path: string, file?: File }[]) {
  const found = list.find(item => /\.md$/.test(item.path) && item.file)
  if (!found)
    return Promise.resolve(null)
  return new Promise<{ str: string, path: string }>((resolve) => {
    const reader = new FileReader()
    reader.readAsText(found.file!, `UTF-8`)
    reader.onload = evt => resolve({ str: evt.target!.result as string, path: found.path })
  })
}

async function uploadMarkdownImages(md: { str: string, path: string }, list: { path: string, file?: File }[]) {
  const root = md.path.match(/.+?\//)![0]
  const images = [...md.str.matchAll(/!\[(.*?)\]\((.*?)\)/g)]
  const results = await Promise.all(images.map(([, , raw]) => new Promise<{ matchStr: string, url: string }>((resolve) => {
    const matchStr = raw.replace(/^.\//, ``)
    const { file } = list.find(f => f.path === `${root}${matchStr}`) || {}
    if (!file)
      return resolve({ matchStr, url: raw })
    uploadImage(file, url => resolve({ matchStr, url }))
  })))
  let str = md.str
  for (const item of results) {
    str = str.replace(`](./${item.matchStr})`, `](${item.url})`).replace(`](${item.matchStr})`, `](${item.url})`)
  }
  editor?.setValue(str)
}

// ------------------------------------------------------------------ 发布 / 发布前校对

const showPublishDialog = ref(false)
const publishContent = ref('')
const proofread = useProofread()
bindProofreadEditor(() => editor, () => wb.docPath)

function startProofread() {
  showPublishDialog.value = false
  proofread.start()
}

// ------------------------------------------------------------------ 命令面板

const palette = reactive({ open: false, mode: 'files' as PaletteMode, hasSelection: false })

function openPalette(mode: PaletteMode) {
  if (palette.open && palette.mode === mode) {
    palette.open = false
    return
  }
  palette.hasSelection = !!editor?.somethingSelected()
  palette.mode = mode
  palette.open = true
}

const paletteCommands = computed<PaletteItem[]>(() => APP_COMMANDS
  .filter((c) => {
    const table = tableActionFor(c.id)
    return c.palette !== false && (!table || tableActions.value?.[table])
  })
  .map(c => ({
    id: c.id,
    label: c.label,
    group: c.category,
    shortcut: acceleratorFor(c, isMac) ? formatAccelerator(acceleratorFor(c, isMac)!, isMac) : undefined,
  })))

function onPaletteRun(id: string) {
  runCommand(id)
}

function onPaletteOpenFile(node: FileNode) {
  doc.openNode(node)
}

// ------------------------------------------------------------------ 命令

const renaming = ref(false)

async function renameCurrent(name: string) {
  const node = fileTree.findNodeByPath(fileTree.fileTree, wb.docPath)
  if (!node)
    return
  await doc.flushSave()
  const oldPath = node.path
  const result = await fileTree.renameNode(node, name)
  if (result) {
    doc.pathChanged(oldPath, result)
    const fresh = fileTree.findNodeByPath(fileTree.fileTree, result)
    if (fresh)
      fileTree.selectNode(fresh)
  }
}

function toggleSidebarTab(tab: 'files' | 'outline') {
  if (wb.sidebarOpen && wb.sidebarTab === tab) {
    wb.sidebarOpen = false
  }
  else {
    wb.sidebarTab = tab
    wb.sidebarOpen = true
  }
}

// ------------------------------------------------------------------ 导出 PDF / Word

const exporting = ref(false)
async function exportDocument(format: 'pdf' | 'docx') {
  if (!editor || store.currentFileType === 'image' || store.currentFileType === 'pdf') {
    toast.error('请先打开一篇 Markdown 文档')
    return
  }
  if (exporting.value)
    return
  exporting.value = true
  const markdown = editor.getValue()
  const docPath = store.currentFilePath || wb.docPath || undefined
  const title = wb.docName || '未命名'
  const label = format === 'pdf' ? 'PDF' : 'Word'
  try {
    let result: { canceled?: boolean, filePath?: string, error?: string }
    if (format === 'pdf') {
      const html = await buildPrintHtml({
        markdown,
        // Night 是屏幕主题，打印一律用浅色
        theme: wb.effectiveTheme === 'newsprint' ? 'newsprint' : 'github',
        baseDir: docPath ? path.dirname(docPath) : fileTree.currentWorkspacePath,
        title,
      })
      result = await window.$api.exportPdf(html, docPath, title)
    }
    else {
      result = await window.$api.exportDocx(markdown, docPath, title)
    }
    if (result.canceled)
      return
    if (result.error || !result.filePath) {
      toast.error(`导出 ${label} 失败：${result.error || '未知错误'}`)
      return
    }
    const filePath = result.filePath
    toast.success(`已导出 ${label}：${path.basename(filePath)}`, {
      duration: 6000,
      action: { label: isMac ? '在访达中显示' : '在文件夹中显示', onClick: () => window.$api.showExportedFile(filePath) },
    })
  }
  catch (error: any) {
    toast.error(`导出 ${label} 失败：${error?.message || error}`)
  }
  finally {
    exporting.value = false
  }
}

const FORMAT_COMMANDS: Record<string, FormatCommand> = {
  'para.h1': 'h1',
  'para.h2': 'h2',
  'para.h3': 'h3',
  'para.h4': 'h4',
  'para.h5': 'h5',
  'para.h6': 'h6',
  'para.paragraph': 'paragraph',
  'para.codeBlock': 'codeBlock',
  'para.quote': 'quote',
  'para.ol': 'ol',
  'para.ul': 'ul',
  'para.task': 'task',
  'para.hr': 'hr',
  'fmt.bold': 'bold',
  'fmt.italic': 'italic',
  'fmt.strike': 'strike',
  'fmt.code': 'code',
  'fmt.link': 'link',
  'fmt.image': 'image',
}

function runCommand(id: string) {
  const table = tableActionFor(id)
  if (table) {
    if (editor && store.currentFileType === 'markdown' && !wb.sourceMode)
      runTableCommand(editor.view, table)
    return
  }
  const fmt = FORMAT_COMMANDS[id]
  if (fmt) {
    if (editor && store.currentFileType !== 'image' && store.currentFileType !== 'pdf')
      editor.exec(fmt)
    return
  }
  switch (id) {
    case 'file.new': emitter.emit('new-file'); break
    case 'file.quickOpen': openPalette('files'); break
    case 'app.commandPalette': openPalette('commands'); break
    case 'file.save':
      doc.flushSave().then(ok => ok && wb.docPath && toast.success('已保存', { duration: 1200 }))
      break
    case 'file.rename': renaming.value = !!wb.docPath; break
    case 'file.import': store.importMarkdownContent(); break
    case 'file.exportMd': store.exportEditorContent2MD(); break
    case 'file.exportHtml': store.exportEditorContent2HTML(); break
    case 'file.exportPdf': exportDocument('pdf'); break
    case 'file.exportDocx': exportDocument('docx'); break
    case 'file.closeWorkspace':
      void doc.changeWorkspace(null)
      break
    case 'app.settings': store.isOpenRightSlider = !store.isOpenRightSlider; break

    case 'edit.undo': editor?.undo(); break
    case 'edit.redo': editor?.redo(); break
    case 'edit.find': editor?.openSearch(); break
    case 'edit.format': store.formatContent(); break

    case 'para.table': display.toggleShowInsertFormDialog(true); break
    case 'fmt.uploadImage': display.toggleShowUploadImgDialog(true); break

    case 'view.sourceMode': wb.sourceMode = !wb.sourceMode; break
    case 'view.sidebar': wb.sidebarOpen = !wb.sidebarOpen; break
    case 'view.outline': toggleSidebarTab('outline'); break
    case 'view.files': toggleSidebarTab('files'); break
    case 'view.focus': wb.focusMode = !wb.focusMode; break
    case 'view.typewriter': wb.typewriterMode = !wb.typewriterMode; break
    case 'view.statusBar': wb.statusBarVisible = !wb.statusBarVisible; break
    case 'view.wechat': wb.wechatOpen = !wb.wechatOpen; break

    case 'theme.github': wb.setTheme('github'); break
    case 'theme.newsprint': wb.setTheme('newsprint'); break
    case 'theme.night': wb.setTheme('night'); break
    case 'theme.followSystem': wb.followSystem = !wb.followSystem; break
    case 'theme.toggleDark': wb.toggleDark(); break
    case 'theme.articleStyle':
      wb.wechatOpen = true
      store.isOpenRightSlider = true
      break
    case 'theme.customCss':
      wb.wechatOpen = true
      if (!display.isShowCssEditor)
        display.toggleShowCssEditor()
      setTimeout(() => store.cssEditor?.refresh(), 50)
      break

    case 'wechat.copy': copyToWeChat(); break
    case 'wechat.publish':
      publishContent.value = editor?.getValue() ?? ''
      showPublishDialog.value = true
      break

    case 'ai.proofread': startProofread(); break
  }
  if (id !== 'file.rename' && !id.startsWith('file.') && !palette.open)
    editor?.focus()
}

// 快捷键：在捕获阶段统一处理，阻止默认行为后菜单不会再重复触发
const SHORTCUTS = APP_COMMANDS.filter(c => acceleratorFor(c, isMac)).map(c => ({ id: c.id, spec: parseAccelerator(acceleratorFor(c, isMac)!) }))
const lastHandled = new Map<string, number>()

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229)
    return
  const hit = SHORTCUTS.find(s => matchShortcut(e, s.spec, isMac))
  if (!hit)
    return
  const cmd = COMMAND_MAP[hit.id]
  const target = e.target as HTMLElement | null
  const inEditor = !!(editor && target && editor.view.dom.contains(target))
  const inOtherInput = !inEditor && !!target?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"]')
  // 对话框 / 输入框里的编辑快捷键（撤销、加粗…）交给原生处理
  if (inOtherInput && (cmd.editor || hit.id === 'file.save'))
    return
  if (cmd.editor && !editor)
    return
  e.preventDefault()
  e.stopPropagation()
  lastHandled.set(hit.id, Date.now())
  runCommand(hit.id)
}

function onMenuCommand(id: unknown) {
  if (typeof id !== 'string')
    return
  // 同一个快捷键既被页面处理又被菜单触发时，忽略菜单那一次
  if (Date.now() - (lastHandled.get(id) ?? 0) < 400)
    return
  // 焦点在对话框输入框里时，菜单的撤销 / 重做作用于输入框，其余编辑命令忽略
  const cmd = COMMAND_MAP[id]
  const active = document.activeElement as HTMLElement | null
  const inOtherInput = !!active && !(editor && editor.view.dom.contains(active)) && !!active.closest('input, textarea, [contenteditable="true"]')
  if (cmd?.editor && inOtherInput) {
    if (id === 'edit.undo' || id === 'edit.redo')
      document.execCommand(id === 'edit.undo' ? 'undo' : 'redo')
    return
  }
  runCommand(id)
}

// ------------------------------------------------------------------ 状态同步

watch(() => wb.sourceMode, (on) => {
  editor?.setSourceMode(on)
  updateTableActions()
})
watch(() => wb.focusMode, on => editor?.setFocusMode(on))
watch(() => wb.typewriterMode, on => editor?.setTypewriterMode(on))

watch(() => wb.menuState, state => window.$api.updateMenuState?.(JSON.parse(JSON.stringify(state))), { immediate: true, deep: true })

watch(() => [wb.docName, workspace.currentWorkspace?.name] as const, ([name, ws]) => {
  window.$api.setWindowTitle(name ? `${name}${ws ? ` — ${ws}` : ''}` : (ws ? `${ws} — ${APP_DISPLAY_NAME}` : APP_DISPLAY_NAME))
}, { immediate: true })

// 右侧同时打开公众号预览和 CSS 编辑器时，窗口不够宽就暂时收起左侧边栏；CSS 编辑器关闭后再恢复
let sidebarAutoHidden = false
watch(() => display.isShowCssEditor, (open) => {
  if (open && wb.sidebarOpen && window.innerWidth - wb.sidebarWidth - 436 - 360 < 480) {
    wb.sidebarOpen = false
    sidebarAutoHidden = true
  }
  else if (!open && sidebarAutoHidden) {
    wb.sidebarOpen = true
    sidebarAutoHidden = false
  }
})

// 打开公众号预览时立刻同步一次滚动位置
watch(() => wb.wechatOpen, async (open) => {
  if (open) {
    await store.editorRefresh()
    setTimeout(onScroll, 260)
  }
})

// 新工作区先清除旧文档；根目录和编辑器就绪后恢复该工作区的文档。
watch(() => fileTree.currentWorkspacePath, () => doc.resetDocument(), { flush: 'sync' })
watch([editorRef, () => fileTree.readyWorkspace], ([ed, workspacePath]) => {
  if (ed && workspacePath)
    void doc.openInitial().finally(markAppReady)
})

// 侧边栏拖拽调宽
const resizing = ref(false)
function startResize(e: MouseEvent) {
  resizing.value = true
  const startX = e.clientX
  const startW = wb.sidebarWidth
  const move = (ev: MouseEvent) => {
    wb.sidebarWidth = Math.max(200, Math.min(420, startW + ev.clientX - startX))
  }
  const up = () => {
    resizing.value = false
    document.removeEventListener('mousemove', move)
    document.removeEventListener('mouseup', up)
  }
  document.addEventListener('mousemove', move)
  document.addEventListener('mouseup', up)
}

// ------------------------------------------------------------------ 图片 / PDF 文件预览

const imageBase64 = ref('')
const pdfBase64 = ref('')
watch([() => store.currentFilePath, () => store.currentFileType], async ([p, type], _, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  imageBase64.value = ''
  pdfBase64.value = ''
  try {
    if (type === 'image' && p) {
      const data = await window.$api.readImageAsBase64(p)
      if (current) imageBase64.value = data
    }
    else if (type === 'pdf' && p) {
      const data = await window.$api.readPdfAsBase64(p)
      if (current) pdfBase64.value = data
    }
  }
  catch (error: any) {
    if (current) toast.error(`无法加载文件：${error?.message || '未知错误'}`)
  }
}, { immediate: true })

function openPdfExternally() {
  window.$api.openPdfExternally(store.currentFilePath)
}

const isTextView = computed(() => store.currentFileType !== 'image' && store.currentFileType !== 'pdf')

// ------------------------------------------------------------------ 生命周期

onMounted(() => {
  editor = new MarkdownEditor({
    parent: editorHost.value!,
    preview: { resolveImage, renderMermaid },
    onDocChange: () => {
      doc.markDirty()
      refreshAll()
    },
    onSelectionChange,
    onScroll,
    onPasteFiles,
    onDropFiles,
    openLink: openEditorLink,
    onContextMenu: (ctx) => {
      updateTableActions()
      const available = tableActions.value
      window.$api.showEditorContextMenu?.(available
        ? { ...ctx, tableActions: (Object.keys(available) as TableCommand[]).filter(id => available[id]) }
        : ctx)
    },
    onInsertButton: anchor => insertMenu.value?.show(anchor),
  })
  editorRef.value = markRaw(editor)
  store.editor = markRaw(editor) as any
  // 端到端测试钩子：只在开发模式或 CAPYDOWN_E2E=1 启动时暴露
  if (import.meta.env.DEV || window.$api?.isE2E)
    (window as any).__lbEditor = editor
  editor.setSourceMode(wb.sourceMode)
  editor.setFocusMode(wb.focusMode)
  editor.setTypewriterMode(wb.typewriterMode)
  refreshAll()

  window.addEventListener('keydown', onKeydown, true)
  window.addEventListener('beforeunload', doc.flushSave)
  emitter.on('command', onMenuCommand)
  emitter.on('open-document-link', onDocumentLink)
  emitter.on('publish:open-dialog', () => runCommand('wechat.publish'))
})

onBeforeUnmount(() => {
  doc.flushSave()
  window.removeEventListener('keydown', onKeydown, true)
  window.removeEventListener('beforeunload', doc.flushSave)
  cancelAnimationFrame(scrollFrame)
  cancelAnimationFrame(selectionFrame)
  emitter.off('command', onMenuCommand)
  emitter.off('open-document-link', onDocumentLink)
  emitter.off('publish:open-dialog')
  editor?.destroy()
  editor = null
  editorRef.value = null
  delete (window as any).__lbEditor
  store.editor = null
})

</script>

<template>
  <div class="lb-app container" :class="{ 'is-resizing': resizing }">
    <aside class="lb-sidebar" :class="{ 'is-open': wb.sidebarOpen }" :style="{ width: wb.sidebarOpen ? `${wb.sidebarWidth}px` : '0px' }">
      <div class="lb-sidebar-inner" :style="{ width: `${wb.sidebarWidth}px` }">
        <div class="lb-sidebar-drag draggable-area" />
        <div class="lb-sidebar-tabs">
          <button :class="{ 'is-active': wb.sidebarTab === 'files' }" @click="wb.sidebarTab = 'files'">
            文件
          </button>
          <button :class="{ 'is-active': wb.sidebarTab === 'outline' }" @click="wb.sidebarTab = 'outline'">
            大纲
          </button>
        </div>
        <FileTreePanel v-show="wb.sidebarTab === 'files'" />
        <OutlinePanel v-show="wb.sidebarTab === 'outline'" @jump="line => editor?.scrollToLine(line)" />
        <SidebarActions @run="runCommand" />
      </div>
      <div v-if="wb.sidebarOpen" class="lb-sidebar-resizer" @mousedown.prevent="startResize" />
    </aside>

    <div class="lb-column">
      <TitleBar
        v-model:renaming="renaming"
        :table-actions="tableActions"
        @focus-editor="editor?.focus()"
        @table-action="action => runCommand(`table.${action}`)"
        :class="{ 'has-traffic-lights': !wb.sidebarOpen }"
        @rename="renameCurrent"
        @toggle-wechat="runCommand('view.wechat')"
      />

      <div class="lb-body">
        <main ref="mainEl" class="lb-main">
          <div v-show="isTextView" ref="editorHost" class="lb-editor" />
          <SelectionToolbar v-if="isTextView" :editor="editorRef" :container="mainEl" @run="runCommand" />
          <InsertMenu ref="insertMenu" :editor="editorRef" @run="runCommand" />

          <div v-if="store.currentFileType === 'image'" class="lb-file-view">
            <img v-if="imageBase64" :src="imageBase64" :alt="wb.docName">
            <p class="lb-file-caption">
              {{ store.currentFilePath.split('/').pop() }}
            </p>
          </div>

          <div v-if="store.currentFileType === 'pdf'" class="lb-file-view is-pdf">
            <iframe v-if="pdfBase64" :src="pdfBase64" />
            <button class="lb-link-btn" @click="openPdfExternally">
              在系统中打开
            </button>
          </div>

          <div v-if="!wb.docPath && isTextView" class="lb-empty">
            <p class="lb-empty-title">
              没有打开的文档
            </p>
            <p class="lb-empty-actions">
              <button @click="runCommand('file.new')">
                新建文件 <kbd>{{ isMac ? '⌘N' : 'Ctrl+N' }}</kbd>
              </button>
              <button @click="runCommand('file.quickOpen')">
                快速打开 <kbd>{{ isMac ? '⌘P' : 'Ctrl+P' }}</kbd>
              </button>
            </p>
          </div>

          <StatusBar @toggle-sidebar="runCommand('view.sidebar')" @toggle-source="runCommand('view.sourceMode')" @open-settings="runCommand('app.settings')" />
        </main>

        <WeChatPanel ref="wechatPanel" @publish="runCommand('wechat.publish')" />
        <ProofreadPanel />
        <CssEditor class="lb-side-panel" />
        <RightSlider />
      </div>
    </div>

    <UploadImgDialog @upload-image="uploadImage" />
    <InsertFormDialog />
    <RunLoading />

    <AlertDialog v-model:open="store.isOpenConfirmDialog">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>提示</AlertDialogTitle>
          <AlertDialogDescription>
            此操作将丢失本地自定义样式，是否继续？
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction @click="store.resetStyle()">
            确认
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <CommandPalette
      v-model="palette.open"
      :mode="palette.mode"
      :commands="paletteCommands"
      :recent-files="doc.recentFiles.value"
      :current-path="wb.docPath"
      @open-file="onPaletteOpenFile"
      @run="onPaletteRun"
    />

    <PublishDialog v-model="showPublishDialog" :content="publishContent" @proofread="startProofread" />

  </div>
</template>

<style scoped>
.lb-app {
  height: 100vh;
  width: 100vw;
  max-width: none;
  padding: 0;
  display: flex;
  background: var(--lb-bg);
  color: var(--lb-fg);
  font-family: var(--lb-ui-font);
  overflow: hidden;
}

.lb-app.is-resizing {
  cursor: col-resize;
  user-select: none;
}

.lb-column {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.lb-body {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

/* 侧边栏 */
.lb-sidebar {
  position: relative;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--lb-sidebar-bg);
  transition: width 0.22s ease;
}

.lb-sidebar-drag {
  height: 38px;
  flex-shrink: 0;
}

.lb-sidebar.is-open {
  border-right: 1px solid var(--lb-border);
}

.is-resizing .lb-sidebar {
  transition: none;
}

.lb-sidebar-inner {
  height: 100%;
  display: flex;
  flex-direction: column;
}

/* Typora 式文字标签：文件 / 大纲，当前项加深并带一条细下划线 */
.lb-sidebar-tabs {
  display: flex;
  justify-content: center;
  gap: 22px;
  margin: 0 12px 8px;
  border-bottom: 1px solid var(--lb-border);
}

.lb-sidebar-tabs button {
  position: relative;
  height: 28px;
  padding: 0 2px;
  font-size: 12px;
  letter-spacing: 0.08em;
  color: var(--lb-faint);
  border: none;
  background: transparent;
  cursor: pointer;
  transition: color 0.15s;
}

.lb-sidebar-tabs button:hover {
  color: var(--lb-fg);
}

.lb-sidebar-tabs button.is-active {
  color: var(--lb-fg-strong);
  font-weight: 600;
}

.lb-sidebar-tabs button.is-active::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -1px;
  height: 1.5px;
  background: var(--lb-fg-strong);
}

.lb-sidebar-resizer {
  position: absolute;
  top: 0;
  right: -3px;
  width: 6px;
  height: 100%;
  cursor: col-resize;
  z-index: 10;
}

/* 主编辑区 */
.lb-main {
  position: relative;
  flex: 1;
  min-width: 320px;
  background: var(--lb-bg);
}

.lb-side-panel {
  flex-shrink: 0;
  background: var(--lb-bg);
  border-left: 1px solid var(--lb-border);
}

.lb-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  background: var(--lb-bg);
  color: var(--lb-muted);
}

.lb-empty-title {
  font-size: 15px;
  color: var(--lb-fg);
}

.lb-empty-actions {
  display: flex;
  gap: 10px;
}

.lb-empty-actions button {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 12px;
  font-size: 13px;
  border-radius: 7px;
  border: 1px solid var(--lb-border-strong);
  background: var(--lb-bg);
  color: var(--lb-fg);
  cursor: pointer;
}

.lb-empty-actions button:hover {
  background: var(--lb-hover);
}

.lb-empty-actions kbd {
  font-family: var(--lb-ui-font);
  font-size: 11px;
  color: var(--lb-faint);
}

.lb-file-view {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 40px;
  overflow: auto;
}

.lb-file-view img {
  max-width: 100%;
  max-height: calc(100% - 40px);
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.12);
}

.lb-file-view.is-pdf iframe {
  width: 100%;
  flex: 1;
  border: none;
  border-radius: 6px;
  background: #fff;
}

.lb-file-caption {
  font-size: 12px;
  color: var(--lb-muted);
}

.lb-link-btn {
  font-size: 12px;
  text-decoration: underline;
  text-underline-offset: 3px;
  color: var(--lb-link);
  background: none;
  border: none;
  cursor: pointer;
}
</style>
