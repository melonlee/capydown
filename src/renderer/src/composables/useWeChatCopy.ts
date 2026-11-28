/**
 * 复制和发布共用公众号排版。面板关闭时按需生成；复制后还原预览的样式和本地图片。
 */
import { useStore } from '@renderer/stores'
import { addPrefix, processClipboardContent } from '@renderer/utils'
import emitter from '@renderer/utils/event'
import { restorePreviewImages } from '@renderer/utils/local-image'

// 复制过程中预览区显示「正在生成」遮罩
export const isCopying = ref(false)
const backLight = ref(false)

function startCopy(): void {
  isCopying.value = true
  backLight.value = true
}

function endCopy(): void {
  backLight.value = false
  setTimeout(() => {
    isCopying.value = false
  }, 800)
}

export function useWeChatCopy() {
  const store = useStore()
  const { isDark, primaryColor } = storeToRefs(store)
  const { toggleDark, editorRefresh } = store

  const copyMode = useStorage(addPrefix(`copyMode`), `txt`)
  const source = ref(``)
  const { copy: copyContent } = useClipboard({ source })

  async function renderWeChatHtml(copySelection = false): Promise<string> {
    const isBeforeDark = isDark.value
    startCopy()
    try {
      if (isBeforeDark)
        toggleDark()
      // 面板关闭时正文编辑不触发公众号排版；复制和发布始终从当前文档生成。
      await editorRefresh()
      const element = document.getElementById('output')
      if (!element)
        return ''
      restorePreviewImages(element)
      const original = element.innerHTML
      try {
        processClipboardContent(primaryColor.value)
        if (copySelection) {
          const selection = window.getSelection()!
          const range = document.createRange()
          range.selectNodeContents(element)
          selection.removeAllRanges()
          selection.addRange(range)
          try {
            if (!document.execCommand('copy'))
              throw new Error('写入剪贴板失败')
          }
          finally {
            selection.removeAllRanges()
          }
        }
        return element.innerHTML
      }
      finally {
        element.innerHTML = original
      }
    }
    finally {
      if (isBeforeDark)
        toggleDark()
      endCopy()
    }
  }

  async function copy(): Promise<void> {
    try {
      const htmlMode = copyMode.value === 'html'
      const html = await renderWeChatHtml(!htmlMode)
      if (!html)
        return
      if (htmlMode)
        await copyContent(html)

      const hasLocalImages = /<img\b[^>]*\ssrc="(?!https?:|data:)[^"]+"/i.test(html)
      toast.success(
        htmlMode ? '已复制 HTML 源码，请进行下一步操作。' : '已复制渲染后的内容到剪贴板，可直接到公众号后台粘贴。',
        hasLocalImages
          ? { description: '文章里有本地图片，粘贴后请在公众号后台重新上传这些图片（或在「格式 → 上传图片…」里配置图床）。', duration: 5000 }
          : undefined,
      )
    }
    catch {
      toast.error('复制到公众号失败')
    }
  }

  return { copy, copyMode, renderWeChatHtml, backLight }
}

/** 供发布对话框通过事件拿到「公众号格式」HTML；在工作台挂载时注册一次 */
export function registerWeChatHtmlProvider(): void {
  const { renderWeChatHtml } = useWeChatCopy()
  const handler = (callback: unknown): void => {
    if (typeof callback === `function`)
      renderWeChatHtml().then(html => callback(html)).catch(() => callback(''))
  }
  onMounted(() => emitter.on(`publish:render-wechat-html`, handler))
  onBeforeUnmount(() => emitter.off(`publish:render-wechat-html`, handler))
}
