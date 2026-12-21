import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createEpubBook,
  createMarkdownBook,
  getChapterView,
  getPage,
  getPageView,
  getToc,
  resolveLocation,
} from '../../src/core/index.ts'
import type { Book } from '../../src/core/index.ts'
import { assertBookInvariants } from './helpers/invariants.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.resolve(here, '../../fixtures')
const sampleMarkdown = fs.readFileSync(path.join(fixtures, 'sample.md'), 'utf8')
const sampleEpub = new Uint8Array(fs.readFileSync(path.join(fixtures, 'sample.epub')))

/**
 * End-to-end navigation checks over a complete Book:
 * - sequential page turns report consistent chapter/progress/page bounds,
 * - chapter page ranges tile the whole book without gaps or overlaps,
 * - every TOC entry resolves to the page that shows its heading text verbatim,
 * - chapterIndex+offset and tocId navigation agree.
 */
function verifyNavigation(book: Book): void {
  const total = book.pages.length
  assert.ok(total > 0)
  let previousProgress = 0
  let previousChapter = -1
  const seenChapters = new Set<number>()

  for (let i = 0; i < total; i++) {
    const view = getPageView(book, i)
    const page = view.page
    assert.equal(page, book.pages[i])
    assert.equal(page.index, i)
    assert.equal(view.chapterTitle, book.chapters[page.chapterIndex].title)
    assert.equal(view.progress, (i + 1) / total)
    assert.ok(view.progress > previousProgress && view.progress <= 1, 'progress strictly increases while turning pages')
    previousProgress = view.progress

    // Page turns: pageIndex -> the page's start offset.
    assert.deepEqual(resolveLocation(book, { pageIndex: i }), { pageIndex: i, chapterIndex: page.chapterIndex, offset: page.startOffset })

    // Chapter navigation: the chapter offset at a page's start navigates back to that page.
    assert.deepEqual(
      resolveLocation(book, { chapterIndex: page.chapterIndex, offset: page.startOffset }),
      { pageIndex: i, chapterIndex: page.chapterIndex, offset: page.startOffset },
      `chapter ${page.chapterIndex} offset ${page.startOffset} -> page ${i}`,
    )

    // getPageView and getChapterView agree on chapter page bounds.
    const chapterView = getChapterView(book, page.chapterIndex, { offset: page.startOffset, limit: page.text.length })
    assert.equal(chapterView.chapterFirstPage, view.chapterFirstPage)
    assert.equal(chapterView.chapterLastPage, view.chapterLastPage)
    assert.equal(chapterView.start, page.startOffset)
    assert.equal(chapterView.text, page.text, 'reading the chapter from a page start yields the page text')
    assert.ok(view.chapterFirstPage <= i && i <= view.chapterLastPage)
    assert.equal(page.chapterPageIndex, i - view.chapterFirstPage, 'chapterPageIndex matches the global index relative to the chapter range')
    if (i === view.chapterFirstPage) assert.equal(page.chapterPageIndex, 0)
    if (i === view.chapterLastPage) assert.equal(page.chapterPageIndex, view.chapterLastPage - view.chapterFirstPage)
    if (page.chapterIndex !== previousChapter) {
      assert.equal(view.chapterFirstPage, i, 'a new chapter starts on the current page')
      assert.equal(seenChapters.has(page.chapterIndex), false, 'chapters appear in order without returning')
      seenChapters.add(page.chapterIndex)
      assert.equal(page.chapterIndex, Math.max(previousChapter + 1, 0))
      previousChapter = page.chapterIndex
    }
  }
  assert.equal(getPageView(book, 0).chapterFirstPage, 0)
  assert.equal(getPageView(book, total - 1).progress, 1)
  assert.equal(getPageView(book, total - 1).chapterLastPage, total - 1)

  // Chapter page ranges form a partition of all pages in chapter order.
  let expectedFirst = 0
  for (let ci = 0; ci < book.chapters.length; ci++) {
    const chapterView = getChapterView(book, ci)
    assert.equal(chapterView.chapterFirstPage, expectedFirst, `chapter ${ci} follows the previous chapter's pages`)
    assert.ok(chapterView.chapterLastPage >= chapterView.chapterFirstPage)
    for (let p = chapterView.chapterFirstPage; p <= chapterView.chapterLastPage; p++) {
      assert.equal(book.pages[p].chapterIndex, ci)
      assert.equal(book.pages[p].chapterPageIndex, p - chapterView.chapterFirstPage)
    }
    expectedFirst = chapterView.chapterLastPage + 1
  }
  assert.equal(expectedFirst, total, 'every page belongs to exactly one chapter')
  assert.equal(seenChapters.size, book.chapters.length)

  // Every TOC entry lands on the heading text inside its page.
  const toc = getToc(book)
  assert.ok(toc.length >= book.chapters.length)
  for (const entry of toc) {
    const loc = resolveLocation(book, { tocId: entry.id })
    assert.deepEqual(loc, { pageIndex: entry.pageIndex, chapterIndex: entry.chapterIndex, offset: entry.offset }, `TOC entry "${entry.title}"`)
    const page = getPage(book, loc.pageIndex)
    assert.equal(page.chapterIndex, entry.chapterIndex)
    const local = entry.offset - page.startOffset
    assert.ok(local >= 0, `TOC entry "${entry.title}" is not before its page`)
    assert.ok(local + entry.title.length <= page.text.length, `TOC entry "${entry.title}" is fully visible on its page`)
    assert.equal(page.text.slice(local, local + entry.title.length), entry.title, `page ${page.index} shows the heading "${entry.title}"`)
    assert.equal(book.chapters[entry.chapterIndex].text.slice(entry.offset, entry.offset + entry.title.length), entry.title)

    // The target offset starts a page segment whose block is the heading itself.
    const segment = page.segments.find((candidate) => candidate.chapterOffset === entry.offset)
    assert.ok(segment, `TOC offset ${entry.offset} starts a segment on page ${page.index}`)
    assert.equal(segment.chapterOffset, entry.offset)
    assert.equal(segment.start, 0, 'headings are never cut by pagination')
    const block = book.chapters[entry.chapterIndex].blocks[segment.blockIndex]
    assert.equal(block.type, 'heading')
    assert.equal(block.text, entry.title)

    // All three navigation routes agree: tocId, chapterIndex+offset, and the pageIndex itself.
    assert.deepEqual(resolveLocation(book, { chapterIndex: entry.chapterIndex, offset: entry.offset }), loc)
    assert.deepEqual(resolveLocation(book, { pageIndex: loc.pageIndex }), { pageIndex: loc.pageIndex, chapterIndex: entry.chapterIndex, offset: page.startOffset })
    const window = getChapterView(book, entry.chapterIndex, { offset: entry.offset, limit: entry.title.length + 40 })
    assert.equal(window.start, entry.offset)
    assert.equal(window.text.slice(0, entry.title.length), entry.title)
    assert.equal(window.chapterFirstPage, getPageView(book, page.index).chapterFirstPage)
    assert.ok(entry.pageIndex >= window.chapterFirstPage && entry.pageIndex <= window.chapterLastPage)
  }

  // TOC is in reading order and page indexes are non-decreasing while reading.
  for (let i = 1; i < toc.length; i++) {
    const a = toc[i - 1]
    const b = toc[i]
    assert.ok(a.chapterIndex < b.chapterIndex || (a.chapterIndex === b.chapterIndex && a.offset <= b.offset))
    assert.ok(a.pageIndex <= b.pageIndex, 'TOC page indexes never go backwards in reading order')
  }
}

