import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ReaderError,
  assignPageIndexesToToc,
  createEpubBook,
  createMarkdownBook,
  findPageIndexForOffset,
  findTocEntry,
  getChapterView,
  getPage,
  getPageView,
  getToc,
  paginateChapters,
  resolveLocation,
  resolveRange,
  searchBook,
  summarizeBook,
} from '../../src/core/index.ts'
import type { Book, Chapter, MarkdownBookInput, TocEntry } from '../../src/core/index.ts'
import { assertBookInvariants } from './helpers/invariants.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.resolve(here, '../../fixtures')
const sampleMarkdown = fs.readFileSync(path.join(fixtures, 'sample.md'), 'utf8')
const sampleEpub = new Uint8Array(fs.readFileSync(path.join(fixtures, 'sample.epub')))

function make(
  markdown: string,
  extra: Partial<MarkdownBookInput> = {},
  options?: { charsPerPage?: number },
): Book {
  return createMarkdownBook({ id: 'q-book', sourceName: 'q.md', markdown, addedAt: 42, ...extra }, options)
}

function expectCode(fn: () => unknown, code: string, label: string): void {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof ReaderError, `${label}: expected ReaderError, got ${String(caught)}`)
  assert.equal(caught.code, code, `${label}: wrong error code (${caught.message})`)
}

/** A valid Book whose middle chapter is completely empty (placeholder page). */
function rawBookWithEmptyChapter(): Book {
  const chapters: Chapter[] = [
    {
      index: 0,
      id: 'sec-0',
      title: '第一章',
      href: 'raw',
      text: '第一章\n\n甲章节正文。',
      blocks: [
        { index: 0, type: 'heading', text: '第一章', level: 2 },
        { index: 1, type: 'paragraph', text: '甲章节正文。' },
      ],
    },
    { index: 1, id: 'sec-1', title: '空白章', href: 'raw', text: '', blocks: [] },
    {
      index: 2,
      id: 'sec-2',
      title: '第三章',
      href: 'raw',
      text: '第三章\n\n丙章节正文。',
      blocks: [
        { index: 0, type: 'heading', text: '第三章', level: 2 },
        { index: 1, type: 'paragraph', text: '丙章节正文。' },
      ],
    },
  ]
  const { pages } = paginateChapters(chapters, { charsPerPage: 8 })
  const toc = assignPageIndexesToToc(
    chapters.map((chapter) => ({
      id: `toc-${chapter.index}`,
      title: chapter.title,
      level: 1,
      chapterIndex: chapter.index,
      offset: 0,
      pageIndex: 0,
    })),
    pages,
  )
  return {
    schemaVersion: 1,
    id: 'raw-book',
    title: '原始构造',
    format: 'markdown',
    sourceName: 'raw',
    addedAt: 5,
    chapters,
    toc,
    pages,
    totalChars: chapters.reduce((sum, chapter) => sum + chapter.text.length, 0),
  }
}

