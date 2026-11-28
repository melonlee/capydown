import { history, redo, undo } from '@codemirror/commands'
import { EditorSelection, type EditorState, StateEffect, type TransactionSpec } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { createDocumentState } from '../../src/renderer/src/editor'
import { tableCommandSpec, tableContext, type TableCommand } from '../../src/renderer/src/editor/table-commands'

function at(source: string, text: string): EditorState {
  const state = createDocumentState(source)
  const offset = state.doc.toString().indexOf(text)
  expect(offset).toBeGreaterThanOrEqual(0)
  return state.update({ selection: EditorSelection.cursor(offset), effects: StateEffect.appendConfig.of(history()) }).state
}

function apply(state: EditorState, command: TableCommand): EditorState {
  const spec = tableCommandSpec(state, command)
  expect(spec, command).not.toBeNull()
  return state.update(spec!).state
}

describe('table structure commands', () => {
  const source = '| Left | Middle | Right |\r\n| :--- | :--: | ----: |\r\n| **bold** | `a\\|b` | end |\r\n| x  |  | z |'
  const data = at(source, '`a')
  it('moves raw columns, including their delimiters, and follows the moved cell', () => {
    const left = apply(data, 'moveColumnLeft')
    expect(left.sliceDoc()).toBe('| Middle | Left | Right |\r\n| :--: | :--- | ----: |\r\n| `a\\|b` | **bold** | end |\r\n|  | x  | z |')
    expect(tableContext(left)).toMatchObject({ row: 1, column: 0 })
    expect(apply(left, 'moveColumnRight').sliceDoc()).toBe(source)
  })

  it.each(['insertColumnLeft', 'insertColumnRight'] as const)('adds a default divider via %s and deletes exactly the new cells', (action) => {
    const added = apply(data, action)
    expect(tableContext(added)).toMatchObject({ columnCount: 4, column: action === 'insertColumnLeft' ? 1 : 2 })
    expect(added.doc.line(2).text.split('|')).toContain(' --- ')
    expect(apply(added, 'deleteColumn').sliceDoc()).toBe(source)
  })

  it('adds rows around a body and removes them without changing the surrounding bytes', () => {
    for (const action of ['insertRowAbove', 'insertRowBelow'] as const) {
      const added = apply(data, action)
      expect(tableContext(added)).toMatchObject({ row: action === 'insertRowAbove' ? 1 : 2, column: 1, rowCount: 4 })
      expect(apply(added, 'deleteRow').sliceDoc()).toBe(source)
    }
  })

  it('moves a row through the header, keeping the separator and original nested prefixes', () => {
    const nested = '- | A | B |\n  |:-|-:|\n  | x | y |\n  | u | v |'
    const state = at(nested, 'y')
    const up = apply(state, 'moveRowUp')
    expect(up.sliceDoc()).toBe('- | x | y |\n  |:-|-:|\n  | A | B |\n  | u | v |')
    expect(tableContext(up)).toMatchObject({ row: 0, column: 1 })
    expect(apply(up, 'moveRowDown').sliceDoc()).toBe(nested)
    const above = apply(up, 'insertRowAbove')
    expect(above.sliceDoc().startsWith('- |  |  |\n  |:-|-:|\n  | x | y |')).toBe(true)
    expect(apply(above, 'deleteRow').sliceDoc()).toBe(up.sliceDoc())
  })

  it('keeps unframed, short and surplus rows valid and preserves invisible surplus content', () => {
    const original = 'A|B|C\n:-|-:|:-:\n1|2\nx|y|z|extra'
    const state = at(original, 'B')
    const moved = apply(state, 'moveColumnRight')
    expect(moved.sliceDoc()).toBe('A|C|B\n:-|:-:|-:\n1|  |2\nx|z|y|extra')
    const two = apply(at('a|b\n:-|-:\nx|y', 'b'), 'deleteColumn')
    expect(two.sliceDoc()).toBe('|a|\n|:-|\n|x|')
    expect(tableContext(two)?.can.deleteColumn).toBe(false)
    expect(tableCommandSpec(two, 'moveColumnLeft')).toBeNull()
  })

  it('picks the entire physical source of a nested table and removes marker-only lines', () => {
    const text = 'before\n\n> | a | b |\n> | -- | -- |\n> | 1 | 2 |\n\nafter'
    const selected = apply(at(text, '1'), 'selectTable')
    expect(selected.sliceDoc(selected.selection.main.from, selected.selection.main.to)).toBe('> | a | b |\n> | -- | -- |\n> | 1 | 2 |')
    expect(tableContext(selected)).toMatchObject({ selectedTable: true, can: { deleteTable: true, deleteColumn: false } })
    expect(apply(selected, 'deleteTable').sliceDoc()).toBe('before\n\nafter')
  })

  it('moves a selected block above and below its neighbor without merging paragraphs into the table', () => {
    const text = 'first\r\n\r\nA|B\r\n-|-\r\nx|y\r\n\r\nlast'
    const start = apply(at(text, 'x|'), 'selectTable')
    const up = apply(start, 'moveTableUp')
    expect(up.sliceDoc()).toBe('A|B\r\n-|-\r\nx|y\r\n\r\nfirst\r\n\r\nlast')
    expect(tableContext(up)).toMatchObject({ selectedTable: true, can: { moveTableUp: false } })
    expect(apply(up, 'moveTableDown').sliceDoc()).toBe(text)
  })

  it('moves blocks inside one list item without moving its opening list marker', () => {
    const input = '- a paragraph\n\n  A|B\n  -|-\n  x|y\n- next item'
    const up = apply(at(input, 'x|'), 'moveTableUp')
    expect(up.sliceDoc()).toBe('- A|B\n  -|-\n  x|y\n\n  a paragraph\n- next item')
    expect(tableContext(up)).toMatchObject({ row: 1, column: 0 })
    expect(apply(apply(up, 'selectTable'), 'deleteTable').sliceDoc()).toBe('- a paragraph\n- next item')
    const back = apply(up, 'moveTableDown')
    expect(back.sliceDoc()).toContain('- a paragraph\n\n  A|B\n  -|-\n  x|y')
    expect(tableContext(back)?.can.moveTableDown).toBe(false)
  })

  it('separates adjacent prose when moving a table and protects YAML metadata', () => {
    const input = '|A|B|\n|-|-|\n|1|2|\n# heading\nnext paragraph'
    const moved = apply(at(input, '1'), 'moveTableDown')
    expect(moved.sliceDoc()).toBe('# heading\n|A|B|\n|-|-|\n|1|2|\n\nnext paragraph')
    expect(tableContext(moved)?.rowCount).toBe(2)
    const belowFrontMatter = at('---\ntitle: intro\n---\n\nA|B\n-|-\nx|y', 'x|')
    expect(tableContext(belowFrontMatter)?.can.moveTableUp).toBe(false)
  })

  it('undoes and redoes each structural edit separately', () => {
    let state = data
    const target = { get state() { return state }, dispatch: (spec: TransactionSpec) => { state = state.update(spec).state } }
    state = apply(state, 'insertColumnLeft')
    const first = state.sliceDoc()
    state = apply(state, 'insertRowBelow')
    const second = state.sliceDoc()
    expect(undo(target)).toBe(true)
    expect(state.sliceDoc()).toBe(first)
    expect(undo(target)).toBe(true)
    expect(state.sliceDoc()).toBe(source)
    expect(redo(target)).toBe(true)
    expect(redo(target)).toBe(true)
    expect(state.sliceDoc()).toBe(second)
  })
})
