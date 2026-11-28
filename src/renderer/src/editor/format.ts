/**
 * Typora 式的段落 / 格式命令：只做最小的文本改动，便于撤销，也不碰无关的字符。
 */
import { markdownLanguage } from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, type EditorState, findClusterBreak, type Line, type SelectionRange, type TransactionSpec } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'

function selectedLines(state: EditorState): Line[] {
  const seen = new Set<number>()
  const lines: Line[] = []
  for (const r of state.selection.ranges) {
    const first = state.doc.lineAt(r.from).number
    let last = state.doc.lineAt(r.to).number
    // 选区正好停在下一行行首时不算那一行
    if (r.to > r.from && state.doc.lineAt(r.to).from === r.to && last > first)
      last--
    for (let n = first; n <= last; n++) {
      if (!seen.has(n)) {
        seen.add(n)
        lines.push(state.doc.line(n))
      }
    }
  }
  return lines
}

function enclosingNode(state: EditorState, range: SelectionRange, name: string) {
  const parsed = syntaxTree(state)
  const tree = parsed.type.isAnonymous ? markdownLanguage.parser.parse(state.doc.toString()) : parsed
  for (let node: SyntaxNode | null = tree.resolveInner(range.from, 1); node; node = node.parent) {
    if (node.name === name && node.to >= range.to && (!range.empty || node.from < range.from))
      return node
  }
  return null
}

const INLINE_NODES: Record<string, string> = { '**': 'StrongEmphasis', '*': 'Emphasis', '~~': 'Strikethrough', '`': 'InlineCode' }

const pairedInline = new Set(Object.values(INLINE_NODES))

function contentBounds(node: SyntaxNode) {
  if (node.name === 'Link') {
    const marks = node.getChildren('LinkMark')
    if (marks.length >= 2)
      return { from: marks[0].to, to: marks[1].from }
  }
  if (pairedInline.has(node.name) && node.firstChild && node.lastChild)
    return { from: node.firstChild.to, to: node.lastChild.from }
  return null
}

/** Bare deletion at the edge of rendered text would remove just one hidden delimiter. */
export function deleteInlineBoundary(state: EditorState, backward: boolean, hiddenOpening?: (from: number, to: number) => boolean): TransactionSpec | null {
  const range = state.selection.main
  if (state.selection.ranges.length !== 1)
    return null
  const tree = syntaxTree(state)
  for (let node: SyntaxNode | null = tree.resolveInner(range.from, backward ? 1 : -1); node; node = node.parent) {
    const content = contentBounds(node)
    if (!content || (hiddenOpening && !hiddenOpening(node.from, content.from)))
      continue
    if (range.empty && range.head === (backward ? content.from : content.to)) {
      return { changes: [{ from: node.from, to: content.from }, { from: content.to, to: node.to }] }
    }
    const atLastChar = range.empty && range.head === (backward ? content.to : content.from)
    const wholeSelection = !range.empty && range.from === content.from && range.to === content.to
    if (!wholeSelection && !(atLastChar && findClusterBreak(state.doc.sliceString(content.from, content.to), 0) === content.to - content.from))
      continue
    // Removing the last character should also remove any wrappers that would
    // otherwise become empty, e.g. [**字**](url) or ***字***.
    let outer = node
    while (outer.parent) {
      const parent = contentBounds(outer.parent)
      if (!parent || parent.from !== outer.from || parent.to !== outer.to)
        break
      outer = outer.parent
    }
    return { changes: { from: outer.from, to: outer.to } }
  }
  return null
}

function directedRange(from: number, to: number, range: SelectionRange) {
  return range.anchor <= range.head ? EditorSelection.range(from, to) : EditorSelection.range(to, from)
}

