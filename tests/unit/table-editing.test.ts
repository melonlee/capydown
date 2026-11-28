import { EditorSelection, type EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import { createDocumentState } from '../../src/renderer/src/editor'
import { escapeCellText } from '../../src/renderer/src/editor/markdown-utils'
import { tableMove } from '../../src/renderer/src/editor/table-editing'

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
})
