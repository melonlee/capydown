import type { EditorState } from '@codemirror/state'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree, language } from '@codemirror/language'
import GithubSlugger from 'github-slugger'
import * as path from 'path-browserify'
import { frontMatterLength, stripInlineMarkdown } from './markdown-utils'

interface DocumentLink {
  path: string
  fragment: string
}

/** Resolve document links against the open file, including Windows workspace paths. */
export function resolveDocumentLink(href: string, currentFile: string, workspace: string): DocumentLink | null {
  if (!href || !currentFile || !workspace)
    return null
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(workspace)
  const root = (windows ? workspace.replace(/\\/g, '/') : workspace).replace(/\/+$/, '') + '/'
  const source = windows ? currentFile.replace(/\\/g, '/') : currentFile
  if (!(windows ? source.toLowerCase().startsWith(root.toLowerCase()) : source.startsWith(root)))
    return null

  const hash = href.indexOf('#')
  try {
    const fragment = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1))
    const target = decodeURIComponent((hash < 0 ? href : href.slice(0, hash)).split('?')[0]).replace(/\\/g, '/')
    if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(target) || target.includes('\0'))
      return null
    // Work with workspace-relative segments so POSIX normalization cannot discard a drive/UNC prefix
    // or silently clamp an escaping '..' at a filesystem root.
    const current = source.slice(root.length)
    let relative = current
    if (target)
      relative = target.startsWith('/') ? target.slice(1) : path.join(path.dirname(current), target)
    const normalized = path.normalize(relative).replace(/\/$/, '')
    if (normalized === '..' || normalized.startsWith('../'))
      return null
    if (!target)
      return { path: currentFile, fragment }
    if (normalized === '.')
      return { path: workspace, fragment }
    const absolute = root + normalized
    return { path: windows && workspace.includes('\\') ? absolute.replace(/\//g, '\\') : absolute, fragment }
  }
  catch {
    // A malformed percent escape is not a usable document link.
    return null
  }
}

export function documentAnchorLine(state: EditorState, fragment: string): number | undefined {
  const source = state.doc.toString()
  if (!fragment) return undefined
  const activeLanguage = state.facet(language)
  const tree = activeLanguage
    ? ensureSyntaxTree(state, state.doc.length, 100) ?? activeLanguage.parser.parse(source)
    : markdown({ base: markdownLanguage }).language.parser.parse(source)

  const slugger = new GithubSlugger()
  let line: number | undefined
  tree.iterate({
    from: frontMatterLength(source),
    enter(ref) {
      if (line !== undefined || ref.name === 'FencedCode' || ref.name === 'CodeBlock')
        return false
      const node = ref.node
      if (/^(ATX|Setext)Heading[1-6]$/.test(node.name)) {
        const marks = node.getChildren('HeaderMark')
        const atx = node.name.startsWith('ATX')
        const from = atx ? marks[0].to : node.from
        const to = atx ? marks[1]?.from ?? node.to : marks[0].from
        const heading = stripInlineMarkdown(state.doc.sliceString(from, to).replace(/\s*\n\s*/g, ' '))
        if (slugger.slug(heading) === fragment) {
          line = state.doc.lineAt(node.from).number - 1
          return false
        }
      }
      if (node.name === 'HTMLBlock' || node.name === 'HTMLTag') {
        // Use the HTML parser mounted by the Markdown language. Attributes in
        // comments, code examples, and quoted strings never become anchors.
        node.enter(node.from, 1)?.cursor().iterate(attr => {
          if (line !== undefined || attr.name !== 'Attribute') return
          const tag = attr.node.parent
          const key = attr.node.getChild('AttributeName')
          const value = attr.node.lastChild
          if (!tag || !key || !value || !['AttributeValue', 'UnquotedAttributeValue'].includes(value.name)) return
          const name = source.slice(key.from, key.to).toLowerCase()
          if (name !== 'id') {
            const tagName = tag.getChild('TagName')
            if (name !== 'name' || !tagName || source.slice(tagName.from, tagName.to).toLowerCase() !== 'a') return
          }
          const id = source.slice(value.from, value.to).replace(/^(["'])([\s\S]*)\1$/, '$2')
          if (id === fragment)
            line = state.doc.lineAt(tag.from).number - 1
        })
        return false
      }
      return true
    },
  })
  return line
}
