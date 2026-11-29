import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EditorState, RangeSet } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { describe, expect, it } from 'vitest'
import { formatAccelerator, matchShortcut, parseAccelerator } from '../../src/shared/commands'
import { deleteInlineBoundary, insertBlock, insertCodeBlock, insertLink, setHeading, toggleInline, toggleList, toggleQuote } from '../../src/renderer/src/editor/format'
import { createDocumentState } from '../../src/renderer/src/editor/index'
import { buildLivePreviewDecorations } from '../../src/renderer/src/editor/live-preview'
import {
  activeOutlineIndex,
  computeTextStats,
  detectLineSeparator,
  extractOutline,
  frontMatterLength,
  fuzzyScore,
} from '../../src/renderer/src/editor/markdown-utils'

const fixture = (name: string) => readFileSync(join(__dirname, '../fixtures', name), 'utf8')

describe('round trip: opening a file never changes its bytes', () => {
  const cases: Record<string, string> = {
    'LF article': fixture('article-tech.md'),
    'edge cases (front matter, setext, lazy quote, refs)': fixture('edge-cases.md'),
    'CRLF': '# 标题\r\n\r\n正文第一行\r\n- 列表\r\n',
    'lone CR': 'a\rb\r',
    'mixed line endings': 'a\r\nb\nc\r',
    'BOM + no trailing newline': '﻿# 标题\n正文',
    'trailing spaces and tabs': 'line with two spaces  \n\tindented\n\n\n',
    'empty': '',
  }
  for (const [name, text] of Object.entries(cases)) {
    it(name, () => {
      const state = createDocumentState(text)
      expect(state.sliceDoc()).toBe(text)
      // 实时预览只产生装饰，不改动文本
      expect(() => buildLivePreviewDecorations(state)).not.toThrow()
      expect(state.sliceDoc()).toBe(text)
    })
  }

  it('typing a newline into a CRLF file keeps CRLF', () => {
    const state = createDocumentState('a\r\nb\r\n')
    const tr = state.update({ changes: { from: 1, insert: state.lineBreak } })
    expect(tr.state.sliceDoc()).toBe('a\r\n\r\nb\r\n')
  })

  it('editing a mixed-line-ending file keeps the other lines untouched', () => {
    const state = createDocumentState('a\r\nb\nc\r')
    const tr = state.update({ changes: { from: state.doc.length, insert: 'd' } })
    expect(tr.state.sliceDoc()).toBe('a\r\nb\nc\rd')
  })

  it('pasting LF text into a CRLF file is normalised to CRLF', () => {
    const state = createDocumentState('a\r\nb\r\n')
    const tr = state.update({ changes: { from: 1, insert: 'x\ny' } })
    expect(tr.state.sliceDoc()).toBe('ax\r\ny\r\nb\r\n')
  })
})

