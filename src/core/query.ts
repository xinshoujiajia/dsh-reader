/**
 * Read-only queries over a Book. Every function is pure and never mutates the
 * book it is given. Invalid caller input is reported through ReaderError with
 * a stable `code`.
 */
import type { Book, BookSummary, Page, ResolvedRange, TocEntry } from '../shared/contracts.ts'
import { READER_LIMITS } from '../shared/contracts.ts'
import { ReaderError } from './errors.ts'
import { findChapterPageRange } from './paginate.ts'
import { clamp, foldCasePreserveLength, isHighSurrogate, isLowSurrogate } from './text.ts'

const DEFAULT_SEARCH_LIMIT = 10

export interface PageView {
  page: Page
  chapterTitle: string
  /** Whole-book fraction in (0, 1]: (pageIndex + 1) / pages.length. */
  progress: number
  chapterFirstPage: number
  chapterLastPage: number
}

export interface ChapterView {
  chapterIndex: number
  chapterTitle: string
  /** Requested offset, normalised to an integer (default 0). */
  offset: number
  /** Clamped start offset actually used: clamp(offset, 0, totalChars). */
  start: number
  /** Exclusive end offset: start + text.length. */
  end: number
  totalChars: number
  text: string
  /** True when text remains after `end`. */
  truncated: boolean
  chapterFirstPage: number
  chapterLastPage: number
}

export interface SearchHit {
  chapterIndex: number
  chapterTitle: string
  /** Inclusive UTF-16 start offset of the match in chapter.text. */
  start: number
  /** Exclusive UTF-16 end offset of the match in chapter.text. */
  end: number
  /** Global page containing `start`. */
  pageIndex: number
  snippet: string
}

export interface RangeInput {
  bookId?: string
  chapterIndex: number
  start: number
  end: number
}

export interface LocationInput {
  pageIndex?: number
  tocId?: string
  chapterIndex?: number
  offset?: number
}

export interface ResolvedLocation {
  pageIndex: number
  chapterIndex: number
  offset: number
}

function assertPageIndex(book: Book, pageIndex: number): number {
  if (typeof pageIndex !== 'number' || !Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= book.pages.length) {
    throw new ReaderError('page-invalid', `页码无效：${String(pageIndex)}（本书共 ${book.pages.length} 页）`)
  }
  return pageIndex
}

function assertChapterIndex(book: Book, chapterIndex: number): number {
  if (typeof chapterIndex !== 'number' || !Number.isInteger(chapterIndex) || chapterIndex < 0 || chapterIndex >= book.chapters.length) {
    throw new ReaderError('chapter-invalid', `章节号无效：${String(chapterIndex)}（本书共 ${book.chapters.length} 章）`)
  }
  return chapterIndex
}

function sanitizeContext(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || value === null || typeof value !== 'number' || Number.isNaN(value)) return fallback
  if (value <= 0) return 0
  if (value >= max) return max
  return Math.floor(value)
}

/**
 * Global index of the page that contains `offset` in a chapter.
 * A page contains offset o when page.startOffset <= o < page.endOffset; the
 * exclusive endOffset belongs to the following page. Offsets at (or past) the
 * chapter end resolve to the chapter's last page. Falls back to 0 only when
 * the book has no pages at all.
 */
export function findPageIndexForOffset(book: Book, chapterIndex: number, offset: number): number {
  let last = -1
  for (let i = 0; i < book.pages.length; i++) {
    const page = book.pages[i]
    if (page.chapterIndex !== chapterIndex) continue
    last = i
    if (offset < page.endOffset) return i
  }
  return last === -1 ? 0 : last
}

function chapterPageBounds(book: Book, chapterIndex: number): { first: number; last: number } {
  const range = findChapterPageRange(book.pages, chapterIndex)
  return range.first === -1 ? { first: 0, last: 0 } : range
}

/** Compact summary of a book for lists and snapshots. */
export function summarizeBook(book: Book): BookSummary {
  const pdf = book.format === 'pdf' ? book.pdf : undefined
  return {
    id: book.id,
    title: book.title,
    ...(book.author !== undefined && book.author !== '' ? { author: book.author } : {}),
    format: book.format,
    sourceName: book.sourceName,
    addedAt: book.addedAt,
    chapterCount: pdf === undefined ? book.chapters.length : 0,
    pageCount: pdf === undefined ? book.pages.length : pdf.pageCount,
    totalChars: pdf === undefined ? book.totalChars : 0,
  }
}

/** Table of contents in reading order (fresh copies; mutating them is safe). */
export function getToc(book: Book): TocEntry[] {
  return book.toc.map((entry) => ({ ...entry }))
}

