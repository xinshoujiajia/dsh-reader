/** Host-internal view types shared by the service, RPC routes, and agent tools. */
import type { Book, ReadingReference, ReaderSnapshot, ResolvedRange, SyncRecord } from '../shared/contracts.ts'

/** Normalized page detail used by tools (docs/AGENT-TOOLS.md `page` / `currentPage`). */
export interface ReaderPageDetail {
  bookId: string
  bookTitle: string
  pageIndex: number
  pageCount: number
  chapterIndex: number
  chapterTitle: string
  chapterPageIndex: number
  chapterFirstPage: number
  chapterLastPage: number
  startOffset: number
  endOffset: number
  progress: number
  text: string
}

/** Fixed-layout PDF page metadata returned by agent navigation; PDFs have no page text. */
export interface PdfPageDetail {
  format: 'pdf'
  bookId: string
  bookTitle: string
  pageIndex: number
  pageCount: number
  progress: number
}

/** Text page detail for EPUB/Markdown, or PDF metadata for fixed-layout books. */
export type ReaderVisiblePage = ReaderPageDetail | PdfPageDetail

export interface ReaderChapterSlice {
  bookId: string
  chapterIndex: number
  chapterTitle: string
  offset: number
  start: number
  end: number
  totalChars: number
  text: string
  truncated: boolean
  nextOffset?: number
  chapterFirstPage: number
  chapterLastPage: number
}

export interface ReaderSearchMatch {
  chapterIndex: number
  chapterTitle: string
  start: number
  end: number
  pageIndex: number
  snippet: string
}

export interface ReaderContextResult {
  bookId: string
  chapterIndex: number
  chapterTitle: string
  pageIndex: number
  start: number
  end: number
  quote: string
  before: string
  after: string
  chapterFirstPage: number
  chapterLastPage: number
}

export interface ReaderLocationQuery {
  bookId?: string
  pageIndex?: number
  tocId?: string
  chapterIndex?: number
  offset?: number
}

export interface ReaderGotoResult {
  snapshot: ReaderSnapshot
  page: ReaderVisiblePage
}

export interface ReaderTurnPageResult {
  snapshot: ReaderSnapshot
  page: ReaderVisiblePage
  moved: boolean
  message?: string
}

/** Raw reference range supplied by a client or tool (never contains quote text). */
export type ReaderRangeInput = {
  bookId?: string
  chapterIndex: number
  start: number
  end: number
}

export type { Book, ReadingReference, ReaderSnapshot, ResolvedRange, SyncRecord }