describe('editing rendered Markdown', () => {
  const text = '# 标题\n\n**粗体** 与 [链接](https://example.com) 和 `code`\n\n> 引用\n\n```js\nlet n = 1\n```'
  const initial = createDocumentState(text)
  function hiddenAt(anchor: number, head = anchor) {
    const state = initial.update({ selection: { anchor, head } }).state
    const hidden: string[] = []
    buildLivePreviewDecorations(state).between(0, state.doc.length, (from, to, deco) => {
      if (from < to && !deco.spec.class && !deco.spec.attributes)
        hidden.push(state.doc.sliceString(from, to))
    })
    return hidden
  }

  it('keeps body text, link labels, headings and code stable during caret movement and range selection', () => {
    for (const position of ['标题', '粗体', '链接', 'code', '引用', 'let n']) {
      const hidden = hiddenAt(text.indexOf(position) + 1)
      expect(hidden).toEqual(expect.arrayContaining(['# ', '**', '](https://example.com)', '`', '> ', '```js', '```']))
    }
    expect(hiddenAt(0, text.length)).toEqual(expect.arrayContaining(['# ', '**', '](https://example.com)', '`', '> ', '```js', '```']))
  })

  it('updating only affected blocks produces the same decorations as a full pass', () => {
    const doc = fixture('edge-cases.md') + '\n' + text
    let state = createDocumentState(doc)
    const fieldIndex = state.facet(EditorView.decorations).findIndex(deco =>
      typeof deco !== 'function' && RangeSet.eq([deco], [buildLivePreviewDecorations(state)]))
    expect(fieldIndex).toBeGreaterThanOrEqual(0)
    for (let head = 0; head <= state.doc.length; head += 5) {
      const anchor = head % 3 === 0 ? Math.max(0, head - 13) : head
      state = state.update({ selection: { anchor, head } }).state
      const actual = state.facet(EditorView.decorations)[fieldIndex]
      expect(typeof actual !== 'function' && RangeSet.eq([actual], [buildLivePreviewDecorations(state)]), `selection ${anchor}..${head}`).toBe(true)
    }
  })

  it('restores later blocks when a selection shrinks back to its original anchor', () => {
    const lines = ['before **bold**', '', '- [ ] same', '  - [ ] same', '', '<p><strong>after</strong></p>', '', 'end']
    let state = createDocumentState(lines.join('\r\n'))
    const index = state.facet(EditorView.decorations).findIndex(deco =>
      typeof deco !== 'function' && RangeSet.eq([deco], [buildLivePreviewDecorations(state)]))
    expect(index).toBeGreaterThanOrEqual(0)
    const anchor = 2
    for (const head of [state.doc.length, anchor, state.doc.length, state.doc.line(3).to]) {
      state = state.update({ selection: { anchor, head } }).state
      const actual = state.facet(EditorView.decorations)[index]
      expect(typeof actual !== 'function' && RangeSet.eq([actual], [buildLivePreviewDecorations(state)])).toBe(true)
    }
  })

  it('reveals a destination when the caret or selection actually enters the URL', () => {
    const start = text.indexOf('https:')
    expect(hiddenAt(start)).not.toContain('](https://example.com)')
    expect(hiddenAt(start, start + 5)).not.toContain('](https://example.com)')
  })
})

describe('detectLineSeparator', () => {
  it('detects uniform separators only', () => {
    expect(detectLineSeparator('a\nb')).toBeUndefined()
    expect(detectLineSeparator('a\r\nb\r\n')).toBe('\r\n')
    expect(detectLineSeparator('a\rb')).toBe('\r')
    expect(detectLineSeparator('a\r\nb\n')).toBe('\n')
  })
})

describe('extractOutline', () => {
  it('finds ATX and setext headings, skipping code and front matter', () => {
    const md = [
      '---',
      'title: "# not a heading"',
      '---',
      '# 一级 **加粗** 标题',
      '',
      '```bash',
      '# comment, not a heading',
      '```',
      '',
      'Setext 标题',
      '===',
      '',
      '## [链接](https://x.y) 与 `code` ##',
      '',
      '段落',
      '---',
      '',
      '---',
      '####### 七个井号不是标题',
      '#没有空格也不是',
    ].join('\n')
    expect(extractOutline(md)).toEqual([
      { level: 1, text: '一级 加粗 标题', line: 3 },
      { level: 1, text: 'Setext 标题', line: 9 },
      { level: 2, text: '链接 与 code', line: 12 },
      { level: 2, text: '段落', line: 14 },
    ])
  })

  it('reports the active heading for a cursor line', () => {
    const outline = extractOutline('前言\n# A\ntext\n## B\nmore')
    expect(activeOutlineIndex(outline, 0)).toBe(-1)
    expect(activeOutlineIndex(outline, 2)).toBe(0)
    expect(activeOutlineIndex(outline, 4)).toBe(1)
  })

  it('front matter length', () => {
    expect(frontMatterLength('---\na: 1\n---\nbody')).toBe(13)
    expect(frontMatterLength('# no fm')).toBe(0)
  })
})

