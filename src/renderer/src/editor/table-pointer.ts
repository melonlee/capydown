import { EditorSelection, type SelectionRange } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { htmlContainers } from './html-preview'
import { tablePointerPosition } from './table-editing'

/** Grid cells can occupy a different visual row from their Markdown source. */
export function tablePointerRange(view: EditorView, event: MouseEvent, clicks = 1): SelectionRange | null {
  const cell = event.target instanceof Element ? event.target.closest('.cm-lp-html-cell') : null
  if (cell && view.contentDOM.contains(cell)) {
    const start = view.posAtDOM(cell, 0)
    const end = view.posAtDOM(cell, cell.childNodes.length)
    if (clicks >= 3) return EditorSelection.range(start, end)
    const hit = cell.ownerDocument.caretRangeFromPoint(event.clientX, event.clientY)
    const rect = cell.getBoundingClientRect()
    const pos = hit && cell.contains(hit.startContainer)
      ? view.posAtDOM(hit.startContainer, hit.startOffset)
      : event.clientX < rect.left + rect.width / 2 ? start : end
    const word = clicks === 2 && view.state.wordAt(pos)
    return word ? EditorSelection.range(Math.max(start, word.from), Math.min(end, word.to)) : EditorSelection.cursor(pos)
  }
  const pos = tablePointerPosition(view, event)
  if (pos == null) return null
  return (clicks === 2 && view.state.wordAt(pos)) || EditorSelection.cursor(pos)
}

export const tableMouseSelection = EditorView.mouseSelectionStyle.of((view, start) => {
  if (start.button !== 0) return null
  const cell = tablePointerRange(view, start, start.detail)
  // A plain drag starting outside an HTML grid may end in a merged cell.
  // Keep CodeMirror's built-in word, line and multi-cursor gestures elsewhere.
  if (!cell && (start.detail !== 1 || start.metaKey || start.ctrlKey || start.altKey || !view.state.field(htmlContainers, false)?.cellStyles.size))
    return null

  function rangeAt(event: MouseEvent): SelectionRange {
    const grid = tablePointerRange(view, event, start.detail)
    if (grid) return grid
    const { pos, assoc } = view.posAndSideAtCoords({ x: event.clientX, y: event.clientY }, false)
    return (start.detail === 2 && view.state.wordAt(pos)) || EditorSelection.cursor(pos, assoc)
  }

  let anchor = cell ?? rangeAt(start)
  let initial = view.state.selection
  return {
    get(event, extend, multiple) {
      const head = rangeAt(event)
      if (extend) return initial.replaceRange(initial.main.extend(head.from, head.to, head.assoc))
      const range = anchor.eq(head) ? head : head.from < anchor.from
        ? EditorSelection.range(anchor.to, head.from)
        : EditorSelection.range(anchor.from, head.to)
      return multiple ? initial.addRange(range) : EditorSelection.create([range])
    },
    update(update) {
      if (update.docChanged) {
        anchor = anchor.map(update.changes)
        initial = initial.map(update.changes)
      }
    },
  }
})
