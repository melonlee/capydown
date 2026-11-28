import type { EditorState, Range, SelectionRange, TransactionSpec } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'
import { syntaxTree } from '@codemirror/language'
import { findClusterBreak, StateField } from '@codemirror/state'
import { BlockWrapper, Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import DOMPurify from 'dompurify'
import { frontMatterLength } from './markdown-utils'

export interface HtmlPreviewOptions {
  resolveImage: (src: string) => string | Promise<string>
  openLink?: (href: string) => void
}

const inlineTags = new Set(['a', 'abbr', 'b', 'bdi', 'code', 'del', 'em', 'i', 'ins', 'kbd', 'mark', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'u', 'var'])
const allowedTags = [...inlineTags, 'article', 'aside', 'blockquote', 'br', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'img', 'li', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']
const allowedAttributes = ['align', 'alt', 'colspan', 'dir', 'height', 'href', 'open', 'rowspan', 'src', 'start', 'title', 'width']

/** Decode HTML attributes in an inert template, never in the editor document. */
function openingTag(source: string): Element | null {
  if (typeof document === 'undefined')
    return null
  const template = document.createElement('template')
  template.innerHTML = source
  return template.content.firstElementChild
}

export function htmlLinkDestination(raw: string | null): string | null {
  const href = raw?.trim()
  if (!href || /[\u0000-\u001F\u007F\\]/.test(href) || href.startsWith('//'))
    return null
  if (/^[a-z][\w+.-]*:/i.test(href) && !/^(?:https?:\/\/|mailto:)/i.test(href))
    return null
  return href
}

function imageSource(raw: string | null): string | null {
  const src = raw?.trim()
  if (!src)
    return null
  if (/^data:image\/(?:png|gif|jpeg|webp|avif|bmp|x-icon);base64,/i.test(src))
    return src
  const href = htmlLinkDestination(src)
  if (!href || /^mailto:/i.test(href))
    return null
  // Only hand actual image paths to the local file reader.
  return /^https?:\/\//i.test(href) || /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)(?:[?#].*)?$/i.test(href) ? href : null
}

function loadImage(img: HTMLImageElement, options: HtmlPreviewOptions, view: EditorView) {
  const src = imageSource(img.getAttribute('src'))
  img.removeAttribute('src')
  if (!src)
    return
  img.draggable = false
  img.addEventListener('load', () => view.requestMeasure(), { once: true })
  img.addEventListener('error', () => view.requestMeasure(), { once: true })
  try {
    const url = options.resolveImage(src)
    if (typeof url === 'string') {
      if (url)
        img.src = url
    }
    else {
      void url.then((resolved) => { if (resolved) img.src = resolved }).catch(() => {})
    }
  }
  catch { /* Keep the authored alt text when the image cannot be resolved. */ }
}

/** No authored navigation, event handlers, CSS, form controls or embedded documents reach the editor. */
function renderFragment(source: string, options: HtmlPreviewOptions, view: EditorView) {
  const template = document.createElement('template')
  template.innerHTML = source
  const fragment = DOMPurify.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttributes,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  })
  for (const anchor of fragment.querySelectorAll('a')) {
    const href = htmlLinkDestination(anchor.getAttribute('href'))
    anchor.removeAttribute('href')
    if (href) {
      anchor.dataset.href = href
      anchor.className = 'cm-lp-link'
      anchor.setAttribute('role', 'link')
      anchor.tabIndex = 0
    }
  }
  for (const img of fragment.querySelectorAll('img'))
    loadImage(img, options, view)
  return fragment
}

export function insideHtmlSource(selection: readonly SelectionRange[], from: number, to: number): boolean {
  return selection.some(r => r.empty ? r.head > from && r.head < to : r.from >= from && r.to <= to)
}

/** Clicked ordinary text maps to its source run; collapsed entities and images fall back inside the element. */
function clickOffset(source: string, root: HTMLElement, event: MouseEvent): number {
  const range = root.ownerDocument.caretRangeFromPoint(event.clientX, event.clientY)
  const node = range?.startContainer
  if (node?.nodeType === Node.TEXT_NODE && root.contains(node) && node.textContent?.trim()) {
    const value = node.textContent
    let pos = source.indexOf(value)
    while (pos >= 0) {
      if (source.lastIndexOf('<', pos) <= source.lastIndexOf('>', pos))
        return pos + range!.startOffset
      pos = source.indexOf(value, pos + 1)
    }
  }
  const name = (event.target as HTMLElement).closest('img, a, strong, code, p')?.localName
  const opening = name ? source.toLowerCase().indexOf(`<${name}`) : -1
  return opening < 0 ? 1 : opening + 1
}

