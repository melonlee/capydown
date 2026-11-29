import { setImmediate as nextTurn } from 'node:timers/promises'
import { history, redo, undo } from '@codemirror/commands'
import { EditorSelection, type EditorState, StateEffect, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDocumentState } from '../../src/renderer/src/editor'
import { copySelectedTable, runTableCommand, tableCommandSpec, tableContext, type TableCommand } from '../../src/renderer/src/editor/table-commands'
import { toast } from '../../src/renderer/src/utils/toast'

vi.mock('../../src/renderer/src/utils/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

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

  describe('whole-table clipboard', () => {
    const table = '| **bold** | [link](https://example.com) |\r\n| --- | --- |\r\n| `code` | ~~strike~~ |'
    const text = `before\r\n${table}\r\n\r\nafter`
    const selected = apply(at(text, 'bold'), 'selectTable')

    function setup(state: EditorState, writer: (source: string) => Promise<boolean>) {
      const writeText = vi.fn(writer)
      vi.stubGlobal('window', { $api: { clipboardWriteText: writeText } })
      const view = {
        get state() { return state },
        dispatch: (spec: TransactionSpec) => { state = state.update(spec).state },
        dom: { isConnected: true },
        composing: false,
      } as unknown as EditorView
      return { view, writeText }
    }

    it('copies exact source and preserves the existing selection in the menu and keyboard paths', async () => {
      const { view, writeText } = setup(selected, async () => true)
      const event = new Event('copy', { cancelable: true }) as ClipboardEvent
      expect(copySelectedTable(event, view)).toBe(true)
      expect(event.defaultPrevented).toBe(true)
      await nextTurn()
      expect(writeText).toHaveBeenCalledWith(table)
      expect(view.state.selection).toBe(selected.selection)
      expect(toast.success).toHaveBeenCalledWith('已复制整个表格')

      view.dispatch({ selection: EditorSelection.cursor(text.indexOf('bold')) })
      const caret = view.state.selection
      expect(copySelectedTable(new Event('copy') as ClipboardEvent, view)).toBe(false)
      expect(runTableCommand(view, 'copyTable')).toBe(true)
      await nextTurn()
      expect(writeText).toHaveBeenCalledTimes(2)
      expect(view.state.selection).toBe(caret)
      expect(view.state.sliceDoc()).toBe(text)
    })

    it('cuts only after a successful native write and undoes it in one step', async () => {
      const { view, writeText } = setup(selected, async () => true)
      const event = new Event('cut', { cancelable: true }) as ClipboardEvent
      expect(copySelectedTable(event, view)).toBe(true)
      expect(event.defaultPrevented).toBe(true)
      expect(view.state.sliceDoc()).toBe(text)
      await nextTurn()
      expect(writeText).toHaveBeenCalledWith(table)
      expect(toast.success).toHaveBeenCalledWith('已剪切整个表格')
      expect(view.state.sliceDoc()).toBe('before\r\n\r\nafter')
      expect(undo(view)).toBe(true)
      expect(view.state.sliceDoc()).toBe(text)
      expect(view.state.selection.eq(selected.selection)).toBe(true)
    })

    it.each([false, true])('retains the source and reports clipboard failure (reject=%s)', async (reject) => {
      const { view } = setup(selected, async () => {
        if (reject) throw new Error('clipboard unavailable')
        return false
      })
      expect(runTableCommand(view, 'cutTable')).toBe(true)
      await nextTurn()
      expect(view.state).toBe(selected)
      expect(toast.error).toHaveBeenCalledWith('无法写入剪贴板，原表格已保留')
      expect(toast.success).not.toHaveBeenCalled()
    })

    it.each(['move', 'edit', 'replace', 'detach'])('does not remove a stale target after %s', async (change) => {
      const { view } = setup(selected, async () => true)
      expect(runTableCommand(view, 'cutTable')).toBe(true)
      if (change === 'move')
        view.dispatch({ selection: EditorSelection.cursor(0) })
      else if (change === 'edit')
        view.dispatch({ changes: { from: 0, insert: 'x' } })
      else if (change === 'replace')
        view.dispatch({ selection: EditorSelection.range(selected.selection.main.to, selected.selection.main.from) })
      else
        Object.assign(view.dom, { isConnected: false })
      const after = view.state
      await nextTurn()
      expect(view.state).toBe(after)
      expect(view.state.sliceDoc()).toContain(table)
      expect(toast.info).toHaveBeenCalledWith('表格已复制，原表格已保留')
    })
  })

  it('marks every physical table line and clears the visual state for a partial selection', () => {
    const selected = apply(at('| A | B |\n| -- | -- |\n| x | y |', 'x'), 'selectTable')
    const collectClasses = (state: EditorState): string[] => {
      const classes: string[] = []
      const view = { state } as EditorView
      for (const provider of state.facet(EditorView.decorations)) {
        const decorations = typeof provider === 'function' ? provider(view) : provider
        decorations.between(0, state.doc.length, (_from, _to, decoration) => {
          if (typeof decoration.spec.class === 'string' && decoration.spec.class.includes('cm-lp-table-selected'))
            classes.push(decoration.spec.class)
        })
      }
      return classes
    }
    expect(collectClasses(selected)).toHaveLength(3)

    const partial = selected.update({ selection: EditorSelection.range(selected.selection.main.from, selected.selection.main.to - 1) }).state
    expect(tableContext(partial)?.selectedTable).toBe(false)
    expect(collectClasses(partial)).toEqual([])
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
