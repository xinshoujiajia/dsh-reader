/**
 * Shared structural assertions for Book objects. Used by every core test file
 * so pagination/TOC invariants are checked on fixtures and synthetic inputs.
 */
import assert from 'node:assert/strict'
import type { Book } from '../../../src/shared/contracts.ts'

export interface InvariantOptions {
  /** When given, every page is also checked against this page budget. */
  charsPerPage?: number
  /** Allow empty placeholder pages (only for intentionally empty chapters). */
  allowEmptyPages?: boolean
}

export function assertBookInvariants(book: Book, options: InvariantOptions = {}): void {
  assert.equal(book.schemaVersion, 1, 'schemaVersion must be 1')
  assert.ok(typeof book.id === 'string' && book.id.length > 0, 'id must be a non-empty string')
  assert.ok(typeof book.title === 'string' && book.title.length > 0, 'title must be a non-empty string')
  assert.ok(book.format === 'epub' || book.format === 'markdown')
  assert.ok(Array.isArray(book.chapters) && Array.isArray(book.pages) && Array.isArray(book.toc))

  // --- chapters and blocks ---------------------------------------------------
  let total = 0
  for (let ci = 0; ci < book.chapters.length; ci++) {
    const chapter = book.chapters[ci]
    assert.equal(chapter.index, ci, 'chapter.index follows array order')
    assert.ok(chapter.text.length > 0, 'parsed books never keep empty chapters')
    assert.ok(chapter.blocks.length > 0, 'every chapter has at least one block')
    assert.equal(chapter.title, chapter.title.trim())
    assert.ok(chapter.title.length > 0)
    let expectedText = ''
    let offset = 0
    for (let bi = 0; bi < chapter.blocks.length; bi++) {
      const block = chapter.blocks[bi]
      assert.equal(block.index, bi, 'block.index follows array order')
      assert.ok(block.text.length > 0, 'empty blocks are dropped')
      if (block.type === 'code') {
        // Code keeps meaningful indentation on its first line, but never
        // leading/trailing blank lines or trailing horizontal whitespace.
        assert.equal(block.text, block.text.trimEnd(), 'code has no trailing whitespace')
        assert.ok(!block.text.includes('\r'), 'code uses LF only')
        assert.ok(!/[ \t]+\n/.test(block.text), 'code has no trailing horizontal whitespace')
        assert.ok(!block.text.startsWith('\n') && !block.text.endsWith('\n'))
      } else {
        assert.equal(block.text, block.text.trim(), 'block text has no leading/trailing whitespace')
        assert.ok(!/[\n\r\t]/.test(block.text), 'non-code block text is a single line')
        assert.ok(!/ {2,}/.test(block.text), 'non-code block whitespace is collapsed')
        assert.ok(!/[\u00a0\u3000\u200b\ufeff]/.test(block.text), 'non-code block has no odd whitespace/invisible chars')
      }
      if (block.type === 'heading') {
        assert.ok(Number.isInteger(block.level) && (block.level as number) >= 1 && (block.level as number) <= 6, 'heading level 1..6')
      }
      if (bi > 0) expectedText += '\n\n'
      expectedText += block.text
      offset += block.text.length + 2
    }
    assert.equal(chapter.text, expectedText, 'chapter.text is block texts joined with \\n\\n')
    total += chapter.text.length
  }
  assert.equal(book.totalChars, total, 'totalChars = sum of chapter.text.length')

  // --- pages ----------------------------------------------------------------
  const pagesByChapter = new Map<number, typeof book.pages>()
  let previousChapter = -1
  for (let pi = 0; pi < book.pages.length; pi++) {
    const page = book.pages[pi]
    assert.equal(page.index, pi, 'page indexes are contiguous from 0')
    assert.ok(page.chapterIndex >= 0 && page.chapterIndex < book.chapters.length, 'page chapterIndex is valid')
    assert.ok(page.chapterIndex >= previousChapter, 'pages are ordered by chapter')
    previousChapter = page.chapterIndex
    const chapter = book.chapters[page.chapterIndex]
    const chapterPages = pagesByChapter.get(page.chapterIndex) ?? []
    assert.equal(page.chapterPageIndex, chapterPages.length, 'chapterPageIndex is contiguous from 0 inside its chapter')
    chapterPages.push(page)
    pagesByChapter.set(page.chapterIndex, chapterPages)

    assert.equal(page.text, chapter.text.slice(page.startOffset, page.endOffset), 'page.text equals the chapter slice')
    assert.ok(page.startOffset >= 0 && page.endOffset <= chapter.text.length)
    assert.ok(page.endOffset > page.startOffset, 'pages own a non-empty range')
    if (!options.allowEmptyPages) {
      assert.ok(page.text.trim().length > 0, 'every page has readable content')
      assert.ok(page.segments.length > 0, 'non-empty pages have segments')
    }
    if (options.charsPerPage !== undefined) {
      assert.ok(
        page.text.length <= Math.max(options.charsPerPage, 2),
        `page ${page.index} (${page.text.length}) exceeds charsPerPage=${options.charsPerPage}`,
      )
    }

    let cursor: number | null = null
    let previousBlock = -1
    for (let si = 0; si < page.segments.length; si++) {
      const segment = page.segments[si]
      const block = chapter.blocks[segment.blockIndex]
      assert.ok(block, 'segment.blockIndex refers to an existing block')
      assert.ok(segment.start >= 0 && segment.end > segment.start && segment.end <= block.text.length, 'segment bounds inside block')
      if (si === 0) {
        assert.equal(segment.chapterOffset, page.startOffset, 'first segment starts at page.startOffset')
      } else {
        // Consecutive segments belong to different blocks and are separated by "\n\n".
        assert.ok(segment.blockIndex > previousBlock, 'segments follow block order')
        assert.equal(segment.chapterOffset, (cursor as number) + 2, 'gap between segments is exactly the block separator')
      }
      previousBlock = segment.blockIndex
      assert.equal(
        chapter.text.slice(segment.chapterOffset, segment.chapterOffset + (segment.end - segment.start)),
        block.text.slice(segment.start, segment.end),
        'segment maps into chapter.text at chapterOffset',
      )
      cursor = segment.chapterOffset + (segment.end - segment.start)
    }
    if (page.segments.length > 0) {
      assert.equal(page.endOffset, cursor, 'last segment ends at page.endOffset')
      assert.equal(page.text.length, page.endOffset - page.startOffset)
    }
  }

  // Every chapter: at least one page, pages cover the chapter contiguously
  // (adjacent in the same block split, or separated by exactly "\n\n" when the
  // page break falls between two blocks).
  for (let ci = 0; ci < book.chapters.length; ci++) {
    const chapter = book.chapters[ci]
    const chapterPages = pagesByChapter.get(ci) ?? []
    assert.ok(chapterPages.length >= 1, `chapter ${ci} must have at least one page`)
    assert.equal(chapterPages[0].startOffset, 0, 'first page of a chapter starts at offset 0')
    assert.equal(chapterPages[chapterPages.length - 1].endOffset, chapter.text.length, 'last page reaches the chapter end')
    for (let k = 1; k < chapterPages.length; k++) {
      const previous = chapterPages[k - 1]
      const current = chapterPages[k]
      assert.ok(current.startOffset > previous.startOffset, 'pages advance through the chapter')
      const before = previous.segments[previous.segments.length - 1]
      const after = current.segments[0]
      const sameBlock = before.blockIndex === after.blockIndex
      if (sameBlock) {
        assert.equal(after.start, before.end, 'a split block is covered without gaps or overlaps')
        assert.equal(current.startOffset, previous.endOffset)
      } else {
        assert.ok(after.blockIndex > before.blockIndex, 'page breaks move forward in block order')
        assert.equal(current.startOffset, previous.endOffset + 2, 'pages across blocks skip exactly the "\\n\\n" separator')
      }
    }
  }

  // --- TOC ------------------------------------------------------------------
  const tocIds = new Set<string>()
  for (const entry of book.toc) {
    assert.ok(typeof entry.id === 'string' && entry.id.length > 0, 'toc id is non-empty')
    assert.ok(!tocIds.has(entry.id), 'toc ids are unique')
    tocIds.add(entry.id)
    assert.ok(Number.isInteger(entry.level) && entry.level >= 1, 'toc level is a positive integer')
    assert.ok(entry.title.length > 0 && entry.title === entry.title.trim())
    assert.ok(Number.isInteger(entry.chapterIndex) && entry.chapterIndex >= 0 && entry.chapterIndex < book.chapters.length)
    const chapter = book.chapters[entry.chapterIndex]
    assert.ok(Number.isInteger(entry.offset) && entry.offset >= 0 && entry.offset <= chapter.text.length, 'toc offset inside chapter')
    assert.ok(Number.isInteger(entry.pageIndex) && entry.pageIndex >= 0 && entry.pageIndex < book.pages.length, 'toc pageIndex valid')
    const page = book.pages[entry.pageIndex]
    assert.equal(page.chapterIndex, entry.chapterIndex, 'toc page belongs to the entry chapter')
    const atChapterEnd = entry.offset === chapter.text.length
    assert.ok(
      entry.offset >= page.startOffset && (entry.offset < page.endOffset || (atChapterEnd && entry.offset === page.endOffset)),
      'toc page contains the target offset',
    )
    if (entry.anchor !== undefined) assert.ok(typeof entry.anchor === 'string' && entry.anchor.length > 0)
  }
  for (let i = 1; i < book.toc.length; i++) {
    const a = book.toc[i - 1]
    const b = book.toc[i]
    assert.ok(a.chapterIndex < b.chapterIndex || (a.chapterIndex === b.chapterIndex && a.offset <= b.offset), 'toc is sorted in reading order')
  }
  for (let ci = 0; ci < book.chapters.length; ci++) {
    assert.ok(book.toc.some((entry) => entry.chapterIndex === ci), `chapter ${ci} must have at least one TOC entry`)
  }
}

/** Sum of chapter text lengths, as a convenience for tests. */
export function sumChapterChars(book: Book): number {
  return book.chapters.reduce((sum, chapter) => sum + chapter.text.length, 0)
}