const budgets: Array<number | undefined> = [undefined, 80, 240, 600]

for (const budget of budgets) {
  const label = budget === undefined ? 'default budget' : `charsPerPage=${budget}`

  describe(`navigation over fixtures/sample.md (${label})`, () => {
    const book = createMarkdownBook(
      { id: `nav-md-${String(budget)}`, sourceName: 'sample.md', markdown: sampleMarkdown, addedAt: 100 },
      budget === undefined ? undefined : { charsPerPage: budget },
    )

    it('satisfies Book invariants', () => {
      assertBookInvariants(book, budget === undefined ? {} : { charsPerPage: budget })
    })

    it('navigates pages, chapters and TOC entries to the right text', () => {
      verifyNavigation(book)
    })

    it('jumps to a mid-chapter TOC target and reads the expected heading', () => {
      const target = book.toc.find((entry) => entry.title === '页边的三种写法')
      assert.ok(target)
      assert.ok(target.offset > 0)
      const loc = resolveLocation(book, { tocId: target.id })
      const page = getPage(book, loc.pageIndex)
      assert.equal(page.text.slice(loc.offset - page.startOffset).startsWith('页边的三种写法'), true)
      const view = getChapterView(book, loc.chapterIndex, { offset: loc.offset, limit: 12 })
      assert.equal(view.text, '页边的三种写法\n\n不必把')
      assert.equal(view.chapterTitle, '一、页边不是空白')
      assert.ok(view.chapterFirstPage <= loc.pageIndex && loc.pageIndex <= view.chapterLastPage)
    })

    it('starts every chapter at its first page and reaches its last page', () => {
      for (const chapter of book.chapters) {
        const first = resolveLocation(book, { chapterIndex: chapter.index, offset: 0 })
        const last = resolveLocation(book, { chapterIndex: chapter.index, offset: chapter.text.length })
        assert.equal(book.pages[first.pageIndex].startOffset, 0)
        assert.equal(first.offset, 0)
        assert.equal(book.pages[last.pageIndex].chapterIndex, chapter.index)
        assert.equal(last.pageIndex, getChapterView(book, chapter.index).chapterLastPage)
        assert.ok(last.pageIndex >= first.pageIndex)
        assert.equal(getPageView(book, first.pageIndex).chapterFirstPage, first.pageIndex)
        assert.equal(getPageView(book, last.pageIndex).chapterLastPage, last.pageIndex)
      }
    })
  })

  describe(`navigation over fixtures/sample.epub (${label})`, () => {
    const bookPromise = createEpubBook(
      { id: `nav-epub-${String(budget)}`, sourceName: 'sample.epub', data: new Uint8Array(sampleEpub), addedAt: 200 },
      budget === undefined ? undefined : { charsPerPage: budget },
    )

    it('satisfies Book invariants', async () => {
      assertBookInvariants(await bookPromise, budget === undefined ? {} : { charsPerPage: budget })
    })

    it('navigates pages, chapters and TOC entries to the right text', async () => {
      verifyNavigation(await bookPromise)
    })

    it('jumps to a level-3 TOC target and reads the expected heading', async () => {
      const book = await bookPromise
      const target = book.toc.find((entry) => entry.anchor === 'layers-detail')
      assert.ok(target)
      assert.equal(target.title, '事实、解释与判断')
      assert.equal(target.level, 3)
      assert.equal(target.chapterIndex, 2)
      const loc = resolveLocation(book, { tocId: target.id })
      assert.equal(loc.pageIndex, target.pageIndex)
      assert.equal(loc.chapterIndex, 2)
      assert.equal(loc.offset, target.offset)
      const page = getPage(book, loc.pageIndex)
      assert.equal(page.chapterIndex, 2)
      assert.equal(page.text.slice(loc.offset - page.startOffset, loc.offset - page.startOffset + target.title.length), '事实、解释与判断')
      const view = getChapterView(book, loc.chapterIndex, { offset: loc.offset, limit: 12 })
      assert.equal(view.text, '事实、解释与判断\n\n让我')
      assert.equal(view.chapterTitle, '第二章 · 让机器学会等待')
      const parent = book.toc.find((entry) => entry.anchor === 'layers')
      assert.ok(parent)
      assert.ok(parent.offset < target.offset)
      assert.equal(parent.chapterIndex, target.chapterIndex)
      assert.ok(parent.pageIndex <= target.pageIndex)
    })

    it('starts every chapter at its first page and reaches its last page', async () => {
      const book = await bookPromise
      for (const chapter of book.chapters) {
        const first = resolveLocation(book, { chapterIndex: chapter.index, offset: 0 })
        const last = resolveLocation(book, { chapterIndex: chapter.index, offset: chapter.text.length })
        assert.equal(book.pages[first.pageIndex].startOffset, 0)
        assert.equal(first.offset, 0)
        assert.equal(book.pages[last.pageIndex].chapterIndex, chapter.index)
        assert.equal(last.pageIndex, getChapterView(book, chapter.index).chapterLastPage)
        assert.ok(last.pageIndex >= first.pageIndex)
        assert.equal(getPageView(book, first.pageIndex).chapterFirstPage, first.pageIndex)
        assert.equal(getPageView(book, last.pageIndex).chapterLastPage, last.pageIndex)
      }
    })
  })
}

