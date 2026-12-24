/**
 * Thin adapter between the reader core (`src/core/index.ts`) and the Host service.
 *
 * All core calls funnel through here so the exact core signatures live in one
 * place and the rest of the Host half only sees normalized Host view types.
 */
import {
  ReaderError,
  createEpubBookWithAssets,
  createMarkdownBookWithAssets,
  getChapterView,
  getPageView,
  getToc,
  resolveLocation,
  resolveRange,
  searchBook,
  summarizeBook,
} from '../core/index.ts'
import type { ExtractedAsset } from '../core/index.ts'
export { ASSET_ID_PATTERN, normalizeImageMediaType } from '../core/assets.ts'
export type { ExtractedAsset } from '../core/index.ts'
import type {
  Book,
  BookFormat,
  BookSummary,
  ResolvedRange,
  TextRange,
  TocEntry,
} from '../shared/contracts.ts'
import type {
  ReaderChapterSlice,
  ReaderContextResult,
  ReaderLocationQuery,
  ReaderPageDetail,
  ReaderSearchMatch,
} from './types.ts'

export { ReaderError }

/** Extract a reader error code from an unknown thrown value, when present. */
export function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof ReaderError) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return undefined
}

export function isReaderError(error: unknown): error is ReaderError {
  return error instanceof ReaderError
}

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message
  return String(error)
}

/** Default page capacity chosen so a page fits a 1080p viewport with the DSH chat sidebar open. */
export const DEFAULT_CHARS_PER_PAGE = 840

export interface ParseBookInput {
  id: string
  sourceName: string
  addedAt: number
  format: BookFormat
  data: Uint8Array
  /** Page capacity in characters; defaults to DEFAULT_CHARS_PER_PAGE (840). */
  charsPerPage?: number
}

export interface ParsedBook {
  book: Book
  /** Binary image assets extracted by the core; `book.assets` holds their metadata. */
  assets: ExtractedAsset[]
}

/** Parse raw import bytes into a complete Book plus its extracted image bytes using the rich core builders. */
export async function parseBook(input: ParseBookInput): Promise<ParsedBook> {
  if (input.format === 'pdf') {
    throw new ReaderError('unsupported-format', 'PDF 书籍请通过 PDF 导入接口导入')
  }
  let parsed: { book: Book; assets: ExtractedAsset[] }
  const options = { charsPerPage: input.charsPerPage ?? DEFAULT_CHARS_PER_PAGE }
  if (input.format === 'markdown') {
    const markdown = new TextDecoder('utf-8').decode(input.data).replace(/^\uFEFF/, '')
    parsed = createMarkdownBookWithAssets({
      id: input.id,
      sourceName: input.sourceName,
      markdown,
      addedAt: input.addedAt,
    }, options)
  } else {
    parsed = await createEpubBookWithAssets({
      id: input.id,
      sourceName: input.sourceName,
      data: input.data,
      addedAt: input.addedAt,
    }, options)
  }
  const book = parsed?.book
  const assets = parsed?.assets
  if (!book || typeof book !== 'object' || !Array.isArray(book.pages) || !Array.isArray(book.chapters) || !Array.isArray(assets)) {
    throw new ReaderError('parse-error', '阅读核心未返回有效的书籍数据')
  }
  // Keep storage identity consistent with the file names and library summary.
  book.id = input.id
  book.sourceName = input.sourceName
  book.addedAt = input.addedAt
  return { book, assets }
}

export function summarize(book: Book): BookSummary {
  return summarizeBook(book)
}

export function tocOf(book: Book): TocEntry[] {
  const toc = getToc(book)
  return Array.isArray(toc) ? toc : []
}

export function pageCountOf(book: Book): number {
  if (book.format === 'pdf') {
    const count = book.pdf?.pageCount
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0
  }
  return Array.isArray(book.pages) ? book.pages.length : 0
}

