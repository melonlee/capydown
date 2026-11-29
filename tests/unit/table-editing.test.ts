import { EditorSelection, type EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import { createDocumentState } from '../../src/renderer/src/editor'
import { pasteTableCells } from '../../src/renderer/src/editor/table-commands'
import { escapeCellText } from '../../src/renderer/src/editor/markdown-utils'
import { selectedCellRange, tableArrowMove, tableMove, tableShiftClick } from '../../src/renderer/src/editor/table-editing'

const startAt = (source: string, needle: string): EditorState => {
  const state = createDocumentState(source)
  return state.update({ selection: EditorSelection.cursor(state.doc.toString().indexOf(needle)) }).state
}

describe('live table editing', () => {
  it('keeps the same editable cells while the caret moves into formatted content', () => {
    const source = '| **A** | B |\n| :-- | --: |\n|  | `foo` |'
    const state = startAt(source, 'foo')
    const inspect = (s: EditorState): string[] => {
      const cells: string[] = []
      for (const set of s.facet(EditorView.outerDecorations)) {
        if (typeof set !== 'function')
          set.between(0, s.doc.length, (_from, _to, deco) => { cells.push(deco.spec.attributes.style) })
      }
      return cells
    }
    expect(inspect(state)).toEqual(['text-align: left', 'text-align: right', 'text-align: left', 'text-align: right'])
    const next = state.update(tableMove(state, 'previous')!).state
    expect(inspect(next)).toEqual(inspect(state))
    expect(next.selection.main.head).toBe(source.indexOf('|  |') + 2)
    expect(next.sliceDoc()).toBe(source)
  })

  it('only materializes missing cells when navigating into them', () => {
    const source = 'a | b | c\n-- | -- | --\nx | y'
    const state = startAt(source, 'y')
    const next = state.update(tableMove(state, 'next')!).state
    expect(next.sliceDoc()).toBe(`${source} |  |`)
    const filled = next.update(next.replaceSelection('z')).state
    expect(filled.sliceDoc()).toBe(`${source} | z |`)
  })

  it('appends a row inside a quote with the original line endings', () => {
    const source = '> | A | B |\r\n> | -- | -- |\r\n> | x | y |'
    const state = startAt(source, 'y')
    const next = state.update(tableMove(state, 'down')!).state
    expect(next.sliceDoc()).toBe(`${source}\r\n> |  |  |`)
    const filled = next.update(next.replaceSelection('新')).state
    expect(filled.sliceDoc()).toBe(`${source}\r\n> |  | 新 |`)
  })

  it('pastes line breaks and literal pipes inside a cell without touching other source bytes', () => {
    const state = startAt('a|b\r\n:-|-:\r\n`a\\|b`|**keep**\r\n', 'keep')
    const edit = state.update({
      ...state.replaceSelection('x|y\r\nz'),
      userEvent: 'input.paste',
    }).state
    expect(edit.sliceDoc()).toBe('a|b\r\n:-|-:\r\n`a\\|b`|**x\\|y<br>zkeep**\r\n')
    expect(edit.doc.sliceString(edit.selection.main.head, edit.selection.main.head + 4)).toBe('keep')
    expect(escapeCellText('one\\|two|three')).toBe('one\\|two\\|three')
    expect(escapeCellText('|', '\\')).toBe('|')
  })

  it('leaves pipes in normal paragraphs untouched', () => {
    const state = startAt('ordinary text', 'text')
    const edit = state.update({ ...state.replaceSelection('|'), userEvent: 'input.type' }).state
    expect(edit.sliceDoc()).toBe('ordinary |text')
    expect(tableMove(edit, 'next')).toBeNull()
  })

  it('moves vertically between cells only when the caret reaches a cell edge', () => {
    const source = '| A | B |\n| -- | -- |\n| C | D |'
    const state = startAt(source, 'A')
    expect(tableArrowMove(state, 'down', false)).toBeNull()

    const atEnd = state.update({ selection: EditorSelection.cursor(source.indexOf('A') + 1) }).state
    const moved = atEnd.update(tableArrowMove(atEnd, 'down', false)!).state
    expect(moved.selection.main.head).toBe(source.indexOf('C'))
  })

  it('keeps text selection when Shift-click starts outside the table or within the same cell', () => {
    const source = 'Introduction\n\n| Name | Value |\n| --- | --- |\n| Apple | West |'
    const state = startAt(source, 'Intro')
    const tableFrom = source.indexOf('|')
    const west = { tableFrom, row: 1, column: 1, pos: source.indexOf('West') }
    expect(tableShiftClick(state, west)).toBeNull()
    const crossing = state.update({ selection: EditorSelection.range(3, source.indexOf('Apple') + 2) }).state
    expect(tableShiftClick(crossing, west)).toBeNull()
    const sameCell = state.update({ selection: EditorSelection.cursor(west.pos + 2) }).state
    expect(tableShiftClick(sameCell, west)).toBeNull()
    const across = state.update({ selection: EditorSelection.cursor(source.indexOf('Name') + 1) }).state
    expect(selectedCellRange(across.update(tableShiftClick(across, west)!).state)).toMatchObject({ top: 0, bottom: 1, left: 0, right: 1 })
  })

  it('extends a rectangular selection with Shift+Arrow and keeps its anchor', () => {
    const source = '| A | B |\n| -- | -- |\n| C | D |\n| E | F |'
    const initial = startAt(source, 'A')
    const atEnd = initial.update({ selection: EditorSelection.cursor(source.indexOf('A') + 1) }).state
    const first = atEnd.update(tableArrowMove(atEnd, 'down', true)!).state
    expect(selectedCellRange(first)).toMatchObject({ top: 0, bottom: 1, left: 0, right: 0 })

    const second = first.update(tableArrowMove(first, 'right', true)!).state
    expect(selectedCellRange(second)).toMatchObject({ top: 0, bottom: 1, left: 0, right: 1 })
    expect(second.selection.main.head).toBe(source.indexOf('D'))

    const collapsed = second.update(tableArrowMove(second, 'left', false)!).state
    expect(selectedCellRange(collapsed)).toBeNull()
    expect(collapsed.selection.main.head).toBe(source.indexOf('D'))
  })

  it('pastes into the upper-left of the selection and repeats a single value over a rectangle', () => {
    const source = '| A | B |\n| -- | -- |\n| C | D |\n| E |'
    const at = startAt(source, 'D')
    const up = at.update(tableArrowMove(at, 'up', true)!).state
    const left = up.update(tableArrowMove(up, 'left', true)!).state
    const range = selectedCellRange(left)!
    const filled = left.update(pasteTableCells(left, [['1', '2'], ['3', '4']], range)!).state
    expect(filled.sliceDoc()).toBe('| 1 | 2 |\n| -- | -- |\n| 3 | 4 |\n| E |')
    const tiled = left.update(pasteTableCells(left, [['x|y']], { ...range, bottom: 2 })!).state
    expect(tiled.sliceDoc()).toBe('| x\\|y | x\\|y |\n| -- | -- |\n| x\\|y | x\\|y |\n| x\\|y | x\\|y |')
  })

  it('preserves table structure when every header cell is cleared', () => {
    const at = startAt('A|B\n--|--\nC|D', 'A')
    const updated = at.update(pasteTableCells(at, [['']], { top: 0, bottom: 0, left: 0, right: 1 })!).state
    expect(updated.sliceDoc()).toBe('|||\n--|--\nC|D')
    expect(tableMove(updated, 'next')).not.toBeNull()
  })

  it('keeps clipboard rows, columns and original quoting when pasting near the table edge', () => {
    const at = startAt('> | A | B |\r\n> | :-- | --: |\r\n> | C | D |', 'D')
    const updated = at.update(pasteTableCells(at, [['x', 'y'], ['m', 'n']])!).state
    expect(updated.sliceDoc()).toBe('> | A | B |  |\r\n> | :-- | --: | --- |\r\n> | C | x | y |\r\n> |  | m | n |')
  })

  it('outlines the perimeter once and fills an omitted trailing cell in the selected area', () => {
    const source = '| A | B | C |\n| -- | -- | -- |\n| D | E |\n| F | G | H |'
    const at = startAt(source, 'H')
    const left = at.update(tableArrowMove(at, 'left', true)!).state
    const selected = left.update(tableArrowMove(left, 'up', true)!).state
    const bands: { line: number, classes: string, style: string }[] = []
    for (const provider of selected.facet(EditorView.decorations)) {
      const set = typeof provider === 'function' ? provider({ state: selected } as EditorView) : provider
      set.between(0, selected.doc.length, (from, _to, decoration) => {
        const attrs = decoration.spec.attributes
        if (attrs?.class?.includes('cm-lp-table-row-has-selection'))
          bands.push({ line: selected.doc.lineAt(from).number, classes: attrs.class, style: attrs.style })
      })
    }
    expect(bands.map(item => item.line)).toEqual([3, 4])
    expect(bands[0].classes).toContain('cm-lp-table-selection-top')
    expect(bands[1].classes).toContain('cm-lp-table-selection-bottom')
    expect(bands[0].style).toBe(bands[1].style)
    expect(bands[0].style).toContain('--lb-table-selection-width: 66.')
    expect(selected.sliceDoc()).toBe(source)
  })

  it('does not navigate into an absent cell in a short row', () => {
    const source = '| A | B |\n| -- | -- |\n| C |'
    const state = startAt(source, 'B')
    const atEnd = state.update({ selection: EditorSelection.cursor(source.indexOf('B') + 1) }).state
    expect(tableArrowMove(atEnd, 'down', false)).toBeNull()
  })
})
