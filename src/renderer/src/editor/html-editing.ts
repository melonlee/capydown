import type { Extension, Range, SelectionRange, TransactionSpec } from '@codemirror/state'
import { syntaxTree } from '@codemirror/language'
import { ChangeSet, EditorSelection, EditorState, findClusterBreak, Prec } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, keymap, runScopeHandlers, WidgetType } from '@codemirror/view'

type HtmlKind = 'open' | 'close' | 'syntax' | 'object' | 'entity'

export function htmlTag(kind: HtmlKind, mate?: number, name?: string, block = false): Decoration {
  return Decoration.replace({ htmlKind: kind, htmlMate: mate, htmlName: name, block })
}

class EmptyHtmlWidget extends WidgetType {
  constructor(readonly attrs: Record<string, string>, readonly pos: number) { super() }

  eq(other: EmptyHtmlWidget): boolean {
    return other.pos === this.pos && other.attrs.class === this.attrs.class && other.attrs.style === this.attrs.style
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span')
    for (const [attribute, value] of Object.entries(this.attrs))
      span.setAttribute(attribute, value)
    span.classList.add('cm-lp-html-empty')
    span.dataset.htmlEmpty = String(this.pos)
    // Chromium moves a DOM caret between two noneditable tag replacements
    // into the next text node. Give an empty element a real input target for
    // its first character, including the complete native IME composition.
    const input = document.createElement('input')
    input.type = 'text'
    input.readOnly = view.state.readOnly
    input.tabIndex = -1
    input.setAttribute('aria-label', this.attrs.class?.includes('cm-lp-html-cell') ? '空白 HTML 单元格' : '空白 HTML 内容')
    input.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;min-width:0;border:0;padding:0;background:transparent;color:inherit;font:inherit;outline:none'
    span.style.position = 'relative'
    span.append(input)
    const commit = (): void => {
      if (!input.value || view.state.readOnly || !view.contentDOM.contains(span)) return
      const insert = view.state.toText(input.value)
      view.dispatch({
        changes: { from: this.pos, insert },
        selection: EditorSelection.cursor(this.pos + insert.length),
        userEvent: 'input.type',
      })
      view.focus()
    }
    input.addEventListener('input', event => { if (!(event as InputEvent).isComposing) commit() })
    input.addEventListener('compositionend', () => queueMicrotask(commit))
    input.addEventListener('keydown', event => {
      if (event.isComposing || input.value || !/^(Arrow|Escape|Tab|Enter|Backspace|Delete)/.test(event.key)) return
      view.focus()
      if (runScopeHandlers(view, event, 'editor')) event.preventDefault()
    })
    span.addEventListener('mousedown', event => {
      if (event.button !== 0 || event.shiftKey) return
      event.preventDefault()
      view.dispatch({ selection: EditorSelection.cursor(this.pos), userEvent: 'select.pointer' })
      if (!view.state.readOnly) input.focus({ preventScroll: true })
    })
    return span
  }
}

export function emptyHtmlSlot(attrs: Record<string, string>, pos: number): Range<Decoration> {
  return Decoration.widget({ widget: new EmptyHtmlWidget(attrs, pos), htmlEmpty: true, side: 1 }).range(pos)
}

class EntityWidget extends WidgetType {
  constructor(readonly text: string) { super() }
  eq(other: EntityWidget): boolean { return other.text === this.text }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.textContent = this.text
    return el
  }
  ignoreEvent(): boolean { return false }
}

export function htmlEntity(text: string): Decoration {
  return Decoration.replace({ htmlKind: 'entity', htmlTextValue: text, widget: new EntityWidget(text) })
}

/** Position in the editable text next to a collapsed opening or closing tag. */
function textPosition(decorations: DecorationSet, pos: number): number {
  let result = pos
  decorations.between(pos, pos, (from, to, deco) => {
    if (from >= pos || pos >= to || !deco.spec.htmlKind) return
    result = deco.spec.htmlKind === 'open' ? to : deco.spec.htmlKind === 'close' ? from : pos - from < to - pos ? from : to
  })
  return result
}