/** Find one TOC entry by its stable id. */
export function findTocEntry(book: Book, tocId: string): TocEntry | undefined {
  if (typeof tocId !== 'string' || tocId.length === 0) return undefined
  return book.toc.find((entry) => entry.id === tocId)
}

/** Fetch a page by global index. Out-of-range indexes throw `page-invalid`. */
export function getPage(book: Book, pageIndex: number): Page {
  return book.pages[assertPageIndex(book, pageIndex)]
}

/** Fetch a page together with navigation metadata for the host/UI. */
export function getPageView(book: Book, pageIndex: number): PageView {
  const index = assertPageIndex(book, pageIndex)
  const page = book.pages[index]
  const chapter = book.chapters[page.chapterIndex]
  const bounds = chapterPageBounds(book, page.chapterIndex)
  return {
    page,
    chapterTitle: chapter ? chapter.title : '',
    progress: (index + 1) / book.pages.length,
    chapterFirstPage: bounds.first,
    chapterLastPage: bounds.last,
  }
}

/**
 * Read a bounded window of one chapter's canonical text.
 * offset defaults to 0; limit defaults to 6000 and is capped at 20000.
 */
export function getChapterView(
  book: Book,
  chapterIndex: number,
  options?: { offset?: number; limit?: number },
): ChapterView {
  const index = assertChapterIndex(book, chapterIndex)
  const chapter = book.chapters[index]
  const totalChars = chapter.text.length

  const requested = options?.offset
  let offset: number
  if (typeof requested === 'number' && !Number.isNaN(requested)) {
    offset = Number.isFinite(requested) ? Math.floor(requested) : requested > 0 ? totalChars : 0
  } else {
    offset = 0
  }
  const start = clamp(offset, 0, totalChars)

  const rawLimit = options?.limit
  let limit: number
  if (typeof rawLimit === 'number' && !Number.isNaN(rawLimit)) {
    limit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : rawLimit > 0 ? READER_LIMITS.maxReadChars : 0
  } else {
    limit = READER_LIMITS.defaultReadChars
  }
  limit = clamp(limit, 0, READER_LIMITS.maxReadChars)

  const end = Math.min(totalChars, start + limit)
  const text = chapter.text.slice(start, end)
  const bounds = chapterPageBounds(book, index)
  return {
    chapterIndex: index,
    chapterTitle: chapter.title,
    offset,
    start,
    end,
    totalChars,
    text,
    truncated: end < totalChars,
    chapterFirstPage: bounds.first,
    chapterLastPage: bounds.last,
  }
}

function makeSnippet(text: string, start: number, end: number, context = 60): string {
  let from = Math.max(0, start - context)
  let to = Math.min(text.length, end + context)
  if (from > 0 && isLowSurrogate(text.charCodeAt(from))) from -= 1
  if (to < text.length && isLowSurrogate(text.charCodeAt(to))) to += 1
  const collapsed = text.slice(from, to).replace(/\s+/g, ' ').trim()
  return `${from > 0 ? '…' : ''}${collapsed}${to < text.length ? '…' : ''}`
}

/**
 * Case-insensitive literal search with non-overlapping matches, ordered by
 * chapter and position. limit defaults to 10 and is capped at 30.
 */
export function searchBook(
  book: Book,
  query: string,
  options?: { limit?: number; chapterIndex?: number },
): SearchHit[] {
  if (typeof query !== 'string' || query.length === 0) return []
  if (query.trim().length === 0) return []

  let limit = DEFAULT_SEARCH_LIMIT
  const rawLimit = options?.limit
  if (rawLimit !== undefined && rawLimit !== null) {
    if (typeof rawLimit !== 'number' || Number.isNaN(rawLimit)) limit = DEFAULT_SEARCH_LIMIT
    else if (!Number.isFinite(rawLimit)) limit = rawLimit > 0 ? READER_LIMITS.maxSearchResults : 0
    else limit = clamp(Math.floor(rawLimit), 0, READER_LIMITS.maxSearchResults)
  }
  if (limit <= 0) return []

  let firstChapter = 0
  let lastChapter = book.chapters.length - 1
  if (options?.chapterIndex !== undefined && options?.chapterIndex !== null) {
    firstChapter = assertChapterIndex(book, options.chapterIndex)
    lastChapter = firstChapter
  }
  if (firstChapter > lastChapter) return []

  const needle = foldCasePreserveLength(query)
  const needleLength = needle.length
  if (needleLength === 0) return []

  const hits: SearchHit[] = []
  for (let ci = firstChapter; ci <= lastChapter; ci++) {
    const chapter = book.chapters[ci]
    const haystack = foldCasePreserveLength(chapter.text)
    let from = 0
    while (hits.length < limit) {
      const found = haystack.indexOf(needle, from)
      if (found === -1) break
      const end = found + needleLength
      hits.push({
        chapterIndex: ci,
        chapterTitle: chapter.title,
        start: found,
        end,
        pageIndex: findPageIndexForOffset(book, ci, found),
        snippet: makeSnippet(chapter.text, found, end),
      })
      from = end // non-overlapping
    }
    if (hits.length >= limit) break
  }
  return hits
}