/** Normalize core's `getPageView` into the Host's page detail shape. */
export function pageDetailOf(book: Book, pageIndex: number): ReaderPageDetail {
  const view = getPageView(book, pageIndex)
  const page = view.page
  if (!page) throw new ReaderError('page-invalid', `页码 ${pageIndex} 无效`)
  return {
    bookId: book.id,
    bookTitle: book.title,
    pageIndex: page.index,
    pageCount: book.pages.length,
    chapterIndex: page.chapterIndex,
    chapterTitle: view.chapterTitle ?? book.chapters[page.chapterIndex]?.title ?? '',
    chapterPageIndex: page.chapterPageIndex,
    chapterFirstPage: view.chapterFirstPage,
    chapterLastPage: view.chapterLastPage,
    startOffset: page.startOffset,
    endOffset: page.endOffset,
    progress: view.progress,
    text: page.text,
  }
}

export function chapterSliceOf(book: Book, chapterIndex: number, offset: number, limit: number): ReaderChapterSlice {
  const view = getChapterView(book, chapterIndex, { offset, limit })
  const truncated = view.truncated === true
  return {
    bookId: book.id,
    chapterIndex: view.chapterIndex,
    chapterTitle: view.chapterTitle,
    offset: view.offset,
    start: view.start,
    end: view.end,
    totalChars: view.totalChars,
    text: view.text,
    truncated,
    ...(truncated ? { nextOffset: view.end } : {}),
    chapterFirstPage: view.chapterFirstPage,
    chapterLastPage: view.chapterLastPage,
  }
}

export function searchInBook(
  book: Book,
  query: string,
  options: { limit: number; chapterIndex?: number },
): { matches: ReaderSearchMatch[]; truncated: boolean } {
  const raw = searchBook(book, query, {
    limit: options.limit,
    ...(options.chapterIndex === undefined ? {} : { chapterIndex: options.chapterIndex }),
  })
  const matches: ReaderSearchMatch[] = (Array.isArray(raw) ? raw : []).map(hit => ({
    chapterIndex: hit.chapterIndex,
    chapterTitle: hit.chapterTitle,
    start: hit.start,
    end: hit.end,
    pageIndex: hit.pageIndex,
    snippet: hit.snippet,
  }))
  return { matches, truncated: matches.length >= options.limit }
}

export function resolveReferenceRange(
  book: Book,
  range: { chapterIndex: number; start: number; end: number },
  options?: { before?: number; after?: number },
): ResolvedRange {
  const rangeArg: TextRange = {
    bookId: book.id,
    chapterIndex: range.chapterIndex,
    start: range.start,
    end: range.end,
  }
  const resolved = resolveRange(book, rangeArg, options)
  return {
    bookId: book.id,
    chapterIndex: resolved.chapterIndex,
    chapterTitle: resolved.chapterTitle,
    pageIndex: resolved.pageIndex,
    start: resolved.start,
    end: resolved.end,
    quote: resolved.quote,
    before: resolved.before,
    after: resolved.after,
  }
}

export function resolveContextOf(
  book: Book,
  range: { chapterIndex: number; start: number; end: number },
  options: { before: number; after: number },
): ReaderContextResult {
  const resolved = resolveReferenceRange(book, range, options)
  const view = getPageView(book, resolved.pageIndex)
  return {
    bookId: book.id,
    chapterIndex: resolved.chapterIndex,
    chapterTitle: resolved.chapterTitle,
    pageIndex: resolved.pageIndex,
    start: resolved.start,
    end: resolved.end,
    quote: resolved.quote,
    before: resolved.before,
    after: resolved.after,
    chapterFirstPage: view.chapterFirstPage,
    chapterLastPage: view.chapterLastPage,
  }
}

export function locateInBook(book: Book, location: ReaderLocationQuery): { pageIndex: number; chapterIndex: number; offset: number } {
  const loc = {
    ...(location.pageIndex === undefined ? {} : { pageIndex: location.pageIndex }),
    ...(location.tocId === undefined ? {} : { tocId: location.tocId }),
    ...(location.chapterIndex === undefined ? {} : { chapterIndex: location.chapterIndex }),
    ...(location.offset === undefined ? {} : { offset: location.offset }),
  }
  return resolveLocation(book, loc)
}