describe('page-turn walkthrough', () => {
  it('reads the whole EPUB fixture page by page without gaps in text coverage', async () => {
    const book = await createEpubBook({ id: 'walk', sourceName: 'sample.epub', data: new Uint8Array(sampleEpub), addedAt: 1 }, { charsPerPage: 320 })
    // Simulate pressing "next page" from the first to the last page.
    let cursor = resolveLocation(book, { pageIndex: 0 })
    const visited: number[] = []
    for (;;) {
      const view = getPageView(book, cursor.pageIndex)
      visited.push(view.page.index)
      assert.equal(view.page.chapterIndex, cursor.chapterIndex)
      const remainingInChapter = book.chapters[cursor.chapterIndex].text.slice(cursor.offset)
      assert.ok(remainingInChapter.length > 0)
      if (view.page.index === book.pages.length - 1) break
      const next = resolveLocation(book, { pageIndex: view.page.index + 1 })
      assert.equal(next.pageIndex, view.page.index + 1)
      cursor = next
    }
    assert.deepEqual(visited, book.pages.map((page) => page.index), 'every page is visited once in order')
    // Each chapter's pages together expose every character of chapter.text (separators included inside pages or skipped at breaks).
    for (const chapter of book.chapters) {
      const pages = book.pages.filter((page) => page.chapterIndex === chapter.index)
      const pieces: string[] = []
      let previousEnd = 0
      for (const page of pages) {
        const gap = chapter.text.slice(previousEnd, page.startOffset)
        assert.ok(gap === '' || gap === '\n\n', 'only the "\\n\\n" block separator may fall between consecutive pages')
        pieces.push(page.text)
        previousEnd = page.endOffset
      }
      // Re-insert the skipped separators and compare with the canonical chapter text.
      let rebuilt = ''
      previousEnd = 0
      for (const page of pages) {
        rebuilt += chapter.text.slice(previousEnd, page.startOffset) + page.text
        previousEnd = page.endOffset
      }
      assert.equal(rebuilt, chapter.text, `pages of chapter ${chapter.index} reconstruct chapter.text`)
    }
  })

  it('reads the whole Markdown fixture page by page and reconstructs every chapter', () => {
    const book = createMarkdownBook({ id: 'walk-md', sourceName: 'sample.md', markdown: sampleMarkdown, addedAt: 1 }, { charsPerPage: 320 })
    for (const chapter of book.chapters) {
      const pages = book.pages.filter((page) => page.chapterIndex === chapter.index)
      let rebuilt = ''
      let previousEnd = 0
      for (const page of pages) {
        const gap = chapter.text.slice(previousEnd, page.startOffset)
        assert.ok(gap === '' || gap === '\n\n')
        rebuilt += gap + page.text
        previousEnd = page.endOffset
      }
      assert.equal(previousEnd, chapter.text.length)
      assert.equal(rebuilt, chapter.text)
    }
  })
})