export class HtmlWidget extends WidgetType {
  constructor(readonly source: string, readonly block: boolean, readonly options: HtmlPreviewOptions, readonly renderSource = source) { super() }

  eq(other: HtmlWidget) {
    return this.source === other.source && this.renderSource === other.renderSource && this.block === other.block && this.options === other.options
  }

  toDOM(view: EditorView) {
    const root: HTMLElement = document.createElement(this.block ? 'div' : 'span')
    root.className = this.block ? 'cm-lp-html-preview' : 'cm-lp-html-inline'
    root.title = '点击编辑 HTML'
    const fragment = renderFragment(this.renderSource, this.options, view)
    if (!fragment.textContent?.trim() && !fragment.querySelector('img, br, hr, table, details, div, p, section, article, center')) {
      // A fully filtered script or unsupported tag remains inspectable as inert text.
      root.classList.add('cm-lp-html-literal')
      root.textContent = this.source
    }
    else {
      root.appendChild(fragment)
    }
    root.addEventListener('mousedown', (event) => {
      if (event.button !== 0)
        return
      const target = event.target as HTMLElement
      const link = target.closest<HTMLElement>('[data-href]')?.dataset.href
      if (link && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        this.options.openLink?.(link)
        return
      }
      if (target.closest('summary') && event.detail < 2)
        return
      event.preventDefault()
      const offset = Math.max(1, Math.min(this.source.length - 1, clickOffset(this.source, root, event)))
      view.dispatch({ selection: { anchor: view.posAtDOM(root) + offset } })
      view.focus()
    })
    root.addEventListener('keydown', (event) => {
      const link = (event.target as HTMLElement).closest<HTMLElement>('[data-href]')?.dataset.href
      if (event.key === 'Enter' && link) {
        event.preventDefault()
        this.options.openLink?.(link)
      }
    })
    root.addEventListener('toggle', () => view.requestMeasure(), true)
    return root
  }

  ignoreEvent(event: Event) {
    return event.type !== 'contextmenu'
  }
}

/** Pair actual HTMLTag syntax nodes within their Markdown parent so nested Markdown stays editable. */
export function inlineHtmlRanges(viewState: EditorState, parent: SyntaxNode, options: HtmlPreviewOptions): Range<Decoration>[] {
  const result: Range<Decoration>[] = []
  const open: { name: string, node: SyntaxNode }[] = []
  const selection = viewState.selection.ranges
  for (const node of parent.getChildren('HTMLTag')) {
    const raw = viewState.doc.sliceString(node.from, node.to)
    const match = /^<(\/?)([a-z][\w-]*)(?=[\s/>])/i.exec(raw)
    if (!match)
      continue
    const name = match[2].toLowerCase()
    if (!match[1] && (name === 'br' || name === 'img')) {
      if (!insideHtmlSource(selection, node.from, node.to))
        result.push(Decoration.replace({ widget: new HtmlWidget(raw, false, options) }).range(node.from, node.to))
      continue
    }
    if (!inlineTags.has(name))
      continue
    if (!match[1]) {
      if (!raw.endsWith('/>'))
        open.push({ name, node })
      continue
    }
    const first = open.at(-1)
    if (!first || first.name !== name)
      continue
    open.pop()
    const start = first.node
    // Tag boundaries next to visible text belong to that text. Moving into an
    // actual tag with the keyboard restores both tags for editing.
    const hidden = !insideHtmlSource(selection, start.from, start.to) && !insideHtmlSource(selection, node.from, node.to)
    if (hidden) {
      result.push(Decoration.replace({}).range(start.from, start.to), Decoration.replace({}).range(node.from, node.to))
    }
    if (start.to < node.from) {
      const attrs: Record<string, string> = { class: 'cm-lp-html-inline' }
      if (name === 'a') {
        const el = openingTag(viewState.doc.sliceString(start.from, start.to))
        const href = htmlLinkDestination(el?.getAttribute('href') ?? null)
        if (href) {
          attrs['data-href'] = href
          attrs.class += ' cm-lp-link'
          attrs.title = href
        }
      }
      result.push(Decoration.mark({
        tagName: name === 'a' ? 'span' : name,
        attributes: attrs,
        htmlPair: hidden ? { start: start.from, end: node.to } : undefined,
      }).range(start.to, node.from))
    }
  }
  return result
}

