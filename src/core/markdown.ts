/**
 * Markdown -> Book. markdown-it does the parsing; tokens are converted into
 * canonical blocks (plain text without Markdown syntax). H1/H2 headings open
 * new chapters, H1-H6 headings become TOC entries inside their chapter.
 */
import MarkdownIt from 'markdown-it'
import * as cheerio from 'cheerio'
import type { BlockType, Book, Chapter, ChapterBlock } from '../shared/contracts.ts'
import { assembleBook, type CreateBookOptions, type RawTocEntry } from './assemble.ts'
import { collapseWhitespace, decodeNamedEntities, normalizeCodeText, normalizeNewlines, slugifyHeading } from './text.ts'

export interface MarkdownBookInput {
  id: string
  sourceName: string
  markdown: string
  addedAt: number
  title?: string
}

type MdToken = ReturnType<MarkdownIt['parse']>[number]

interface CollectedBlock {
  type: BlockType
  text: string
  level?: number
}

const EMPTY_BOOK_PLACEHOLDER = '（本文档暂无正文内容。）'

/**
 * Shared parser instance. Raw HTML is parsed (inline tags are dropped, their
 * text is kept; raw HTML blocks contribute their visible text as plain text),
 * but nothing is ever rendered as markup. linkify/typographer are off so plain
 * text is predictable.
 */
const md = new MarkdownIt({
  html: true,
  linkify: false,
  typographer: false,
  breaks: false,
})

interface HtmlDomNode {
  type?: string
  name?: string
  data?: string
  children?: HtmlDomNode[]
}

const HTML_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'details', 'dialog', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'tr',
  'td', 'th', 'tbody', 'thead', 'tfoot', 'ul',
])

/**
 * Visible plain text of a raw HTML fragment (used for markdown `html_block`
 * tokens). Script/style/template/noscript subtrees never contribute text;
 * block boundaries become spaces so adjacent cells/paragraphs stay separated.
 */
function htmlFragmentPlainText(html: string): string {
  if (!html) return ''
  if (html.indexOf('<') === -1) return collapseWhitespace(decodeNamedEntities(html))
  try {
    const $ = cheerio.load(html, null, false)
    const parts: string[] = []
    const walk = (node: HtmlDomNode): void => {
      if (node.type === 'text') {
        parts.push(decodeNamedEntities(node.data ?? ''))
        return
      }
      if (node.type === 'tag' || node.type === 'script' || node.type === 'style') {
        const tag = (node.name ?? '').toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') return
        if (tag === 'br') {
          parts.push(' ')
          return
        }
        const block = HTML_BLOCK_TAGS.has(tag)
        if (block) parts.push(' ')
        for (const child of node.children ?? []) walk(child)
        if (block) parts.push(' ')
        return
      }
      for (const child of node.children ?? []) walk(child)
    }
    const root = $.root()[0] as unknown as HtmlDomNode | undefined
    for (const child of root?.children ?? []) walk(child)
    return collapseWhitespace(parts.join(''))
  } catch {
    return ''
  }
}

function headingLevel(tag: string): number {
  const match = /^h([1-6])$/i.exec(tag ?? '')
  return match ? Number(match[1]) : 1
}

/** Plain text of an inline token: text/code_inline kept, markup tokens dropped. */
function inlinePlainText(token: MdToken): string {
  const children = token.children
  if (!children || children.length === 0) return collapseWhitespace(token.content ?? '')
  const parts: string[] = []
  for (const child of children) {
    switch (child.type) {
      case 'text':
      case 'text_special':
      case 'code_inline':
        parts.push(child.content)
        break
      case 'softbreak':
      case 'hardbreak':
        parts.push(' ')
        break
      case 'image':
        if (child.content) parts.push(child.content)
        break
      case 'html_inline':
        // Raw inline HTML tags carry no text of their own; their inner text is
        // emitted as separate text tokens. Line breaks still separate words.
        if (/^<br[\s/>]/i.test(child.content) || /^<br\/?>$/i.test(child.content)) parts.push(' ')
        break
      default:
        // open/close markup tokens (em_open, strong_open, link_open, ...)
        break
    }
  }
  return collapseWhitespace(parts.join(''))
}

