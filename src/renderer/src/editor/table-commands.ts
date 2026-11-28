import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { EditorSelection, type EditorState, Prec, Text, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, keymap } from '@codemirror/view'
import type { TableAvailability, TableCommand } from '../../../shared/table-actions'
import { frontMatterLength } from './markdown-utils'

export type { TableCommand } from '../../../shared/table-actions'
type SyntaxNode = ReturnType<typeof syntaxTree>['topNode']

interface Cell {
  /** Source between the two pipes, including any authored spaces. */
  from: number
  to: number
  /** First content position (middle of padding for an empty cell). */
  start: number
  end: number
}

export function rowCells(state: EditorState, row: SyntaxNode): Cell[] {
  const cells: Cell[] = []
  const boundaries = row.name === 'TableDelimiter'
    ? Array.from(state.doc.sliceString(row.from, row.to).matchAll(/\|/g), match => ({ from: row.from + match.index!, to: row.from + match.index! + 1 }))
    : row.getChildren('TableDelimiter')
  let from = row.from
  function add(to: number): void {
    const value = state.doc.sliceString(from, to)
    const content = value.trim()
    const start = from + (content ? value.indexOf(content) : Math.floor(value.length / 2))
    cells.push({ from, to, start, end: start + content.length })
  }
  for (const pipe of boundaries) {
    if (pipe !== boundaries[0] || state.doc.sliceString(from, pipe.from).trim())
      add(pipe.from)
    from = pipe.to
  }
  if (!boundaries.length || state.doc.sliceString(from, row.to).trim())
    add(row.to)
  return cells
}

export interface TableContext {
  from: number
  to: number
  row: number
  column: number
  rowCount: number
  columnCount: number
  selectedTable: boolean
  can: TableAvailability
}

interface ActiveTable extends TableContext {
  table: SyntaxNode
  header: SyntaxNode
  delimiter: SyntaxNode
}

function neighborBlock(state: EditorState, table: SyntaxNode, down: boolean): SyntaxNode | null {
  let neighbor = down ? table.nextSibling : table.prevSibling
  while (neighbor && (neighbor.name === 'QuoteMark' || neighbor.name === 'ListMark')) neighbor = down ? neighbor.nextSibling : neighbor.prevSibling
  if (!neighbor)
    return null
  const upper = down ? table : neighbor
  const lower = down ? neighbor : table
  return state.doc.lineAt(upper.to).number < state.doc.lineAt(lower.from).number ? neighbor : null
}

function activeTable(state: EditorState): ActiveTable | null {
  const sel = state.selection.main
  if (state.selection.ranges.length !== 1)
    return null
  const tree = syntaxTree(state)
  let table: SyntaxNode | null = null
  for (const pos of [sel.head, sel.to]) {
    for (const side of [-1, 1] as const) {
      let node: SyntaxNode | null = tree.resolveInner(pos, side)
      while (node && node.name !== 'Table') node = node.parent
      if (node) {
        table = node
        break
      }
    }
    if (table) break
  }
  if (!table)
    return null
  const first = state.doc.lineAt(table.from)
  const last = state.doc.lineAt(table.to)
  const metadataEnd = frontMatterLength(state.doc.sliceString(0, Math.min(state.doc.length, 20000)))
  if (sel.from < first.from || sel.to > last.to || first.from < metadataEnd)
    return null
  const header = table.getChild('TableHeader')!
  const delimiter = table.getChild('TableDelimiter')!
  const rowCount = Math.max(1, last.number - first.number)
  const columnCount = rowCells(state, header).length
  if (!columnCount)
    return null
  const selectedTable = sel.from === first.from && sel.to === last.to
  const lineOffset = state.doc.lineAt(sel.head).number - first.number
  const row = selectedTable ? 0 : Math.min(rowCount - 1, Math.max(0, lineOffset - 1))
  // Selection updates run on every click and keypress. Resolve just the active row,
  // reserving enumeration of every row for actual structural edits.
  let currentRow: SyntaxNode | null = row ? tree.resolveInner(state.doc.lineAt(sel.head).to, -1) : header
  while (currentRow && currentRow.name !== 'TableRow' && currentRow.name !== 'TableHeader') currentRow = currentRow.parent
  const values = rowCells(state, currentRow ?? header)
  const index = values.findIndex(c => c.to >= sel.head)
  const column = selectedTable ? 0 : Math.max(0, Math.min(columnCount - 1, index < 0 ? values.length - 1 : index))
  const editable = !state.readOnly
  const cell = editable && !selectedTable
  // A GFM header must have exactly the declared number of columns. A short
  // data row can be padded on promotion; never discard hidden surplus data.
  let firstData = delimiter.nextSibling
  while (firstData && firstData.name !== 'TableRow') firstData = firstData.nextSibling
  const canPromote = !!firstData && (row > 1 || rowCells(state, firstData).length <= columnCount)
  const above = neighborBlock(state, table, false)
  return {
    table, delimiter, header, from: first.from, to: last.to, row, column, rowCount, columnCount, selectedTable,
    can: {
      selectTable: !selectedTable,
      deleteTable: editable,
      insertRowAbove: cell,
      insertRowBelow: cell,
      deleteRow: cell && (row > 0 || canPromote),
      moveRowUp: cell && row > 0 && (row > 1 || canPromote),
      moveRowDown: cell && row < rowCount - 1 && (row > 0 || canPromote),
      insertColumnLeft: cell,
      insertColumnRight: cell,
      deleteColumn: cell && columnCount > 1,
      moveColumnLeft: cell && column > 0,
      moveColumnRight: cell && column < columnCount - 1,
      moveTableUp: editable && !!above && above.from >= metadataEnd,
      moveTableDown: editable && !!neighborBlock(state, table, true),
    },
  }
}

