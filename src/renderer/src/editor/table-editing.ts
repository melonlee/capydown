import type { Range, RangeSet, TransactionSpec } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState, Prec, StateField, Text } from '@codemirror/state'
import { BlockWrapper, Decoration, type DecorationSet, EditorView, keymap } from '@codemirror/view'
import { escapeCellText, frontMatterLength } from './markdown-utils'
import { rowCells, tableSelectionExtension } from './table-commands'

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

const tableContainers = new Set(['Document', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem'])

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
    wrappers.push(wrapper.range(state.doc.lineAt(table.from).from, table.to))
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
  tableSelectionExtension,
  escapeCellInput,
  Prec.highest(keymap.of([
    { key: 'ArrowLeft', run: view => crossRowEdge(view, false) },
    { key: 'ArrowRight', run: view => crossRowEdge(view, true) },
    { key: 'Escape', run: leaveTable },
    { key: 'Enter', run: view => moveCell(view, 'down') },
    { key: 'Backspace', run: view => protectBoundary(view, true) },
    { key: 'Delete', run: view => protectBoundary(view, false) },
  ])),
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.detail > 1)
        return false
      const cellDOM = (event.target as Element).closest<HTMLElement>('.cm-lp-table-cell')
      const line = (event.target as Element).closest<HTMLElement>('.cm-lp-table-row')
      if (!line)
        return false
      const lineStart = view.state.doc.lineAt(view.posAtDOM(line))
      const firstCell = line.querySelector('.cm-lp-table-cell')
      if (!firstCell)
        return false
      const at = tableAt(view.state, view.posAtDOM(firstCell, firstCell.childNodes.length)) ?? tableAt(view.state, lineStart.to)
      if (!at)
        return false
      const width = Number(line.style.getPropertyValue('--lb-table-columns'))
      const rect = line.getBoundingClientRect()
      const index = cellDOM ? Number(cellDOM.dataset.column) : Math.min(width - 1, Math.max(0, Math.floor((event.clientX - rect.left) * width / rect.width)))
      const cell = at.cells[index]
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      if (cell && pos != null && pos >= cell.start && pos <= cell.end)
        return false // standard click, double-click and drag selection inside text
      view.dispatch(cell ? { selection: EditorSelection.cursor(pos == null || pos < cell.start ? cell.start : cell.end) } : selectColumn(view.state, at.row, index))
      view.focus()
      return true
    },
  }),
]