function isHtmlText(state: EditorState, decorations: DecorationSet, pos: number): boolean {
  let inText = false
  decorations.between(pos, pos, (from, to, deco) => {
    if (deco.spec.htmlEmpty || deco.spec.htmlText || (deco.spec.htmlKind === 'open' && to === pos) || (deco.spec.htmlKind === 'close' && from === pos))
      inText = true
  })
  if (inText) return true
  const block = syntaxTree(state).resolveInner(pos, 1)
  return block.name === 'HTMLBlock' && pos > block.from && pos < block.to
}

export function htmlEditing(getDecorations: (state: EditorState) => DecorationSet): Extension {
  const atoms = new WeakMap<DecorationSet, DecorationSet>()
  const move = (view: EditorView, forward: boolean, extend: boolean): boolean => {
    const selection = view.state.selection
    const range = selection.main
    if ((!range.empty && !extend) || selection.ranges.length !== 1) return false
    const decorations = getDecorations(view.state)
    let cursor = range.head
    let stop = false
    for (;;) {
      let next = cursor
      decorations.between(cursor, cursor, (from, to, deco) => {
        if (deco.spec.htmlEmpty && cursor !== range.head) stop = true
        if ((forward ? from === cursor : to === cursor) && ['open', 'close', 'syntax'].includes(deco.spec.htmlKind))
          next = forward ? to : from
      })
      if (stop || next === cursor) break
      cursor = next
    }
    if (cursor === range.head) return false
    const start = EditorSelection.cursor(cursor, forward ? 1 : -1)
    const head = stop ? start : view.moveByChar(start, forward)
    view.dispatch({ selection: extend ? EditorSelection.range(range.anchor, head.head) : head, userEvent: 'select', scrollIntoView: true })
    return true
  }
  return [
    EditorView.clipboardOutputFilter.of((text, state) => {
      const ranges = state.selection.ranges
      if (ranges.some(range => range.empty) || ranges.map(range => state.sliceDoc(range.from, range.to)).join(state.lineBreak) !== text) return text
      const decorations = getDecorations(state)
      return ranges.map(range => {
        const runs: { from: number, to: number, text: string }[] = []
        decorations.between(range.from, range.to, (from, to, deco) => {
          if (deco.spec.htmlKind && from < range.to && to > range.from)
            runs.push({ from: Math.max(range.from, from), to: Math.min(range.to, to), text: deco.spec.htmlTextValue ?? '' })
        })
        let pos = range.from
        let visible = ''
        for (const run of runs.sort((a, b) => a.from - b.from || b.to - a.to)) {
          if (run.from < pos) continue
          visible += state.sliceDoc(pos, run.from) + run.text
          pos = run.to
        }
        return visible + state.sliceDoc(pos, range.to)
      }).join(state.lineBreak)
    }),
    Prec.high(keymap.of([
      { key: 'ArrowRight', run: view => move(view, true, false), shift: view => move(view, true, true) },
      { key: 'ArrowLeft', run: view => move(view, false, false), shift: view => move(view, false, true) },
    ])),
    EditorView.updateListener.of(update => {
      if (!update.selectionSet || !update.view.hasFocus || update.state.readOnly) return
      const range = update.state.selection.main
      if (!range.empty) return
      getDecorations(update.state).between(range.head, range.head, (from, _to, deco) => {
        if (from !== range.head || !deco.spec.htmlEmpty) return
        queueMicrotask(() => {
          if (update.view.hasFocus && update.view.state.selection.main.head === from)
            update.view.dom.querySelector<HTMLInputElement>(`[data-html-empty="${from}"] input`)?.focus({ preventScroll: true })
        })
      })
    }),
    EditorView.atomicRanges.of(view => {
      const decorations = getDecorations(view.state)
      let ranges = atoms.get(decorations)
      if (!ranges) {
        ranges = decorations.update({ filter: (_from, _to, deco) => !!deco.spec.htmlKind })
        atoms.set(decorations, ranges)
      }
      return ranges
    }),
    // A programmatic caret (search result, restoring a selection, etc.) can
    // land in source positions that the rendered editor cannot display.
    EditorState.transactionFilter.of(tr => {
      if (tr.docChanged || !tr.selection || tr.reconfigured) return tr
      const decorations = getDecorations(tr.startState)
      const ranges: SelectionRange[] = []
      let moved = false
      for (const range of tr.selection.ranges) {
        const anchor = textPosition(decorations, range.anchor)
        const head = range.empty ? anchor : textPosition(decorations, range.head)
        moved ||= anchor !== range.anchor || head !== range.head
        ranges.push(anchor === head ? EditorSelection.cursor(anchor, range.assoc) : EditorSelection.range(anchor, head))
      }
      return moved ? [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex) }] : tr
    }),
    // An edit spanning the end of one element and the start of another
    // replaces their visible text while leaving both elements well-formed.
    EditorState.transactionFilter.of(tr => {
      if (!tr.docChanged || !(tr.isUserEvent('input.type') || tr.isUserEvent('input.paste') || tr.isUserEvent('delete')))
        return tr
      const corrections: { from: number, to: number, insert: string }[] = []
      const decorations = getDecorations(tr.startState)
      tr.changes.iterChanges((start, end, fromB, toB, inserted) => {
        const value = inserted.toString()
        if (/[<&]/.test(value) && isHtmlText(tr.startState, decorations, start)) {
          for (const match of value.matchAll(/[<&]/g)) {
            const from = fromB + match.index!
            corrections.push({ from, to: from + 1, insert: match[0] === '&' ? '&amp;' : '&lt;' })
          }
        }
        if (start === end || (start === 0 && end === tr.startState.doc.length)) return
        const protectedTags: { from: number, to: number }[] = []
        decorations.between(start, end, (from, to, deco) => {
          const kind = deco.spec.htmlKind
          if ((kind !== 'open' && kind !== 'close') || from >= end || to <= start) return
          const mate = deco.spec.htmlMate
          const containsPair = start <= from && end >= to && mate != null && start <= mate && mate <= end
          if (!containsPair)
            protectedTags.push({ from: Math.max(start, from), to: Math.min(end, to) })
        })
        if (protectedTags.length) {
          const retained = protectedTags.sort((a, b) => a.from - b.from)
            .map(tag => tr.startState.doc.sliceString(tag.from, tag.to)).join('')
          corrections.push({ from: toB, to: toB, insert: retained })
        }
      }, true)
      if (!corrections.length) return tr
      const changes = ChangeSet.of(corrections, tr.newDoc.length)
      return [tr, { changes, selection: tr.newSelection.map(changes, -1), sequential: true }]
    }),
  ]
}

