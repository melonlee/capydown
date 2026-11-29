import type { Range, SelectionRange } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { EditorState, StateField } from '@codemirror/state'
import { BlockWrapper, Decoration, EditorView, WidgetType } from '@codemirror/view'
import DOMPurify from 'dompurify'
import { frontMatterLength } from './markdown-utils'
import { emptyHtmlSlot, htmlEntity, htmlTag } from './html-editing'

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

export interface HtmlPreviewOptions {
  resolveImage: (src: string) => string | Promise<string>
  openLink?: (href: string) => void
}

const inlineTags = new Set(['a', 'abbr', 'b', 'bdi', 'code', 'del', 'em', 'i', 'ins', 'kbd', 'mark', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'wbr'])
const allowedTags = [...inlineTags, 'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'img', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul']
const allowedAttributes = ['align', 'alt', 'colspan', 'dir', 'height', 'href', 'open', 'rowspan', 'src', 'start', 'style', 'title', 'width']
const voidTags = new Set(['br', 'col', 'hr', 'img', 'wbr'])
const blockTags = new Set(['address', 'article', 'aside', 'blockquote', 'caption', 'center', 'colgroup', 'dd', 'details', 'div', 'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul'])
const cellTags = new Set(['td', 'th'])
const unsafeTags = new Set(['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'audio', 'video', 'svg', 'math', 'template', 'noscript', 'head', 'title'])

const safeLength = /^(?:0|\d+(?:\.\d+)?(?:px|pt|em|rem|%|vh|vw))$/i
const safeColor = /^(?:#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|[a-z]{1,24}|rgba?\([\d.%\s,/+-]+\))$/i
const safeKeyword = (value: string, values: string[]) => values.includes(value.toLowerCase())

function safeStyleValue(property: string, value: string): boolean {
  const parts = value.split(/\s+/)
  const lengths = (allowAuto = false) => parts.length <= 4 && parts.every(part => safeLength.test(part) || (allowAuto && part.toLowerCase() === 'auto'))
  if (property === 'color' || property === 'background-color' || property === 'border-color')
    return safeColor.test(value)
  if (property === 'font-family')
    return /^[\w\s"',.-]{1,120}$/.test(value)
  if (property === 'font-size')
    return safeLength.test(value) || safeKeyword(value, ['xx-small', 'x-small', 'small', 'medium', 'large', 'x-large', 'xx-large', 'smaller', 'larger'])
  if (property === 'font-weight')
    return safeKeyword(value, ['normal', 'bold', 'bolder', 'lighter']) || /^[1-9]00$/.test(value)
  if (property === 'font-style')
    return safeKeyword(value, ['normal', 'italic', 'oblique'])
  if (property === 'line-height')
    return safeKeyword(value, ['normal']) || /^\d+(?:\.\d+)?$/.test(value) || safeLength.test(value)
  if (property === 'text-align')
    return safeKeyword(value, ['left', 'right', 'center', 'justify', 'start', 'end'])
  if (property === 'text-decoration' || property === 'text-decoration-line')
    return parts.length <= 3 && parts.every(part => safeKeyword(part, ['none', 'underline', 'overline', 'line-through']))
  if (property === 'white-space')
    return safeKeyword(value, ['normal', 'pre', 'pre-wrap', 'pre-line', 'nowrap', 'break-spaces'])
  if (property === 'vertical-align')
    return safeKeyword(value, ['baseline', 'top', 'middle', 'bottom', 'sub', 'super']) || safeLength.test(value)
  if (property === 'width' || property === 'height' || property === 'max-width' || property === 'max-height')
    return safeKeyword(value, ['auto', 'none', '100%']) || safeLength.test(value)
  if (property === 'border-style')
    return parts.length <= 4 && parts.every(part => safeKeyword(part, ['none', 'solid', 'dashed', 'dotted', 'double']))
  if (property === 'border-width')
    return parts.length <= 4 && parts.every(part => safeLength.test(part) || safeKeyword(part, ['thin', 'medium', 'thick']))
  if (property === 'border-radius')
    return lengths()
  if (property.startsWith('margin'))
    return lengths(true)
  if (property.startsWith('padding'))
    return lengths()
  return false
}

/** Keep authored presentational CSS while rejecting URLs, expressions, and layout scripts. */
export function safeHtmlStyle(source: string | null, includeLayout = true): string {
  if (!source || /[\\{}<>\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(source) || /\/\*/.test(source))
    return ''
  const declarations = new Map<string, string>()
  for (const declaration of source.split(';')) {
    const separator = declaration.indexOf(':')
    if (separator < 0)
      continue
    const property = declaration.slice(0, separator).trim().toLowerCase()
    const value = declaration.slice(separator + 1).trim()
    const layoutProperty = /^(?:margin|padding|width|height|max-width|max-height)(?:-|$)/.test(property)
    if ((includeLayout || !layoutProperty) && safeStyleValue(property, value))
      declarations.set(property, value)
  }
  return [...declarations].map(([property, value]) => `${property}: ${value}`).join('; ')
}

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
  for (const el of template.content.querySelectorAll([...unsafeTags].join(',')))
    el.remove()
  const fragment = DOMPurify.sanitize(template.content, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttributes,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  })
  const styled = [...fragment.querySelectorAll<HTMLElement>('[style]')]
  for (const child of Array.from(fragment.children)) {
    if (child instanceof HTMLElement && child.hasAttribute('style'))
      styled.push(child)
  }
  for (const element of styled) {
    const style = safeHtmlStyle(element.getAttribute('style'))
    if (style)
      element.setAttribute('style', style)
    else
      element.removeAttribute('style')
  }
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

interface HtmlTagToken {
  from: number
  to: number
  closing: boolean
  selfClosing: boolean
  name: string
  attrs: Element | null
}

function scanTag(source: string, start: number): HtmlTagToken | null {
  if (source.startsWith('<!--', start)) {
    const end = source.indexOf('-->', start + 4)
    return end < 0 ? null : { from: start, to: end + 3, closing: false, selfClosing: true, name: '#comment', attrs: null }
  }
  if (source[start] !== '<' || !/[a-z!/]/i.test(source[start + 1] ?? ''))
    return null
  let quote = ''
  let end = start + 1
  for (; end < source.length; end++) {
    const ch = source[end]
    if (quote) {
      if (ch === quote)
        quote = ''
    }
    else if (ch === '"' || ch === "'") {
      quote = ch
    }
    else if (ch === '>') {
      end++
      break
    }
  }
  if (end > source.length || source[end - 1] !== '>')
    return null
  const raw = source.slice(start, end)
  const match = /^<\s*(\/?)\s*([a-z][\w:-]*)\b([\s\S]*?)>$/i.exec(raw)
  if (!match) {
    if (/^<!doctype\b/i.test(raw))
      return { from: start, to: end, closing: false, selfClosing: true, name: '#doctype', attrs: null }
    return null
  }
  return {
    from: start,
    to: end,
    closing: !!match[1],
    selfClosing: /\/\s*>$/.test(raw),
    name: match[2].toLowerCase(),
    attrs: match[1] ? null : openingTag(raw),
  }
}

/** Source extent of a non-editable, non-rendered element. Raw text inside a
 * script/style can contain "<", so only candidate tags of the same name count. */
function inertElementEnd(source: string, token: HtmlTagToken): number {
  if (token.closing || token.selfClosing || token.name === 'input' || token.name === 'embed') return token.to
  const matches = new RegExp(`<(/?)${token.name}(?=[\\s/>])`, 'ig')
  matches.lastIndex = token.to
  let depth = 1
  const rawText = /^(?:script|style|textarea|iframe)$/.test(token.name)
  for (let match = matches.exec(source); match; match = matches.exec(source)) {
    const candidate = scanTag(source, match.index)
    if (!candidate) continue
    if (candidate.closing) depth--
    else if (!rawText && !candidate.selfClosing) depth++
    if (depth === 0) return candidate.to
    matches.lastIndex = candidate.to
  }
  return source.length
}

function tagAttribute(token: HtmlTagToken, source: string, name: string): string | null {
  const parsed = token.attrs?.getAttribute(name)
  if (parsed != null)
    return parsed
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(source.slice(token.from, token.to))
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null
}

function documentPositionMap(state: EditorState, from: number, source: string): number[] {
  const separator = state.facet(EditorState.lineSeparator) ?? '\n'
  const positions = new Array<number>(source.length)
  let sourceOffset = 0
  let documentOffset = from
  while (sourceOffset < source.length) {
    if (source.startsWith(separator, sourceOffset)) {
      for (let i = 0; i < separator.length; i++)
        positions[sourceOffset + i] = documentOffset
      sourceOffset += separator.length
      documentOffset++
    }
    else {
      positions[sourceOffset] = documentOffset
      sourceOffset++
      documentOffset++
    }
  }
  return positions
}

function sourceMapWithoutQuotePrefixes(state: EditorState, node: SyntaxNode): { source: string, positions: number[], prefixes: { from: number, to: number }[] } {
  let source = state.doc.sliceString(node.from, node.to)
  const positions = documentPositionMap(state, node.from, source)
  const prefixes: { from: number, to: number }[] = []
  const quoteMarks = node.getChildren('QuoteMark').reverse()
  for (const mark of quoteMarks) {
    const localFrom = mark.from - node.from
    let localTo = mark.to - node.from
    if (source[localTo] === ' ')
      localTo++
    prefixes.push({ from: mark.from, to: node.from + localTo })
    source = source.slice(0, localFrom) + source.slice(localTo)
    positions.splice(localFrom, localTo - localFrom)
  }
  return { source, positions, prefixes }
}

/**
 * Keep HTML block text in CodeMirror's editable DOM. Only tags are hidden or
 * replaced, so text input, IME, selection, history, and source offsets remain
 * CodeMirror transactions. Rich structures retain the static sanitized view.
 */
export function editableHtmlBlock(state: EditorState, node: SyntaxNode, options: HtmlPreviewOptions): Range<Decoration>[] | null {
  const { source, positions, prefixes } = sourceMapWithoutQuotePrefixes(state, node)
  const result: Range<Decoration>[] = prefixes.map(({ from, to }) => Decoration.replace({}).range(from, to))
  const stack: { token: HtmlTagToken, inline: boolean }[] = []
  const blocks: { token: HtmlTagToken, align: string }[] = []
  let cursor = 0

  while (cursor < source.length) {
    const start = source.indexOf('<', cursor)
    const stop = start < 0 ? source.length : start
    for (const match of source.slice(cursor, stop).matchAll(/&(?:#[xX][\da-f]+|#\d+|[a-z][\da-z]+);/gi)) {
      const entity = renderedEntity(match[0])
      if (entity) {
        const at = cursor + match.index!
        result.push(entity.range(positions[at], positions[at + match[0].length - 1] + 1))
      }
    }
    if (start < 0) break
    const token = scanTag(source, start)
    if (!token) {
      cursor = start + 1
      continue
    }
    cursor = token.to
    if (token.name.startsWith('#')) {
      result.push(htmlTag('syntax').range(positions[token.from], positions[token.to - 1] + 1))
      continue
    }
    if (unsafeTags.has(token.name)) {
      cursor = inertElementEnd(source, token)
      result.push(htmlTag('syntax').range(positions[token.from], positions[cursor - 1] + 1))
      continue
    }
    const from = positions[token.from]
    const to = positions[token.to - 1] + 1
    if (voidTags.has(token.name)) {
      if (token.name === 'col')
        result.push(htmlTag('syntax').range(from, to))
      else {
        const raw = source.slice(token.from, token.to)
        const text = token.name === 'img' ? tagAttribute(token, source, 'alt') ?? '' : token.name === 'wbr' ? '' : state.lineBreak
        result.push(Decoration.replace({ htmlKind: 'object', htmlTextValue: text, widget: new HtmlWidget(raw, false, options, raw, from) }).range(from, to))
      }
      continue
    }
    if (token.selfClosing || (!inlineTags.has(token.name) && !blockTags.has(token.name))) {
      result.push(htmlTag('syntax').range(from, to))
      continue
    }

    if (!token.closing) {
      stack.push({ token, inline: inlineTags.has(token.name) })
      if (blockTags.has(token.name)) {
        blocks.push({ token, align: token.name === 'center' ? 'center' : tagAttribute(token, source, 'align')?.toLowerCase() ?? '' })
      }
      continue
    }

    const opening = stack.at(-1)
    if (!opening || opening.token.name !== token.name)
      return null
    stack.pop()
    const contentFrom = positions[opening.token.to]
    const contentTo = positions[token.from]
    const openingFrom = positions[opening.token.from]
    const openingTo = positions[opening.token.to - 1] + 1
    result.push(htmlTag('open', to, token.name).range(openingFrom, openingTo), htmlTag('close', openingFrom, token.name).range(from, to))
    if (opening.inline || cellTags.has(token.name)) {
      const isCell = cellTags.has(token.name)
      const attrs: Record<string, string> = { class: isCell ? 'cm-lp-html-cell' : 'cm-lp-html-inline' }
      if (token.name === 'th')
        attrs.class += ' cm-lp-html-header'
      const gridStyle = isCell && state.field(htmlContainers, false)?.cellStyles.get(openingFrom)
      if (gridStyle) attrs.style = gridStyle
      const authoredStyle = safeHtmlStyle(tagAttribute(opening.token, source, 'style'))
      if (authoredStyle)
        attrs.style = attrs.style ? `${attrs.style}; ${authoredStyle}` : authoredStyle
      const align = tagAttribute(opening.token, source, 'align')?.toLowerCase()
      if (isCell && /^(?:left|right|center)$/.test(align ?? ''))
        attrs.class += ` cm-lp-html-align-${align}`
      if (token.name === 'a') {
        const href = htmlLinkDestination(tagAttribute(opening.token, source, 'href'))
        if (href) {
          attrs['data-href'] = href
          attrs.class += ' cm-lp-link'
          attrs.title = href
        }
      }
      if (contentTo > contentFrom)
        result.push(Decoration.mark({ tagName: isCell || token.name === 'a' ? 'span' : token.name, attributes: attrs }).range(contentFrom, contentTo))
      else
        result.push(emptyHtmlSlot(attrs, contentFrom))
    }
    else if (contentTo === contentFrom && !['table', 'thead', 'tbody', 'tfoot', 'tr', 'colgroup'].includes(token.name)) {
      result.push(emptyHtmlSlot({}, contentFrom))
    }
    if (blockTags.has(token.name)) {
      const block = blocks.pop()
      if (!block || block.token.name !== token.name)
        return null
      const align = /^(?:left|right|center)$/.test(block.align) ? block.align : ''
      const authoredStyle = safeHtmlStyle(tagAttribute(opening.token, source, 'style'), false)
      const style = [
        align ? `text-align: ${align}` : '',
        authoredStyle,
      ].filter(Boolean).join('; ')
      for (let line = state.doc.lineAt(positions[block.token.from]).number; line <= state.doc.lineAt(positions[token.to - 1]).number; line++) {
        const at = state.doc.line(line)
        result.push(Decoration.line({ attributes: {
          class: `cm-lp-html-block cm-lp-html-${token.name}`,
          ...(style ? { style } : {}),
        } }).range(at.from))
      }
    }
  }

  if (stack.length || blocks.length)
    return null
  return result
}

/**
 * Editing fallback for HTML that is incomplete or outside the rendering
 * whitelist. Keep visible text editable, hide tag syntax and omit inactive
 * elements including their contents.
 */
export function editableHtmlFallback(state: EditorState, node: SyntaxNode): Range<Decoration>[] {
  const { source, positions, prefixes } = sourceMapWithoutQuotePrefixes(state, node)
  const result: Range<Decoration>[] = prefixes.map(({ from, to }) => Decoration.replace({}).range(from, to))
  let cursor = 0

  while (cursor < source.length) {
    const start = source.indexOf('<', cursor)
    if (start < 0)
      break
    const token = scanTag(source, start)
    if (!token) {
      cursor = start + 1
      continue
    }
    cursor = token.to
    const from = positions[token.from]
    if (unsafeTags.has(token.name)) cursor = inertElementEnd(source, token)
    const to = positions[cursor - 1] + 1
    result.push(htmlTag('syntax').range(from, to))
  }
  return result
}

interface HtmlTextMap {
  text: string
  positions: number[]
  ends: number[]
}

function decodeText(source: string): string {
  if (typeof document === 'undefined')
    return source
  const template = document.createElement('template')
  template.innerHTML = source
  return template.content.textContent ?? ''
}

export function renderedEntity(raw: string): Decoration | null {
  const value = decodeText(raw)
  return value === raw ? null : htmlEntity(value)
}

/** Flatten text runs while retaining source offsets, including HTML entities. */
export function htmlTextMap(source: string): HtmlTextMap {
  let text = ''
  const positions: number[] = []
  const ends: number[] = []
  let cursor = 0
  while (cursor < source.length) {
    const tagStart = source.indexOf('<', cursor)
    const tag = tagStart < 0 ? null : scanTag(source, tagStart)
    const textEnd = tag ? tagStart : source.length
    for (let index = cursor; index < textEnd;) {
      if (source[index] === '&') {
        const entity = /^&(?:#[xX][\da-fA-F]+|#\d+|[a-z][\da-z]+);?/i.exec(source.slice(index))?.[0]
        const decoded = entity ? decodeText(entity) : '&'
        const value = decoded === entity ? '&' : decoded
        for (let offset = 0; offset < value.length; offset++)
          positions.push(index)
        for (let offset = 0; offset < value.length; offset++)
          ends.push(index + (value === '&' && decoded === entity ? 1 : entity?.length ?? 1))
        text += value
        index += value === '&' && decoded === entity ? 1 : entity?.length ?? 1
      }
      else {
        text += source[index]
        positions.push(index)
        ends.push(index + 1)
        index++
      }
    }
    if (!tag)
      break
    cursor = tag.to
  }
  return { text, positions, ends }
}

export function sourceOffsetForText(map: HtmlTextMap, value: string, offset: number, searchFrom = 0): number | null {
  const position = map.text.indexOf(value, searchFrom)
  if (position < 0)
    return null
  const character = Math.min(offset, value.length)
  if (character === value.length)
    return map.ends[position + character - 1] ?? null
  return map.positions[position + character] ?? null
}

/** Map rendered text in document order so duplicate labels resolve to the clicked cell. */
function clickOffset(source: string, root: HTMLElement, event: MouseEvent): number {
  // Chromium exposes caretRangeFromPoint, while newer DOM implementations may
  // only expose caretPositionFromPoint. Keep rendered HTML clickable in both.
  const document = root.ownerDocument
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY)
  const caret = !range ? document.caretPositionFromPoint?.(event.clientX, event.clientY) : null
  const target = range?.startContainer ?? caret?.offsetNode
  const offset = range?.startOffset ?? caret?.offset ?? 0
  if ((range || caret) && target?.nodeType === Node.TEXT_NODE && root.contains(target) && target.textContent?.trim()) {
    const map = htmlTextMap(source)
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let cursor = 0
    let node: Node | null
    while ((node = walker.nextNode())) {
      const value = node.textContent ?? ''
      const position = map.text.indexOf(value, cursor)
      if (position < 0)
        continue
      if (node === target) {
        return sourceOffsetForText(map, value, offset, cursor) ?? 0
      }
      cursor = position + value.length
    }
  }
  const name = (event.target as HTMLElement).closest('img, a, strong, code, p')?.localName
  const opening = name ? source.toLowerCase().indexOf(`<${name}`) : -1
  return opening < 0 ? 1 : opening + 1
}

export class HtmlWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly block: boolean,
    readonly options: HtmlPreviewOptions,
    readonly renderSource = source,
    readonly sourceFrom?: number,
    readonly sourcePositions?: readonly number[],
  ) { super() }

  eq(other: HtmlWidget) {
    return this.source === other.source && this.renderSource === other.renderSource && this.block === other.block && this.options === other.options && this.sourceFrom === other.sourceFrom
  }

  get lineBreaks(): number {
    return !this.block && /^<br\b/i.test(this.source) ? 1 : 0
  }

  toDOM(view: EditorView) {
    const root: HTMLElement = document.createElement(this.block ? 'div' : 'span')
    root.className = this.block ? 'cm-lp-html-preview' : 'cm-lp-html-inline'
    if (this.block) root.title = '点击编辑正文'
    const fragment = renderFragment(this.renderSource, this.options, view)
    root.appendChild(fragment)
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
      if (!this.block) {
        const start = this.sourceFrom ?? view.posAtDOM(root)
        const rect = root.getBoundingClientRect()
        view.dispatch({ selection: { anchor: event.clientX < rect.left + rect.width / 2 ? start : start + this.source.length }, userEvent: 'select.pointer' })
        view.focus()
        return
      }
      // Match against exactly what the browser rendered. Block widgets may
      // omit Markdown quote prefixes from renderSource, while sourcePositions
      // maps that display string back to the original document.
      const offset = Math.max(1, Math.min(this.renderSource.length - 1, clickOffset(this.renderSource, root, event)))
      const pos = this.sourcePositions?.[offset] ?? (this.sourceFrom ?? view.posAtDOM(root)) + offset
      view.dispatch({ selection: { anchor: pos }, userEvent: 'select.pointer' })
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
  let hiddenUntil = -1
  for (const node of parent.getChildren('HTMLTag')) {
    if (node.from < hiddenUntil) continue
    const raw = viewState.doc.sliceString(node.from, node.to)
    const match = /^<(\/?)([a-z][\w:-]*)(?=[\s/>])/i.exec(raw)
    if (!match) {
      result.push(htmlTag('syntax').range(node.from, node.to))
      continue
    }
    const name = match[2].toLowerCase()
    if (!match[1] && (name === 'br' || name === 'img')) {
      const text = name === 'br' ? viewState.lineBreak : openingTag(raw)?.getAttribute('alt') ?? ''
      result.push(Decoration.replace({ htmlKind: 'object', htmlTextValue: text, widget: new HtmlWidget(raw, false, options, raw, node.from) }).range(node.from, node.to))
      continue
    }
    if (unsafeTags.has(name)) {
      const rawParent = viewState.doc.sliceString(parent.from, parent.to)
      const token = scanTag(rawParent, node.from - parent.from)
      hiddenUntil = token ? parent.from + inertElementEnd(rawParent, token) : node.to
      result.push(htmlTag('syntax').range(node.from, hiddenUntil))
      continue
    }
    if (voidTags.has(name)) {
      result.push(htmlTag('syntax').range(node.from, node.to))
      continue
    }
    if (!match[1]) {
      if (raw.endsWith('/>'))
        result.push(htmlTag('syntax').range(node.from, node.to))
      else
        open.push({ name, node })
      continue
    }
    const first = open.at(-1)
    if (!first || first.name !== name) {
      result.push(htmlTag('syntax').range(node.from, node.to))
      continue
    }
    open.pop()
    const start = first.node
    result.push(htmlTag('open', node.to, name).range(start.from, start.to), htmlTag('close', start.from, name).range(node.from, node.to))
    if (start.to === node.from) {
      result.push(emptyHtmlSlot({ class: 'cm-lp-html-inline' }, start.to))
    }
    else {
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
      const authoredStyle = inlineTags.has(name) && safeHtmlStyle(openingTag(viewState.doc.sliceString(start.from, start.to))?.getAttribute('style') ?? null)
      if (authoredStyle)
        attrs.style = authoredStyle
      result.push(Decoration.mark({
        tagName: name === 'a' || !inlineTags.has(name) ? 'span' : name,
        htmlText: true,
        attributes: attrs,
      }).range(start.to, node.from))
    }
  }
  for (const unmatched of open)
    result.push(htmlTag('syntax').range(unmatched.node.from, unmatched.node.to))
  return result
}

interface HtmlGridCell {
  from: number
  columns: number
  rows: number
}

interface HtmlGridRow {
  group: number
  cells: HtmlGridCell[]
}

class HtmlGridSpace extends WidgetType {
  toDOM(): HTMLElement {
    const space = document.createElement('span')
    space.className = 'cm-lp-html-grid-space'
    space.textContent = ' '
    return space
  }
}

const gridLineBreak = Decoration.replace({ widget: new HtmlGridSpace() })

/** HTML spans use logical rows, independently of how many tags the author put on a line. */
function layoutHtmlCells(rows: HtmlGridRow[], styles: Map<number, string>): number {
  const occupiedUntil: number[] = []
  let groupEnd = 0
  for (const [index, row] of rows.entries()) {
    if (index === groupEnd) {
      groupEnd++
      while (groupEnd < rows.length && rows[groupEnd].group === row.group) groupEnd++
    }
    let column = 0
    for (const cell of row.cells) {
      while (occupiedUntil[column] > index) column++
      const height = Math.min(cell.rows || groupEnd - index, groupEnd - index)
      styles.set(cell.from, `grid-column: ${column + 1} / span ${cell.columns}; grid-row: ${index + 1} / span ${height}`)
      const end = column + cell.columns
      while (column < end) occupiedUntil[column++] = index + height
    }
  }
  return Math.max(1, occupiedUntil.length)
}

/** Blank lines end a CommonMark HTML block. Standalone wrappers can still
 * enclose ordinary Markdown blocks (common in README headers). Keep the
 * Markdown editable, with the wrapper's alignment across the whole group. */
function collectContainers(state: EditorState) {
  const stack: { name: string, from: number, align: string }[] = []
  const tags = new Map<number, Decoration>()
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
    tags.set(first.from, htmlTag('open', block.to, name, true))
    tags.set(block.from, htmlTag('close', first.from, name, true))
    const authoredStyle = safeHtmlStyle(openingTag(state.doc.sliceString(first.from, block.to))?.getAttribute('style') ?? null)
    const attrs = {
      class: 'cm-lp-html-group',
      align: /^(?:left|right|center)$/.test(first.align) ? first.align : '',
      ...(authoredStyle ? { style: authoredStyle } : {}),
    }
    wrappers.push(BlockWrapper.create({ tagName: 'div', attributes: attrs, rank: 100 }).range(first.from, block.to))
  }

  const cellStyles = new Map<number, string>()
  const lineBreaks: Range<Decoration>[] = []
  syntaxTree(state).iterate({
    enter(ref) {
      if (ref.name !== 'HTMLBlock' || ref.from < fm)
        return
      const { source, positions } = sourceMapWithoutQuotePrefixes(state, ref.node)
      if (!/<table\b/i.test(source)) return
      const tables: { from: number, group: number, rows: HtmlGridRow[], row?: HtmlGridRow }[] = []
      for (let cursor = 0; cursor < source.length;) {
        const start = source.indexOf('<', cursor)
        if (start < 0) break
        const token = scanTag(source, start)
        cursor = token?.to ?? start + 1
        if (!token) continue
        const table = tables.at(-1)
        if (token.name === 'table') {
          if (!token.closing) {
            tables.push({ from: positions[start], group: 0, rows: [] })
          }
          else if (table) {
            tables.pop()
            if (!table.rows.length) continue
            const width = layoutHtmlCells(table.rows, cellStyles)
            const first = state.doc.lineAt(table.from)
            const last = state.doc.lineAt(positions[token.to - 1])
            // CodeMirror measures its visual lines to map pointer coordinates.
            // One measurable grid line also keeps multi-line cell marks together.
            if (!tables.length) {
              for (let n = first.number; n < last.number; n++) {
                const end = state.doc.line(n).to
                lineBreaks.push(gridLineBreak.range(end, end + 1))
              }
            }
            wrappers.push(BlockWrapper.create({
              tagName: 'div',
              attributes: { class: 'cm-lp-html-grid', role: 'table', style: `--lb-html-columns: ${width}` },
              rank: 50,
            }).range(first.from, last.to))
          }
        }
        else if (table) {
          if (/^(?:thead|tbody|tfoot)$/.test(token.name)) {
            table.group++
          }
          else if (token.name === 'tr') {
            table.row = token.closing ? undefined : { group: table.group, cells: [] }
            if (table.row) table.rows.push(table.row)
          }
          else if (table.row && !token.closing && cellTags.has(token.name)) {
            const col = Number.parseInt(tagAttribute(token, source, 'colspan') ?? '', 10)
            const row = Number.parseInt(tagAttribute(token, source, 'rowspan') ?? '', 10)
            table.row.cells.push({
              from: positions[start],
              columns: col > 0 ? Math.min(col, 1000) : 1,
              rows: row >= 0 ? row : 1,
            })
          }
        }
      }
      return false
    },
  })
  return { tags, wrappers: BlockWrapper.set(wrappers, true), cellStyles, lineBreaks: Decoration.set(lineBreaks, true) }
}

export const htmlContainers = StateField.define({
  create: collectContainers,
  update: (value, tr) => tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? collectContainers(tr.state) : value,
  provide: field => [
    EditorView.blockWrappers.from(field, value => value.wrappers),
    EditorView.decorations.from(field, value => value.lineBreaks),
  ],
})

/** Quote markers belong to Markdown and must not appear inside rendered HTML. */
export function blockHtmlWidget(state: EditorState, node: SyntaxNode, options: HtmlPreviewOptions) {
  const source = state.doc.sliceString(node.from, node.to)
  const sourcePositions = documentPositionMap(state, node.from, source)
  let display = source
  for (const mark of node.getChildren('QuoteMark').reverse()) {
    const start = mark.from - node.from
    const end = mark.to - node.from
    const afterSpace = end + Number(display[end] === ' ')
    display = display.slice(0, start) + display.slice(afterSpace)
    sourcePositions.splice(start, afterSpace - start)
  }
  return new HtmlWidget(source, true, options, display, node.from, sourcePositions)
}
