import type { Range, RangeSet, TransactionSpec } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState, Prec, StateEffect, StateField, Text } from '@codemirror/state'
import { BlockWrapper, Decoration, type DecorationSet, EditorView, keymap, ViewPlugin, WidgetType } from '@codemirror/view'
import { escapeCellText, frontMatterLength } from './markdown-utils'
import { pasteTableCells, rowCells, runTableCommand, tableContext, tableSelectionExtension } from './table-commands'
import { openTableMenu, tableHandleIcon } from './table-menu'

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

const tableContainers = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem'])

/** One control in the header opens actions for the table and its active cell. */
class TableHandleWidget extends WidgetType {
  private dismiss?: () => void

  constructor(private readonly tableFrom: number) { super() }

  eq(other: TableHandleWidget): boolean {
    return this.tableFrom === other.tableFrom
  }

  toDOM(view: EditorView): HTMLElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-lp-table-handle'
    button.setAttribute('aria-label', '选中整个表格')
    button.setAttribute('aria-haspopup', 'menu')
    button.setAttribute('aria-expanded', 'false')
    button.title = '选中整个表格并打开操作'
    button.append(tableHandleIcon())
    button.addEventListener('mousedown', event => event.preventDefault())
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (this.dismiss) {
        this.dismiss()
        return
      }
      const at = tableAt(view.state, this.tableFrom)
      if (!at)
        return
      const lineFrom = view.state.doc.lineAt(this.tableFrom).from
      const current = tableContext(view.state)
      // The menu remains attached to the cell where the writer was working.
      const pos = current?.from === lineFrom && !current.selectedTable ? view.state.selection.main.head : at.cells[0].start
      view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: 'select.pointer' })
      const context = tableContext(view.state)
      if (!context)
        return
      view.dispatch({ selection: EditorSelection.range(context.to, context.from), userEvent: 'select.pointer' })
      view.focus()

      const original = view.state.doc
      this.dismiss = openTableMenu(button, context, !event.detail, (action, inCell) => {
        if (view.state.doc !== original) return
        if (inCell) view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: 'select.pointer' })
        runTableCommand(view, action)
      }, () => view.focus(), () => { this.dismiss = undefined })
    })
    return button
  }

  destroy(): void {
    this.dismiss?.()
  }
}

function tableAt(state: EditorState, pos: number): { row: SyntaxNode, table: SyntaxNode, cells: ReturnType<typeof rowCells>, index: number } | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side)
    while (node && node.name !== 'TableHeader' && node.name !== 'TableRow') node = node.parent
    if (!node?.parent || node.parent.name !== 'Table' || node.from < (state.field(tables, false)?.frontMatterEnd ?? 0))
      continue
    const cells = rowCells(state, node)
    const index = cells.findIndex(c => c.to >= pos)
    if (cells.length)
      return { row: node, table: node.parent, cells, index: index < 0 ? cells.length - 1 : index }
  }
  return null
}

interface TableCellPoint {
  tableFrom: number
  row: number
  column: number
  pos: number
}

interface TableCellSelection {
  anchor: TableCellPoint
  head: TableCellPoint
}

const setTableCellSelection = StateEffect.define<TableCellSelection | null>()
const tableCellSelection = StateField.define<TableCellSelection | null>({
  create: () => null,
  update(value, tr) {
    let next = value
    let explicitlySet = false
    for (const effect of tr.effects) {
      if (effect.is(setTableCellSelection)) {
        next = effect.value
        explicitlySet = true
      }
    }
    if (tr.docChanged)
      return null
    if (tr.selection && !explicitlySet)
      return null
    return next
  },
})

function tableRows(table: SyntaxNode): SyntaxNode[] {
  const header = table.getChild('TableHeader')
  return [header, ...table.getChildren('TableRow')].filter((row): row is SyntaxNode => !!row)
}

/** A hit must be in a rendered table row. Adjacent paragraphs and task widgets
 * may share the same screen coordinates after scrolling or folding a block. */