const LIST_OPEN_TYPES = new Set(['bullet_list_open', 'ordered_list_open'])
const LIST_CLOSE_TYPES = new Set(['bullet_list_close', 'ordered_list_close'])

/**
 * Convert a markdown-it block token stream into flat canonical blocks.
 * Runs in O(tokens) using an index cursor over the flat token array.
 */
function collectMarkdownBlocks(source: string): CollectedBlock[] {
  const tokens = md.parse(source, {})
  const blocks: CollectedBlock[] = []
  let pos = 0

  const emit = (type: BlockType, rawText: string, level?: number): void => {
    const text = type === 'code' ? normalizeCodeText(rawText) : collapseWhitespace(rawText)
    if (!text) return
    if (level !== undefined) blocks.push({ type, text, level })
    else blocks.push({ type, text })
  }

  const headingAt = (): void => {
    const level = headingLevel(tokens[pos].tag)
    pos++ // heading_open
    let text = ''
    if (pos < tokens.length && tokens[pos].type === 'inline') {
      text = inlinePlainText(tokens[pos])
      pos++
    }
    while (pos < tokens.length && tokens[pos].type !== 'heading_close') pos++
    if (pos < tokens.length) pos++
    emit('heading', text, level)
  }

  const paragraphAt = (quote: boolean): void => {
    pos++ // paragraph_open
    const parts: string[] = []
    while (pos < tokens.length && tokens[pos].type !== 'paragraph_close') {
      if (tokens[pos].type === 'inline') parts.push(inlinePlainText(tokens[pos]))
      pos++
    }
    if (pos < tokens.length) pos++
    emit(quote ? 'quote' : 'paragraph', parts.join(' '))
  }

  const tableAt = (quote: boolean): void => {
    pos++ // table_open
    let cells: string[] = []
    while (pos < tokens.length && tokens[pos].type !== 'table_close') {
      const token = tokens[pos]
      if (token.type === 'inline') {
        const text = inlinePlainText(token)
        if (text) cells.push(text)
      } else if (token.type === 'tr_close') {
        if (cells.length > 0) emit(quote ? 'quote' : 'paragraph', cells.join(' '))
        cells = []
      }
      pos++
    }
    if (cells.length > 0) emit(quote ? 'quote' : 'paragraph', cells.join(' '))
    if (pos < tokens.length) pos++ // table_close
  }

  const findMatchingListItemClose = (start: number): number => {
    let depth = 1
    for (let i = start; i < tokens.length; i++) {
      const type = tokens[i].type
      if (type === 'list_item_open') depth++
      else if (type === 'list_item_close') {
        depth--
        if (depth === 0) return i
      }
    }
    return tokens.length - 1
  }

  const findMatchingListClose = (openIndex: number): number => {
    let depth = 0
    for (let i = openIndex; i < tokens.length; i++) {
      const type = tokens[i].type
      if (LIST_OPEN_TYPES.has(type)) depth++
      else if (LIST_CLOSE_TYPES.has(type)) {
        depth--
        if (depth === 0) return i
      }
    }
    return tokens.length - 1
  }

  type NestedItem = { kind: 'list' | 'quote'; start: number } | { kind: 'code'; tokenIndex: number }

  const listItemAt = (quote: boolean): void => {
    pos++ // list_item_open
    const closeIdx = findMatchingListItemClose(pos)
    const ownParts: string[] = []
    const nested: NestedItem[] = []
    let i = pos
    while (i < closeIdx) {
      const token = tokens[i]
      switch (token.type) {
        case 'paragraph_open': {
          i++
          while (i < closeIdx && tokens[i].type !== 'paragraph_close') {
            if (tokens[i].type === 'inline') ownParts.push(inlinePlainText(tokens[i]))
            i++
          }
          if (i < closeIdx) i++ // paragraph_close
          break
        }
        case 'heading_open': {
          // A heading inside a list item contributes its text to the item.
          i++
          while (i < closeIdx && tokens[i].type !== 'heading_close') {
            if (tokens[i].type === 'inline') ownParts.push(inlinePlainText(tokens[i]))
            i++
          }
          if (i < closeIdx) i++
          break
        }
        case 'inline': {
          // Tight list items have inline tokens directly inside the li.
          ownParts.push(inlinePlainText(token))
          i++
          break
        }
        case 'fence':
        case 'code_block': {
          nested.push({ kind: 'code', tokenIndex: i })
          i++
          break
        }
        case 'bullet_list_open':
        case 'ordered_list_open': {
          const listClose = findMatchingListClose(i)
          nested.push({ kind: 'list', start: i })
          i = listClose + 1
          break
        }
        case 'blockquote_open': {
          let depth = 1
          let j = i + 1
          while (j < closeIdx && depth > 0) {
            if (tokens[j].type === 'blockquote_open') depth++
            else if (tokens[j].type === 'blockquote_close') depth--
            if (depth === 0) break
            j++
          }
          nested.push({ kind: 'quote', start: i })
          i = j + 1
          break
        }
        default:
          i++
          break
      }
    }
    // One list-item block per <li>: its own text (all direct paragraphs
    // joined), emitted before any nested list items so nothing is duplicated.
    emit(quote ? 'quote' : 'list-item', ownParts.join(' '))
    for (const item of nested) {
      if (item.kind === 'code') {
        emit('code', tokens[item.tokenIndex].content)
      } else if (item.kind === 'list') {
        pos = item.start + 1
        listAt(quote)
      } else {
        pos = item.start + 1
        quoteAt()
      }
    }
    pos = closeIdx + 1
  }

  const listAt = (quote: boolean): void => {
    while (pos < tokens.length) {
      const token = tokens[pos]
      if (LIST_CLOSE_TYPES.has(token.type)) {
        pos++
        return
      }
      if (token.type === 'list_item_open') {
        listItemAt(quote)
        continue
      }
      if (LIST_OPEN_TYPES.has(token.type)) {
        // Malformed nesting; tolerate it.
        pos++
        listAt(quote)
        continue
      }
      pos++
    }
  }

  const quoteAt = (): void => {
    pos++ // blockquote_open
    walkFlow(true, 'blockquote_close')
    if (pos < tokens.length && tokens[pos].type === 'blockquote_close') pos++
  }

  const walkFlow = (quote: boolean, stopType?: string): void => {
    while (pos < tokens.length) {
      const token = tokens[pos]
      if (stopType && token.type === stopType) return
      switch (token.type) {
        case 'heading_open':
          headingAt()
          break
        case 'paragraph_open':
          paragraphAt(quote)
          break
        case 'blockquote_open':
          quoteAt()
          break
        case 'bullet_list_open':
        case 'ordered_list_open':
          pos++
          listAt(quote)
          break
        case 'list_item_open':
          listItemAt(quote)
          break
        case 'fence':
        case 'code_block':
          pos++
          emit('code', token.content)
          break
        case 'table_open':
          tableAt(quote)
          break
        case 'inline':
          pos++
          emit(quote ? 'quote' : 'paragraph', inlinePlainText(token))
          break
        case 'html_block':
          pos++
          emit(quote ? 'quote' : 'paragraph', htmlFragmentPlainText(token.content))
          break
        case 'hr':
          pos++
          break
        default:
          pos++
          break
      }
    }
  }

  walkFlow(false, undefined)
  return blocks
}

