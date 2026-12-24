/**
 * DSH Reader core: a pure TypeScript reading engine with no DOM, Electron or
 * DSH dependencies. All state lives in plain Book objects; every query is a
 * pure function over them.
 *
 * Public API (see also src/shared/contracts.ts):
 *   ReaderError
 *   createMarkdownBook(input, options?)
 *   createMarkdownBookWithAssets(input, options?)
 *   createEpubBook(input, options?)
 *   createEpubBookWithAssets(input, options?)
 *   paginateChapters(chapters, options?)
 *   assignPageIndexesToToc(toc, pages)
 *   summarizeBook(book)
 *   getToc(book) / findTocEntry(book, tocId)
 *   getPage(book, pageIndex) / getPageView(book, pageIndex)
 *   getChapterView(book, chapterIndex, options?)
 *   searchBook(book, query, options?)
 *   resolveRange(book, range, options?) / resolveLocation(book, loc)
 */
// Re-export the shared data contracts as type-only conveniences for consumers
// that import exclusively from the core entry point.
export type {
  BlockType,
  Book,
  BookAsset,
  BookFormat,
  BookSummary,
  Chapter,
  ChapterBlock,
  ImageSpec,
  InlineImage,
  InlineMark,
  InlineMath,
  InlineNode,
  InlineText,
  ListSpec,
  MathSpec,
  MathTreeChild,
  MathTreeNode,
  Page,
  PageSegment,
  PdfMetadata,
  PdfOutlineEntry,
  ResolvedRange,
  TableSpec,
  TextRange,
  TocEntry,
} from '../shared/contracts.ts'

export { ReaderError } from './errors.ts'
export type { ReaderErrorCode } from './errors.ts'

export { createMarkdownBook, createMarkdownBookWithAssets } from './markdown.ts'
export type { MarkdownBookInput } from './markdown.ts'

export { createEpubBook, createEpubBookWithAssets } from './epub.ts'
export type { EpubBookInput, ImageResolution } from './epub.ts'

export type { ExtractedAsset } from './assets.ts'

export type { CreateBookOptions } from './assemble.ts'

export {
  DEFAULT_CHARS_PER_PAGE,
  assignPageIndexesToToc,
  normalizeCharsPerPage,
  paginateChapters,
} from './paginate.ts'

export {
  findPageIndexForOffset,
  findTocEntry,
  getChapterView,
  getPage,
  getPageView,
  getToc,
  resolveLocation,
  resolveRange,
  searchBook,
  summarizeBook,
} from './query.ts'
export type { ChapterView, LocationInput, PageView, RangeInput, ResolvedLocation, SearchHit } from './query.ts'