/**
 * Validate a stored-text range and derive quote, surrounding context and page.
 * Throws `chapter-invalid` for a bad chapter index and `range-invalid` for a
 * mismatched bookId, non-integer/out-of-bounds offsets or whitespace-only text.
 */
export function resolveRange(
  book: Book,
  range: RangeInput,
  options?: { before?: number; after?: number },
): ResolvedRange {
  if (!range || typeof range !== 'object') throw new ReaderError('range-invalid', '引用范围无效')
  if (range.bookId !== undefined && range.bookId !== null && range.bookId !== book.id) {
    throw new ReaderError('range-invalid', '引用范围不属于当前书籍')
  }
  const chapterIndex = assertChapterIndex(book, range.chapterIndex)
  const chapter = book.chapters[chapterIndex]
  const text = chapter.text
  const { start, end } = range
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    start >= end ||
    end > text.length
  ) {
    throw new ReaderError('range-invalid', `引用范围越界或顺序无效：[${String(start)}, ${String(end)})`)
  }
  const quote = text.slice(start, end)
  if (quote.trim().length === 0 || quote.replace(/[\s\u200b-\u200d\u2060\ufeff]/g, '').length === 0) {
    throw new ReaderError('range-invalid', '引用范围只包含空白，无法作为原文引用')
  }
  const beforeCount = sanitizeContext(options?.before, READER_LIMITS.defaultContextChars, READER_LIMITS.maxContextChars)
  const afterCount = sanitizeContext(options?.after, READER_LIMITS.defaultContextChars, READER_LIMITS.maxContextChars)
  return {
    bookId: book.id,
    chapterIndex,
    start,
    end,
    chapterTitle: chapter.title,
    pageIndex: findPageIndexForOffset(book, chapterIndex, start),
    quote,
    before: text.slice(Math.max(0, start - beforeCount), start),
    after: text.slice(end, Math.min(text.length, end + afterCount)),
  }
}

/**
 * Resolve a location using the priority pageIndex > tocId > chapterIndex(+offset).
 * Offsets are clamped to the chapter bounds before the containing page is found.
 */
export function resolveLocation(book: Book, loc: LocationInput): ResolvedLocation {
  if (!loc || typeof loc !== 'object') throw new ReaderError('location-invalid', '阅读位置无效')

  if (loc.pageIndex !== undefined && loc.pageIndex !== null) {
    // Explicit pageIndex has the highest priority; an invalid one is an error
    // rather than a silent fall-through to lower priority fields.
    const index = assertPageIndex(book, loc.pageIndex)
    const page = book.pages[index]
    return { pageIndex: index, chapterIndex: page.chapterIndex, offset: page.startOffset }
  }

  if (loc.tocId !== undefined && loc.tocId !== null) {
    const entry = findTocEntry(book, loc.tocId)
    if (!entry) throw new ReaderError('location-invalid', `目录项不存在：${String(loc.tocId)}`)
    const ci = entry.chapterIndex
    if (!Number.isInteger(ci) || ci < 0 || ci >= book.chapters.length) {
      throw new ReaderError('location-invalid', '目录项指向的章节不存在')
    }
    const textLength = book.chapters[ci].text.length
    const rawOffset = Number.isFinite(entry.offset) ? Math.trunc(entry.offset) : 0
    const offset = clamp(rawOffset, 0, textLength)
    return { pageIndex: findPageIndexForOffset(book, ci, offset), chapterIndex: ci, offset }
  }

  if (loc.chapterIndex !== undefined && loc.chapterIndex !== null) {
    const ci = assertChapterIndex(book, loc.chapterIndex)
    const textLength = book.chapters[ci].text.length
    const raw = typeof loc.offset === 'number' && !Number.isNaN(loc.offset) ? loc.offset : 0
    const offset = clamp(Math.floor(raw), 0, textLength)
    return { pageIndex: findPageIndexForOffset(book, ci, offset), chapterIndex: ci, offset }
  }

  throw new ReaderError('location-invalid', '阅读位置无效：需要提供 pageIndex、tocId 或 chapterIndex')
}
