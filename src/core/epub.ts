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
import type { BlockType, Book, Chapter, ChapterBlock } from '../shared/contracts.ts'
import { assembleBook, type CreateBookOptions, type RawTocEntry } from './assemble.ts'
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

function extractDocument(xhtml: string): ExtractedDocument | null {
  const root = parseMarkup(xhtml, '正文文档')
  const blocks: ExtractedBlock[] = []
  const anchors = new Map<string, AnchorLoc>()
  const pending: string[] = []

  const emit = (type: BlockType, raw: string, level?: number): void => {
    const text = type === 'code' ? normalizeCodeText(raw) : collapseWhitespace(raw)
    if (!text) return
    const blockIndex = blocks.length
    if (level !== undefined) blocks.push({ type, text, level })
    else blocks.push({ type, text })
    for (const id of pending) {
      if (id && !anchors.has(id)) anchors.set(id, { blockIndex, delta: 0 })
    }
    pending.length = 0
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

  const emitOneListItem = (li: DomNode, quote: boolean): void => {
    pushListItemAnchors(li)
    // One list-item block per <li>: its own text only; nested lists emit their
    // own items afterwards, so nested text is never collected twice.
    emit(quote ? 'quote' : 'list-item', rawInline(li, LIST_NESTED))
    emitListItemExtras(li, quote)
  }

  const emitListItemExtras = (node: DomNode, quote: boolean): void => {
    for (const child of childElements(node)) {
      const tag = localTag(child)
      if (SKIP_TAGS.has(tag)) continue
      if (tag === 'ul' || tag === 'ol' || tag === 'menu' || tag === 'dir') {
        pushOwnAnchors(child)
        emitList(child, quote)
      } else if (tag === 'pre') {
        pushAnchorSubtree(child)
        emit('code', rawPre(child))
      } else if (tag === 'blockquote') {
        pushOwnAnchors(child)
        walkChildren(child, true)
      } else if (LIST_EXTRA_CONTAINERS.has(tag)) {
        emitListItemExtras(child, quote)
      }
    }
  }

  const emitList = (list: DomNode, quote: boolean): void => {
    for (const child of childElements(list)) {
      const tag = localTag(child)
      if (tag === 'li') {
        emitOneListItem(child, quote)
      } else if (tag === 'ul' || tag === 'ol' || tag === 'menu' || tag === 'dir') {
        pushOwnAnchors(child)
        emitList(child, quote)
      }
    }
  }

  /**
   * Walk the children of a block container. Runs of inline content are
   * flushed as one paragraph (or quote inside blockquotes); block children are
   * handled by their own branch and never also contribute to the inline run.
   */
  const walkChildren = (container: DomNode, quote: boolean): void => {
    let inlineParts: string[] = []
    const flushInline = (): void => {
      if (inlineParts.length === 0) return
      const raw = inlineParts.join('')
      inlineParts = []
      emit(quote ? 'quote' : 'paragraph', raw)
    }
    const children = container.children ?? []
    for (let ci = 0; ci < children.length; ci++) {
      const child = children[ci]
      if (child.type === 'text' || child.type === 'cdata') {
        inlineParts.push(rawNodeText(child))
        continue
      }
      if (!isElement(child)) continue
      const tag = localTag(child)
      if (SKIP_TAGS.has(tag)) continue
      switch (tag) {
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6': {
          flushInline()
          pushAnchorSubtree(child)
          emit('heading', rawInline(child), Number(tag.charAt(1)))
          break
        }
        case 'p': {
          flushInline()
          pushAnchorSubtree(child)
          emit(quote ? 'quote' : 'paragraph', rawInline(child))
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
          emitList(child, quote)
          break
        }
        case 'li': {
          // Stray <li> outside a list: still emit a list item.
          flushInline()
          emitOneListItem(child, quote)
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
            inlineParts.push(rawInline(child))
          }
          break
        }
        case 'br': {
          inlineParts.push(' ')
          break
        }
        case 'hr': {
          flushInline()
          break
        }
        case 'img':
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
            inlineParts.push(rawInline(child))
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

async function parseEpub(zip: ZipInstance, input: EpubBookInput, options?: CreateBookOptions): Promise<Book> {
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
    const extracted = extractDocument(xhtml)
    if (!extracted || extracted.blocks.length === 0) continue // drop empty documents

    const blocks: ChapterBlock[] = extracted.blocks.map((block, i) =>
      block.level !== undefined ? { index: i, type: block.type, text: block.text, level: block.level } : { index: i, type: block.type, text: block.text },
    )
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

  return assembleBook({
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
}

/**
 * Parse an EPUB (2 or 3) archive into a fully paginated Book.
 * Invalid ZIP archives, missing container.xml/OPF, unusable manifests/spines
 * and books without a single readable paragraph throw ReaderError('parse-error').
 */
export async function createEpubBook(input: EpubBookInput, options?: CreateBookOptions): Promise<Book> {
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