/** At a formatting boundary delete the adjacent visible grapheme. At the
 * beginning/end of a structural element keep its boundary as a caret stop. */
export function deleteHtmlBoundary(state: EditorState, decorations: DecorationSet, backward: boolean): TransactionSpec | null {
  const range = state.selection.main
  if (!range.empty || state.selection.ranges.length !== 1 || state.readOnly) return null
  let cursor = range.head
  let crossed = false
  for (;;) {
    let next = cursor
    let structural = false
    let atom = false
    decorations.between(cursor, cursor, (from, to, deco) => {
      if (backward ? to !== cursor : from !== cursor) return
      const kind = deco.spec.htmlKind
      if (!kind) return
      next = backward ? from : to
      atom = kind === 'object' || kind === 'entity'
      structural = !!deco.spec.htmlName && /^(p|div|li|td|th|tr|table|section|h[1-6])$/.test(deco.spec.htmlName)
    })
    if (next === cursor) break
    if (atom) return { changes: { from: Math.min(cursor, next), to: Math.max(cursor, next) } }
    if (structural) return { selection: EditorSelection.cursor(cursor) }
    crossed = true
    cursor = next
  }
  if (!crossed) return null
  const line = state.doc.lineAt(cursor)
  const offset = findClusterBreak(line.text, cursor - line.from, !backward)
  const other = line.from + offset
  if (cursor === other) return { selection: EditorSelection.cursor(cursor) }
  return { changes: { from: Math.min(cursor, other), to: Math.max(cursor, other) } }
}
