import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { documentAnchorLine, resolveDocumentLink } from '../../src/renderer/src/editor/document-links'

const state = (doc: string): EditorState => EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) })

describe('workspace document links', () => {
  it('resolves workspace-relative, document-relative and fragment-only links', () => {
    const origin = '/notes/docs/README.md'
    expect(resolveDocumentLink('../README.md#%E4%B8%8B%E8%BD%BD', origin, '/notes'))
      .toEqual({ path: '/notes/README.md', fragment: '下载' })
    expect(resolveDocumentLink('./子页%20A.md?ref=readme#例子', origin, '/notes'))
      .toEqual({ path: '/notes/docs/子页 A.md', fragment: '例子' })
    expect(resolveDocumentLink('/README.en.md', origin, '/notes/'))
      .toEqual({ path: '/notes/README.en.md', fragment: '' })
    expect(resolveDocumentLink('#目录', origin, '/notes')).toEqual({ path: origin, fragment: '目录' })
    expect(resolveDocumentLink('../', origin, '/notes')).toEqual({ path: '/notes', fragment: '' })
  })

  it('preserves Windows drive roots and UNC shares', () => {
    const drive = 'C:\\'
    expect(resolveDocumentLink('/README.md#简介', 'c:\\docs\\usage.md', drive))
      .toEqual({ path: 'C:\\README.md', fragment: '简介' })
    expect(resolveDocumentLink('..', 'C:\\docs\\usage.md', drive)).toEqual({ path: drive, fragment: '' })
    const share = '\\\\server\\share'
    expect(resolveDocumentLink('../你好.md#开头', share + '\\docs\\readme.md', share))
      .toEqual({ path: share + '\\你好.md', fragment: '开头' })
    expect(resolveDocumentLink('/docs/a.md', '//server/share/readme.md', '//server/share'))
      .toEqual({ path: '//server/share/docs/a.md', fragment: '' })
    expect(resolveDocumentLink('../README.md', '/docs/usage.md', '/'))
      .toEqual({ path: '/README.md', fragment: '' })
  })

  it('refuses outside paths, schemes, other hosts and malformed encodings', () => {
    for (const href of ['../outside.md', '%2E%2E%2Foutside.md', '..%5Coutside.md', 'file:///tmp/a.md', 'https://example.com', '//server/a', '%2F%2Fserver/a', 'D:\\other.md', '%E4', 'abc%00def'])
      expect(resolveDocumentLink(href, '/notes/main.md', '/notes')).toBeNull()
    expect(resolveDocumentLink('../a.md', 'C:\\README.md', 'C:\\')).toBeNull()
    expect(resolveDocumentLink('../other/a.md', '\\\\host\\share\\README.md', '\\\\host\\share')).toBeNull()
    expect(resolveDocumentLink('/readme.md', '/notes-v2/readme.md', '/notes')).toBeNull()
  })
})

describe('document anchor lines', () => {
  it('links the Chinese README to its download heading and the user guide shortcuts', () => {
    const root = resolve(__dirname, '../..')
    const readme = readFileSync(resolve(root, 'README.md'), 'utf8')
    const guide = readFileSync(resolve(root, 'docs/usage.md'), 'utf8')
    expect(resolveDocumentLink('./docs/usage.md#快捷键', resolve(root, 'README.md'), root))
      .toEqual({ path: resolve(root, 'docs/usage.md'), fragment: '快捷键' })
    for (const [doc, title] of [[readme, '下载'], [guide, '快捷键']]) {
      const expected = doc.split('\n').indexOf('## ' + title)
      expect(expected).toBeGreaterThan(0)
      expect(documentAnchorLine(state(doc), title)).toBe(expected)
    }
  })

  it('uses GitHub slugs for repeated or formatted headings and skips code examples', () => {
    const fence = String.fromCharCode(96).repeat(3)
    const doc = state(['---', 'title: hello', '---', '# **Hello** 世界', '', fence, '# Hello 世界', fence, '', 'Hello 世界', '===', '', '## Hello 世界 ##'].join('\n'))
    expect(documentAnchorLine(doc, 'hello-世界')).toBe(3)
    expect(documentAnchorLine(doc, 'hello-世界-1')).toBe(9)
    expect(documentAnchorLine(doc, 'hello-世界-2')).toBe(12)
    expect(documentAnchorLine(doc, 'hello-世界-3')).toBeUndefined()
  })

  it('matches actual HTML ID and legacy named anchor attributes', () => {
    const doc = state([
      '<div data-info=" id=wrong" ID="开头">',
      '<!-- <span id="comment"></span> -->',
      '<a',
      '  name=detail></a>',
      '</div>',
      '',
      '文中 <span id=inline>文字</span>',
    ].join('\n'))
    expect(documentAnchorLine(doc, '开头')).toBe(0)
    expect(documentAnchorLine(doc, 'detail')).toBe(2)
    expect(documentAnchorLine(doc, 'inline')).toBe(6)
    expect(documentAnchorLine(doc, 'wrong')).toBeUndefined()
    expect(documentAnchorLine(doc, 'comment')).toBeUndefined()
    expect(documentAnchorLine(EditorState.create({ doc: '# 独立文档' }), '独立文档')).toBe(0)
  })
})
