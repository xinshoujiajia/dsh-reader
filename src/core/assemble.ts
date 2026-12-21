/**
 * Shared book assembly: TOC normalisation, pagination and page-index binding.
 * Both the Markdown and EPUB front-ends produce chapters + raw TOC entries and
 * hand them to `assembleBook`.
 */
import type { Book, BookFormat, Chapter, TocEntry } from '../shared/contracts.ts'
import { assignPageIndexesToToc, paginateChapters } from './paginate.ts'

export interface CreateBookOptions {
  /** Target page size in UTF-16 code units (default 1100). */
  charsPerPage?: number
}

export interface RawTocEntry {
  title: string
  /** One-based nesting depth. */
  level: number
  chapterIndex: number
  /** Character offset in the chapter's canonical text. */
  offset: number
  anchor?: string
}

export interface AssembleBookInput {
  id: string
  title: string
  author?: string
  format: BookFormat
  sourceName: string
  addedAt: number
  chapters: Chapter[]
  toc: RawTocEntry[]
  charsPerPage?: number
}

/**
 * Build a schemaVersion 1 Book: clamp TOC offsets, guarantee at least one TOC
 * entry per chapter, sort the TOC into reading order, paginate and assign
 * global page indexes to pages and TOC entries.
 */
export function assembleBook(input: AssembleBookInput): Book {
  const chapters = input.chapters
  const raw: RawTocEntry[] = []
  const covered = new Set<number>()

  for (const entry of input.toc) {
    const ci = entry.chapterIndex
    if (!Number.isInteger(ci) || ci < 0 || ci >= chapters.length) continue
    const title = entry.title.trim()
    if (!title) continue
    const chapter = chapters[ci]
    const rawOffset = Number.isFinite(entry.offset) ? Math.trunc(entry.offset) : 0
    const offset = rawOffset < 0 ? 0 : rawOffset > chapter.text.length ? chapter.text.length : rawOffset
    const rawLevel = Number.isFinite(entry.level) ? Math.trunc(entry.level) : 1
    const level = rawLevel < 1 ? 1 : rawLevel
    raw.push({ title, level, chapterIndex: ci, offset, ...(entry.anchor ? { anchor: entry.anchor } : {}) })
    covered.add(ci)
  }

  for (let ci = 0; ci < chapters.length; ci++) {
    if (covered.has(ci)) continue
    raw.push({ title: chapters[ci].title || `第 ${ci + 1} 章`, level: 1, chapterIndex: ci, offset: 0 })
  }

  // Reading order: chapter first, then position inside the chapter (stable).
  raw.sort((a, b) => a.chapterIndex - b.chapterIndex || a.offset - b.offset)

  const { pages } = paginateChapters(chapters, { charsPerPage: input.charsPerPage })
  const numbered: TocEntry[] = raw.map((entry, index) => ({
    id: `toc-${index}`,
    title: entry.title,
    level: entry.level,
    chapterIndex: entry.chapterIndex,
    offset: entry.offset,
    pageIndex: 0,
    ...(entry.anchor ? { anchor: entry.anchor } : {}),
  }))
  const toc = assignPageIndexesToToc(numbered, pages)

  let totalChars = 0
  for (const chapter of chapters) totalChars += chapter.text.length

  const book: Book = {
    schemaVersion: 1,
    id: input.id,
    title: input.title,
    ...(input.author ? { author: input.author } : {}),
    format: input.format,
    sourceName: input.sourceName,
    addedAt: input.addedAt,
    chapters,
    toc,
    pages,
    totalChars,
  }
  return book
}
