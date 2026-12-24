/**
 * Markdown -> Book. markdown-it does the block parsing; tokens are converted into
 * canonical blocks with a plain-text projection plus optional rich inline runs,
 * formulas, images and tables. H1/H2 headings open new chapters.
 */
import MarkdownIt from 'markdown-it'
import * as cheerio from 'cheerio'
import type {
  BlockType,
  Book,
  Chapter,
  ChapterBlock,
  ImageSpec,
  InlineMark,
  InlineNode,
  ListSpec,
  MathSpec,
  TableSpec,
} from '../shared/contracts.ts'
import { assembleBook, type CreateBookOptions, type RawTocEntry } from './assemble.ts'
import { assetMetaOf, decodeImageDataUri, type ExtractedAsset } from './assets.ts'
import { MATH_PLACEHOLDER_RE, protectMarkdownMath, type ProtectedMath } from './math.ts'
import { normalizeInlineNodes, textNode } from './rich.ts'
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
  inline?: InlineNode[]
  math?: MathSpec
  image?: ImageSpec
  table?: TableSpec
  list?: ListSpec
}

const EMPTY_BOOK_PLACEHOLDER = '（本文档暂无正文内容。）'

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

function htmlFragmentPlainText(html: string): string {
  if (!html) return ''
  if (html.indexOf('<') === -1) return collapseWhitespace(decodeNamedEntities(html))
  try {
    const $ = cheerio.load(html, null, false)
    const parts: string[] = []
    const walk = (node: HtmlDomNode): void => {
      if (node.type === 'text') { parts.push(decodeNamedEntities(node.data ?? '')); return }
      if (node.type === 'tag' || node.type === 'script' || node.type === 'style') {
        const tag = (node.name ?? '').toLowerCase()
        if (tag === 'script' || tag === 'style' || tag === 'template' || tag === 'noscript') return
        if (tag === 'br') { parts.push(' '); return }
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

function mathNode(entry: ProtectedMath): InlineNode {
  const source = entry.source.trim()
  const flat = collapseWhitespace(source)
  const spec: MathSpec = { format: 'tex', source, display: entry.display }
  return {
    type: 'math',
    math: spec,
    text: entry.display ? flat : `$${flat}$`,
  }
}

function splitMathText(
  text: string,
  marks: readonly InlineMark[],
  href: string | undefined,
  mathEntries: readonly ProtectedMath[],
  out: InlineNode[],
): void {
  let last = 0
  MATH_PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = MATH_PLACEHOLDER_RE.exec(text)) !== null) {
    if (match.index > last) out.push(textNode(text.slice(last, match.index), [...marks], href))
    const entry = mathEntries[Number(match[1])]
    if (entry) out.push(mathNode(entry))
    last = match.index + match[0].length
  }
  if (last < text.length) out.push(textNode(text.slice(last), [...marks], href))
}

const LIST_OPEN_TYPES = new Set(['bullet_list_open', 'ordered_list_open'])
const LIST_CLOSE_TYPES = new Set(['bullet_list_close', 'ordered_list_close'])

function collectMarkdownBlocks(
  source: string,
  mathEntries: readonly ProtectedMath[],
  assets: ExtractedAsset[],
): CollectedBlock[] {
  const tokens = md.parse(source, {})
  const blocks: CollectedBlock[] = []
  const dataImages = new Map<string, ImageSpec>()
  let pos = 0

  const registerDataImage = (src: string, alt: string, title?: string): ImageSpec | undefined => {
    const cached = dataImages.get(src)
    if (cached) return { ...cached, alt: alt || cached.alt, ...(title ? { title } : {}) }
    const decoded = decodeImageDataUri(src)
    if (!decoded) return undefined
    const id = `asset-${assets.length + 1}`
    const asset: ExtractedAsset = { ...decoded, id }
    assets.push(asset)
    const spec: ImageSpec = {
      assetId: id,
      alt: alt || title || '[图片]',
      ...(title ? { title } : {}),
      ...(asset.width !== undefined ? { width: asset.width } : {}),
      ...(asset.height !== undefined ? { height: asset.height } : {}),
    }
    dataImages.set(src, spec)
    return spec
  }

  const inlineFromChildren = (children: readonly MdToken[]): InlineNode[] => {
    const out: InlineNode[] = []
    const marks: InlineMark[] = []
    const links: string[] = []
    for (const child of children) {
      switch (child.type) {
        case 'text':
        case 'text_special':
          splitMathText(child.content, marks, links[links.length - 1], mathEntries, out)
          break
        case 'code_inline':
          out.push(textNode(child.content, [...marks, 'code'], links[links.length - 1]))
          break
        case 'softbreak':
        case 'hardbreak':
          out.push(textNode(' ', [...marks], links[links.length - 1]))
          break
        case 'strong_open': marks.push('strong'); break
        case 'strong_close': {
          const at = marks.lastIndexOf('strong'); if (at >= 0) marks.splice(at, 1); break
        }
        case 'em_open': marks.push('emphasis'); break
        case 'em_close': {
          const at = marks.lastIndexOf('emphasis'); if (at >= 0) marks.splice(at, 1); break
        }
        case 's_open': marks.push('del'); break
        case 's_close': {
          const at = marks.lastIndexOf('del'); if (at >= 0) marks.splice(at, 1); break
        }
        case 'link_open': {
          links.push(child.attrGet('href') ?? '')
          marks.push('link')
          break
        }
        case 'link_close': {
          const at = marks.lastIndexOf('link'); if (at >= 0) marks.splice(at, 1)
          links.pop()
          break
        }
        case 'image': {
          const src = child.attrGet('src') ?? ''
          const title = child.attrGet('title') ?? undefined
          const alt = collapseWhitespace(child.content ?? '')
          const spec = registerDataImage(src, alt, title)
          if (spec) {
            out.push({ type: 'image', image: spec, text: spec.alt })
          } else {
            out.push(textNode(alt || src, [...marks, 'link'], links[links.length - 1] ?? src))
          }
          break
        }
        case 'html_inline': {
          if (/^<br\b/i.test(child.content ?? '')) out.push(textNode(' ', [...marks], links[links.length - 1]))
          break
        }
        default:
          break
      }
    }
    return out
  }

  const inlineFromToken = (token: MdToken): InlineNode[] => inlineFromChildren(token.children ?? [])

  const emitInline = (type: BlockType, nodes: InlineNode[], extra: Partial<CollectedBlock> = {}): void => {
    const { text, inline } = normalizeInlineNodes(nodes)
    if (!text) return
    if ((type === 'paragraph' || type === 'quote') && inline.length === 1) {
      const only = inline[0]!
      if (only.type === 'image') {
        blocks.push({ type: 'image', text, image: only.image })
        return
      }
      if (only.type === 'math' && only.math.display) {
        blocks.push({ type: 'math', text, math: only.math })
        return
      }
    }
    blocks.push({ type, text, inline, ...extra })
  }

  const emitPlain = (type: BlockType, rawText: string, extra: Partial<CollectedBlock> = {}): void => {
    const text = type === 'code' ? normalizeCodeText(rawText) : collapseWhitespace(rawText)
    if (!text) return
    if (type === 'code') blocks.push({ type, text, ...extra })
    else emitInline(type, [textNode(rawText)], extra)
  }

  const headingAt = (): void => {
    const level = headingLevel(tokens[pos].tag)
    pos++
    const nodes: InlineNode[] = []
    if (pos < tokens.length && tokens[pos].type === 'inline') {
      nodes.push(...inlineFromToken(tokens[pos]))
      pos++
    }
    while (pos < tokens.length && tokens[pos].type !== 'heading_close') pos++
    if (pos < tokens.length) pos++
    emitInline('heading', nodes, { level })
  }

  const paragraphAt = (quote: boolean): void => {
    pos++
    const nodes: InlineNode[] = []
    let first = true
    while (pos < tokens.length && tokens[pos].type !== 'paragraph_close') {
      if (tokens[pos].type === 'inline') {
        if (!first) nodes.push(textNode(' '))
        nodes.push(...inlineFromToken(tokens[pos]))
        first = false
      }
      pos++
    }
    if (pos < tokens.length) pos++
    emitInline(quote ? 'quote' : 'paragraph', nodes)
  }

  const tableAt = (quote: boolean): void => {
    pos++
    const rows: string[][] = []
    let row: string[] = []
    let inHead = false
    let headerRows = 0
    while (pos < tokens.length && tokens[pos].type !== 'table_close') {
      const token = tokens[pos]
      if (token.type === 'thead_open') inHead = true
      else if (token.type === 'thead_close') inHead = false
      else if (token.type === 'tr_open') row = []
      else if (token.type === 'tr_close') {
        if (row.some(cell => cell.length > 0)) {
          rows.push(row)
          if (inHead) headerRows++
        }
        row = []
      } else if (token.type === 'inline') {
        const normalized = normalizeInlineNodes(inlineFromToken(token))
        row.push(normalized.text)
      }
      pos++
    }
    if (pos < tokens.length) pos++
    if (rows.length === 0) return
    if (headerRows === 0 && rows.length > 0) headerRows = 1
    const text = collapseWhitespace(rows.map(r => r.join(' ')).join(' '))
    if (!text) return
    const table: TableSpec = { rows, headerRows }
    blocks.push({ type: 'table', text, table })
  }

  const findMatchingListItemClose = (start: number): number => {
    let depth = 1
    for (let i = start; i < tokens.length; i++) {
      const type = tokens[i].type
      if (type === 'list_item_open') depth++
      else if (type === 'list_item_close') { depth--; if (depth === 0) return i }
    }
    return tokens.length - 1
  }

  const findMatchingListClose = (openIndex: number): number => {
    let depth = 0
    for (let i = openIndex; i < tokens.length; i++) {
      const type = tokens[i].type
      if (LIST_OPEN_TYPES.has(type)) depth++
      else if (LIST_CLOSE_TYPES.has(type)) { depth--; if (depth === 0) return i }
    }
    return tokens.length - 1
  }

  type NestedItem = { kind: 'list'; start: number } | { kind: 'quote'; start: number } | { kind: 'code'; tokenIndex: number }

  const listItemAt = (quote: boolean, info: ListSpec): void => {
    pos++
    const closeIdx = findMatchingListItemClose(pos)
    const ownParts: InlineNode[][] = []
    const nested: NestedItem[] = []
    let i = pos
    while (i < closeIdx) {
      const token = tokens[i]
      switch (token.type) {
        case 'paragraph_open': {
          i++
          while (i < closeIdx && tokens[i].type !== 'paragraph_close') {
            if (tokens[i].type === 'inline') ownParts.push(inlineFromToken(tokens[i]))
            i++
          }
          if (i < closeIdx) i++
          break
        }
        case 'heading_open': {
          i++
          while (i < closeIdx && tokens[i].type !== 'heading_close') {
            if (tokens[i].type === 'inline') ownParts.push(inlineFromToken(tokens[i]))
            i++
          }
          if (i < closeIdx) i++
          break
        }
        case 'inline':
          ownParts.push(inlineFromToken(token))
          i++
          break
        case 'fence':
        case 'code_block':
          nested.push({ kind: 'code', tokenIndex: i })
          i++
          break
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
    const nodes: InlineNode[] = []
    for (const part of ownParts) {
      if (nodes.length > 0) nodes.push(textNode(' '))
      nodes.push(...part)
    }
    emitInline(quote ? 'quote' : 'list-item', nodes, { list: info })
    for (const item of nested) {
      if (item.kind === 'code') {
        emitPlain('code', tokens[item.tokenIndex].content)
      } else if (item.kind === 'list') {
        pos = item.start
        listEntry(quote, info.depth + 1)
      } else {
        pos = item.start
        quoteAt()
      }
    }
    pos = closeIdx + 1
  }

  const listEntry = (quote: boolean, depth: number): void => {
    const open = tokens[pos]
    const ordered = open?.type === 'ordered_list_open'
    let startIndex = 1
    if (ordered) {
      const raw = Number(open?.attrGet('start') ?? '1')
      if (Number.isFinite(raw) && raw >= 1) startIndex = Math.floor(raw)
    }
    pos++
    let itemIndex = 0
    while (pos < tokens.length) {
      const token = tokens[pos]
      if (LIST_CLOSE_TYPES.has(token.type)) { pos++; return }
      if (token.type === 'list_item_open') {
        const marker = ordered ? `${startIndex + itemIndex}.` : '•'
        listItemAt(quote, { ordered, depth, marker })
        itemIndex++
        continue
      }
      if (LIST_OPEN_TYPES.has(token.type)) {
        listEntry(quote, depth + 1)
        continue
      }
      pos++
    }
  }

  const listAt = (quote: boolean, depth: number): void => {
    listEntry(quote, depth)
  }

  const quoteAt = (): void => {
    pos++
    walkFlow(true, 'blockquote_close')
    if (pos < tokens.length && tokens[pos].type === 'blockquote_close') pos++
  }

  const walkFlow = (quote: boolean, stopType?: string): void => {
    while (pos < tokens.length) {
      const token = tokens[pos]
      if (stopType && token.type === stopType) return
      switch (token.type) {
        case 'heading_open': headingAt(); break
        case 'paragraph_open': paragraphAt(quote); break
        case 'blockquote_open': quoteAt(); break
        case 'bullet_list_open':
        case 'ordered_list_open': listAt(quote, 1); break
        case 'list_item_open': listItemAt(quote, { ordered: false, depth: 1, marker: '•' }); break
        case 'fence':
        case 'code_block': pos++; emitPlain('code', token.content); break
        case 'table_open': tableAt(quote); break
        case 'inline': pos++; emitInline(quote ? 'quote' : 'paragraph', inlineFromToken(token)); break
        case 'html_block': pos++; emitPlain(quote ? 'quote' : 'paragraph', htmlFragmentPlainText(token.content)); break
        case 'hr': pos++; break
        default: pos++; break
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

export function createMarkdownBookWithAssets(
  input: MarkdownBookInput,
  options?: CreateBookOptions,
): { book: Book; assets: ExtractedAsset[] } {
  const sourceName = input.sourceName
  const markdown = typeof input.markdown === 'string' ? normalizeNewlines(input.markdown) : ''
  const protectedMath = protectMarkdownMath(markdown)
  const assets: ExtractedAsset[] = []
  const collected = collectMarkdownBlocks(protectedMath.text, protectedMath.math, assets)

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
    drafts.push({ kind: 'fallback', blocks: [{ type: 'paragraph', text: EMPTY_BOOK_PLACEHOLDER, inline: [textNode(EMPTY_BOOK_PLACEHOLDER)] }] })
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
      blocks.push({
        index,
        type: raw.type,
        text: raw.text,
        ...(raw.level !== undefined ? { level: raw.level } : {}),
        ...(raw.inline !== undefined ? { inline: raw.inline } : {}),
        ...(raw.math !== undefined ? { math: raw.math } : {}),
        ...(raw.image !== undefined ? { image: raw.image } : {}),
        ...(raw.table !== undefined ? { table: raw.table } : {}),
        ...(raw.list !== undefined ? { list: raw.list } : {}),
      })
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

  const book = assembleBook({
    id: input.id,
    title,
    format: 'markdown',
    sourceName,
    addedAt: input.addedAt,
    chapters,
    toc,
    charsPerPage: options?.charsPerPage,
  })
  if (assets.length > 0) book.assets = assets.map(assetMetaOf)
  return { book, assets }
}

/** Parse Markdown into a fully paginated Book (assets are embedded in data URIs only). */
export function createMarkdownBook(input: MarkdownBookInput, options?: CreateBookOptions): Book {
  return createMarkdownBookWithAssets(input, options).book
}