describe('summary, TOC and page accessors', () => {
  const mdBook = make(sampleMarkdown, { id: 'sample-md', sourceName: 'sample.md' }, { charsPerPage: 120 })

  it('summarizeBook returns exactly the BookSummary fields', async () => {
    assert.deepEqual(summarizeBook(mdBook), {
      id: 'sample-md',
      title: '在页边思考',
      format: 'markdown',
      sourceName: 'sample.md',
      addedAt: 42,
      chapterCount: mdBook.chapters.length,
      pageCount: mdBook.pages.length,
      totalChars: mdBook.totalChars,
    })
    assert.equal('author' in summarizeBook(mdBook), false)
    const epubBook = await createEpubBook({ id: 'sample-epub', sourceName: 'sample.epub', data: new Uint8Array(sampleEpub), addedAt: 7 })
    const summary = summarizeBook(epubBook)
    assert.equal(summary.author, '沈知微')
    assert.equal(summary.format, 'epub')
    assert.equal(summary.pageCount, epubBook.pages.length)
    assert.equal(summary.chapterCount, 5)
    assert.equal(summary.totalChars, epubBook.totalChars)
    assert.deepEqual(Object.keys(summary).sort(), ['addedAt', 'author', 'chapterCount', 'format', 'id', 'pageCount', 'sourceName', 'title', 'totalChars'])
  })

  it('summarizeBook reports a PDF book page count from pdf.pageCount with zero text chapters', () => {
    const pdfBook: Book = {
      schemaVersion: 1,
      id: 'pdf-1',
      title: 'PDF Book',
      format: 'pdf',
      sourceName: 'book.pdf',
      addedAt: 42,
      chapters: [],
      toc: [],
      pages: [],
      totalChars: 0,
      pdf: { pageCount: 7, outline: [{ title: 'Chapter', level: 1, pageIndex: 0 }] },
    }
    assert.deepEqual(summarizeBook(pdfBook), {
      id: 'pdf-1',
      title: 'PDF Book',
      format: 'pdf',
      sourceName: 'book.pdf',
      addedAt: 42,
      chapterCount: 0,
      pageCount: 7,
      totalChars: 0,
    })
  })

  it('getToc returns the reading-order TOC as copies', () => {
    const toc = getToc(mdBook)
    assert.deepEqual(toc, mdBook.toc)
    assert.notEqual(toc, mdBook.toc)
    toc[0].title = '被篡改了'
    toc.pop()
    assert.equal(mdBook.toc[0].title, '在页边思考')
    assert.equal(mdBook.toc.length, 16)
  })

  it('findTocEntry finds entries by id and returns undefined otherwise', () => {
    const entry = mdBook.toc[5]
    assert.deepEqual(findTocEntry(mdBook, entry.id), entry)
    assert.equal(findTocEntry(mdBook, 'toc-does-not-exist'), undefined)
    assert.equal(findTocEntry(mdBook, ''), undefined)
    assert.equal(findTocEntry(mdBook, undefined as unknown as string), undefined)
    assert.equal(findTocEntry(mdBook, 'TOC-0'), undefined, 'ids are matched exactly')
  })

  it('getPage returns the stored page and rejects invalid indexes with page-invalid', () => {
    for (let i = 0; i < mdBook.pages.length; i++) {
      assert.equal(getPage(mdBook, i), mdBook.pages[i])
    }
    for (const bad of [-1, mdBook.pages.length, mdBook.pages.length + 10, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0' as unknown as number, undefined as unknown as number, null as unknown as number]) {
      expectCode(() => getPage(mdBook, bad), 'page-invalid', `getPage(${String(bad)})`)
    }
  })

  it('getPageView reports chapter context, progress and chapter page bounds', () => {
    const total = mdBook.pages.length
    let previousProgress = 0
    for (let i = 0; i < total; i++) {
      const view = getPageView(mdBook, i)
      const page = mdBook.pages[i]
      assert.equal(view.page, page)
      assert.equal(view.chapterTitle, mdBook.chapters[page.chapterIndex].title)
      assert.equal(view.progress, (i + 1) / total)
      assert.ok(view.progress > previousProgress && view.progress <= 1)
      previousProgress = view.progress
      const indexes = mdBook.pages.filter((candidate) => candidate.chapterIndex === page.chapterIndex).map((candidate) => candidate.index)
      assert.equal(view.chapterFirstPage, indexes[0])
      assert.equal(view.chapterLastPage, indexes[indexes.length - 1])
      assert.ok(view.chapterFirstPage <= i && i <= view.chapterLastPage)
      if (i === 0) assert.equal(view.chapterFirstPage, 0)
    }
    assert.equal(getPageView(mdBook, total - 1).progress, 1)
    for (const bad of [-1, total, 2.5, Number.NaN, undefined as unknown as number]) {
      expectCode(() => getPageView(mdBook, bad), 'page-invalid', `getPageView(${String(bad)})`)
    }
  })
})

describe('getChapterView', () => {
  const mdBook = make(sampleMarkdown, { id: 'view', sourceName: 'sample.md' }, { charsPerPage: 120 })

  it('returns the default window (offset 0, up to 6000 chars) with page bounds', () => {
    const chapterIndex = 1
    const chapter = mdBook.chapters[chapterIndex]
    const view = getChapterView(mdBook, chapterIndex)
    assert.equal(view.chapterIndex, chapterIndex)
    assert.equal(view.chapterTitle, chapter.title)
    assert.equal(view.offset, 0)
    assert.equal(view.start, 0)
    assert.equal(view.totalChars, chapter.text.length)
    assert.equal(view.end, Math.min(6000, chapter.text.length))
    assert.equal(view.text, chapter.text.slice(0, Math.min(6000, chapter.text.length)))
    assert.equal(view.end, view.start + view.text.length)
    assert.equal(view.truncated, view.end < view.totalChars)
    assert.equal(view.truncated, false, 'the fixture chapter is shorter than 6000 chars')
    const first = mdBook.pages.find((page) => page.chapterIndex === chapterIndex)?.index
    const last = [...mdBook.pages].reverse().find((page) => page.chapterIndex === chapterIndex)?.index
    assert.equal(view.chapterFirstPage, first)
    assert.equal(view.chapterLastPage, last)
    assert.equal(getChapterView(mdBook, chapterIndex, {}).text, view.text)
    assert.equal(getChapterView(mdBook, chapterIndex, { offset: undefined, limit: undefined }).text, view.text)
  })

  it('slices any offset/limit exactly and reports truncation', () => {
    const chapterIndex = 4
    const chapter = mdBook.chapters[chapterIndex]
    for (const [offset, limit] of [[0, 1], [0, 10], [5, 25], [chapter.text.length - 3, 50], [chapter.text.length, 10], [chapter.text.length + 100, 10]]) {
      const view = getChapterView(mdBook, chapterIndex, { offset, limit })
      assert.equal(view.offset, offset)
      assert.equal(view.start, Math.min(offset, chapter.text.length))
      assert.equal(view.end, view.start + view.text.length)
      assert.equal(view.text, chapter.text.slice(view.start, Math.min(chapter.text.length, view.start + limit)))
      assert.equal(view.end, Math.min(chapter.text.length, view.start + limit))
      assert.equal(view.truncated, view.end < chapter.text.length)
      assert.equal(view.totalChars, chapter.text.length)
    }
    for (let offset = 0; offset < chapter.text.length + 30; offset += 37) {
      const view = getChapterView(mdBook, chapterIndex, { offset, limit: 80 })
      assert.equal(view.text, chapter.text.slice(Math.min(offset, chapter.text.length), Math.min(offset, chapter.text.length) + 80))
      assert.equal(view.offset, offset)
    }
  })

  it('clamps out-of-range offsets, caps limit at 20000 and floors fractional values', () => {
    const longParagraph = '这是一个用于测试分段读取的长段落。'.repeat(1300) // > 20000 chars
    const book = make(`## 长章节\n\n${longParagraph}\n`, { id: 'long' })
    const chapter = book.chapters[0]
    assert.ok(chapter.text.length > 21000)

    const full = getChapterView(book, 0, { limit: 100000 })
    assert.equal(full.text.length, 20000, 'limit is capped at 20000')
    assert.equal(full.end, 20000)
    assert.equal(full.truncated, true)
    assert.equal(full.text, chapter.text.slice(0, 20000))

    const requestedHuge = getChapterView(book, 0, { limit: Number.POSITIVE_INFINITY })
    assert.equal(requestedHuge.end, 20000)

    const tail = getChapterView(book, 0, { offset: chapter.text.length - 100, limit: 50000 })
    assert.equal(tail.text.length, 100)
    assert.equal(tail.end, chapter.text.length)
    assert.equal(tail.truncated, false, 'nothing remains after the end of the chapter')

    const atEnd = getChapterView(book, 0, { offset: chapter.text.length, limit: 100 })
    assert.deepEqual([atEnd.offset, atEnd.start, atEnd.end, atEnd.text, atEnd.truncated], [chapter.text.length, chapter.text.length, chapter.text.length, '', false])

    const pastEnd = getChapterView(book, 0, { offset: chapter.text.length + 999, limit: 100 })
    assert.deepEqual([pastEnd.offset, pastEnd.start, pastEnd.end, pastEnd.text, pastEnd.truncated], [chapter.text.length + 999, chapter.text.length, chapter.text.length, '', false])

    const negative = getChapterView(book, 0, { offset: -25, limit: 30 })
    assert.equal(negative.offset, -25)
    assert.equal(negative.start, 0)
    assert.equal(negative.end, 30)
    assert.equal(negative.text, chapter.text.slice(0, 30))
    assert.equal(negative.truncated, true)

    const fractional = getChapterView(book, 0, { offset: 10.9, limit: 20.8 })
    assert.equal(fractional.offset, 10)
    assert.equal(fractional.start, 10)
    assert.equal(fractional.end, 30)
    assert.equal(fractional.text, chapter.text.slice(10, 30))

    const zeroLimit = getChapterView(book, 0, { offset: 5, limit: 0 })
    assert.deepEqual([zeroLimit.start, zeroLimit.end, zeroLimit.text, zeroLimit.truncated], [5, 5, '', true])
    const negativeLimit = getChapterView(book, 0, { offset: 5, limit: -10 })
    assert.deepEqual([negativeLimit.start, negativeLimit.end, negativeLimit.text, negativeLimit.truncated], [5, 5, '', true])

    const nanOffset = getChapterView(book, 0, { offset: Number.NaN, limit: 10 })
    assert.deepEqual([nanOffset.offset, nanOffset.start, nanOffset.end], [0, 0, 10])
    const nanLimit = getChapterView(book, 0, { offset: 0, limit: Number.NaN })
    assert.equal(nanLimit.end, 6000, 'NaN limit falls back to the default 6000')

    // Nothing remains once the end is reached even when the requested limit was capped.
    const short = getChapterView(mdBook, 1, { limit: 999999 })
    assert.equal(short.truncated, false)
    assert.equal(short.end, mdBook.chapters[1].text.length)
  })

  it('rejects invalid chapter indexes with chapter-invalid', () => {
    for (const bad of [-1, mdBook.chapters.length, mdBook.chapters.length + 3, 1.2, Number.NaN, Number.POSITIVE_INFINITY, '1' as unknown as number, undefined as unknown as number]) {
      expectCode(() => getChapterView(mdBook, bad), 'chapter-invalid', `getChapterView(${String(bad)})`)
    }
  })
})

describe('searchBook', () => {
  it('is case-insensitive, literal and non-overlapping with exact offsets', () => {
    const book = make('## 搜索\n\nAlpha beta ALPHA alpha. a.b axb [x] (y) C++\n')
    const chapter = book.chapters[0]
    const alphaHits = searchBook(book, 'alpha')
    assert.equal(alphaHits.length, 3)
    const expectedStarts = [chapter.text.indexOf('Alpha'), chapter.text.indexOf('ALPHA'), chapter.text.indexOf('alpha.')]
    assert.deepEqual(alphaHits.map((hit) => hit.start), expectedStarts)
    assert.deepEqual(alphaHits.map((hit) => hit.end), expectedStarts.map((start) => start + 5))
    for (const hit of alphaHits) {
      assert.equal(chapter.text.slice(hit.start, hit.end).toLowerCase(), 'alpha')
      assert.equal(hit.chapterIndex, 0)
      assert.equal(hit.chapterTitle, '搜索')
      assert.equal(hit.pageIndex, 0)
    }
    assert.equal(searchBook(book, 'ALPHA').length, 3, 'uppercase queries behave the same')
    assert.equal(searchBook(book, 'aLpHa').length, 3)

    // Regular-expression metacharacters are matched literally.
    const literal = searchBook(book, 'a.b')
    assert.equal(literal.length, 1)
    assert.equal(chapter.text.slice(literal[0].start, literal[0].end), 'a.b')
    assert.equal(searchBook(book, 'axb').length, 1)
    assert.equal(searchBook(book, '[x]').length, 1)
    assert.equal(searchBook(book, '(y)').length, 1)
    assert.equal(searchBook(book, 'c++').length, 1)
    assert.equal(chapter.text.slice(searchBook(book, 'c++')[0].start, searchBook(book, 'c++')[0].end), 'C++')
    assert.deepEqual(searchBook(book, '.*'), [])
    assert.equal(chapter.text.slice(literal[0].start, literal[0].end).toLowerCase(), 'a.b')

    const overlap = make('## 重叠\n\nababa aaaaaa\n')
    const overlapText = overlap.chapters[0].text
    const aba = searchBook(overlap, 'aba')
    assert.equal(aba.length, 1, 'overlapping matches are not reported')
    assert.equal(aba[0].start, overlapText.indexOf('ababa'))
    const aa = searchBook(overlap, 'aa')
    assert.deepEqual(aa.map((hit) => hit.start - overlapText.indexOf('aaaaaa')), [0, 2, 4], 'non-overlapping scan advances by the needle length')
    assert.ok(aa.every((hit, i) => i === 0 || hit.start >= aa[i - 1].end))
  })

  it('returns [] for empty or whitespace-only queries', () => {
    const book = make(sampleMarkdown)
    for (const query of ['', '   ', '\n\t ', '\u3000\u3000']) assert.deepEqual(searchBook(book, query), [])
    assert.deepEqual(searchBook(book, undefined as unknown as string), [])
  })

  it('searches across chapters in reading order and can be restricted to one chapter', () => {
    const book = make('## 第一章 甲\n\n关键词 在第一章。\n\n更多文字。\n\n## 第二章 乙\n\n关键词 在第二章。\n\n关键词 又出现一次。\n\n## 第三章 丙\n\n没有匹配。\n', {}, { charsPerPage: 16 })
    const hits = searchBook(book, '关键词')
    assert.equal(hits.length, 3)
    assert.deepEqual(hits.map((hit) => hit.chapterIndex), [0, 1, 1])
    assert.deepEqual(hits.map((hit) => hit.chapterTitle), ['第一章 甲', '第二章 乙', '第二章 乙'])
    assert.ok(hits[1].start < hits[2].start)
    for (const hit of hits) {
      const chapter = book.chapters[hit.chapterIndex]
      assert.equal(chapter.text.slice(hit.start, hit.end), '关键词')
      const page = book.pages[hit.pageIndex]
      assert.equal(page.chapterIndex, hit.chapterIndex)
      assert.ok(hit.start >= page.startOffset && hit.start < page.endOffset, 'pageIndex is the page containing start')
      assert.ok(hit.pageIndex >= book.toc.find((entry) => entry.chapterIndex === hit.chapterIndex)!.pageIndex)
      assert.ok(hit.snippet.includes('关键词'))
    }
    const onlySecond = searchBook(book, '关键词', { chapterIndex: 1 })
    assert.equal(onlySecond.length, 2)
    assert.ok(onlySecond.every((hit) => hit.chapterIndex === 1))
    assert.deepEqual(onlySecond, hits.slice(1))
    assert.deepEqual(searchBook(book, '关键词', { chapterIndex: 2 }), [])
    assert.deepEqual(searchBook(book, '关键词', { chapterIndex: 0 }), hits.slice(0, 1))
    for (const bad of [-1, 3, 1.5, Number.NaN]) {
      expectCode(() => searchBook(book, '关键词', { chapterIndex: bad }), 'chapter-invalid', `searchBook chapterIndex=${String(bad)}`)
    }
  })

  it('applies the default limit of 10 and caps it at 30', () => {
    const book = make('## 多次\n\n' + 'ha '.repeat(50) + '\n')
    assert.equal(book.chapters[0].text.split('ha').length - 1, 50)
    const byDefault = searchBook(book, 'ha')
    assert.equal(byDefault.length, 10)
    assert.equal(searchBook(book, 'ha', {}).length, 10)
    assert.equal(searchBook(book, 'ha', { limit: 5 }).length, 5)
    assert.equal(searchBook(book, 'ha', { limit: 30 }).length, 30)
    assert.equal(searchBook(book, 'ha', { limit: 100 }).length, 30, 'limit is capped at 30')
    assert.equal(searchBook(book, 'ha', { limit: 1000 }).length, 30)
    assert.deepEqual(searchBook(book, 'ha', { limit: 0 }), [])
    assert.deepEqual(searchBook(book, 'ha', { limit: -3 }), [])
    assert.equal(searchBook(book, 'ha', { limit: 60 }).length, 30)
    const all = searchBook(book, 'ha', { limit: 30 })
    for (let i = 1; i < all.length; i++) assert.ok(all[i].start > all[i - 1].start)
    const firstTen = searchBook(book, 'ha')
    assert.deepEqual(firstTen, all.slice(0, 10))
    // Combined with chapterIndex.
    assert.equal(searchBook(book, 'ha', { chapterIndex: 0, limit: 7 }).length, 7)
  })

  it('builds a whitespace-collapsed snippet with about 60 chars of context on each side', () => {
    const source = '## 摘录\n\n' + '甲'.repeat(80) + '寻找目标词' + '乙'.repeat(80) + '。\n'
    const book = make(source)
    const chapter = book.chapters[0]
    const hits = searchBook(book, '目标词')
    assert.equal(hits.length, 1)
    const hit = hits[0]
    assert.equal(hit.start, chapter.text.indexOf('目标词'))
    assert.equal(hit.end, hit.start + 3)
    assert.equal(hit.snippet, '…' + '甲'.repeat(58) + '寻找目标词' + '乙'.repeat(60) + '…')
    assert.equal(hit.snippet.startsWith('…'), true)
    assert.equal(hit.snippet.endsWith('…'), true)
    assert.equal(hit.snippet.includes('\n'), false)

    // No ellipsis when the whole match and its context fit into the chapter.
    const shortBook = make('## 短章\n\n前面 目标词 后面\n')
    const shortHit = searchBook(shortBook, '目标词')[0]
    assert.equal(shortHit.snippet, '短章 前面 目标词 后面')

    // Matches spanning block separators are found, and newlines are folded in the snippet.
    const folded = make('## 折行\n\n第一段结尾\n\n第二段开头继续。\n')
    const across = searchBook(folded, '结尾\n\n第二段')
    assert.equal(across.length, 1)
    assert.equal(folded.chapters[0].text.slice(across[0].start, across[0].end), '结尾\n\n第二段')
    assert.equal(across[0].snippet, '折行 第一段结尾 第二段开头继续。')
  })

  it('works on the Chinese fixture book with sensible ordering and limits', () => {
    const book = make(sampleMarkdown, { id: 'search-md' }, { charsPerPage: 300 })
    const hits = searchBook(book, '页边')
    assert.equal(hits.length, 10)
    for (let i = 1; i < hits.length; i++) {
      assert.ok(hits[i].chapterIndex > hits[i - 1].chapterIndex || (hits[i].chapterIndex === hits[i - 1].chapterIndex && hits[i].start > hits[i - 1].start))
    }
    for (const hit of hits) {
      const chapter = book.chapters[hit.chapterIndex]
      assert.equal(chapter.text.slice(hit.start, hit.end), '页边')
      assert.ok(hit.snippet.includes('页边'))
      assert.ok(hit.snippet.length <= 60 + 2 + 60 + 2 + 2)
      assert.equal(/[\n\r\t]| {2,}/.test(hit.snippet), false)
      assert.equal(book.pages[hit.pageIndex].chapterIndex, hit.chapterIndex)
    }
    const all = searchBook(book, '页边', { limit: 30 })
    assert.equal(all.length, 30)
    assert.deepEqual(searchBook(book, '页边', { limit: 30 }), all)
    assert.deepEqual(searchBook(book, '页边', { limit: 30 }).slice(0, 10), hits)
    const inChapterTwo = searchBook(book, '页边', { chapterIndex: 1, limit: 30 })
    assert.ok(inChapterTwo.length > 0)
    assert.ok(inChapterTwo.every((hit) => hit.chapterIndex === 1))
    // English term with mixed case inside the Chinese text.
    const aiHits = searchBook(book, 'ai', { limit: 30 })
    assert.ok(aiHits.length >= 3)
    for (const hit of aiHits) assert.equal(book.chapters[hit.chapterIndex].text.slice(hit.start, hit.end).toLowerCase(), 'ai')
  })
})

describe('resolveRange', () => {
  const mdBook = make(sampleMarkdown, { id: 'range-book', sourceName: 'sample.md' }, { charsPerPage: 120 })

  it('resolves quote, surrounding context, chapter title and containing page', () => {
    const chapterIndex = 1
    const chapter = mdBook.chapters[chapterIndex]
    const quoteText = '页边批注不需要完整，不需要体面'
    const start = chapter.text.indexOf(quoteText)
    assert.ok(start > 220)
    const end = start + quoteText.length
    const resolved = resolveRange(mdBook, { chapterIndex, start, end })
    assert.equal(resolved.bookId, 'range-book')
    assert.equal(resolved.chapterIndex, chapterIndex)
    assert.equal(resolved.chapterTitle, chapter.title)
    assert.equal(resolved.start, start)
    assert.equal(resolved.end, end)
    assert.equal(resolved.quote, quoteText)
    assert.equal(resolved.before, chapter.text.slice(start - 220, start))
    assert.equal(resolved.before.length, 220)
    assert.equal(resolved.after, chapter.text.slice(end, end + 220))
    assert.equal(resolved.after.length, 220)
    const page = mdBook.pages[resolved.pageIndex]
    assert.equal(page.chapterIndex, chapterIndex)
    assert.ok(start >= page.startOffset && start < page.endOffset, 'pageIndex is the page containing start')
    assert.equal(resolved.pageIndex, findPageIndexForOffset(mdBook, chapterIndex, start))
    assert.equal(mdBook.chapters[chapterIndex].text.slice(resolved.start, resolved.end), resolved.quote)
  })

  it('validates bookId when provided and fills it from the book', () => {
    const chapter = mdBook.chapters[0]
    const plain = resolveRange(mdBook, { chapterIndex: 0, start: 0, end: 5 })
    assert.equal(plain.bookId, 'range-book')
    assert.equal(plain.quote, '在页边思考')
    const withId = resolveRange(mdBook, { bookId: 'range-book', chapterIndex: 0, start: 0, end: 5 })
    assert.deepEqual(withId, plain)
    expectCode(() => resolveRange(mdBook, { bookId: 'another-book', chapterIndex: 0, start: 0, end: 5 }), 'range-invalid', 'bookId mismatch')
    expectCode(() => resolveRange(mdBook, { bookId: '', chapterIndex: 0, start: 0, end: 5 }), 'range-invalid', 'empty bookId')
    expectCode(() => resolveRange(mdBook, { bookId: 'another-book', chapterIndex: -1, start: -5, end: 999999 }), 'range-invalid', 'bookId is checked before the chapter')
  })

  it('honours before/after options, clamps them to 0..1200 and truncates at chapter edges', () => {
    const chapterIndex = 1
    const chapter = mdBook.chapters[chapterIndex]
    const quote = '页边批注不需要完整，不需要体面'
    const s = chapter.text.indexOf(quote)
    const e = s + quote.length
    const zero = resolveRange(mdBook, { chapterIndex, start: s, end: e }, { before: 0, after: 0 })
    assert.equal(zero.before, '')
    assert.equal(zero.after, '')
    assert.equal(zero.quote, quote)
    const small = resolveRange(mdBook, { chapterIndex, start: s, end: e }, { before: 7, after: 11 })
    assert.equal(small.before, chapter.text.slice(s - 7, s))
    assert.equal(small.before.length, 7)
    assert.equal(small.after, chapter.text.slice(e, e + 11))
    assert.equal(small.after.length, 11)
    const maxed = resolveRange(mdBook, { chapterIndex, start: s, end: e }, { before: 99999, after: 99999 })
    assert.equal(maxed.before.length, Math.min(1200, s))
    assert.equal(maxed.after.length, Math.min(1200, chapter.text.length - e))
    assert.equal(maxed.before, chapter.text.slice(Math.max(0, s - 1200), s))
    assert.equal(maxed.after, chapter.text.slice(e, e + 1200))
    const negative = resolveRange(mdBook, { chapterIndex, start: s, end: e }, { before: -5, after: -1 })
    assert.equal(negative.before, '')
    assert.equal(negative.after, '')
    const fractional = resolveRange(mdBook, { chapterIndex, start: s, end: e }, { before: 3.9, after: 4.1 })
    assert.equal(fractional.before.length, 3)
    assert.equal(fractional.after.length, 4)
    const atStart = resolveRange(mdBook, { chapterIndex, start: 0, end: 5 }, { before: 220, after: 10 })
    assert.equal(atStart.before, '')
    assert.equal(atStart.after, chapter.text.slice(5, 15))
    assert.equal(atStart.after.length, 10)
    const lastChapter = mdBook.chapters[mdBook.chapters.length - 1]
    const tailStart = lastChapter.text.length - 12
    const atEnd = resolveRange(mdBook, { chapterIndex: mdBook.chapters.length - 1, start: tailStart, end: lastChapter.text.length }, { after: 500 })
    assert.equal(atEnd.quote, lastChapter.text.slice(tailStart))
    assert.equal(atEnd.after, '')
    assert.equal(atEnd.before, lastChapter.text.slice(tailStart - 220, tailStart))
  })

  it('never truncates a long quote', () => {
    const longParagraph = '这是一个用于测试超长引用的段落。'.repeat(800)
    const book = make(`## 超长引用\n\n${longParagraph}\n`, { id: 'long-quote' })
    const chapter = book.chapters[0]
    assert.ok(chapter.text.length > 12000)
    const resolved = resolveRange(book, { chapterIndex: 0, start: 100, end: 9100 })
    assert.equal(resolved.quote.length, 9000)
    assert.equal(resolved.quote, chapter.text.slice(100, 9100))
    assert.equal(resolved.before, chapter.text.slice(0, 100))
    assert.equal(resolved.after, chapter.text.slice(9100, 9100 + 220))
    const centered = resolveRange(book, { chapterIndex: 0, start: 2000, end: 2500 })
    assert.equal(centered.before.length, 220, 'default context is 220 chars on each side')
    assert.equal(centered.before, chapter.text.slice(1780, 2000))
    assert.equal(centered.after.length, 220)
    assert.equal(centered.after, chapter.text.slice(2500, 2720))
    const explicitMax = resolveRange(book, { chapterIndex: 0, start: 2000, end: 2500 }, { before: 1300, after: 1500 })
    assert.equal(explicitMax.before.length, 1200, 'explicit context is capped at 1200')
    assert.equal(explicitMax.after.length, 1200)
    assert.equal(explicitMax.before, chapter.text.slice(800, 2000))
    assert.equal(explicitMax.after, chapter.text.slice(2500, 3700))
    const whole = resolveRange(book, { chapterIndex: 0, start: 0, end: chapter.text.length }, { before: 1200, after: 1200 })
    assert.equal(whole.quote, chapter.text)
    assert.equal(whole.before, '')
    assert.equal(whole.after, '')
  })

  it('rejects invalid chapters, bounds and blank ranges with the right codes', () => {
    const chapter = mdBook.chapters[0]
    const len = chapter.text.length
    for (const bad of [-1, mdBook.chapters.length, 1.5, Number.NaN, undefined as unknown as number, '0' as unknown as number]) {
      expectCode(() => resolveRange(mdBook, { chapterIndex: bad, start: 0, end: 3 }), 'chapter-invalid', `resolveRange chapterIndex=${String(bad)}`)
    }
    const invalidRanges: Array<[number, number, string]> = [
      [-1, 3, 'negative start'],
      [0, 0, 'empty range'],
      [5, 5, 'start equals end'],
      [8, 3, 'start after end'],
      [0, len + 1, 'end beyond chapter'],
      [len, len + 1, 'start at chapter end'],
      [len + 10, len + 20, 'both beyond chapter'],
      [0.5, 3, 'non-integer start'],
      [0, 3.2, 'non-integer end'],
      [Number.NaN, 3, 'NaN start'],
      [0, Number.POSITIVE_INFINITY, 'infinite end'],
      [Number.NEGATIVE_INFINITY, 3, 'negative infinite start'],
    ]
    for (const [start, end, label] of invalidRanges) {
      expectCode(() => resolveRange(mdBook, { chapterIndex: 0, start, end }), 'range-invalid', label)
    }
    expectCode(() => resolveRange(mdBook, undefined as never), 'range-invalid', 'missing range')
    expectCode(() => resolveRange(mdBook, { chapterIndex: 0, start: '0' as unknown as number, end: 3 }), 'range-invalid', 'string start')

    // The "\n\n" separator between two blocks is a whitespace-only range.
    const separator = chapter.text.indexOf('\n\n')
    assert.ok(separator > 0)
    expectCode(() => resolveRange(mdBook, { chapterIndex: 0, start: separator, end: separator + 2 }), 'range-invalid', 'separator only')

    // Whitespace inside a code block (blank line) is rejected as well.
    const codeBook = make('## 空白\n\n```\nline1\n\nline2\n```\n')
    const codeText = codeBook.chapters[0].text
    const blankLine = codeText.indexOf('\n\nline2')
    assert.equal(codeText.slice(blankLine, blankLine + 2), '\n\n')
    expectCode(() => resolveRange(codeBook, { chapterIndex: 0, start: blankLine, end: blankLine + 2 }), 'range-invalid', 'blank line in code')

    // A range that touches whitespace but contains real text is accepted verbatim.
    const withLeadingSeparator = resolveRange(mdBook, { chapterIndex: 0, start: separator, end: separator + 2 + 4 })
    assert.equal(withLeadingSeparator.quote, chapter.text.slice(separator, separator + 6))
    assert.ok(withLeadingSeparator.quote.startsWith('\n\n'))
    assert.equal(withLeadingSeparator.quote.trim().startsWith('我们'), true)
    const withTrailingWhitespace = resolveRange(codeBook, { chapterIndex: 0, start: blankLine - 2, end: blankLine + 2 })
    assert.equal(withTrailingWhitespace.quote, 'e1\n\n')
    assert.equal(withTrailingWhitespace.quote.trim(), 'e1')
  })
})

describe('resolveLocation', () => {
  const mdBook = make(sampleMarkdown, { id: 'loc-book', sourceName: 'sample.md' }, { charsPerPage: 120 })

  it('resolves pageIndex first and returns that page with its startOffset', () => {
    for (let i = 0; i < mdBook.pages.length; i++) {
      const page = mdBook.pages[i]
      const resolved = resolveLocation(mdBook, { pageIndex: i })
      assert.deepEqual(resolved, { pageIndex: i, chapterIndex: page.chapterIndex, offset: page.startOffset })
      assert.equal(mdBook.pages[resolved.pageIndex].chapterIndex, page.chapterIndex)
      assert.equal(mdBook.pages[resolved.pageIndex].startOffset, resolved.offset)
    }
    const targetToc = mdBook.toc.find((entry) => entry.chapterIndex === 4)
    assert.ok(targetToc)
    const byPage = resolveLocation(mdBook, { pageIndex: 2, tocId: targetToc.id, chapterIndex: 7, offset: 50 })
    assert.deepEqual(byPage, { pageIndex: 2, chapterIndex: mdBook.pages[2].chapterIndex, offset: mdBook.pages[2].startOffset })
    const zero = resolveLocation(mdBook, { pageIndex: 0, tocId: 'missing', chapterIndex: 99 })
    assert.equal(zero.pageIndex, 0)
    assert.equal(zero.chapterIndex, mdBook.pages[0].chapterIndex)
  })

  it('rejects an invalid explicit pageIndex instead of falling through', () => {
    const validToc = mdBook.toc[3].id
    for (const bad of [-1, mdBook.pages.length, mdBook.pages.length + 5, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectCode(() => resolveLocation(mdBook, { pageIndex: bad, tocId: validToc, chapterIndex: 0 }), 'page-invalid', `resolveLocation pageIndex=${String(bad)}`)
    }
  })

  it('resolves tocId targets and prefers them over chapterIndex', () => {
    for (const entry of mdBook.toc) {
      const resolved = resolveLocation(mdBook, { tocId: entry.id })
      assert.equal(resolved.chapterIndex, entry.chapterIndex)
      assert.equal(resolved.offset, entry.offset)
      assert.equal(resolved.pageIndex, entry.pageIndex)
      const page = mdBook.pages[resolved.pageIndex]
      assert.equal(page.chapterIndex, entry.chapterIndex)
      assert.ok(entry.offset >= page.startOffset && entry.offset < page.endOffset)
    }
    const target = mdBook.toc.find((entry) => entry.chapterIndex === 4 && entry.offset > 0)
    assert.ok(target)
    const preferred = resolveLocation(mdBook, { tocId: target.id, chapterIndex: 0, offset: 3 })
    assert.deepEqual(preferred, { pageIndex: target.pageIndex, chapterIndex: target.chapterIndex, offset: target.offset })
    for (const bad of ['toc-missing', '', 'TOC-0', 'toc-999']) {
      expectCode(() => resolveLocation(mdBook, { tocId: bad, chapterIndex: 0, offset: 0 }), 'location-invalid', `resolveLocation tocId=${bad}`)
    }
    for (const bad of [123, {}]) {
      expectCode(() => resolveLocation(mdBook, { tocId: bad as unknown as string, chapterIndex: 0 }), 'location-invalid', `resolveLocation tocId=${String(bad)}`)
    }
    // null tocId counts as absent and lets chapterIndex handle the request.
    const nullToc = resolveLocation(mdBook, { tocId: null as unknown as string, chapterIndex: 2, offset: 0 })
    assert.equal(nullToc.chapterIndex, 2)
    assert.equal(nullToc.offset, 0)
  })

  it('resolves chapterIndex + offset, clamping offsets and finding the containing page', () => {
    for (let ci = 0; ci < mdBook.chapters.length; ci++) {
      const chapter = mdBook.chapters[ci]
      const chapterPages = mdBook.pages.filter((page) => page.chapterIndex === ci)
      assert.equal(resolveLocation(mdBook, { chapterIndex: ci }).offset, 0)
      assert.equal(resolveLocation(mdBook, { chapterIndex: ci }).pageIndex, chapterPages[0].index)
      for (const page of chapterPages) {
        for (const offset of [page.startOffset, page.startOffset + 1, page.endOffset - 1]) {
          const resolved = resolveLocation(mdBook, { chapterIndex: ci, offset })
          assert.equal(resolved.chapterIndex, ci)
          assert.equal(resolved.offset, offset)
          assert.equal(resolved.pageIndex, page.index, `offset ${offset} of chapter ${ci} lies on page ${page.index}`)
          const resolvedPage = mdBook.pages[resolved.pageIndex]
          assert.ok(resolved.offset >= resolvedPage.startOffset && resolved.offset < resolvedPage.endOffset)
        }
      }
      const lastPage = chapterPages[chapterPages.length - 1]
      const atEnd = resolveLocation(mdBook, { chapterIndex: ci, offset: chapter.text.length })
      assert.deepEqual(atEnd, { pageIndex: lastPage.index, chapterIndex: ci, offset: chapter.text.length })
      const beyond = resolveLocation(mdBook, { chapterIndex: ci, offset: chapter.text.length + 9999 })
      assert.deepEqual(beyond, { pageIndex: lastPage.index, chapterIndex: ci, offset: chapter.text.length })
      const negative = resolveLocation(mdBook, { chapterIndex: ci, offset: -50 })
      assert.deepEqual(negative, { pageIndex: chapterPages[0].index, chapterIndex: ci, offset: 0 })
      const noOffset = resolveLocation(mdBook, { chapterIndex: ci, offset: Number.NaN })
      assert.deepEqual(noOffset, { pageIndex: chapterPages[0].index, chapterIndex: ci, offset: 0 })
    }
    // endOffset is exclusive: an offset equal to a page's endOffset belongs to the next page.
    for (let i = 0; i < mdBook.pages.length - 1; i++) {
      const page = mdBook.pages[i]
      const next = mdBook.pages[i + 1]
      if (next.chapterIndex !== page.chapterIndex) continue
      const resolved = resolveLocation(mdBook, { chapterIndex: page.chapterIndex, offset: page.endOffset })
      assert.equal(resolved.offset, page.endOffset)
      assert.equal(resolved.pageIndex, next.index, 'boundary offsets resolve to the following page')
    }
    const fractional = resolveLocation(mdBook, { chapterIndex: 1, offset: 33.9 })
    assert.equal(fractional.offset, 33)
    const infinite = resolveLocation(mdBook, { chapterIndex: 1, offset: Number.POSITIVE_INFINITY })
    assert.equal(infinite.offset, mdBook.chapters[1].text.length)
    assert.equal(infinite.pageIndex, [...mdBook.pages].reverse().find((page) => page.chapterIndex === 1)?.index)
  })

  it('rejects invalid chapterIndex and missing/invalid locations with the documented codes', () => {
    for (const bad of [-1, mdBook.chapters.length, 1.5, Number.NaN, '0' as unknown as number]) {
      expectCode(() => resolveLocation(mdBook, { chapterIndex: bad, offset: 0 }), 'chapter-invalid', `resolveLocation chapterIndex=${String(bad)}`)
    }
    expectCode(() => resolveLocation(mdBook, {}), 'location-invalid', 'empty location')
    expectCode(() => resolveLocation(mdBook, { offset: 12 }), 'location-invalid', 'offset without chapter')
    expectCode(() => resolveLocation(mdBook, { pageIndex: undefined, tocId: undefined, chapterIndex: undefined, offset: 12 }), 'location-invalid', 'undefined fields')
    expectCode(() => resolveLocation(mdBook, null as never), 'location-invalid', 'null location')
    expectCode(() => resolveLocation(mdBook, undefined as never), 'location-invalid', 'undefined location')
  })

  it('tolerates a completely empty chapter with a placeholder page', () => {
    const book = rawBookWithEmptyChapter()
    assert.equal(book.pages.length, 5)
    const placeholder = book.pages[2]
    assert.equal(placeholder.chapterIndex, 1)
    assert.equal(placeholder.text, '')
    assert.deepEqual(placeholder.segments, [])
    assert.equal(placeholder.startOffset, 0)
    assert.equal(placeholder.endOffset, 0)
    assert.deepEqual(book.toc.map((entry) => entry.pageIndex), [0, 2, 3])
    assert.deepEqual(resolveLocation(book, { tocId: 'toc-1' }), { pageIndex: 2, chapterIndex: 1, offset: 0 })
    assert.deepEqual(resolveLocation(book, { chapterIndex: 1 }), { pageIndex: 2, chapterIndex: 1, offset: 0 })
    assert.deepEqual(resolveLocation(book, { chapterIndex: 1, offset: 25 }), { pageIndex: 2, chapterIndex: 1, offset: 0 })
    assert.deepEqual(resolveLocation(book, { chapterIndex: 1, offset: -3 }), { pageIndex: 2, chapterIndex: 1, offset: 0 })
    assert.deepEqual(resolveLocation(book, { pageIndex: 2 }), { pageIndex: 2, chapterIndex: 1, offset: 0 })
    const view = getChapterView(book, 1)
    assert.deepEqual(
      [view.chapterIndex, view.chapterTitle, view.offset, view.start, view.end, view.totalChars, view.text, view.truncated, view.chapterFirstPage, view.chapterLastPage],
      [1, '空白章', 0, 0, 0, 0, '', false, 2, 2],
    )
    const pageView = getPageView(book, 2)
    assert.equal(pageView.page, placeholder)
    assert.equal(pageView.chapterTitle, '空白章')
    assert.equal(pageView.progress, 3 / 5)
    assert.equal(pageView.chapterFirstPage, 2)
    assert.equal(pageView.chapterLastPage, 2)
    assert.equal(resolveLocation(book, { chapterIndex: 2, offset: 0 }).pageIndex, 3)
    assert.equal(resolveLocation(book, { pageIndex: 4 }).offset, book.pages[4].startOffset)
  })
})

describe('assignPageIndexesToToc', () => {
  const mdBook = make(sampleMarkdown, { id: 'assign', sourceName: 'sample.md' }, { charsPerPage: 80 })

  it('assigns the page containing each target offset without mutating inputs', () => {
    const probes: TocEntry[] = []
    let next = 0
    for (let ci = 0; ci < mdBook.chapters.length; ci++) {
      const chapter = mdBook.chapters[ci]
      const pages = mdBook.pages.filter((page) => page.chapterIndex === ci)
      const offsets = new Set<number>([0, chapter.text.length])
      for (const page of pages) {
        offsets.add(page.startOffset)
        offsets.add(Math.max(page.startOffset, page.endOffset - 1))
        offsets.add(page.endOffset)
      }
      for (const offset of offsets) {
        probes.push({ id: `probe-${next++}`, title: `探测 ${offset}`, level: 1, chapterIndex: ci, offset, pageIndex: -1, anchor: `a-${next}` })
      }
    }
    const snapshot = JSON.parse(JSON.stringify(probes))
    const assigned = assignPageIndexesToToc(probes, mdBook.pages)
    assert.equal(assigned.length, probes.length)
    assert.deepEqual(probes, snapshot, 'input entries are not mutated')
    assert.notEqual(assigned, probes)
    for (let i = 0; i < assigned.length; i++) {
      const entry = assigned[i]
      const source = probes[i]
      assert.equal(entry.id, source.id)
      assert.equal(entry.title, source.title)
      assert.equal(entry.level, source.level)
      assert.equal(entry.chapterIndex, source.chapterIndex)
      assert.equal(entry.offset, source.offset)
      assert.equal(entry.anchor, source.anchor)
      assert.equal(entry.pageIndex, findPageIndexForOffset(mdBook, source.chapterIndex, source.offset))
      const page = mdBook.pages[entry.pageIndex]
      assert.equal(page.chapterIndex, source.chapterIndex)
      const chapterLen = mdBook.chapters[source.chapterIndex].text.length
      const previousPage = entry.pageIndex > 0 ? mdBook.pages[entry.pageIndex - 1] : undefined
      const inSeparatorBefore = !!previousPage && previousPage.chapterIndex === source.chapterIndex && previousPage.endOffset <= entry.offset && entry.offset < page.startOffset
      const within = entry.offset === chapterLen || (entry.offset >= page.startOffset && entry.offset < page.endOffset) || inSeparatorBefore
      assert.ok(within, `probe ${entry.id} offset ${entry.offset} -> page ${entry.pageIndex} [${page.startOffset}, ${page.endOffset})`)
    }
    // A TOC entry at offset 0 of every chapter lands on that chapter's first page.
    for (let ci = 0; ci < mdBook.chapters.length; ci++) {
      const firstPage = mdBook.pages.find((page) => page.chapterIndex === ci)!
      const [entry] = assignPageIndexesToToc([{ id: 'x', title: 'x', level: 1, chapterIndex: ci, offset: 0, pageIndex: 99 }], mdBook.pages)
      assert.equal(entry.pageIndex, firstPage.index)
    }
    // Unknown chapters fall back to page 0 rather than producing an invalid index.
    const [unknown] = assignPageIndexesToToc([{ id: 'u', title: 'u', level: 1, chapterIndex: 999, offset: 0, pageIndex: 7 }], mdBook.pages)
    assert.equal(unknown.pageIndex, 0)
  })
})

describe('fixture sanity for query tests', () => {
  it('the markdown fixture book used above is structurally valid at every budget exercised', () => {
    for (const charsPerPage of [80, 120, 300]) {
      const book = make(sampleMarkdown, { id: `sanity-${charsPerPage}` }, { charsPerPage })
      assertBookInvariants(book, { charsPerPage })
    }
  })
})