function tableCellHit(view: EditorView, event: MouseEvent) {
  if (!(event.target instanceof Element))
    return null
  const rowDOM = event.target.closest<HTMLElement>('.cm-lp-table-row')
  if (!rowDOM || !view.contentDOM.contains(rowDOM))
    return null
  const cellDOM = event.target.closest<HTMLElement>('.cm-lp-table-cell')
  const rowEnd = view.posAtDOM(rowDOM, rowDOM.childNodes.length)
  const at = tableAt(view.state, rowEnd)
  if (!at)
    return null
  const rows = tableRows(at.table)
  const row = rows.findIndex(candidate => candidate.from === at.row.from)
  const rect = rowDOM.getBoundingClientRect()
  const width = Number(rowDOM.style.getPropertyValue('--lb-table-columns'))
  const column = cellDOM ? Number(cellDOM.dataset.column) : Math.floor((event.clientX - rect.left) * width / rect.width)
  if (row < 0 || !Number.isInteger(column) || column < 0 || column >= width)
    return null
  const cell = at.cells[column]
  const point: TableCellPoint = { tableFrom: at.table.from, row, column, pos: (cell ?? at.cells[at.cells.length - 1]).start }
  return { point, row: at.row, cell, cellDOM }
}

/** Resolve text inside its actual grid cell, including clicks on the padding. */
export function tablePointerPosition(view: EditorView, event: MouseEvent): number | null {
  const hit = tableCellHit(view, event)
  if (!hit) return null
  const { cellDOM, cell, point } = hit
  if (!cellDOM || !cell) return point.pos
  const caret = cellDOM.ownerDocument.caretRangeFromPoint(event.clientX, event.clientY)
  if (caret && cellDOM.contains(caret.startContainer))
    return Math.max(cell.start, Math.min(cell.end, view.posAtDOM(caret.startContainer, caret.startOffset)))
  const box = cellDOM.getBoundingClientRect()
  return event.clientX < box.left + box.width / 2 ? cell.start : cell.end
}

function tableCellPointAtPosition(state: EditorState, pos: number): TableCellPoint | null {
  const at = tableAt(state, pos)
  if (!at)
    return null
  const rows = tableRows(at.table)
  const row = rows.findIndex(candidate => candidate.from === at.row.from)
  const cell = at.cells[at.index]
  return row >= 0 && cell
    ? { tableFrom: at.table.from, row, column: at.index, pos: cell.start }
    : null
}

export function tableShiftClick(state: EditorState, head: TableCellPoint): TransactionSpec | null {
  const current = state.field(tableCellSelection, false)
  const anchor = current?.anchor ?? tableCellPointAtPosition(state, state.selection.main.anchor)
  if (!anchor || anchor.tableFrom !== head.tableFrom)
    return null
  if (!current && anchor.row === head.row && anchor.column === head.column)
    return null
  return {
    selection: EditorSelection.cursor(head.pos),
    effects: setTableCellSelection.of({ anchor, head }),
    userEvent: 'select.pointer',
  }
}

export function selectedCellRange(state: EditorState): {
  selection: TableCellSelection
  table: SyntaxNode
  rows: SyntaxNode[]
  top: number
  bottom: number
  left: number
  right: number
} | null {
  const selection = state.field(tableCellSelection, false)
  if (!selection || selection.anchor.tableFrom !== selection.head.tableFrom)
    return null
  let table: SyntaxNode | null = syntaxTree(state).resolveInner(selection.head.pos, 1)
  while (table && table.name !== 'Table') table = table.parent
  if (!table || table.from !== selection.anchor.tableFrom)
    return null
  const rows = tableRows(table)
  if (selection.anchor.row >= rows.length || selection.head.row >= rows.length)
    return null
  return {
    selection,
    table,
    rows,
    top: Math.min(selection.anchor.row, selection.head.row),
    bottom: Math.max(selection.anchor.row, selection.head.row),
    left: Math.min(selection.anchor.column, selection.head.column),
    right: Math.max(selection.anchor.column, selection.head.column),
  }
}

function selectedCellDecorations(state: EditorState): DecorationSet {
  const range = selectedCellRange(state)
  if (!range)
    return Decoration.none
  // Draw one band per row so the outline follows the rectangle, including
  // trailing GFM cells that have no authored characters to decorate.
  const width = rowCells(state, range.rows[0]).length
  const style = `--lb-table-selection-left: ${100 * range.left / width}%; --lb-table-selection-width: ${100 * (range.right - range.left + 1) / width}%`
  const marks: Range<Decoration>[] = []
  for (let index = range.top; index <= range.bottom; index++) {
    let cls = 'cm-lp-table-row-has-selection'
    if (index === range.top) cls += ' cm-lp-table-selection-top'
    if (index === range.bottom) cls += ' cm-lp-table-selection-bottom'
    marks.push(Decoration.line({ attributes: { class: cls, style } }).range(state.doc.lineAt(range.rows[index].from).from))
  }
  return Decoration.set(marks, true)
}