interface ChapterDraft {
  kind: 'preface' | 'heading' | 'fallback'
  blocks: CollectedBlock[]
}

/**
 * Parse Markdown into a fully paginated Book.
 * - H1/H2 open new chapters; H1 is also the fallback book title.
 * - Blocks before the first H1/H2 become an "引子" preface chapter.
 * - A document without H1/H2 is a single "正文" chapter.
 * - An empty document becomes a single "正文" chapter with a placeholder paragraph.
 */
export function createMarkdownBook(input: MarkdownBookInput, options?: CreateBookOptions): Book {
  const sourceName = input.sourceName
  const markdown = typeof input.markdown === 'string' ? normalizeNewlines(input.markdown) : ''
  const collected = collectMarkdownBlocks(markdown)

  const drafts: ChapterDraft[] = []
  const prefaceBlocks: CollectedBlock[] = []
  let current: ChapterDraft | null = null

  for (const block of collected) {
    const opensChapter = block.type === 'heading' && (block.level === 1 || block.level === 2)
    if (opensChapter) {
      current = { kind: 'heading', blocks: [block] }
      drafts.push(current)
    } else if (current) {
      current.blocks.push(block)
    } else {
      prefaceBlocks.push(block)
    }
  }

  if (drafts.length > 0) {
    if (prefaceBlocks.length > 0) drafts.unshift({ kind: 'preface', blocks: prefaceBlocks })
  } else if (prefaceBlocks.length > 0) {
    drafts.push({ kind: 'fallback', blocks: prefaceBlocks })
  } else {
    drafts.push({ kind: 'fallback', blocks: [{ type: 'paragraph', text: EMPTY_BOOK_PLACEHOLDER }] })
  }

  const chapters: Chapter[] = []
  const chapterBlockStarts: number[][] = []
  for (let di = 0; di < drafts.length; di++) {
    const draft = drafts[di]
    const blocks: ChapterBlock[] = []
    const blockStarts: number[] = []
    const parts: string[] = []
    let offset = 0
    for (let bi = 0; bi < draft.blocks.length; bi++) {
      const raw = draft.blocks[bi]
      const index = blocks.length
      blockStarts.push(offset)
      blocks.push(raw.level !== undefined ? { index, type: raw.type, text: raw.text, level: raw.level } : { index, type: raw.type, text: raw.text })
      parts.push(raw.text)
      offset += raw.text.length + 2
    }
    const text = parts.join('\n\n')
    let title: string
    if (draft.kind === 'preface') title = '引子'
    else if (draft.kind === 'fallback') title = '正文'
    else {
      const first = blocks[0]
      title = first && first.text ? first.text : `第 ${chapters.length + 1} 章`
    }
    chapters.push({ index: chapters.length, id: `sec-${chapters.length}`, title, href: sourceName, text, blocks })
    chapterBlockStarts.push(blockStarts)
  }

  // Relative heading levels: the shallowest heading that appears in the TOC is level 1.
  let minHeadingLevel = Number.POSITIVE_INFINITY
  for (const chapter of chapters) {
    for (const block of chapter.blocks) {
      if (block.type === 'heading' && typeof block.level === 'number' && block.level < minHeadingLevel) minHeadingLevel = block.level
    }
  }

  const toc: RawTocEntry[] = []
  const anchorCounts = new Map<string, number>()
  const nextAnchor = (text: string): string => {
    const base = slugifyHeading(text)
    const seen = anchorCounts.get(base) ?? 0
    anchorCounts.set(base, seen + 1)
    return seen === 0 ? base : `${base}-${seen + 1}`
  }

  for (let ci = 0; ci < chapters.length; ci++) {
    const chapter = chapters[ci]
    const draft = drafts[ci]
    const blockStarts = chapterBlockStarts[ci]
    let entriesForChapter = 0
    if (draft.kind === 'preface') {
      toc.push({ title: '引子', level: 1, chapterIndex: ci, offset: 0 })
      entriesForChapter++
    }
    for (let bi = 0; bi < chapter.blocks.length; bi++) {
      const block = chapter.blocks[bi]
      if (block.type !== 'heading') continue
      const rawLevel = typeof block.level === 'number' && block.level >= 1 ? block.level : 1
      const level = Number.isFinite(minHeadingLevel) ? Math.max(1, rawLevel - minHeadingLevel + 1) : 1
      toc.push({ title: block.text, level, chapterIndex: ci, offset: blockStarts[bi], anchor: nextAnchor(block.text) })
      entriesForChapter++
    }
    if (entriesForChapter === 0) {
      toc.push({ title: chapter.title, level: 1, chapterIndex: ci, offset: 0, anchor: nextAnchor(chapter.title) })
    }
  }

  const providedTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const firstH1 = collected.find((block) => block.type === 'heading' && block.level === 1 && block.text)
  const title = providedTitle || firstH1?.text || chapters[0]?.title || sourceName

  return assembleBook({
    id: input.id,
    title,
    format: 'markdown',
    sourceName,
    addedAt: input.addedAt,
    chapters,
    toc,
    charsPerPage: options?.charsPerPage,
  })
}
