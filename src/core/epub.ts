/**
 * EPUB -> Book. Uses JSZip to open the container and cheerio (XML mode) for
 * container.xml, the OPF package document, the EPUB3 navigation document, the
 * EPUB2 NCX table of contents and the XHTML content documents.
 *
 * Supported: EPUB3 `nav`, EPUB2 NCX (and nav-first fallback to NCX), nested
 * TOC hierarchies, fragment anchors on elements (id / xml:id / a[name]),
 * percent-encoded relative paths, spine order and linear="no" skipping,
 * dc:title / dc:creator metadata, and a generated fallback TOC.
 */
import * as cheerio from 'cheerio'
import JSZip from 'jszip'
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
import { READER_LIMITS } from '../shared/contracts.ts'
import { assembleBook, type CreateBookOptions, type RawTocEntry } from './assemble.ts'
import { assetMetaOf, decodeImageDataUri, imageDimensions, normalizeImageMediaType, type ExtractedAsset } from './assets.ts'
import { mathSpecFromMathDom, sanitizeMathDom } from './math.ts'
import { normalizeInlineNodes, textNode } from './rich.ts'
import { ReaderError } from './errors.ts'
import { collapseWhitespace, decodeNamedEntities, normalizeCodeText } from './text.ts'

export interface EpubBookInput {
  id: string
  sourceName: string
  data: Uint8Array
  addedAt: number
  title?: string
}

type ZipInstance = Awaited<ReturnType<typeof JSZip.loadAsync>>
type ZipFile = ZipInstance['files'][string]

interface ZipIndex {
  exact: Map<string, ZipFile>
  lower: Map<string, ZipFile>
}

interface ManifestItem {
  id: string
  /** href exactly as declared in the OPF (trimmed). */
  href: string
  /** Decoded, normalised path inside the ZIP archive. */
  path: string
  mediaType: string
  properties: string[]
}

interface RawTocLink {
  title: string
  level: number
  href: string
  /** ZIP path of the document the href is relative to (nav or NCX file). */
  basePath: string
}

// ---------------------------------------------------------------------------
// Minimal structural DOM types (cheerio/domhandler nodes, without importing
// the transitive domhandler package).
// ---------------------------------------------------------------------------

interface DomNode {
  type: string
  name?: string
  data?: string
  attribs?: Record<string, string>
  children?: DomNode[]
}

type ElementNode = DomNode & { name: string }

function isElement(node: DomNode | undefined | null): node is ElementNode {
  return !!node && typeof node.name === 'string' && (node.type === 'tag' || node.type === 'script' || node.type === 'style')
}

function tagOf(node: DomNode): string {
  return (node.name ?? '').toLowerCase()
}

/** Local (namespace-prefix stripped, lower-cased) tag name. */
function localTag(node: DomNode): string {
  const tag = tagOf(node)
  const idx = tag.indexOf(':')
  return idx === -1 ? tag : tag.slice(idx + 1)
}

function getAttr(node: DomNode | undefined, name: string): string | undefined {
  if (!node || !node.attribs) return undefined
  const exact = node.attribs[name]
  if (exact !== undefined) return exact
  const lower = name.toLowerCase()
  for (const key of Object.keys(node.attribs)) {
    if (key.toLowerCase() === lower) return node.attribs[key]
  }
  return undefined
}

function childElements(node: DomNode): ElementNode[] {
  const out: ElementNode[] = []
  for (const child of node.children ?? []) {
    if (isElement(child)) out.push(child)
  }
  return out
}

function firstChild(node: DomNode | undefined, local: string): DomNode | undefined {
  if (!node) return undefined
  for (const child of node.children ?? []) {
    if (isElement(child) && localTag(child) === local) return child
  }
  return undefined
}

/** First descendant element with the given local tag name (pre-order DFS). */
function findFirst(node: DomNode, local: string): DomNode | undefined {
  for (const child of node.children ?? []) {
    if (!isElement(child)) continue
    if (localTag(child) === local) return child
    const nested = findFirst(child, local)
    if (nested) return nested
  }
  return undefined
}

/** Every descendant element with the given local tag name (pre-order DFS). */
function findAll(node: DomNode, local: string, out: DomNode[] = []): DomNode[] {
  for (const child of node.children ?? []) {
    if (!isElement(child)) continue
    if (localTag(child) === local) out.push(child)
    findAll(child, local, out)
  }
  return out
}

/**
 * Raw text of a text/CDATA node. htmlparser2 represents CDATA sections as a
 * `cdata` node wrapping a text child, while plain text nodes carry `data`.
 */
function rawNodeText(node: DomNode): string {
  if (node.type === 'cdata') {
    if (typeof node.data === 'string') return node.data
    let out = ''
    for (const child of node.children ?? []) {
      if (typeof child.data === 'string' && child.type !== 'cdata') out += child.data
      else out += rawNodeText(child)
    }
    return out
  }
  return decodeNamedEntities(node.data ?? '')
}

/** All decoded text below a node (no whitespace normalisation). */
function rawTextOf(node: DomNode | undefined): string {
  if (!node) return ''
  let out = ''
  const walk = (current: DomNode): void => {
    for (const child of current.children ?? []) {
      if (child.type === 'text' || child.type === 'cdata') out += rawNodeText(child)
      else if (isElement(child)) walk(child)
    }
  }
  walk(node)
  return out
}

function parseMarkup(text: string, label: string): DomNode {
  try {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    const $ = cheerio.load(source, { xml: { xmlMode: true, decodeEntities: true } })
    const root = $.root()[0] as unknown as DomNode | undefined
    if (!root) throw new Error('empty document')
    return root
  } catch (error) {
    throw new ReaderError('parse-error', `EPUB 内的 ${label} 不是有效的 XML 文档`, { cause: error })
  }
}

// ---------------------------------------------------------------------------
// ZIP path helpers
// ---------------------------------------------------------------------------

function buildZipIndex(zip: ZipInstance): ZipIndex {
  const exact = new Map<string, ZipFile>()
  const lower = new Map<string, ZipFile>()
  const files = zip.files
  for (const name of Object.keys(files)) {
    const file = files[name]
    if (!file || file.dir) continue
    const normalised = name.replace(/\\/g, '/').replace(/^\/+/, '')
    exact.set(normalised, file)
    const lowerName = normalised.toLowerCase()
    if (!lower.has(lowerName)) lower.set(lowerName, file)
  }
  return { exact, lower }
}