function tableCellSelectionText(state: EditorState, range: NonNullable<ReturnType<typeof selectedCellRange>>): string {
  const lines: string[] = []
  for (let rowIndex = range.top; rowIndex <= range.bottom; rowIndex++) {
    const cells = rowCells(state, range.rows[rowIndex])
    const values: string[] = []
    for (let column = range.left; column <= range.right; column++) {
      const cell = cells[column]
      const value = cell ? state.doc.sliceString(cell.start, cell.end).replace(/\\\|/g, '|').replace(/[\r\n]+/g, ' ') : ''
      values.push(value)
    }
    lines.push(values.join('\t'))
  }
  return lines.join('\n')
}

function deleteSelectedCells(view: EditorView): boolean {
  const range = selectedCellRange(view.state)
  if (!range || view.composing)
    return false
  const edit = pasteTableCells(view.state, [['']], range)
  if (!edit)
    return false
  view.dispatch({ ...edit, effects: setTableCellSelection.of(null), userEvent: 'delete.selection' })
  view.focus()
  return true
}

function copySelectedCells(event: ClipboardEvent, view: EditorView, cut = false): boolean {
  const range = selectedCellRange(view.state)
  if (!range || !event.clipboardData)
    return false
  event.clipboardData.setData('text/plain', tableCellSelectionText(view.state, range))
  event.clipboardData.setData('application/x-capydown-cells', '1')
  event.preventDefault()
  if (cut)
    deleteSelectedCells(view)
  return true
}

function pasteIntoTable(event: ClipboardEvent, view: EditorView): boolean {
  const text = event.clipboardData?.getData('text/plain')
  const range = selectedCellRange(view.state)
  const grid = text?.includes('\t') || event.clipboardData?.types.includes('application/x-capydown-cells')
  if (text == null || (!range && (!grid || !view.state.selection.main.empty)))
    return false
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  const edit = pasteTableCells(view.state, lines.map(line => line.split('\t')), range ?? undefined)
  if (!edit)
    return false
  event.preventDefault()
  view.dispatch({ ...edit, effects: setTableCellSelection.of(null) })
  view.focus()
  return true
}

class TableCellSelectionPlugin {
  private anchor: TableCellPoint | null = null
  private active = false
  private tracking?: AbortController

  constructor(private readonly view: EditorView) {
    view.contentDOM.addEventListener('mousedown', this.onMouseDown, true)
  }

  private onMouseDown = (event: MouseEvent): void => {
    // Let CodeMirror keep native word selection on a double click. Cell
    // dragging starts from a single press, Shift-click, or triple click.
    if (
      event.button !== 0
      || event.metaKey
      || event.ctrlKey
      || event.detail === 2
      || (event.target instanceof Element && event.target.closest('.cm-lp-table-handle'))
    )
      return
    const point = tableCellHit(this.view, event)?.point
    if (!point)
      return
    if (event.shiftKey) {
      const extend = tableShiftClick(this.view.state, point)
      if (!extend) return
      event.preventDefault()
      event.stopPropagation()
      this.view.dispatch(extend)
      this.view.focus()
      return
    }
    // Match ProseMirror's tableEditing plugin: a triple click promotes the
    // click to a cell selection before the editor's word/line selection runs.
    if (event.detail >= 3) {
      event.preventDefault()
      event.stopPropagation()
      this.view.dispatch({
        selection: EditorSelection.cursor(point.pos),
        effects: setTableCellSelection.of({ anchor: point, head: point }),
        userEvent: 'select.pointer',
      })
      this.view.focus()
      return
    }
    this.stopTracking()
    this.anchor = point
    this.tracking = new AbortController()
    const options = { capture: true, signal: this.tracking.signal }
    const doc = this.view.contentDOM.ownerDocument
    doc.addEventListener('mousemove', this.onMouseMove, options)
    doc.addEventListener('mouseup', this.stopTracking, options)
    doc.addEventListener('dragstart', this.stopTracking, options)
    doc.defaultView?.addEventListener('blur', this.stopTracking, options)
  }

