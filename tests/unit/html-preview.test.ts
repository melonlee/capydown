import type { EditorState } from '@codemirror/state'
import { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { history, undo } from '@codemirror/commands'
import { describe, expect, it } from 'vitest'
import { deleteHtmlBoundary } from '../../src/renderer/src/editor/html-editing'
import { HtmlWidget, htmlContainers, htmlLinkDestination, htmlTextMap, safeHtmlStyle, sourceOffsetForText } from '../../src/renderer/src/editor/html-preview'
import { createDocumentState } from '../../src/renderer/src/editor'
import { buildLivePreviewDecorations } from '../../src/renderer/src/editor/live-preview'

function renderedHtml(state: EditorState) {
  const widgets: HtmlWidget[] = []
  const tags: string[] = []
  const classes: string[] = []
  const styles: string[] = []
  const hidden: string[] = []
  const widgetPositions: number[] = []
  buildLivePreviewDecorations(state).between(0, state.doc.length, (from, to, deco) => {
    if (deco.spec.widget instanceof HtmlWidget) {
      widgets.push(deco.spec.widget)
      widgetPositions.push(from)
    }
    if (deco.spec.tagName)
      tags.push(deco.spec.tagName)
    const className = deco.spec.class ?? deco.spec.attributes?.class
    if (typeof className === 'string')
      classes.push(className)
    const style = deco.spec.attributes?.style
    if (typeof style === 'string')
      styles.push(style)
    if (from < to && !deco.spec.widget && !deco.spec.class && !deco.spec.attributes)
      hidden.push(state.doc.sliceString(from, to))
  })
  return { widgets, tags, classes, styles, hidden, widgetPositions }
}

describe('HTML in live Markdown', () => {
  const header = '<p align="center">\r\n  <strong>English</strong> · <a href="./README.zh.md">简体中文</a>\r\n</p>'

  it('keeps safe authored styles and strips active CSS from live rendering', () => {
    expect(safeHtmlStyle('color: #234; background-color: rgba(1, 2, 3, .5); margin: 0 auto')).toBe('color: #234; background-color: rgba(1, 2, 3, .5); margin: 0 auto')
    expect(safeHtmlStyle('color: red; position: fixed; background-image: url(javascript:alert(1)); width: 2em')).toBe('color: red; width: 2em')
    expect(safeHtmlStyle('color: red; padding: 1em', false)).toBe('color: red')
    expect(safeHtmlStyle('color: red; --theme: blue')).toBe('color: red')
  })

  it('applies safe inline and block styles while HTML text stays editable', () => {
    const doc = '<div style="background-color: #fff; margin: 1em">\n<p><span style="color: #234; font-weight: 700">text</span></p>\n</div>'
    const preview = renderedHtml(createDocumentState(doc))

    expect(preview.styles).toContain('background-color: #fff')
    expect(preview.styles).toContain('color: #234; font-weight: 700')
    expect(preview.styles.some(style => style.includes('margin:'))).toBe(false)
    expect(preview.widgets).toHaveLength(0)
    expect(createDocumentState(doc).sliceDoc()).toBe(doc)
  })

  it('maps duplicate rendered text to the requested occurrence', () => {
    const source = '<table><tr><td>same</td><td>same</td></tr></table>'
    const map = htmlTextMap(source)
    const first = sourceOffsetForText(map, 'same', 0)
    const second = sourceOffsetForText(map, 'same', 0, (map.text.indexOf('same') + 'same'.length))
    expect(first).toBe(source.indexOf('same'))
    expect(second).toBe(source.indexOf('same', first! + 'same'.length))
    expect(sourceOffsetForText(map, 'same', 3, map.text.indexOf('same') + 'same'.length)).toBe(second! + 3)
    expect(sourceOffsetForText(map, 'same', 'same'.length, map.text.indexOf('same') + 'same'.length)).toBe(second! + 'same'.length)
  })

  it('renders supported HTML in place and keeps tag syntax hidden when a selection enters it', () => {
    const original = header + '\r\n\r\n# Body'
    const state = createDocumentState(original)
    expect(renderedHtml(state).widgets).toHaveLength(0)
    expect(renderedHtml(state).tags).toEqual(expect.arrayContaining(['strong', 'span']))
    const editingTag = state.update({ selection: { anchor: 5 } }).state
    expect(renderedHtml(editingTag).widgets).toHaveLength(0)
    expect(renderedHtml(editingTag).hidden).toContain('<p align="center">')
    expect(renderedHtml(editingTag).hidden).toContain('</p>')
    expect(renderedHtml(state.update({ selection: { anchor: 0 } }).state).widgets).toHaveLength(0)
    expect(renderedHtml(state.update({ selection: { anchor: 0, head: state.doc.length } }).state).widgets).toHaveLength(0)
    expect(state.sliceDoc()).toBe(original)
  })

  it('keeps formatted text directly editable while preserving source offsets', () => {
    const original = '<p>first draft</p>\n\n# Body'
    const start = original.indexOf('first')
    const editing = createDocumentState(original).update({ selection: { anchor: start + 2 } }).state
    const initialResult = renderedHtml(editing)
    const initial = initialResult.widgets
    expect(initial).toHaveLength(0)
    expect(initialResult.tags).toHaveLength(0)

    const updated = editing.update({
      changes: { from: start, to: start + 'first'.length, insert: 'updated' },
      selection: { anchor: start + 3 },
    }).state
    const refreshed = renderedHtml(updated)
    expect(refreshed.widgets).toHaveLength(0)
    expect(refreshed.tags).toHaveLength(0)
    expect(updated.sliceDoc()).toBe('<p>updated draft</p>\n\n# Body')
  })

  it('maps a caret inside a hidden tag to its content in block and inline HTML', () => {
    for (const doc of ['<p><strong>text</strong></p>', 'before <strong>text</strong> after']) {
      const state = createDocumentState(doc)
      for (const [syntax, expected] of [['<strong>', doc.indexOf('text')], ['</strong>', doc.indexOf('text') + 4]] as const) {
        const moved = state.update({ selection: { anchor: doc.indexOf(syntax) + 2 } }).state
        expect(moved.selection.main.head).toBe(expected)
        expect(renderedHtml(moved).hidden).toContain(syntax)
      }
      const across = state.update({ selection: { anchor: 1, head: doc.length - 1 } }).state
      expect(renderedHtml(across).hidden).toEqual(expect.arrayContaining(['<strong>', '</strong>']))
    }
  })

  it('preserves partially selected formatting during replacement and undo, and can delete the whole block', () => {
    const doc = '<p><strong>首甲</strong><i>中</i><em>乙尾</em></p>\r\n\r\nend'
    for (const userEvent of ['input.type', 'input.paste', 'delete.selection', 'delete.cut']) {
      const base = createDocumentState(doc)
      const state = base.update({
        effects: StateEffect.appendConfig.of(history()),
        selection: { anchor: doc.indexOf('甲'), head: doc.indexOf('乙') + 1 },
      }).state
      const insert = userEvent.startsWith('input') ? '改' : ''
      const edited = state.update(state.replaceSelection(insert), { userEvent }).state
      expect(edited.sliceDoc()).toBe(`<p><strong>首${insert}</strong><em>尾</em></p>\r\n\r\nend`)
      let undone = edited
      undo({ state: edited, dispatch: tr => { undone = tr.state } })
      expect(undone.sliceDoc()).toBe(doc)
    }
    const base = createDocumentState(doc)
    const cleared = base.update({ changes: { from: 0, to: base.doc.line(1).to }, userEvent: 'delete.selection' }).state
    expect(cleared.sliceDoc()).toBe('\r\n\r\nend')
  })

  it('leaves an insertion position inside each empty element without changing the document', () => {
    const doc = '<div></div>\n\nA <em></em> Z\n\n<table><tr><td></td><td></td></tr></table>'
    const state = createDocumentState(doc)
    const empty: number[] = []
    buildLivePreviewDecorations(state).between(0, state.doc.length, (from, to, deco) => {
      if (deco.spec.htmlEmpty && from === to) empty.push(from)
    })
    expect(empty).toEqual([doc.indexOf('</div>'), doc.indexOf('</em>'), doc.indexOf('</td>'), doc.lastIndexOf('</td>')])
    expect(state.sliceDoc()).toBe(doc)
    const inLastCell = state.update({ selection: { anchor: empty.at(-1)! } }).state
    const backspace = deleteHtmlBoundary(inLastCell, buildLivePreviewDecorations(inLastCell), true)
    expect(backspace).not.toBeNull()
    expect(inLastCell.update(backspace!).state.sliceDoc()).toBe(doc)
  })

  it('inserts pasted text at a visible formatting edge, including literal brackets and ampersands', () => {
    const doc = 'One <strong>A</strong><em>BC</em>'
    const base = createDocumentState(doc)
    const selection = base.update({ selection: { anchor: doc.indexOf('</strong>'), head: doc.indexOf('C') } }).state
    const next = selection.update(selection.replaceSelection('<small>&'), { userEvent: 'input.paste' }).state
    expect(next.sliceDoc()).toBe('One <strong>A&lt;small>&amp;</strong><em>C</em>')
    expect(next.selection.main.head).toBe(next.doc.toString().indexOf('</strong>'))
    const plain = createDocumentState('before ').update({ changes: { from: 7, insert: '<p>new</p>' }, userEvent: 'input.paste' }).state
    expect(plain.sliceDoc()).toBe('before <p>new</p>')
  })

  it('renders paired inline tags alongside Markdown, images, and breaks without swallowing their text', () => {
    const doc = 'before <strong>bold **more**</strong> <kbd>⌘</kbd> <em>x</em> <img src="asset.png"><br>after'
    const state = createDocumentState(doc)
    const { tags, widgets } = renderedHtml(state)
    expect(tags).toEqual(expect.arrayContaining(['strong', 'kbd', 'em']))
    expect(widgets.map(w => w.source)).toEqual(['<img src="asset.png">', '<br>'])
    expect(state.sliceDoc()).toBe(doc)
    expect(renderedHtml(createDocumentState('before <strong>unclosed')).tags).toEqual([])
    expect(renderedHtml(createDocumentState('before `<b>literal</b>`')).tags).toEqual([])
    expect(renderedHtml(createDocumentState('```html\n<p>example</p>\n```')).widgets).toEqual([])
  })

  it('keeps block text editable around a rendered image, break and rule', () => {
    const doc = '<div><strong>before</strong><img src="asset.png"><br/>after<hr></div>'
    const pos = doc.indexOf('after') + 2
    const state = createDocumentState(doc).update({ selection: { anchor: pos } }).state
    const edited = state.update({ changes: { from: pos, insert: '!' } }).state
    for (const value of [createDocumentState(doc), state, edited]) {
      const preview = renderedHtml(value)
      expect(preview.tags).toContain('strong')
      expect(preview.widgets.map(widget => widget.source)).toEqual(['<img src="asset.png">', '<br/>', '<hr>'])
      expect(preview.widgets.every(widget => !widget.block)).toBe(true)
    }
    expect(edited.sliceDoc()).toBe(doc.replace('after', 'af!ter'))
  })

  it('keeps HTML table text editable when a colgroup declares its columns', () => {
    const doc = '<table><colgroup><col></colgroup><tr><td>value</td></tr></table>'
    const preview = renderedHtml(createDocumentState(doc))
    expect(preview.widgets).toHaveLength(0)
    expect(preview.hidden).toContain('<col>')
    expect(preview.classes).toContain('cm-lp-html-cell')
  })

  it('keeps semantic HTML containers and time text editable in place', () => {
    const doc = '<main><header><h1>Title</h1></header><article><p><time datetime="2026-11-29">Today</time></p></article><footer>End</footer></main>'
    const preview = renderedHtml(createDocumentState(doc))

    expect(preview.widgets).toHaveLength(0)
    expect(preview.tags).toContain('time')
    expect(preview.classes).toContain('cm-lp-html-block cm-lp-html-main')
  })

  it('deletes adjacent visible text when backspacing at an inline label boundary', () => {
    const state = createDocumentState('Look <a href="./doc.md">link</a> here')
    const pos = state.sliceDoc().indexOf('link')
    const editing = state.update({ selection: { anchor: pos } }).state
    const spec = deleteHtmlBoundary(editing, buildLivePreviewDecorations(editing), true)
    expect(spec).not.toBeNull()
    expect(editing.update(spec!).state.sliceDoc()).toBe('Look<a href="./doc.md">link</a> here')
  })

  it('recognizes standalone containers across blank lines and retains editable inner Markdown', () => {
    const doc = '<div align="center">\n\n**bold**\n\n</div>\n\nend'
    const state = createDocumentState(doc)
    expect([...state.field(htmlContainers).tags.keys()]).toEqual([0, doc.indexOf('</div>')])
    expect(renderedHtml(state).widgets).toEqual([])
    expect(state.sliceDoc()).toBe(doc)
  })

  it('removes Markdown quote prefixes from rendered HTML without altering the document', () => {
    const doc = '> <p>\n> <strong>q</strong>\n> </p>'
    const state = createDocumentState(doc)
    expect(renderedHtml(state).widgets).toHaveLength(0)
    expect(renderedHtml(state).tags).toContain('strong')
    expect(state.sliceDoc()).toBe(doc)
  })

  it('keeps table and list text editable in the rendered state with undoable Markdown changes', () => {
    const doc = '<table>\n<thead>\n<tr><th>Name</th><th>Value</th></tr>\n</thead>\n<tbody>\n<tr><td>alpha</td><td>one</td></tr>\n</tbody>\n</table>\n\n<ul>\n<li>first</li>\n<li>second</li>\n</ul>'
    const base = createDocumentState(doc)
    const cellFrom = doc.indexOf('alpha')
    const editing = base.update({ selection: { anchor: cellFrom + 2 } }).state
    const preview = renderedHtml(editing)
    expect(preview.widgets).toHaveLength(0)
    expect(preview.hidden).toContain('<table>')
    expect(preview.hidden).toContain('<td>')
    expect(preview.classes).toContain('cm-lp-html-cell')
    expect(preview.classes).toContain('cm-lp-html-cell cm-lp-html-header')
    const editingMarkup = base.update({ selection: { anchor: doc.indexOf('<td>') + 2 } }).state
    expect(renderedHtml(editingMarkup).widgets).toHaveLength(0)
    expect(renderedHtml(editingMarkup).hidden).toContain('<td>')

    let state = base.update({ effects: StateEffect.appendConfig.of(history()) }).state
    state = state.update({
      changes: { from: cellFrom, to: cellFrom + 'alpha'.length, insert: 'updated' },
      selection: { anchor: cellFrom + 3 },
      userEvent: 'input.type',
    }).state
    expect(state.sliceDoc()).toContain('<td>updated</td>')
    expect(renderedHtml(state).widgets).toHaveLength(0)

    let undone = state
    undo({ state, dispatch: transaction => { undone = transaction.state } })
    expect(undone.sliceDoc()).toBe(doc)
    expect(undone.sliceDoc()).toContain('<li>first</li>')
    expect(renderedHtml(undone).widgets).toHaveLength(0)
  })

  it('lays out compact and indented HTML tables by their logical rows and row groups', () => {
    const rows = ['<table><thead>', '<tr><th rowspan="0">A</th><th>B</th></tr>',
      '<tr><th>C</th></tr></thead><tbody>', '<tr><td rowspan="2">D</td><td>E</td></tr>',
      '<tr><td>F</td></tr>', '<tr><td colspan="2">G</td></tr></tbody></table>']
    for (const source of [rows.join(''), rows.join('\n').replaceAll('><', '>\n  <')]) {
      const state = createDocumentState(source)
      const grid = state.field(htmlContainers)
      expect(grid.wrappers.size).toBe(1)
      expect([...grid.cellStyles.values()]).toEqual([
        'grid-column: 1 / span 1; grid-row: 1 / span 2',
        'grid-column: 2 / span 1; grid-row: 1 / span 1',
        'grid-column: 2 / span 1; grid-row: 2 / span 1',
        'grid-column: 1 / span 1; grid-row: 3 / span 2',
        'grid-column: 2 / span 1; grid-row: 3 / span 1',
        'grid-column: 2 / span 1; grid-row: 4 / span 1',
        'grid-column: 1 / span 2; grid-row: 5 / span 1',
      ])
      expect(renderedHtml(state).styles).toEqual(expect.arrayContaining([...grid.cellStyles.values()]))
    }
  })

  it('hides inactive elements with their contents, including while selecting across them', () => {
    for (const doc of ['<script>secret()</script>', 'a <script>secret()</script> b', '<div>before<button>secret()</button>after</div>']) {
      const state = createDocumentState(doc)
      for (const selected of [state, state.update({ selection: { anchor: 0, head: state.doc.length } }).state]) {
        const preview = renderedHtml(selected)
        expect(preview.widgets).toHaveLength(0)
        expect(preview.hidden.some(text => text.includes('secret()'))).toBe(true)
      }
      expect(state.sliceDoc()).toBe(doc)
    }
  })

  it('hides inline comments, custom and unmatched tags, and preserves literal examples in code', () => {
    const doc = 'a <!--note--> <custom-card>visible</custom-card> <em>word and `<b>example</b>`'
    const state = createDocumentState(doc)
    const preview = renderedHtml(state)
    expect(preview.hidden).toEqual(expect.arrayContaining(['<!--note-->', '<custom-card>', '</custom-card>', '<em>']))
    expect(preview.hidden).not.toContain('<b>')
    expect(preview.hidden).not.toContain('</b>')
    expect(preview.hidden).not.toContain('visible')
    expect(state.sliceDoc()).toBe(doc)
  })

  it('copies visible HTML text and line breaks without hidden syntax or inactive content', () => {
    const doc = '<p>A<strong>B</strong><br>C<script>hidden()</script><!--draft--></p>'
    const state = createDocumentState(doc).update({ selection: { anchor: 0, head: doc.length } }).state
    const copied = state.facet(EditorView.clipboardOutputFilter).reduce((text, fn) => fn(text, state), doc)
    expect(copied).toBe('AB\nC')
  })

  it('keeps text inside custom wrappers directly editable', () => {
    const doc = '<div><custom-card data-state="draft"><strong>first</strong></div>'
    expect(renderedHtml(createDocumentState(doc)).widgets).toHaveLength(0)

    const content = doc.indexOf('first')
    const editing = createDocumentState(doc).update({ selection: { anchor: content + 2 } }).state
    const preview = renderedHtml(editing)
    expect(preview.widgets).toHaveLength(0)
    expect(preview.hidden).toEqual(expect.arrayContaining(['<div>', '<custom-card data-state="draft">', '<strong>']))

    const updated = editing.update({ changes: { from: content, to: content + 'first'.length, insert: 'updated' } }).state
    expect(updated.sliceDoc()).toBe('<div><custom-card data-state="draft"><strong>updated</strong></div>')
    expect(renderedHtml(updated).widgets).toHaveLength(0)
  })

  it('restricts link destinations to web, email and document paths or fragments', () => {
    for (const href of ['./README.md', '../docs/a.md#内容', '#about', 'https://example.com', 'mailto:writer@example.com'])
      expect(htmlLinkDestination(href)).toBe(href)
    for (const href of ['javascript:void(0)', 'data:text/html,doc', ' file:///etc/file', '//server/share', 'some\\path', 'one\ntwo'])
      expect(htmlLinkDestination(href)).toBeNull()
  })
})