/** A delete next to a hidden tag must not leave half a tag in the visible text. */
export function deleteHtmlBoundary(state: EditorState, decorations: DecorationSet, backward: boolean): TransactionSpec | null {
  const range = state.selection.main
  if (state.selection.ranges.length !== 1)
    return null
  let result: TransactionSpec | null = null
  decorations.between(range.from, range.from, (from, to, deco) => {
    const pair = deco.spec.htmlPair
    if (!pair)
      return
    if (range.empty && range.head === (backward ? from : to)) {
      result = { changes: [{ from: pair.start, to: from }, { from: to, to: pair.end }] }
    }
    else if ((!range.empty && range.from === from && range.to === to)
      || (range.empty && range.head === (backward ? to : from) && findClusterBreak(state.doc.sliceString(from, to), 0) === to - from)) {
      result = { changes: { from: pair.start, to: pair.end } }
    }
  })
  return result
}

/** Blank lines end a CommonMark HTML block. Standalone wrappers can still
 * enclose ordinary Markdown blocks (common in README headers). Keep the
 * Markdown editable, with the wrapper's alignment across the whole group. */
function collectContainers(state: EditorState) {
  const stack: { name: string, from: number, align: string }[] = []
  const tags = new Set<number>()
  const wrappers: Range<BlockWrapper>[] = []
  const fm = /^\uFEFF?---/.test(state.doc.sliceString(0, 4))
    ? frontMatterLength(state.doc.sliceString(0, Math.min(state.doc.length, 20000)))
    : 0
  for (let block = syntaxTree(state).topNode.firstChild; block; block = block.nextSibling) {
    if (block.name !== 'HTMLBlock' || block.from < fm)
      continue
    const raw = state.doc.sliceString(block.from, block.to)
    const tag = /^<(\/?)(center|div|p|section|article)\b(?:[^><"']|"[^"]*"|'[^']*')*>\s*$/i.exec(raw)
    if (!tag)
      continue
    const name = tag[2].toLowerCase()
    if (!tag[1]) {
      const align = name === 'center' ? 'center' : openingTag(raw)?.getAttribute('align')?.toLowerCase() ?? ''
      stack.push({ name, from: block.from, align })
      continue
    }
    const first = stack.at(-1)
    if (first?.name !== name)
      continue
    stack.pop()
    tags.add(first.from)
    tags.add(block.from)
    const attrs = { class: 'cm-lp-html-group', align: /^(?:left|right|center)$/.test(first.align) ? first.align : '' }
    wrappers.push(BlockWrapper.create({ tagName: 'div', attributes: attrs }).range(first.from, block.to))
  }
  return { tags, wrappers: BlockWrapper.set(wrappers, true) }
}

export const htmlContainers = StateField.define({
  create: collectContainers,
  update: (value, tr) => tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? collectContainers(tr.state) : value,
  provide: field => EditorView.blockWrappers.from(field, value => value.wrappers),
})

/** Quote markers belong to Markdown and must not appear inside rendered HTML. */
export function blockHtmlWidget(state: EditorState, node: SyntaxNode, options: HtmlPreviewOptions) {
  const source = state.doc.sliceString(node.from, node.to)
  let display = source
  for (const mark of node.getChildren('QuoteMark').reverse()) {
    const start = mark.from - node.from
    const end = mark.to - node.from
    display = display.slice(0, start) + display.slice(end + Number(display[end] === ' '))
  }
  return new HtmlWidget(source, true, options, display)
}

export function collapseHtmlSource(view: EditorView): boolean {
  const state = view.state
  const pos = state.selection.main.head
  for (let node: SyntaxNode | null = syntaxTree(state).resolve(pos); node; node = node.parent) {
    if ((node.name === 'HTMLBlock' || node.name === 'HTMLTag') && pos > node.from && pos < node.to) {
      view.dispatch({ selection: { anchor: node.from }, scrollIntoView: true })
      return true
    }
  }
  return false
}