describe('computeTextStats', () => {
  it('counts CJK characters as words and latin words separately', () => {
    const s = computeTextStats('# 你好世界\n\nHello **world**, it\'s 2025!')
    expect(s.cjk).toBe(4)
    expect(s.latinWords).toBe(4)
    expect(s.words).toBe(8)
    expect(s.readingMinutes).toBe(1)
  })

  it('ignores markdown syntax, image urls and link targets', () => {
    const s = computeTextStats('![图](https://a.b/c.png)\n\n[链接文字](https://example.com)\n\n- [ ] 任务')
    expect(s.words).toBe(6)
  })

  it('empty document', () => {
    const s = computeTextStats('')
    expect(s.words).toBe(0)
    expect(s.readingMinutes).toBe(0)
    expect(s.lines).toBe(0)
  })

  it('reading time for a long Chinese article', () => {
    expect(computeTextStats('字'.repeat(2000)).readingMinutes).toBe(5)
  })
})

describe('fuzzyScore', () => {
  it('ranks substring matches above subsequences and rejects non-matches', () => {
    expect(fuzzyScore('排版', '公众号排版的 7 个细节.md')).toBeGreaterThan(fuzzyScore('排版', '公众号/排列版式.md'))
    expect(fuzzyScore('xyz', 'abc.md')).toBe(-1)
    expect(fuzzyScore('gzh', 'gong/zhong/hao.md')).toBeGreaterThan(0)
    expect(fuzzyScore('', 'anything')).toBe(0)
  })
})

describe('shortcuts', () => {
  const key = (code: string, mods: Partial<{ metaKey: boolean, ctrlKey: boolean, altKey: boolean, shiftKey: boolean }> = {}) =>
    ({ code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods })

  it('parses and matches accelerators on mac', () => {
    const s = parseAccelerator('Shift+CmdOrCtrl+L')
    expect(matchShortcut(key('KeyL', { metaKey: true, shiftKey: true }), s, true)).toBe(true)
    expect(matchShortcut(key('KeyL', { metaKey: true }), s, true)).toBe(false)
    expect(matchShortcut(key('F8'), parseAccelerator('F8'), true)).toBe(true)
    expect(matchShortcut(key('Slash', { metaKey: true }), parseAccelerator('CmdOrCtrl+/'), true)).toBe(true)
    expect(matchShortcut(key('Digit1', { metaKey: true, ctrlKey: true }), parseAccelerator('Ctrl+CmdOrCtrl+1'), true)).toBe(true)
  })

  it('maps CmdOrCtrl to Ctrl elsewhere', () => {
    expect(matchShortcut(key('KeyB', { ctrlKey: true }), parseAccelerator('CmdOrCtrl+B'), false)).toBe(true)
  })

  it('formats for display', () => {
    expect(formatAccelerator('Shift+CmdOrCtrl+L', true)).toBe('⇧⌘L')
    expect(formatAccelerator('Alt+CmdOrCtrl+P', true)).toBe('⌥⌘P')
    expect(formatAccelerator('Shift+CmdOrCtrl+L', false)).toBe('Ctrl+Shift+L')
  })
})