export function tableContext(state: EditorState): TableContext | null {
  return activeTable(state)
}

/** The container prefix stays at its physical position. Individual cells retain their original padding and escapes. */
interface Row {
  prefix: string
  left: string
  values: string[]
  right: string
  suffix: string
}

function readRow(state: EditorState, node: SyntaxNode): Row {
  const line = state.doc.lineAt(node.from)
  const cells = rowCells(state, node)
  const first = cells[0]?.from ?? node.to
  const last = cells[cells.length - 1]?.to ?? node.to
  return {
    prefix: state.doc.sliceString(line.from, node.from),
    left: state.doc.sliceString(node.from, first),
    values: cells.map(c => state.doc.sliceString(c.from, c.to)),
    right: state.doc.sliceString(last, node.to),
    suffix: state.doc.sliceString(node.to, line.to),
  }
}

function rowText(row: Row): string {
  return row.prefix + row.left + row.values.join('|') + row.right + row.suffix
}

function frame(row: Row): void {
  const { values } = row
  if (!values.length)
    return
  // Empty edge cells and a one-column table need outer pipes to remain GFM.
  if (!row.left && (!values[0].trim() || values.length === 1 || /^(?: {4}|\t| {0,3}[>#*+-]\s)/.test(values[0])))
    row.left = '|'
  if (!row.right && (!values[values.length - 1].trim() || values.length === 1))
    row.right = '|'
  for (let i = 0; i < values.length; i++) {
    if ((i < values.length - 1 || row.right) && (values[i].match(/\\+$/)?.[0].length ?? 0) % 2)
      values[i] += ' '
  }
}

function pad(row: Row, count: number): void {
  while (row.values.length < count) row.values.push('  ')
}

function structuralEdit(state: EditorState, at: ActiveTable, command: TableCommand): TransactionSpec {
  const rows = [at.header, ...at.table.getChildren('TableRow')].map(node => readRow(state, node))
  const separator = readRow(state, at.delimiter)
  const width = at.columnCount
  let { row, column } = at
  if (command.includes('Column')) {
    for (const line of [...rows, separator]) {
      const cells = line.values
      if (command.startsWith('insert')) {
        const insertAt = column + Number(command === 'insertColumnRight')
        pad(line, insertAt)
        cells.splice(insertAt, 0, line === separator ? ' --- ' : '  ')
      }
      else if (command === 'deleteColumn') {
        if (column >= cells.length)
          continue
        cells.splice(column, 1)
        if (!cells.length) cells.push('  ')
      }
      else {
        const target = column + (command === 'moveColumnRight' ? 1 : -1)
        if (Math.min(target, column) >= cells.length)
          continue
        pad(line, Math.max(target, column) + 1)
        ;[cells[column], cells[target]] = [cells[target], cells[column]]
      }
      frame(line)
    }
    if (command === 'insertColumnRight' || command === 'moveColumnRight') column++
    if (command === 'moveColumnLeft') column--
    if (command === 'deleteColumn') column = Math.min(column, width - 2)
  }
  else {
    const headerPrefix = rows[0].prefix
    if (command.startsWith('insert')) {
      row += Number(command === 'insertRowBelow')
      rows.splice(row, 0, { prefix: separator.prefix, left: '|', values: Array<string>(width).fill('  '), right: '|', suffix: separator.suffix })
      if (row === 0) rows[1].prefix = separator.prefix
    }
    else if (command === 'deleteRow') {
      rows.splice(row, 1)
      row = Math.min(row, rows.length - 1)
    }
    else {
      const next = row + (command === 'moveRowDown' ? 1 : -1)
      const firstPrefix = rows[row].prefix
      const nextPrefix = rows[next].prefix
      ;[rows[row], rows[next]] = [rows[next], rows[row]]
      rows[row].prefix = firstPrefix
      rows[next].prefix = nextPrefix
      row = next
    }
    rows[0].prefix = headerPrefix
    if (rows[0].values.length < width) {
      pad(rows[0], width)
      frame(rows[0])
    }
  }
  const physical = [rows[0], separator, ...rows.slice(1)]
  const insert = Text.of(physical.map(rowText))
  const dest = rows[row]
  const target = Math.min(column, Math.max(0, dest.values.length - 1))
  const field = dest.values[target] ?? ''
  const padding = field.trim() ? field.length - field.trimStart().length : Math.floor(field.length / 2)
  const physicalLine = insert.line(row === 0 ? 1 : row + 2)
  const beforeCell = dest.values.slice(0, target).reduce((n, v) => n + v.length + 1, 0)
  const pos = at.from + physicalLine.from + dest.prefix.length + dest.left.length + beforeCell + padding
  return { changes: { from: at.from, to: at.to, insert }, selection: EditorSelection.cursor(pos) }
}

function removeTable(state: EditorState, at: ActiveTable): TransactionSpec {
  let { from, to } = at
  const parent = at.table.parent
  if (parent?.name === 'ListItem' && state.doc.lineAt(parent.from).from === from) {
    const nextBlock = neighborBlock(state, at.table, true)
    if (nextBlock) {
      const marker = state.doc.sliceString(from, at.table.from)
      return { changes: { from, to: nextBlock.from, insert: marker }, selection: EditorSelection.cursor(from + marker.length) }
    }
  }
  if (to < state.doc.length) {
    to++
    const next = state.doc.lineAt(to)
    if (next.text.trim() === '' && next.to < state.doc.length && (!from || !state.doc.lineAt(from - 1).text.trim()))
      to = next.to + 1
  }
  else if (from) {
    from--
  }
  return { changes: { from, to }, selection: EditorSelection.cursor(from) }
}

function moveTable(state: EditorState, at: ActiveTable, down: boolean): TransactionSpec {
  const other = neighborBlock(state, at.table, down)!
  const otherFrom = state.doc.lineAt(other.from).from
  const otherTo = state.doc.lineAt(other.to).to
  const from = Math.min(at.from, otherFrom)
  const to = Math.max(at.to, otherTo)
  let table = state.doc.sliceString(at.from, at.to)
  let block = state.doc.sliceString(otherFrom, otherTo)
  let oldPrefix = 0
  let newPrefix = 0
  // The first line in a list item owns the list marker. Leave that marker with
  // the item and move the table/neighbor content into each other's positions.
  if (at.table.parent?.name === 'ListItem' && state.doc.lineAt(at.table.parent.from).from === from) {
    const tablePrefix = state.doc.sliceString(at.from, at.table.from)
    const otherPrefix = state.doc.sliceString(otherFrom, other.from)
    table = otherPrefix + table.slice(tablePrefix.length)
    block = tablePrefix + block.slice(otherPrefix.length)
    oldPrefix = tablePrefix.length
    newPrefix = otherPrefix.length
  }
  let gap = state.doc.sliceString(down ? at.to : otherTo, down ? otherFrom : at.from)
  // A table placed immediately before a paragraph would absorb that paragraph as a row.
  const prefix = state.doc.sliceString(state.doc.lineAt(at.delimiter.from).from, at.delimiter.from)
  if (!down && other.name === 'Paragraph' && gap === '\n')
    gap = '\n' + prefix.trimEnd() + '\n'
  let after = ''
  if (down && to < state.doc.length && state.doc.lineAt(to + 1).text.trim())
    after = '\n' + prefix.trimEnd()
  const insert = Text.of((down ? block + gap + table + after : table + gap + block).split('\n'))
  const tableStart = down ? from + block.length + gap.length : from
  const map = (pos: number): number => pos === at.from ? tableStart : tableStart + Math.max(newPrefix, pos - at.from - oldPrefix + newPrefix)
  const sel = state.selection.main
  return { changes: { from, to, insert }, selection: EditorSelection.range(map(sel.anchor), map(sel.head)) }
}

export function tableCommandSpec(state: EditorState, command: TableCommand): TransactionSpec | null {
  const at = activeTable(state)
  if (!at?.can[command])
    return null
  if (command === 'selectTable')
    return { selection: EditorSelection.range(at.from, at.to), scrollIntoView: true }
  let edit: TransactionSpec
  if (command === 'deleteTable') edit = removeTable(state, at)
  else if (command === 'moveTableUp' || command === 'moveTableDown') edit = moveTable(state, at, command === 'moveTableDown')
  else edit = structuralEdit(state, at, command)
  return { ...edit, annotations: isolateHistory.of('full'), userEvent: 'input.table', scrollIntoView: true }
}

export function runTableCommand(view: EditorView, command: TableCommand): boolean {
  const spec = !view.composing && tableCommandSpec(view.state, command)
  if (!spec)
    return false
  view.dispatch(spec)
  view.focus()
  return true
}

function deleteSelected(view: EditorView): boolean {
  return !view.state.selection.main.empty && !!tableContext(view.state)?.selectedTable && runTableCommand(view, 'deleteTable')
}

export const tableSelectionExtension = [
  Prec.highest(keymap.of([{ key: 'Delete', run: deleteSelected }, { key: 'Backspace', run: deleteSelected }])),
  EditorView.decorations.of((view) => {
    if (view.state.selection.main.empty) return Decoration.none
    const context = tableContext(view.state)
    return context?.selectedTable ? Decoration.set([Decoration.line({ class: 'cm-lp-table-selected' }).range(context.from)]) : Decoration.none
  }),
]