/** Collapse ".", ".." and duplicate slashes in an archive path. */
function normalizeZipPath(path: string): string {
  const parts: string[] = []
  for (const segment of path.replace(/\\/g, '/').split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  return parts.join('/')
}

function dirname(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx === -1 ? '' : path.slice(0, idx)
}

function safeDecodeUri(value: string): string {
  if (value.indexOf('%') === -1) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Resolve an href path relative to a directory inside the archive. */
function resolveHrefPath(baseDir: string, href: string): string {
  let path = href.replace(/\\/g, '/')
  const hashIdx = path.indexOf('#')
  if (hashIdx !== -1) path = path.slice(0, hashIdx)
  const queryIdx = path.indexOf('?')
  if (queryIdx !== -1) path = path.slice(0, queryIdx)
  path = safeDecodeUri(path)
  if (!path) return normalizeZipPath(baseDir)
  const joined = path.startsWith('/') ? path : baseDir ? `${baseDir}/${path}` : path
  return normalizeZipPath(joined)
}

const IMAGE_MEDIA_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

/** Supported image MIME type guessed from a path (OPF manifest metadata wins). */
function imageMediaTypeFromPath(path: string): string | undefined {
  const clean = path.replace(/[?#].*$/, '')
  const dot = clean.lastIndexOf('.')
  if (dot === -1) return undefined
  return normalizeImageMediaType(IMAGE_MEDIA_BY_EXTENSION[clean.slice(dot + 1).toLowerCase()])
}

/** Split an href into its path part and decoded fragment (without "#"). */
function splitHref(href: string): { path: string; fragment?: string } {
  const hashIdx = href.indexOf('#')
  if (hashIdx === -1) return { path: href }
  const path = href.slice(0, hashIdx)
  const rawFragment = href.slice(hashIdx + 1)
  if (!rawFragment) return { path }
  return { path, fragment: safeDecodeUri(rawFragment).trim() }
}

function lookupZipFile(index: ZipIndex, path: string): ZipFile | undefined {
  const normalised = normalizeZipPath(path)
  const decoded = safeDecodeUri(normalised)
  return (
    index.exact.get(normalised) ??
    index.exact.get(decoded) ??
    index.lower.get(normalised.toLowerCase()) ??
    index.lower.get(decoded.toLowerCase())
  )
}

async function readZipText(file: ZipFile, label: string): Promise<string> {
  try {
    return await file.async('string')
  } catch (error) {
    throw new ReaderError('parse-error', `无法解压 EPUB 内的文件：${label}`, { cause: error })
  }
}

// ---------------------------------------------------------------------------
// XHTML -> canonical blocks
// ---------------------------------------------------------------------------

interface ExtractedBlock {
  type: BlockType
  text: string
  level?: number
  inline?: InlineNode[]
  math?: MathSpec
  image?: ImageSpec
  table?: TableSpec
  list?: ListSpec
}

interface AnchorLoc {
  blockIndex: number
  delta: number
}

interface ExtractedDocument {
  blocks: ExtractedBlock[]
  anchors: Map<string, AnchorLoc>
}

/** Elements whose entire subtree never contributes readable text. */
const SKIP_TAGS = new Set([
  'head', 'title', 'meta', 'link', 'script', 'style', 'noscript', 'template', 'nav',
  'svg', 'math', 'canvas', 'iframe', 'object', 'embed', 'audio', 'video', 'source',
  'track', 'map', 'area', 'input', 'button', 'select', 'option', 'optgroup', 'textarea',
  'form', 'progress', 'meter', 'dialog', 'base', 'picture', 'col', 'colgroup',
])

/** Inline-only elements that carry no plain text of their own. */
const INLINE_SKIP_TAGS = new Set(['rt', 'rp', 'img', 'wbr', 'source', 'track', 'area', 'col', 'colgroup', 'picture'])

/** Tags that are laid out as blocks (used for spacing in flattened text). */
const BLOCK_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'ul', 'ol', 'menu', 'dir', 'li',
  'pre', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure',
  'figcaption', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'dl', 'dt', 'dd', 'hr',
  'address', 'center', 'details', 'summary', 'fieldset', 'legend', 'hgroup', 'form', 'nav',
])

/** Generic block containers: recurse into them and collect loose inline text. */
const CONTAINER_TAGS = new Set([
  'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'dl', 'dt', 'dd', 'address', 'center',
  'details', 'summary', 'fieldset', 'legend', 'hgroup', 'html', 'body', 'caption',
])

/** Structures inside a list item that become their own blocks. */
const LIST_NESTED = new Set(['ul', 'ol', 'menu', 'dir', 'pre', 'blockquote'])
/** Wrappers inside a list item that may hide nested lists / code / quotes. */
const LIST_EXTRA_CONTAINERS = new Set([
  'div', 'section', 'article', 'aside', 'figure', 'details', 'fieldset', 'center', 'td', 'th',
  'dd', 'dt', 'header', 'footer', 'main', 'li', 'table', 'tr', 'thead', 'tbody', 'tfoot', 'dl',
])

const EMPTY_STOP: Set<string> = new Set()

/** Flattened text that stops descending into `stop` tags (e.g. nested lists). */
function textExcluding(node: DomNode, stop: Set<string>): string {
  let out = ''
  for (const child of node.children ?? []) {
    if (child.type === 'text' || child.type === 'cdata') {
      out += rawNodeText(child)
      continue
    }
    if (!isElement(child)) continue
    const tag = localTag(child)
    if (stop.has(tag) || SKIP_TAGS.has(tag) || INLINE_SKIP_TAGS.has(tag)) continue
    if (tag === 'br') {
      out += ' '
      continue
    }
    const inner = textExcluding(child, stop)
    if (BLOCK_TAGS.has(tag)) out += ` ${inner} `
    else out += inner
  }
  return out
}

export interface ImageResolution {
  assetId: string
  mediaType: string
  width?: number
  height?: number
}

function extractDocument(
  xhtml: string,
  resolveImage?: (src: string) => ImageResolution | undefined,
): ExtractedDocument | null {
  const root = parseMarkup(xhtml, '正文文档')
  const blocks: ExtractedBlock[] = []
  const anchors = new Map<string, AnchorLoc>()
  const pending: string[] = []

  const emitBlock = (block: ExtractedBlock): void => {
    const blockIndex = blocks.length
    blocks.push(block)
    for (const id of pending) {
      if (id && !anchors.has(id)) anchors.set(id, { blockIndex, delta: 0 })
    }
    pending.length = 0
  }

  const emit = (type: BlockType, raw: string, level?: number): void => {
    const text = type === 'code' ? normalizeCodeText(raw) : collapseWhitespace(raw)
    if (!text) return
    emitBlock({ type, text, ...(level !== undefined ? { level } : {}) })
  }

  const emitInline = (type: BlockType, nodes: InlineNode[], extra: Partial<ExtractedBlock> = {}): void => {
    const normalized = normalizeInlineNodes(nodes)
    if (!normalized.text) return
    emitBlock({ type, text: normalized.text, inline: normalized.inline, ...extra })
  }

  const paragraphNodes = (nodes: InlineNode[]): { text: string; inline: InlineNode[] } =>
    normalizeInlineNodes(nodes)

  const emitParagraph = (quote: boolean, nodes: InlineNode[]): void => {
    const normalized = paragraphNodes(nodes)
    if (!normalized.text) return
    if (normalized.inline.length === 1) {
      const only = normalized.inline[0]!
      if (only.type === 'image') {
        emitBlock({ type: 'image', text: normalized.text, image: only.image })
        return
      }
      if (only.type === 'math' && only.math.display) {
        emitBlock({ type: 'math', text: normalized.text, math: only.math })
        return
      }
    }
    emitBlock({ type: quote ? 'quote' : 'paragraph', text: normalized.text, inline: normalized.inline })
  }

  const imageFromElement = (el: DomNode, src: string | undefined): InlineNode | undefined => {
    if (!src || !resolveImage) return undefined
    const resolved = resolveImage(src)
    if (!resolved) {
      const alt = collapseWhitespace(getAttr(el, 'alt') ?? getAttr(el, 'title') ?? '')
      return alt ? textNode(alt) : undefined
    }
    const alt = collapseWhitespace(getAttr(el, 'alt') ?? '')
    const title = collapseWhitespace(getAttr(el, 'title') ?? '')
    const text = alt || title || '[图片]'
    const spec: ImageSpec = {
      assetId: resolved.assetId,
      alt: alt || title || '[图片]',
      ...(title ? { title } : {}),
      ...(resolved.width !== undefined ? { width: resolved.width } : {}),
      ...(resolved.height !== undefined ? { height: resolved.height } : {}),
    }
    return { type: 'image', image: spec, text }
  }

  const svgImageFromElement = (el: DomNode): InlineNode | undefined => {
    const image = findFirst(el, 'image')
    if (!image) return undefined
    const href = getAttr(image, 'href') ?? getAttr(image, 'xlink:href') ?? getAttr(image, 'XLINK:HREF')
    return imageFromElement(image, href)
  }

  const mathFromElement = (el: DomNode): { spec: MathSpec; text: string } => {
    const display = (getAttr(el, 'display') ?? '').toLowerCase() === 'block'
      || (getAttr(el, 'mode') ?? '').toLowerCase() === 'display'
    const annotation = findFirst(el, 'annotation')
    const tex = annotation ? collapseWhitespace(rawTextOf(annotation)) : ''
    const alttext = collapseWhitespace(getAttr(el, 'alttext') ?? '')
    const source = collapseWhitespace(alttext || tex || rawTextOf(el) || '[公式]').slice(0, READER_LIMITS.maxMathChars) || '[公式]'
    const tree = sanitizeMathDom(el as never)
    const spec = mathSpecFromMathDom(el, source, display, tree)
    return { spec, text: source }
  }

  const inlineStyleMarks: Record<string, InlineMark> = {
    strong: 'strong', b: 'strong', em: 'emphasis', i: 'emphasis', code: 'code',
    del: 'del', s: 'del', strike: 'del', sup: 'sup', sub: 'sub',
  }

  const inlineFromDom = (
    node: DomNode,
    stop: Set<string> = EMPTY_STOP,
    marks: InlineMark[] = [],
    href?: string,
  ): InlineNode[] => {
    const out: InlineNode[] = []
    for (const child of node.children ?? []) {
      if (child.type === 'text' || child.type === 'cdata') {
        const raw = rawNodeText(child)
        if (raw) out.push(textNode(raw, marks, href))
        continue
      }
      if (!isElement(child)) continue
      const tag = localTag(child)
      if (stop.has(tag)) continue
      if (tag === 'img') {
        const image = imageFromElement(child, getAttr(child, 'src'))
        if (image) out.push(image)
        continue
      }
      if (tag === 'image') {
        const image = imageFromElement(child, getAttr(child, 'href') ?? getAttr(child, 'xlink:href'))
        if (image) out.push(image)
        continue
      }
      if (tag === 'picture') {
        const image = findFirst(child, 'img')
        const item = image ? imageFromElement(image, getAttr(image, 'src')) : undefined
        if (item) out.push(item)
        continue
      }
      if (tag === 'svg') {
        const image = svgImageFromElement(child)
        if (image) out.push(image)
        continue
      }
      if (tag === 'math') {
        const { spec, text } = mathFromElement(child)
        out.push({ type: 'math', math: spec, text })
        continue
      }
      if (SKIP_TAGS.has(tag) || INLINE_SKIP_TAGS.has(tag)) continue
      if (tag === 'br') {
        out.push(textNode(' ', marks, href))
        continue
      }
      if (tag === 'a') {
        const linkHref = getAttr(child, 'href')
        out.push(...inlineFromDom(child, stop, [...marks, 'link'], linkHref))
        continue
      }
      const styleMark = inlineStyleMarks[tag]
      if (styleMark) {
        out.push(...inlineFromDom(child, stop, [...marks, styleMark], href))
        continue
      }
      if (BLOCK_TAGS.has(tag)) {
        out.push(textNode(' ', marks, href))
        out.push(...inlineFromDom(child, stop, marks, href))
        out.push(textNode(' ', marks, href))
        continue
      }
      out.push(...inlineFromDom(child, stop, marks, href))
    }
    return out
  }

  const tableFromElement = (table: DomNode): void => {
    const rowElements: Array<{ tr: DomNode; head: boolean }> = []
    const collectRows = (node: DomNode, inHead: boolean): void => {
      for (const child of childElements(node)) {
        const tag = localTag(child)
        if (tag === 'tr') rowElements.push({ tr: child, head: inHead })
        else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') collectRows(child, inHead || tag === 'thead')
      }
    }
    collectRows(table, false)
    const collectedRows: Array<{ cells: string[]; head: boolean }> = []
    for (const { tr, head: inHead } of rowElements) {
      const cells: string[] = []
      let hasHeaderCell = false
      for (const cell of childElements(tr)) {
        const tag = localTag(cell)
        if (tag !== 'td' && tag !== 'th') continue
        if (tag === 'th') hasHeaderCell = true
        const text = paragraphNodes(inlineFromDom(cell)).text
        if (text) cells.push(text)
      }
      if (cells.length > 0) collectedRows.push({ cells, head: inHead || hasHeaderCell })
    }
    if (collectedRows.length === 0) return
    let headerRows = 0
    for (const row of collectedRows) {
      if (!row.head) break
      headerRows++
    }
    if (headerRows === 0) headerRows = 1
    const rows = collectedRows.map((row) => row.cells)
    const text = collapseWhitespace(rows.map(row => row.join(' ')).join(' '))
    if (!text) return
    const spec: TableSpec = { rows, headerRows }
    emitBlock({ type: 'table', text, table: spec })
  }

  const pushOwnAnchors = (el: DomNode): void => {
    const id = (getAttr(el, 'id') ?? getAttr(el, 'xml:id') ?? '').trim()
    if (id) pending.push(id)
    if (localTag(el) === 'a') {
      const name = (getAttr(el, 'name') ?? '').trim()
      if (name) pending.push(name)
    }
  }

  /** Record anchors of `el` and its element descendants (optionally stopping at block tags). */
  const pushAnchorSubtree = (el: DomNode, stopAt?: Set<string>): void => {
    if (!isElement(el)) return
    pushOwnAnchors(el)
    const tag = localTag(el)
    if (stopAt && stopAt.has(tag)) return
    for (const child of el.children ?? []) {
      if (isElement(child)) pushAnchorSubtree(child, stopAt)
    }
  }

  const pushListItemAnchors = (li: DomNode): void => {
    pushOwnAnchors(li)
    for (const child of li.children ?? []) {
      if (!isElement(child)) continue
      if (LIST_NESTED.has(localTag(child))) continue
      pushAnchorSubtree(child, LIST_NESTED)
    }
  }

  const rawInline = (node: DomNode, stop?: Set<string>): string => textExcluding(node, stop ?? EMPTY_STOP)
  const rawPre = (node: DomNode): string => {
    let out = ''
    for (const child of node.children ?? []) {
      if (child.type === 'text' || child.type === 'cdata') {
        out += rawNodeText(child)
        continue
      }
      if (!isElement(child)) continue
      const tag = localTag(child)
      if (SKIP_TAGS.has(tag) || INLINE_SKIP_TAGS.has(tag)) continue
      if (tag === 'br') {
        out += '\n'
        continue
      }
      out += rawPre(child)
    }
    return out
  }

  const isBlockBoundary = (tag: string): boolean => BLOCK_TAGS.has(tag) || tag === 'br'

  /** Is a direct-child <code> element a standalone code block (not inline code)? */
  const isStandaloneCode = (container: DomNode, targetIndex: number): boolean => {
    const children = container.children ?? []
    const target = children[targetIndex]
    if (!target || rawInline(target).trim().length === 0) return false
    for (let i = targetIndex - 1; i >= 0; i--) {
      const sibling = children[i]
      if (sibling.type === 'text' || sibling.type === 'cdata') {
        if (rawNodeText(sibling).trim().length > 0) return false
        continue
      }
      if (!isElement(sibling)) continue
      const tag = localTag(sibling)
      if (SKIP_TAGS.has(tag)) continue
      if (isBlockBoundary(tag)) break
      if (rawInline(sibling).trim().length > 0) return false
    }
    for (let i = targetIndex + 1; i < children.length; i++) {
      const sibling = children[i]
      if (sibling.type === 'text' || sibling.type === 'cdata') {
        if (rawNodeText(sibling).trim().length > 0) return false
        continue
      }
      if (!isElement(sibling)) continue
      const tag = localTag(sibling)
      if (SKIP_TAGS.has(tag)) continue
      if (isBlockBoundary(tag)) break
      if (rawInline(sibling).trim().length > 0) return false
    }
    return true
  }

  const emitOneListItem = (li: DomNode, quote: boolean, info: { ordered: boolean; depth: number; marker: string }): void => {
    pushListItemAnchors(li)
    // One list-item block per <li>: its own text only; nested lists emit their
    // own items afterwards, so nested text is never collected twice.
    emitInline(quote ? 'quote' : 'list-item', inlineFromDom(li, LIST_NESTED), { list: info })
    emitListItemExtras(li, quote, info.depth)
  }

  const emitListItemExtras = (node: DomNode, quote: boolean, depth: number): void => {
    for (const child of childElements(node)) {
      const tag = localTag(child)
      const nestedList = tag === 'ul' || tag === 'ol' || tag === 'menu' || tag === 'dir'
      if (!nestedList && SKIP_TAGS.has(tag)) continue
      if (nestedList) {
        pushOwnAnchors(child)
        emitList(child, quote, depth + 1)
      } else if (tag === 'pre') {
        pushAnchorSubtree(child)
        emit('code', rawPre(child))
      } else if (tag === 'blockquote') {
        pushOwnAnchors(child)
        walkChildren(child, true)
      } else if (LIST_EXTRA_CONTAINERS.has(tag)) {
        emitListItemExtras(child, quote, depth)
      }
    }
  }

  const emitList = (list: DomNode, quote: boolean, depth: number): void => {
    const ordered = localTag(list) === 'ol'
    const rawStart = Number(getAttr(list, 'start') ?? '1')
    const start = Number.isFinite(rawStart) && rawStart >= 1 ? Math.floor(rawStart) : 1
    let itemIndex = 0
    for (const child of childElements(list)) {
      const tag = localTag(child)
      if (tag === 'li') {
        const marker = ordered ? `${start + itemIndex}.` : '•'
        emitOneListItem(child, quote, { ordered, depth, marker })
        itemIndex++
      } else if (tag === 'ul' || tag === 'ol' || tag === 'menu' || tag === 'dir') {
        pushOwnAnchors(child)
        emitList(child, quote, depth + 1)
      }
    }
  }

  /**
   * Walk the children of a block container. Runs of inline content are
   * flushed as one paragraph (or quote inside blockquotes); block children are
   * handled by their own branch and never also contribute to the inline run.
   */
  const walkChildren = (container: DomNode, quote: boolean): void => {
    let inlineParts: InlineNode[] = []
    const flushInline = (): void => {
      if (inlineParts.length === 0) return
      const nodes = inlineParts
      inlineParts = []
      emitParagraph(quote, nodes)
    }
    const children = container.children ?? []
    for (let ci = 0; ci < children.length; ci++) {
      const child = children[ci]
      if (child.type === 'text' || child.type === 'cdata') {
        inlineParts.push(textNode(rawNodeText(child)))
        continue
      }
      if (!isElement(child)) continue
      const tag = localTag(child)
      const richTag = tag === 'img' || tag === 'image' || tag === 'picture' || tag === 'svg' || tag === 'math'
      if (!richTag && SKIP_TAGS.has(tag)) continue
      switch (tag) {
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6': {
          flushInline()
          pushAnchorSubtree(child)
          emitInline('heading', inlineFromDom(child), { level: Number(tag.charAt(1)) })
          break
        }
        case 'p': {
          flushInline()
          pushAnchorSubtree(child)
          emitParagraph(quote, inlineFromDom(child))
          break
        }
        case 'blockquote': {
          flushInline()
          pushOwnAnchors(child)
          walkChildren(child, true)
          break
        }
        case 'ul':
        case 'ol':
        case 'menu':
        case 'dir': {
          flushInline()
          pushOwnAnchors(child)
          emitList(child, quote, 1)
          break
        }
        case 'li': {
          // Stray <li> outside a list: still emit a list item.
          flushInline()
          emitOneListItem(child, quote, { ordered: false, depth: 1, marker: '•' })
          break
        }
        case 'pre': {
          flushInline()
          pushAnchorSubtree(child)
          emit('code', rawPre(child))
          break
        }
        case 'code': {
          if (isStandaloneCode(container, ci)) {
            flushInline()
            pushAnchorSubtree(child)
            emit('code', rawPre(child))
          } else {
            pushAnchorSubtree(child)
            inlineParts.push(...inlineFromDom(child))
          }
          break
        }
        case 'br': {
          inlineParts.push(textNode(' '))
          break
        }
        case 'hr': {
          flushInline()
          break
        }
        case 'img':
        case 'image':
        case 'picture':
        case 'svg': {
          flushInline()
          pushAnchorSubtree(child)
          const node = tag === 'img' || tag === 'image'
            ? imageFromElement(child, getAttr(child, 'src') ?? getAttr(child, 'href') ?? getAttr(child, 'xlink:href'))
            : tag === 'picture'
              ? (() => { const img = findFirst(child, 'img'); return img ? imageFromElement(img, getAttr(img, 'src')) : undefined })()
              : svgImageFromElement(child)
          if (node && node.type === 'image') {
            emitBlock({ type: 'image', text: node.text, image: node.image })
          } else if (node) {
            emitParagraph(quote, [node])
          }
          break
        }
        case 'math': {
          flushInline()
          pushAnchorSubtree(child)
          const { spec, text } = mathFromElement(child)
          emitBlock({ type: 'math', text, math: spec })
          break
        }
        case 'table': {
          flushInline()
          pushOwnAnchors(child)
          tableFromElement(child)
          break
        }
        case 'wbr':
        case 'rt':
        case 'rp': {
          break
        }
        default: {
          if (CONTAINER_TAGS.has(tag)) {
            flushInline()
            pushOwnAnchors(child)
            walkChildren(child, quote)
          } else {
            // Inline (em, strong, a, span, code, ...) or unknown element:
            // appended to the current paragraph, anchors map to that block.
            pushAnchorSubtree(child)
            inlineParts.push(...inlineFromDom(child))
          }
          break
        }
      }
    }
    flushInline()
  }

  const body = findFirst(root, 'body')
  if (body) {
    pushOwnAnchors(body)
    walkChildren(body, false)
  } else {
    walkChildren(root, false)
  }
  if (blocks.length === 0) return null
  return { blocks, anchors }
}

// ---------------------------------------------------------------------------
// Navigation document (EPUB3 nav) and NCX (EPUB2) parsing
// ---------------------------------------------------------------------------

function hasToken(value: string | undefined, token: string): boolean {
  if (!value) return false
  return value.toLowerCase().split(/\s+/).includes(token)
}

/** epub:type value of a nav element (namespace prefix agnostic). */
function navType(el: DomNode): string | undefined {
  const attribs = el.attribs
  if (!attribs) return undefined
  let fallback: string | undefined
  for (const key of Object.keys(attribs)) {
    const lower = key.toLowerCase()
    if (lower === 'epub:type' || lower.endsWith(':type')) return attribs[key]
    if (lower === 'type') fallback = attribs[key]
  }
  return fallback
}

/** First <a> below a nav <li> that is not inside a nested list. */
function findLabelAnchor(node: DomNode): DomNode | undefined {
  for (const child of childElements(node)) {
    const tag = localTag(child)
    if (tag === 'ol' || tag === 'ul' || tag === 'menu') continue
    if (tag === 'a') return child
    const nested = findLabelAnchor(child)
    if (nested) return nested
  }
  return undefined
}

function findFirstLink(node: DomNode): DomNode | undefined {
  for (const child of childElements(node)) {
    if (localTag(child) === 'a' && (getAttr(child, 'href') ?? '').trim() !== '') return child
    const nested = findFirstLink(child)
    if (nested) return nested
  }
  return undefined
}

/** Nested <ol>/<ul> lists belonging to a nav <li> (possibly inside wrappers). */
function collectNestedLists(node: DomNode, out: DomNode[]): void {
  for (const child of childElements(node)) {
    const tag = localTag(child)
    if (tag === 'ol' || tag === 'ul' || tag === 'menu') {
      out.push(child)
      continue
    }
    if (tag === 'a') continue
    collectNestedLists(child, out)
  }
}

const NAV_STOP = new Set(['ol', 'ul', 'menu'])

function collectNavLinks(root: DomNode, basePath: string): RawTocLink[] {
  const links: RawTocLink[] = []
  const navs = findAll(root, 'nav')
  let listRoot: DomNode | undefined
  const looksLikeToc = (nav: DomNode): boolean => {
    if (hasToken(navType(nav), 'toc')) return true
    if (hasToken(getAttr(nav, 'role'), 'doc-toc')) return true
    const id = (getAttr(nav, 'id') ?? '').toLowerCase()
    return id === 'toc' || id === 'toc-nav' || id === 'table-of-contents'
  }
  const tocNav = navs.find(looksLikeToc)
  if (tocNav) {
    listRoot =
      childElements(tocNav).find((c) => localTag(c) === 'ol' || localTag(c) === 'ul') ??
      findFirst(tocNav, 'ol') ??
      findFirst(tocNav, 'ul')
  } else if (navs.length > 0) {
    listRoot = childElements(navs[0]).find((c) => localTag(c) === 'ol' || localTag(c) === 'ul') ?? findFirst(navs[0], 'ol')
  } else {
    listRoot = localTag(root) === 'ol' ? root : findFirst(root, 'ol')
  }
  if (!listRoot) return links

  const parseList = (listEl: DomNode, level: number): void => {
    for (const li of childElements(listEl)) {
      if (localTag(li) !== 'li') continue
      const anchor = findLabelAnchor(li)
      let title = anchor ? collapseWhitespace(rawTextOf(anchor)) : ''
      if (!title) title = collapseWhitespace(textExcluding(li, NAV_STOP))
      const href = anchor ? (getAttr(anchor, 'href') ?? '').trim() : ''
      if (title && href) {
        links.push({ title, level, href, basePath })
      } else if (title) {
        // A heading without its own link: point it at the first nested link.
        const nested = findFirstLink(li)
        const nestedHref = nested ? (getAttr(nested, 'href') ?? '').trim() : ''
        if (nestedHref) links.push({ title, level, href: nestedHref, basePath })
      }
      const nestedLists: DomNode[] = []
      collectNestedLists(li, nestedLists)
      for (const nestedList of nestedLists) parseList(nestedList, level + 1)
    }
  }

  parseList(listRoot, 1)
  return links
}

function collectNcxLinks(root: DomNode, basePath: string): RawTocLink[] {
  const links: RawTocLink[] = []
  const navMap = localTag(root) === 'navmap' ? root : findFirst(root, 'navmap')
  if (!navMap) return links
  const walkPoints = (parent: DomNode, level: number): void => {
    for (const point of childElements(parent)) {
      if (localTag(point) !== 'navpoint') continue
      const labelEl = firstChild(point, 'navlabel')
      const textEl = labelEl ? (firstChild(labelEl, 'text') ?? findFirst(labelEl, 'text')) : undefined
      const title = collapseWhitespace(textEl ? rawTextOf(textEl) : '')
      const contentEl = firstChild(point, 'content')
      const src = (getAttr(contentEl, 'src') ?? '').trim()
      if (title && src) links.push({ title, level, href: src, basePath })
      walkPoints(point, level + 1)
    }
  }
  walkPoints(navMap, 1)
  return links
}

// ---------------------------------------------------------------------------
// EPUB parsing
// ---------------------------------------------------------------------------

interface ChapterRuntime {
  chapter: Chapter
  anchors: Map<string, number>
  /** First TOC label pointing at this document (fallback chapter title). */
  label?: string
}

function isContentDocument(item: ManifestItem): boolean {
  const mediaType = item.mediaType
  if (mediaType) {
    return (
      mediaType === 'application/xhtml+xml' ||
      mediaType === 'text/html' ||
      mediaType === 'application/html' ||
      mediaType === 'text/x-oeb1-document' ||
      mediaType.includes('xhtml')
    )
  }
  return /\.(xhtml|html|htm)$/i.test(item.path)
}

type PendingAssetSource =
  | { kind: 'file'; file: ZipFile }
  | { kind: 'data'; data: Uint8Array; width?: number; height?: number }

interface PendingAsset {
  /** Id written into ImageSpec while the spine is being parsed. */
  provisionalId: string
  mediaType: string
  source: PendingAssetSource
}

async function parseEpub(
  zip: ZipInstance,
  input: EpubBookInput,
  options?: CreateBookOptions,
): Promise<{ book: Book; assets: ExtractedAsset[] }> {
  const index = buildZipIndex(zip)

  // --- container.xml -> OPF path ------------------------------------------
  const containerFile = lookupZipFile(index, 'META-INF/container.xml')
  if (!containerFile) throw new ReaderError('parse-error', 'EPUB 缺少 META-INF/container.xml，无法定位内容清单')
  const containerXml = await readZipText(containerFile, 'META-INF/container.xml')
  const containerRoot = parseMarkup(containerXml, 'META-INF/container.xml')
  let opfPath = ''
  for (const rootfile of findAll(containerRoot, 'rootfile')) {
    const fullPath = (getAttr(rootfile, 'full-path') ?? '').trim()
    if (fullPath) {
      opfPath = resolveHrefPath('', fullPath)
      break
    }
  }
  if (!opfPath) throw new ReaderError('parse-error', 'EPUB 的 container.xml 未声明 OPF 文件（缺少 rootfile full-path）')
  const opfFile = lookupZipFile(index, opfPath)
  if (!opfFile) throw new ReaderError('parse-error', `EPUB 缺少 OPF 文件：${opfPath}`)
  const opfXml = await readZipText(opfFile, opfPath)
  const opfRoot = parseMarkup(opfXml, opfPath)
  const pkg = localTag(opfRoot) === 'package' ? opfRoot : findFirst(opfRoot, 'package')
  if (!pkg) throw new ReaderError('parse-error', 'OPF 文件缺少 package 元素')
  const opfDir = dirname(opfPath)

  // --- metadata ------------------------------------------------------------
  const metadata = firstChild(pkg, 'metadata') ?? findFirst(pkg, 'metadata')
  const metaChildren = metadata ? childElements(metadata) : []
  const dcTitle =
    metaChildren
      .filter((el) => localTag(el) === 'title')
      .map((el) => collapseWhitespace(rawTextOf(el)))
      .find((text) => text.length > 0) ?? ''
  const authors = metaChildren
    .filter((el) => localTag(el) === 'creator')
    .map((el) => collapseWhitespace(rawTextOf(el)))
    .filter((text) => text.length > 0)
  const author = authors.length > 0 ? authors.join(', ') : undefined

  // --- manifest ------------------------------------------------------------
  const manifestEl = firstChild(pkg, 'manifest')
  if (!manifestEl) throw new ReaderError('parse-error', 'OPF 文件缺少 manifest')
  const manifest = new Map<string, ManifestItem>()
  for (const el of childElements(manifestEl)) {
    if (localTag(el) !== 'item') continue
    const id = (getAttr(el, 'id') ?? '').trim()
    const href = (getAttr(el, 'href') ?? '').trim()
    if (!id || !href) continue
    const mediaType = (getAttr(el, 'media-type') ?? '').trim().toLowerCase()
    const properties = (getAttr(el, 'properties') ?? '').split(/\s+/).filter(Boolean)
    manifest.set(id, { id, href, path: resolveHrefPath(opfDir, href), mediaType, properties })
  }
  if (manifest.size === 0) throw new ReaderError('parse-error', 'OPF 的 manifest 为空，没有可读内容')

  // --- image assets referenced by spine documents --------------------------
  // References are collected synchronously while extracting XHTML; bytes are
  // only read afterwards for assets that survive into a readable chapter, so
  // unreferenced or oversized manifest images never cost memory.
  const manifestImages = new Map<string, ManifestItem>()
  for (const item of manifest.values()) {
    if (normalizeImageMediaType(item.mediaType)) manifestImages.set(item.path.toLowerCase(), item)
  }
  const pendingAssets: PendingAsset[] = []
  const pendingByKey = new Map<string, PendingAsset>()
  const registerPendingAsset = (key: string, mediaType: string, source: PendingAssetSource): ImageResolution => {
    let pending = pendingByKey.get(key)
    if (!pending) {
      pending = { provisionalId: `asset-${pendingAssets.length + 1}`, mediaType, source }
      pendingByKey.set(key, pending)
      pendingAssets.push(pending)
    }
    return { assetId: pending.provisionalId, mediaType: pending.mediaType }
  }
  const createImageResolver = (documentPath: string): ((src: string) => ImageResolution | undefined) => {
    const documentDir = dirname(documentPath)
    return (rawSrc: string): ImageResolution | undefined => {
      const src = rawSrc.trim()
      if (!src) return undefined
      if (/^data:/i.test(src)) {
        const decoded = decodeImageDataUri(src)
        if (!decoded || decoded.data.byteLength === 0 || decoded.data.byteLength > READER_LIMITS.maxAssetBytes) return undefined
        return registerPendingAsset(`data:${src}`, decoded.mediaType, {
          kind: 'data',
          data: decoded.data,
          ...(decoded.width !== undefined ? { width: decoded.width } : {}),
          ...(decoded.height !== undefined ? { height: decoded.height } : {}),
        })
      }
      // External URLs and non-archive schemes are never fetched by the core.
      if (src.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) return undefined
      const assetPath = resolveHrefPath(documentDir, src)
      if (!assetPath) return undefined
      const file = lookupZipFile(index, assetPath)
      if (!file) return undefined
      const manifestItem = manifestImages.get(assetPath.toLowerCase())
      const mediaType = normalizeImageMediaType(manifestItem?.mediaType) ?? imageMediaTypeFromPath(assetPath)
      if (!mediaType) return undefined
      return registerPendingAsset(`file:${assetPath.toLowerCase()}`, mediaType, { kind: 'file', file })
    }
  }

  // --- spine ---------------------------------------------------------------
  const spineEl = firstChild(pkg, 'spine')
  if (!spineEl) throw new ReaderError('parse-error', 'OPF 文件缺少 spine')
  const itemrefs = childElements(spineEl).filter((el) => localTag(el) === 'itemref')
  if (itemrefs.length === 0) throw new ReaderError('parse-error', 'EPUB 的 spine 为空，没有正文条目')

  // --- spine documents -> chapters (in reading order) ----------------------
  const runtimes: ChapterRuntime[] = []
  const byPath = new Map<string, ChapterRuntime>()
  for (const itemref of itemrefs) {
    const linear = (getAttr(itemref, 'linear') ?? 'yes').trim().toLowerCase()
    if (linear === 'no') continue
    const idref = (getAttr(itemref, 'idref') ?? '').trim()
    if (!idref) continue
    const item = manifest.get(idref)
    if (!item || !isContentDocument(item)) continue
    const file = lookupZipFile(index, item.path)
    if (!file) continue // referenced but absent from the archive: skip
    const xhtml = await readZipText(file, item.href)
    const extracted = extractDocument(xhtml, createImageResolver(item.path))
    if (!extracted || extracted.blocks.length === 0) continue // drop empty documents

    const blocks: ChapterBlock[] = extracted.blocks.map((block, i) => ({
      index: i,
      type: block.type,
      text: block.text,
      ...(block.level !== undefined ? { level: block.level } : {}),
      ...(block.inline !== undefined ? { inline: block.inline } : {}),
      ...(block.math !== undefined ? { math: block.math } : {}),
      ...(block.image !== undefined ? { image: block.image } : {}),
      ...(block.table !== undefined ? { table: block.table } : {}),
      ...(block.list !== undefined ? { list: block.list } : {}),
    }))
    const blockStarts: number[] = new Array(blocks.length)
    let offset = 0
    for (let i = 0; i < blocks.length; i++) {
      blockStarts[i] = offset
      offset += blocks[i].text.length + 2
    }
    const text = blocks.map((block) => block.text).join('\n\n')
    const anchors = new Map<string, number>()
    for (const [id, loc] of extracted.anchors) {
      const blockStart = blockStarts[loc.blockIndex]
      if (blockStart !== undefined) anchors.set(id, blockStart + loc.delta)
    }
    const chapterIndex = runtimes.length
    const chapter: Chapter = {
      index: chapterIndex,
      id: `sec-${chapterIndex}`,
      title: '',
      href: item.href,
      text,
      blocks,
    }
    const runtime: ChapterRuntime = { chapter, anchors }
    runtimes.push(runtime)
    byPath.set(item.path.toLowerCase(), runtime)
  }
  if (runtimes.length === 0) throw new ReaderError('parse-error', 'EPUB 中没有可读的正文内容（spine 条目缺失或全部为空）')

  // --- read and validate referenced assets, then fill in dimensions ---------
  const referencedAssetIds = new Set<string>()
  for (const runtime of runtimes) {
    for (const block of runtime.chapter.blocks) {
      if (block.image) referencedAssetIds.add(block.image.assetId)
      for (const node of block.inline ?? []) {
        if (node.type === 'image') referencedAssetIds.add(node.image.assetId)
      }
    }
  }
  const extractedAssets: ExtractedAsset[] = []
  const finalAssetIds = new Map<string, string>()
  const assetDimensions = new Map<string, { width?: number; height?: number }>()
  let totalAssetBytes = 0
  for (const pending of pendingAssets) {
    if (!referencedAssetIds.has(pending.provisionalId)) continue
    let data: Uint8Array
    let width: number | undefined
    let height: number | undefined
    if (pending.source.kind === 'data') {
      data = pending.source.data
      width = pending.source.width
      height = pending.source.height
    } else {
      try {
        data = await pending.source.file.async('uint8array')
      } catch {
        continue // unreadable archive entry: skip the image and keep its alt text
      }
      const dims = imageDimensions(data, pending.mediaType)
      width = dims.width
      height = dims.height
    }
    // Per-image and per-book caps: over-limit assets are skipped, never fatal.
    if (data.byteLength === 0 || data.byteLength > READER_LIMITS.maxAssetBytes) continue
    if (totalAssetBytes + data.byteLength > READER_LIMITS.maxBookAssetBytes) continue
    totalAssetBytes += data.byteLength
    const id = `asset-${extractedAssets.length + 1}`
    finalAssetIds.set(pending.provisionalId, id)
    assetDimensions.set(pending.provisionalId, { width, height })
    extractedAssets.push({
      id,
      mediaType: pending.mediaType,
      data,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    })
  }

  /** Renumber an ImageSpec to its final asset id, backfilling intrinsic size. */
  const applyAsset = (spec: ImageSpec): boolean => {
    const finalId = finalAssetIds.get(spec.assetId)
    const dims = assetDimensions.get(spec.assetId)
    if (!finalId || !dims) return false
    spec.assetId = finalId
    delete spec.width
    delete spec.height
    if (dims.width !== undefined) spec.width = dims.width
    if (dims.height !== undefined) spec.height = dims.height
    return true
  }

  for (const runtime of runtimes) {
    for (const block of runtime.chapter.blocks) {
      if (block.image && !applyAsset(block.image)) {
        // Skipped/over-limit asset: keep the alt text as a normal paragraph.
        delete block.image
        block.type = 'paragraph'
        block.inline = [textNode(block.text)]
      }
      if (!block.inline) continue
      let replaced = false
      const inline: InlineNode[] = []
      for (const node of block.inline) {
        if (node.type !== 'image') {
          inline.push(node)
          continue
        }
        if (applyAsset(node.image)) inline.push(node)
        else {
          inline.push(textNode(node.text))
          replaced = true
        }
      }
      if (replaced) block.inline = inline
    }
  }

  // --- navigation / NCX sources -------------------------------------------
  const navItem = Array.from(manifest.values()).find((item) => item.properties.includes('nav'))
  let navLinks: RawTocLink[] = []
  if (navItem) {
    const navFile = lookupZipFile(index, navItem.path)
    if (navFile) {
      const navXml = await readZipText(navFile, navItem.href)
      navLinks = collectNavLinks(parseMarkup(navXml, navItem.href), navItem.path)
    }
  }

  let ncxItem: ManifestItem | undefined
  const tocAttr = (getAttr(spineEl, 'toc') ?? '').trim()
  if (tocAttr) ncxItem = manifest.get(tocAttr)
  if (!ncxItem) {
    ncxItem = Array.from(manifest.values()).find((item) => item.mediaType === 'application/x-dtbncx+xml' || /\.ncx$/i.test(item.path))
  }
  let ncxLinksLoaded = false
  let ncxLinks: RawTocLink[] = []
  const loadNcxLinks = async (): Promise<RawTocLink[]> => {
    if (ncxLinksLoaded) return ncxLinks
    ncxLinksLoaded = true
    if (!ncxItem) return ncxLinks
    const ncxFile = lookupZipFile(index, ncxItem.path)
    if (!ncxFile) return ncxLinks
    const ncxXml = await readZipText(ncxFile, ncxItem.href)
    ncxLinks = collectNcxLinks(parseMarkup(ncxXml, ncxItem.href), ncxItem.path)
    return ncxLinks
  }

  const resolveLinks = (links: RawTocLink[]): RawTocEntry[] => {
    const out: RawTocEntry[] = []
    for (const link of links) {
      const href = link.href.trim()
      if (!href) continue
      const { path: pathPart, fragment } = splitHref(href)
      let targetPath: string
      if (pathPart === '') {
        // Same-document reference: relative to the nav/NCX document itself.
        targetPath = normalizeZipPath(link.basePath)
      } else {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(pathPart)) continue // external scheme
        targetPath = resolveHrefPath(dirname(link.basePath), pathPart)
      }
      const target = byPath.get(targetPath.toLowerCase())
      if (!target) continue // TOC entry points at a non-spine or missing document
      let offset = 0
      if (fragment) {
        const found = target.anchors.get(fragment) ?? target.anchors.get(fragment.trim())
        if (found !== undefined) offset = found
      }
      const ci = target.chapter.index
      out.push({
        title: link.title,
        level: Math.max(1, link.level),
        chapterIndex: ci,
        offset,
        ...(fragment ? { anchor: fragment } : {}),
      })
      if (!target.label) target.label = link.title
    }
    return out
  }

  let tocRaw = resolveLinks(navLinks)
  if (tocRaw.length === 0 && ncxItem) {
    tocRaw = resolveLinks(await loadNcxLinks())
  }

  // Promote the shallowest surviving level to 1 (e.g. when top-level entries
  // were skipped because they pointed at nonexistent spine items).
  if (tocRaw.length > 0) {
    let minLevel = Number.POSITIVE_INFINITY
    for (const entry of tocRaw) if (entry.level < minLevel) minLevel = entry.level
    if (Number.isFinite(minLevel) && minLevel > 1) {
      for (const entry of tocRaw) entry.level = entry.level - minLevel + 1
    }
  }

  // --- chapter titles ------------------------------------------------------
  for (const runtime of runtimes) {
    const blocks = runtime.chapter.blocks
    const mainHeading =
      blocks.find((block) => block.type === 'heading' && block.level === 1) ??
      blocks.find((block) => block.type === 'heading')
    runtime.chapter.title = mainHeading?.text || runtime.label || `第 ${runtime.chapter.index + 1} 章`
  }

  // --- guarantee at least one TOC entry per chapter ------------------------
  const covered = new Set<number>()
  for (const entry of tocRaw) covered.add(entry.chapterIndex)
  for (const runtime of runtimes) {
    const ci = runtime.chapter.index
    if (!covered.has(ci)) {
      tocRaw.push({ title: runtime.chapter.title, level: 1, chapterIndex: ci, offset: 0 })
      covered.add(ci)
    }
  }

  const providedTitle = typeof input.title === 'string' ? input.title.trim() : ''
  const title = providedTitle || dcTitle || runtimes[0].chapter.title || input.sourceName

  const book = assembleBook({
    id: input.id,
    title,
    ...(author ? { author } : {}),
    format: 'epub',
    sourceName: input.sourceName,
    addedAt: input.addedAt,
    chapters: runtimes.map((runtime) => runtime.chapter),
    toc: tocRaw,
    charsPerPage: options?.charsPerPage,
  })
  if (extractedAssets.length > 0) book.assets = extractedAssets.map(assetMetaOf)
  return { book, assets: extractedAssets }
}