/** 只包住可见文字，首尾空白放在强调标记外，以符合 Markdown 的分隔符规则。 */
function wrapText(text: string, marker: string) {
  const content = text.trim()
  if (!content)
    return { text, start: 0, end: text.length }
  if (marker === '`') {
    const runs = text.match(/`+/g) ?? []
    const fence = '`'.repeat(1 + runs.reduce((max, run) => Math.max(max, run.length), 0))
    const padding = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ')) ? ' ' : ''
    const start = fence.length + padding.length
    return { text: fence + padding + text + padding + fence, start, end: start + text.length }
  }
  const leading = text.indexOf(content)
  const start = leading + marker.length
  const wrapped = text.slice(0, leading) + marker + content + marker + text.slice(leading + content.length)
  return { text: wrapped, start, end: start + content.length }
}

/** 加粗 / 斜体 / 删除线 / 行内代码；解析标记长度可区分 *、** 和嵌套的 ***。 */
export function toggleInline(state: EditorState, marker: string): TransactionSpec {
  return state.changeByRange((range) => {
    const node = enclosingNode(state, range, INLINE_NODES[marker])
    const open = node?.firstChild
    const close = node?.lastChild
    if (open && close && open.from !== close.from) {
      const inner = state.doc.sliceString(open.to, close.from)
      const padded = marker === '`' && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim()
      const start = open.to + (padded ? 1 : 0)
      const end = close.from - (padded ? 1 : 0)
      const from = Math.max(start, Math.min(range.from, end))
      const to = Math.min(end, Math.max(range.to, start))
      // 简单文字可以从中间取消格式；复杂嵌套只移除当前层的标记，避免拆开内部链接或强调。
      if (!range.empty && open.nextSibling?.from === close.from && (from > start || to < end)) {
        const left = wrapText(state.doc.sliceString(start, from), marker).text
        const right = wrapText(state.doc.sliceString(to, end), marker).text
        const selected = state.doc.sliceString(from, to)
        return {
          changes: { from: open.from, to: close.to, insert: left + selected + right },
          range: directedRange(open.from + left.length, open.from + left.length + selected.length, range),
        }
      }
      const changes = state.changes([{ from: open.from, to: start }, { from: end, to: close.to }])
      return { changes, range: range.map(changes) }
    }

    const len = marker.length
    const selected = state.doc.sliceString(range.from, range.to)
    if (range.empty) {
      // 尚未输入正文的成对标记（例如 ****）没有行内语法节点。
      const paired = state.doc.sliceString(range.from - len, range.from) === marker && state.doc.sliceString(range.to, range.to + len) === marker
      if (paired)
        return { changes: { from: range.from - len, to: range.to + len }, range: EditorSelection.cursor(range.from - len) }
      return { changes: { from: range.from, insert: marker + marker }, range: EditorSelection.cursor(range.from + len) }
    }
    if (!selected.trim())
      return { range }
    const wrapped = wrapText(selected, marker)
    return {
      changes: { from: range.from, to: range.to, insert: wrapped.text },
      range: directedRange(range.from + wrapped.start, range.from + wrapped.end, range),
    }
  })
}

/** 行首插入标题、列表或引用后，位于行首的光标需要随正文向后移动。 */
function applyPrefixes(state: EditorState, edits: { from: number, to?: number, insert: string }[]): TransactionSpec {
  const changes = state.changes(edits)
  const selection = EditorSelection.create(state.selection.ranges.map(r =>
    EditorSelection.range(changes.mapPos(r.anchor, 1), changes.mapPos(r.head, 1))), state.selection.mainIndex)
  return { changes, selection }
}

const HEADING_RE = /^(\s{0,3})(#{1,6})[ \t]+/

/** ⌘1…⌘6 设置标题级别（再按一次取消），⌘0 变回段落 */
export function setHeading(state: EditorState, level: number): TransactionSpec {
  const lines = selectedLines(state)
  const allSame = level > 0 && lines.every((l) => {
    const m = HEADING_RE.exec(l.text)
    return m && m[2].length === level
  })
  const changes = lines.map((line) => {
    const m = HEADING_RE.exec(line.text)
    const existing = m ? m[0].length : 0
    const indent = m ? m[1].length : 0
    const insert = level > 0 && !allSame ? `${'#'.repeat(level)} ` : ''
    return { from: line.from + indent, to: line.from + existing, insert }
  })
  return applyPrefixes(state, changes)
}

const LIST_RE = /^(\s*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/
const QUOTE_RE = /^(\s{0,3})>[ \t]?/

type ListKind = 'ul' | 'ol' | 'task'

function listKind(text: string): ListKind | null {
  const m = LIST_RE.exec(text)
  if (!m)
    return null
  if (/\[[ xX]\]/.test(m[0]))
    return 'task'
  return /\d/.test(m[0]) ? 'ol' : 'ul'
}

/** 有序 / 无序 / 任务列表：同类则取消，否则转换 */
export function toggleList(state: EditorState, kind: ListKind): TransactionSpec {
  const selected = selectedLines(state)
  const lines = selected.filter(l => l.text.trim() !== '' || selected.length === 1)
  const allSame = lines.length > 0 && lines.every(l => listKind(l.text) === kind)
  let n = 0
  const changes = lines.map((line) => {
    const m = LIST_RE.exec(line.text)
    const indent = m ? m[1].length : (/^\s*/.exec(line.text)?.[0].length ?? 0)
    const end = m ? m[0].length : indent
    if (allSame)
      return { from: line.from + indent, to: line.from + end, insert: '' }
    n++
    const prefix = kind === 'ul' ? '- ' : kind === 'task' ? '- [ ] ' : `${n}. `
    return { from: line.from + indent, to: line.from + end, insert: prefix }
  })
  return applyPrefixes(state, changes)
}

export function toggleQuote(state: EditorState): TransactionSpec {
  const lines = selectedLines(state)
  // 全是空行（例如在空行上插入引用）时视为「未引用」，插入 "> "
  const allQuoted = lines.some(l => QUOTE_RE.test(l.text)) && lines.every(l => QUOTE_RE.test(l.text) || l.text.trim() === '')
  const changes = lines.map((line) => {
    if (allQuoted) {
      const m = QUOTE_RE.exec(line.text)
      return m ? { from: line.from + m[1].length, to: line.from + m[0].length, insert: '' } : { from: line.from, insert: '' }
    }
    return { from: line.from, insert: '> ' }
  })
  return applyPrefixes(state, changes)
}

/** 在当前位置插入一个独立成段的块（必要时补空行） */
export function insertBlock(state: EditorState, block: string, cursorOffset?: number): TransactionSpec {
  const range = state.selection.main
  const line = state.doc.lineAt(range.from)
  const atEmptyLine = line.text.trim() === '' && range.empty
  const from = atEmptyLine ? line.from : range.empty ? line.to : range.from
  const to = range.empty ? line.to : range.to
  // 空行紧跟在文字后面时补一个空行：否则 "---" 会把上一行变成二级标题、表格 / 代码块会粘在上一段上
  const prevNonEmpty = atEmptyLine && line.number > 1 && state.doc.line(line.number - 1).text.trim() !== ''
  const prefix = from === 0 || (atEmptyLine && !prevNonEmpty) ? '' : atEmptyLine ? '\n' : '\n\n'
  const insert = `${prefix}${block}`
  const caret = from + prefix.length + (cursorOffset ?? block.length)
  return {
    changes: { from, to, insert },
    selection: EditorSelection.cursor(caret),
  }
}

export function insertCodeBlock(state: EditorState): TransactionSpec {
  const range = state.selection.main
  if (!range.empty) {
    const text = state.doc.sliceString(range.from, range.to)
    return insertBlock(state, `\`\`\`\n${text}\n\`\`\`\n`, 4)
  }
  return insertBlock(state, '```\n\n```\n', 4)
}

/** 超链接：[选中文字](|)；选中的是网址时变成 [|](网址) */
export function insertLink(state: EditorState, image = false): TransactionSpec {
  const bang = image ? '!' : ''
  return state.changeByRange((range) => {
    const selected = state.doc.sliceString(range.from, range.to)
    const existing = enclosingNode(state, range, image ? 'Image' : 'Link')
    if (existing) {
      const url = existing.getChild('URL')
      const ref = existing.getChild('LinkLabel')
      const close = existing.lastChild
      if (url) {
        const angle = state.doc.sliceString(url.from, url.from + 1) === '<'
        return { range: EditorSelection.range(url.from + Number(angle), url.to - Number(angle)) }
      }
      if (ref)
        return { range: EditorSelection.range(ref.from + 1, ref.to - 1) }
      if (close && state.doc.sliceString(close.from, close.to) === ')')
        return { range: EditorSelection.cursor(close.from) }
    }
    if (/^https?:\/\/\S+$/.test(selected)) {
      const insert = `${bang}[](${selected})`
      return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + bang.length + 1) }
    }
    const insert = `${bang}[${selected}]()`
    return { changes: { from: range.from, to: range.to, insert }, range: EditorSelection.cursor(range.from + insert.length - 1) }
  })
}
