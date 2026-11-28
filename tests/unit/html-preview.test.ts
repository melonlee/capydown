import type { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { deleteHtmlBoundary, HtmlWidget, htmlContainers, htmlLinkDestination } from '../../src/renderer/src/editor/html-preview'
import { createDocumentState } from '../../src/renderer/src/editor'
import { buildLivePreviewDecorations } from '../../src/renderer/src/editor/live-preview'

function renderedHtml(state: EditorState) {
  const widgets: HtmlWidget[] = []
  const tags: string[] = []
  buildLivePreviewDecorations(state).between(0, state.doc.length, (_from, _to, deco) => {
    if (deco.spec.widget instanceof HtmlWidget)
      widgets.push(deco.spec.widget)
    if (deco.spec.tagName)
      tags.push(deco.spec.tagName)
  })
  return { widgets, tags }
}

describe('HTML in live Markdown', () => {
  const header = '<p align="center">\r\n  <strong>English</strong> · <a href="./README.zh.md">简体中文</a>\r\n</p>'

  it('renders the initial HTML block at position zero and exposes source only when editing inside', () => {
    const original = header + '\r\n\r\n# Body'
    const state = createDocumentState(original)
    expect(renderedHtml(state).widgets).toHaveLength(1)
    const editing = state.update({ selection: { anchor: 5 } }).state
    expect(renderedHtml(editing).widgets).toHaveLength(0)
    expect(renderedHtml(editing.update({ selection: { anchor: 0 } }).state).widgets).toHaveLength(1)
    expect(renderedHtml(state.update({ selection: { anchor: 0, head: state.doc.length } }).state).widgets).toHaveLength(1)
    expect(state.sliceDoc()).toBe(original)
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

  it('deletes hidden tags together when backspacing at a rendered label boundary', () => {
    const state = createDocumentState('Look <a href="./doc.md">link</a> here')
    const pos = state.sliceDoc().indexOf('link')
    const editing = state.update({ selection: { anchor: pos } }).state
    const spec = deleteHtmlBoundary(editing, buildLivePreviewDecorations(editing), true)
    expect(spec).not.toBeNull()
    expect(editing.update(spec!).state.sliceDoc()).toBe('Look link here')
  })

  it('recognizes standalone containers across blank lines and retains editable inner Markdown', () => {
    const doc = '<div align="center">\n\n**bold**\n\n</div>\n\nend'
    const state = createDocumentState(doc)
    expect([...state.field(htmlContainers).tags]).toEqual([0, doc.indexOf('</div>')])
    expect(renderedHtml(state).widgets).toEqual([])
    expect(state.sliceDoc()).toBe(doc)
  })

  it('removes Markdown quote prefixes from an HTML preview without altering the document', () => {
    const doc = '> <p>\n> <strong>q</strong>\n> </p>'
    const [widget] = renderedHtml(createDocumentState(doc)).widgets
    expect(widget.renderSource).toBe('<p>\n<strong>q</strong>\n</p>')
    expect(widget.source).toBe(doc.slice(2))
  })

  it('restricts link destinations to web, email and document paths or fragments', () => {
    for (const href of ['./README.md', '../docs/a.md#内容', '#about', 'https://example.com', 'mailto:writer@example.com'])
      expect(htmlLinkDestination(href)).toBe(href)
    for (const href of ['javascript:void(0)', 'data:text/html,doc', ' file:///etc/file', '//server/share', 'some\\path', 'one\ntwo'])
      expect(htmlLinkDestination(href)).toBeNull()
  })
})