/**
 * Parse an EPUB (2 or 3) archive into a fully paginated Book plus its
 * referenced image assets (binary bytes keyed by stable `asset-N` ids).
 * Invalid ZIP archives, missing container.xml/OPF, unusable manifests/spines
 * and books without a single readable paragraph throw ReaderError('parse-error').
 */
export async function createEpubBookWithAssets(
  input: EpubBookInput,
  options?: CreateBookOptions,
): Promise<{ book: Book; assets: ExtractedAsset[] }> {
  const data = input?.data
  if (!(data instanceof Uint8Array) || data.byteLength === 0) {
    throw new ReaderError('parse-error', 'EPUB 数据为空或不是有效的字节数组')
  }
  let zip: ZipInstance
  try {
    zip = await JSZip.loadAsync(data)
  } catch (error) {
    throw new ReaderError('parse-error', '无法读取 EPUB：文件不是有效的 ZIP 归档', { cause: error })
  }
  try {
    return await parseEpub(zip, input, options)
  } catch (error) {
    if (error instanceof ReaderError) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new ReaderError('parse-error', `EPUB 解析失败：${detail}`, { cause: error })
  }
}

/** Parse an EPUB into a Book; image bytes are returned separately by {@link createEpubBookWithAssets}. */
export async function createEpubBook(input: EpubBookInput, options?: CreateBookOptions): Promise<Book> {
  return (await createEpubBookWithAssets(input, options)).book
}