  private onMouseMove = (event: MouseEvent): void => {
    if (!this.anchor)
      return
    if (!event.buttons) {
      this.stopTracking()
      return
    }
    const point = tableCellHit(this.view, event)?.point
    if (!point || point.tableFrom !== this.anchor.tableFrom) {
      this.stopTracking()
      return // Let CodeMirror extend its original character selection outside the grid.
    }
    const sameCell = point.row === this.view.state.field(tableCellSelection, false)?.head.row
      && point.column === this.view.state.field(tableCellSelection, false)?.head.column
    if (this.active && sameCell) {
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    if (point.row === this.anchor.row && point.column === this.anchor.column && !this.active)
      return
    this.active = true
    event.preventDefault()
    event.stopImmediatePropagation()
    this.view.dispatch({
      selection: EditorSelection.cursor(point.pos),
      effects: setTableCellSelection.of({ anchor: this.anchor, head: point }),
      userEvent: 'select.pointer',
    })
    this.view.focus()
  }

  // The normal mouseup is still delivered to CodeMirror and the live preview.
  private stopTracking = (): void => {
    this.tracking?.abort()
    this.tracking = undefined
    this.anchor = null
    this.active = false
  }

  destroy(): void {
    this.view.contentDOM.removeEventListener('mousedown', this.onMouseDown, true)
    this.stopTracking()
  }
}

/** Keep markup, inline highlights, selections and IME on the same editable CM text nodes. */
function tableDecorations(state: EditorState): {
  cells: DecorationSet
  layout: DecorationSet
  wrappers: RangeSet<BlockWrapper>
  frontMatterEnd: number
} {
  const wrappers: Range<BlockWrapper>[] = []
  const wrapper = BlockWrapper.create({ tagName: 'div', attributes: { class: 'cm-lp-table', role: 'table' } })
  const cells: Range<Decoration>[] = []
  const layout: Range<Decoration>[] = []
  const syntax = Decoration.mark({ class: 'cm-lp-table-syntax' })
  const tree = syntaxTree(state)
  const fm = frontMatterLength(state.doc.sliceString(0, Math.min(state.doc.length, 20000)))
  function decorateTable(table: SyntaxNode): void {
    const firstLine = state.doc.lineAt(table.from)
    wrappers.push(wrapper.range(firstLine.from, table.to))
    layout.push(Decoration.widget({ widget: new TableHandleWidget(table.from), side: -1 }).range(firstLine.from))
    const delimiter = table.getChild('TableDelimiter')!
    const alignment = state.doc.sliceString(delimiter.from, delimiter.to).trim().replace(/^\||\|$/g, '').split('|').map((s) => {
      const mark = s.trim()
      return mark.endsWith(':') ? (mark.startsWith(':') ? 'center' : 'right') : 'left'
    })
    const separator = state.doc.lineAt(delimiter.from)
    // Keep the source delimiter line navigable in source mode only.
    layout.push(Decoration.replace({ block: true }).range(separator.from, separator.to))
    for (let row = table.firstChild; row; row = row.nextSibling) {
      if (row.name !== 'TableRow' && row.name !== 'TableHeader')
        continue
      const line = state.doc.lineAt(row.from)
      // GFM displays the column count declared by the header. Extra source is preserved.
      const rowData = rowCells(state, row).slice(0, alignment.length)
      if (!rowData.length)
        continue
      layout.push(Decoration.line({ attributes: {
        role: 'row',
        class: `cm-lp-table-row${row.name === 'TableHeader' ? ' cm-lp-table-header' : ''}`,
        style: `--lb-table-columns: ${alignment.length}`,
      } }).range(line.from))
      for (const [i, cell] of rowData.entries()) {
        const from = i === 0 ? line.from : cell.from - 1
        const to = i + 1 === rowData.length ? line.to : cell.to
        if (to <= from)
          continue
        const attributes = {
          'role': row.name === 'TableHeader' ? 'columnheader' : 'cell',
          'data-column': String(i),
          'style': `text-align: ${alignment[i] ?? 'left'}`,
        }
        cells.push(Decoration.mark({ class: 'cm-lp-table-cell', attributes }).range(from, to))
        if (from < cell.from)
          layout.push(syntax.range(from, cell.from))
        if (cell.to < to)
          layout.push(syntax.range(cell.to, to))
      }
    }
  }
  tree.iterate({
    enter(ref) {
      if (ref.name === 'Table' && ref.from >= fm)
        decorateTable(ref.node)
      return tableContainers.has(ref.name)
    },
  })
  return { cells: Decoration.set(cells, true), layout: Decoration.set(layout, true), wrappers: BlockWrapper.set(wrappers), frontMatterEnd: fm }
}

const tables = StateField.define({
  create: tableDecorations,
  update(value, tr) {
    return tr.docChanged || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? tableDecorations(tr.state) : value
  },
  provide: field => [
    EditorView.blockWrappers.from(field, value => value.wrappers),
    EditorView.outerDecorations.from(field, value => value.cells),
    EditorView.decorations.from(field, value => value.layout),
  ],
})

function selectColumn(state: EditorState, row: SyntaxNode, index: number): TransactionSpec {
  const cells = rowCells(state, row)
  if (index < cells.length)
    return { selection: EditorSelection.cursor(cells[index].start), scrollIntoView: true }
  // GFM pads short rows implicitly. Materialize missing cells only when entering one.
  const last = cells[cells.length - 1]
  const hasTrailingPipe = last && last.to < row.to
  const extra = `${hasTrailingPipe ? '' : ' |'}${'  |'.repeat(index + 1 - cells.length)}`
  return { changes: { from: row.to, insert: extra }, selection: EditorSelection.cursor(row.to + extra.length - 2), userEvent: 'input.table', scrollIntoView: true }
}

export function tableMove(state: EditorState, direction: 'next' | 'previous' | 'down'): TransactionSpec | null {
  if (!state.field(tables, false))
    return null
  const selected = state.selection.main
  const at = tableAt(state, selected.head)
  if (!at || selected.from < at.cells[at.index].from || selected.to > at.cells[at.index].to)
    return null
  const rows = [at.table.getChild('TableHeader')!, ...at.table.getChildren('TableRow')]
  const rowIndex = rows.findIndex(r => r.from === at.row.from)
  const width = rowCells(state, rows[0]).length
  let nextRow = rowIndex
  let column = at.index
  if (direction === 'down') {
    nextRow++
  }
  else if (direction === 'previous') {
    if (--column < 0) {
      if (nextRow === 0) {
        const line = state.doc.lineAt(at.table.from)
        return line.number > 1 ? { selection: EditorSelection.cursor(line.from - 1), scrollIntoView: true } : {}
      }
      nextRow--
      column = width - 1
    }
  }
  else if (++column >= width) {
    nextRow++
    column = 0
  }
  if (nextRow < rows.length)
    return selectColumn(state, rows[nextRow], column)
  const separator = at.table.getChild('TableDelimiter')!
  const prefix = state.doc.sliceString(state.doc.lineAt(separator.from).from, separator.from)
  const row = `${prefix}|${'  |'.repeat(width)}`
  return {
    changes: { from: at.table.to, insert: Text.of(['', row]) },
    selection: EditorSelection.cursor(at.table.to + prefix.length + 3 + column * 3),
    userEvent: 'input.table',
    scrollIntoView: true,
  }
}

function moveCell(view: EditorView, direction: 'next' | 'previous' | 'down'): boolean {
  const transaction = !view.composing && tableMove(view.state, direction)
  if (!transaction)
    return false
  view.dispatch(transaction)
  return true
}

export function tabTableCell(view: EditorView, backward = false): boolean {
  return moveCell(view, backward ? 'previous' : 'next')
}

function leaveTable(view: EditorView): boolean {
  const { state } = view
  const at = tableAt(state, state.selection.main.head)
  if (!at || view.composing)
    return false
  const last = state.doc.lineAt(at.table.to)
  const following = state.doc.lines - last.number
  if (following >= 2 || (following === 1 && state.doc.line(last.number + 1).text.trim())) {
    const next = state.doc.line(last.number + 1)
    view.dispatch({ selection: EditorSelection.cursor(next.text.trim() ? next.from : state.doc.line(next.number + 1).from), scrollIntoView: true })
  }
  else {
    // With no paragraph after the table, leave one blank line so GFM ends the block.
    const insert = following ? Text.of(['', '']) : Text.of(['', '', ''])
    view.dispatch({ changes: { from: state.doc.length, insert }, selection: EditorSelection.cursor(state.doc.length + insert.length), userEvent: 'input.table', scrollIntoView: true })
  }
  return true
}

function crossRowEdge(view: EditorView, forward: boolean): boolean {
  const { state } = view
  if (selectedCellRange(state))
    return moveAtCellEdge(view, forward ? 'right' : 'left', false)
  const selection = state.selection.main
  const at = selection.empty && tableAt(state, selection.head)
  if (!at)
    return false
  const width = rowCells(state, at.table.getChild('TableHeader')!).length
  const last = at.cells[Math.min(at.cells.length, width) - 1]
  if (forward ? selection.head < last.to : selection.head > at.cells[0].from)
    return false
  // Walk past row pipes and the invisible alignment line in a single keystroke.
  let sibling = forward ? at.row.nextSibling : at.row.prevSibling
  while (sibling && sibling.name !== 'TableRow' && sibling.name !== 'TableHeader')
    sibling = forward ? sibling.nextSibling : sibling.prevSibling
  let target: number
  if (sibling) {
    const neighbor = rowCells(state, sibling)
    if (!neighbor.length)
      return false
    target = forward ? neighbor[0].start : neighbor[Math.min(width, neighbor.length) - 1].end
  }
  else {
    const line = state.doc.lineAt(forward ? at.table.to : at.table.from)
    const outside = line.number + (forward ? 1 : -1)
    if (outside < 1 || outside > state.doc.lines)
      return true
    target = forward ? state.doc.line(outside).from : state.doc.line(outside).to
  }
  view.dispatch({ selection: EditorSelection.cursor(target), scrollIntoView: true })
  return true
}

function adjacentCellPoint(state: EditorState, point: TableCellPoint, rowDelta: number, columnDelta: number): TableCellPoint | null {
  let table: SyntaxNode | null = syntaxTree(state).resolveInner(point.pos, 1)
  while (table && table.name !== 'Table') table = table.parent
  if (!table || table.from !== point.tableFrom)
    return null
  const rows = tableRows(table)
  const row = point.row + rowDelta
  if (row < 0 || row >= rows.length)
    return null
  const cells = rowCells(state, rows[row])
  const column = point.column + columnDelta
  const cell = cells[column]
  return cell ? { tableFrom: point.tableFrom, row, column, pos: cell.start } : null
}

export function tableArrowMove(state: EditorState, direction: 'left' | 'right' | 'up' | 'down', extend: boolean): TransactionSpec | null {
  const selected = selectedCellRange(state)
  const rowDelta = direction === 'up' ? -1 : direction === 'down' ? 1 : 0
  const columnDelta = direction === 'left' ? -1 : direction === 'right' ? 1 : 0
  if (selected) {
    const head = selected.selection.head
    if (!extend) {
      let table: SyntaxNode | null = syntaxTree(state).resolveInner(head.pos, 1)
      while (table && table.name !== 'Table') table = table.parent
      const cell = table && table.from === head.tableFrom ? rowCells(state, tableRows(table)[head.row])[head.column] : null
      if (!cell)
        return null
      const pos = direction === 'left' || direction === 'up' ? cell.start : cell.end
      return {
        selection: EditorSelection.cursor(pos),
        effects: setTableCellSelection.of(null),
        scrollIntoView: true,
      }
    }
    const next = adjacentCellPoint(state, head, rowDelta, columnDelta)
    if (!next)
      return null
    return {
      selection: EditorSelection.cursor(next.pos),
      effects: setTableCellSelection.of({ anchor: selected.selection.anchor, head: next }),
      scrollIntoView: true,
    }
  }
  const selection = state.selection.main
  if (!selection.empty)
    return null
  const at = tableAt(state, selection.head)
  if (!at)
    return null
  const cell = at.cells[at.index]
  const atEdge = direction === 'left' || direction === 'up'
    ? selection.head <= cell.start
    : selection.head >= cell.end
  if (!atEdge)
    return null
  const rows = tableRows(at.table)
  const row = rows.findIndex(candidate => candidate.from === at.row.from)
  if (row < 0)
    return null
  const current: TableCellPoint = { tableFrom: at.table.from, row, column: at.index, pos: cell.start }
  const next = adjacentCellPoint(state, current, rowDelta, columnDelta)
  if (!next)
    return null
  return {
    selection: EditorSelection.cursor(next.pos),
    effects: extend ? setTableCellSelection.of({ anchor: current, head: next }) : undefined,
    scrollIntoView: true,
  }
}

function moveAtCellEdge(view: EditorView, direction: 'left' | 'right' | 'up' | 'down', extend: boolean): boolean {
  const transaction = tableArrowMove(view.state, direction, extend)
  if (!transaction)
    return false
  view.dispatch(transaction)
  view.focus()
  return true
}

function protectBoundary(view: EditorView, backward: boolean): boolean {
  const selection = view.state.selection.main
  if (!selection.empty)
    return false
  const at = tableAt(view.state, selection.head)
  if (!at)
    return false
  const cell = at.cells[at.index]
  return backward ? selection.head <= cell.from : selection.head >= cell.to
}

const escapeCellInput = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent('input.type') || tr.isUserEvent('input.paste')) || tr.startState.selection.ranges.length !== 1)
    return tr
  const changes: { from: number, to: number, insert: string }[] = []
  tr.changes.iterChanges((from, to, fromB, toB, inserted) => {
    const value = inserted.toString()
    if (!/[|\r\n]/.test(value))
      return
    const at = tableAt(tr.startState, from)
    const cell = at?.cells[at.index]
    if (!cell || from < cell.from || to > cell.to)
      return
    const escaped = escapeCellText(value, tr.startState.doc.sliceString(cell.from, from))
    if (escaped !== value)
      changes.push({ from: fromB, to: toB, insert: escaped })
  })
  return changes.length ? [tr, { changes, sequential: true }] : tr
})