describe('format commands', () => {
  const apply = (doc: string, from: number, to: number, fn: (s: EditorState) => any) => {
    const state = EditorState.create({ doc, selection: { anchor: from, head: to } })
    return state.update(fn(state)).state.doc.toString()
  }

  it('toggles bold around a selection', () => {
    expect(apply('写作很快乐', 2, 4, s => toggleInline(s, '**'))).toBe('写作**很快**乐')
    expect(apply('写作**很快**乐', 4, 6, s => toggleInline(s, '**'))).toBe('写作很快乐')
  })

  it('combines emphasis with bold and removes only the chosen format', () => {
    const format = (state: EditorState, m: string) => state.update(toggleInline(state, m)).state
    const bold = createDocumentState('a **bold** b').update({ selection: { anchor: 8, head: 4 } }).state
    const both = format(bold, '*')
    expect(both.sliceDoc()).toBe('a ***bold*** b')
    expect(both.selection.main.anchor).toBeGreaterThan(both.selection.main.head)
    expect(format(both, '**').sliceDoc()).toBe('a *bold* b')
    expect(format(both, '*').sliceDoc()).toBe(bold.sliceDoc())
    expect(apply('a __bold__ b', 4, 8, s => toggleInline(s, '**'))).toBe('a bold b')
    expect(apply('a **one two three** b', 8, 11, s => toggleInline(s, '**'))).toBe('a **one** two **three** b')
  })

  it('deletes hidden marker pairs at text edges and cleans up the last rendered character', () => {
    const remove = (doc: string, anchor: number, head: number, backward: boolean) => {
      const s = createDocumentState(doc).update({ selection: { anchor, head } }).state
      const spec = deleteInlineBoundary(s, backward)
      return spec ? s.update(spec).state.sliceDoc() : null
    }
    expect(remove('a **bold** b', 4, 4, true)).toBe('a bold b')
    expect(remove('a **bold** b', 8, 8, false)).toBe('a bold b')
    expect(remove('a **bold** b', 7, 7, true)).toBeNull()
    expect(remove('a [字](url) b', 3, 3, true)).toBe('a 字 b')
    expect(remove('a [**字**](url) b', 6, 6, true)).toBe('a  b')
    expect(remove('a ***👌🏾*** b', 5, 5, false)).toBe('a  b')
    expect(remove('a **bold** b', 8, 4, true)).toBe('a  b')
  })

  it('keeps outer whitespace and uses a longer inline-code fence when needed', () => {
    expect(apply('a text b', 1, 7, s => toggleInline(s, '**'))).toBe('a **text** b')
    const doc = 'snippet a`b here'
    const raw = createDocumentState(doc).update({ selection: { anchor: 8, head: 11 } }).state
    const code = raw.update(toggleInline(raw, '`')).state
    expect(code.sliceDoc()).toBe('snippet ``a`b`` here')
    expect(code.update(toggleInline(code, '`')).state.sliceDoc()).toBe(doc)
  })

  it('edits an existing link destination in place, retaining its title', () => {
    const doc = '[点我](<a b.md> "title")'
    const state = createDocumentState(doc).update({ selection: { anchor: 2 } }).state
    const editing = state.update(insertLink(state)).state
    expect(editing.sliceDoc()).toBe(doc)
    expect(editing.sliceDoc(editing.selection.main.from, editing.selection.main.to)).toBe('a b.md')
    expect(editing.update(editing.replaceSelection('c.md')).state.sliceDoc()).toBe('[点我](<c.md> "title")')
  })

  it('places the caret after a new block prefix and inside new code fences', () => {
    for (const command of [(s: EditorState) => setHeading(s, 2), (s: EditorState) => toggleList(s, 'task'), toggleQuote]) {
      const state = createDocumentState('')
      const prefixed = state.update(command(state)).state
      expect(prefixed.selection.main.head).toBe(prefixed.doc.length)
    }
    const mid = createDocumentState('前后').update({ selection: { anchor: 1 } }).state
    const code = mid.update(insertCodeBlock(mid)).state
    expect(code.update(code.replaceSelection('x')).state.sliceDoc()).toBe('前后\n\n```\nx\n```\n')
    expect(mid.update(insertBlock(mid, '---\n')).state.sliceDoc()).toBe('前后\n\n---\n')
  })

  it('sets and toggles heading level', () => {
    expect(apply('标题', 0, 0, s => setHeading(s, 2))).toBe('## 标题')
    expect(apply('## 标题', 0, 0, s => setHeading(s, 2))).toBe('标题')
    expect(apply('## 标题', 0, 0, s => setHeading(s, 3))).toBe('### 标题')
    expect(apply('### 标题', 0, 0, s => setHeading(s, 0))).toBe('标题')
  })

  it('lists and quotes', () => {
    expect(apply('a\nb', 0, 3, s => toggleList(s, 'ol'))).toBe('1. a\n2. b')
    expect(apply('- a\n- b', 0, 7, s => toggleList(s, 'ul'))).toBe('a\nb')
    expect(apply('- a', 0, 0, s => toggleList(s, 'task'))).toBe('- [ ] a')
    expect(apply('a\nb', 0, 3, s => toggleQuote(s))).toBe('> a\n> b')
    expect(apply('> a\n> b', 0, 7, s => toggleQuote(s))).toBe('a\nb')
  })
})