export const tableEditing = [
  tables,
  tableCellSelection,
  ViewPlugin.fromClass(TableCellSelectionPlugin),
  EditorView.decorations.of(view => selectedCellDecorations(view.state)),
  tableSelectionExtension,
  escapeCellInput,
  Prec.highest(keymap.of([
    { key: 'Backspace', run: view => deleteSelectedCells(view) || protectBoundary(view, true) },
    { key: 'Delete', run: view => deleteSelectedCells(view) || protectBoundary(view, false) },
    { key: 'ArrowLeft', run: view => crossRowEdge(view, false) },
    { key: 'ArrowRight', run: view => crossRowEdge(view, true) },
    { key: 'Shift-ArrowLeft', run: view => moveAtCellEdge(view, 'left', true) },
    { key: 'Shift-ArrowRight', run: view => moveAtCellEdge(view, 'right', true) },
    { key: 'Shift-ArrowUp', run: view => moveAtCellEdge(view, 'up', true) },
    { key: 'Shift-ArrowDown', run: view => moveAtCellEdge(view, 'down', true) },
    { key: 'ArrowUp', run: view => moveAtCellEdge(view, 'up', false) },
    { key: 'ArrowDown', run: view => moveAtCellEdge(view, 'down', false) },
    { key: 'Escape', run: leaveTable },
    { key: 'Enter', run: view => moveCell(view, 'down') },
  ])),
  EditorView.domEventHandlers({
    copy(event, view) {
      return copySelectedCells(event, view)
    },
    cut(event, view) {
      return copySelectedCells(event, view, true)
    },
    paste(event, view) {
      return pasteIntoTable(event, view)
    },
    mousedown(event, view) {
      if (
        event.button !== 0
        || event.shiftKey
        || event.metaKey
        || event.ctrlKey
        || event.detail > 1
        || !(event.target instanceof Element)
        || event.target.closest('.cm-lp-table-handle')
      )
        return false
      const hit = tableCellHit(view, event)
      if (!hit || hit.cell || view.state.readOnly)
        return false
      // Materialize an omitted cell only on the first plain click into it.
      view.dispatch({ ...selectColumn(view.state, hit.row, hit.point.column), scrollIntoView: false })
      view.focus()
      return true
    },
  }),
]
