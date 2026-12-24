import test from 'node:test'
import assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Book, BookSummary, PdfOutlineEntry, TocEntry } from '../../src/shared/contracts'
import { zh, type ReaderKey, type Translate } from '../../src/client/locales'
import { Toc } from '../../src/client/Toc'
import { LibraryHome } from '../../src/client/Library'
import { PdfReader } from '../../src/client/PdfReader'

const h = React.createElement

const t: Translate = (key: ReaderKey, params?: Record<string, unknown>): string => (
  params ? zh[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match)) : zh[key]
)

const noop = (): void => {}

function pdfBook(outline: PdfOutlineEntry[], pageCount = 12, outlineTruncated = false): Book {
  return {
    schemaVersion: 1,
    id: 'pdf-1',
    title: '固定版式论文',
    author: '作者',
    format: 'pdf',
    sourceName: 'paper.pdf',
    addedAt: 1,
    chapters: [],
    toc: [],
    pages: [],
    totalChars: 0,
    pdf: { pageCount, outline, ...(outlineTruncated ? { outlineTruncated: true } : {}) },
  }
}

const outline: PdfOutlineEntry[] = [
  { title: '封面', level: 1, pageIndex: 0 },
  { title: '第一章 引言', level: 1, pageIndex: 2 },
  { title: '1.1 背景', level: 2, pageIndex: 2 },
  { title: '1.2 方法', level: 2, pageIndex: 3 },
  { title: '未定位书签', level: 2, pageIndex: -1 },
  { title: '第二章 实验', level: 1, pageIndex: 7 },
]

function renderToc(book: Book | null, pageIndex: number, chapterIndex: number | null = null): string {
  return renderToStaticMarkup(h(Toc, {
    t,
    book,
    bookLoading: false,
    pageIndex,
    chapterIndex,
    onJump: noop,
    onCollapse: noop,
    onOpenLibrary: noop,
  }))
}

test('TOC renders a PDF outline with indentation, active-page highlight and page numbers', () => {
  const html = renderToc(pdfBook(outline), 3)
  assert.ok(html.includes('dshr-toc-list dshr-toc-list--pdf'))
  assert.ok(html.includes('6 个目录项'), 'PDF outline count should not say chapters')
  assert.equal(html.includes('0 章'), false)
  // Every outline entry is rendered.
  for (const entry of outline) assert.ok(html.includes(entry.title), `missing outline title: ${entry.title}`)
  // Exactly one active entry: the latest outline item at or before page 3.
  assert.equal(html.match(/data-active="true"/g)?.length, 1)
  assert.match(html, /class="dshr-toc-item dshr-toc-item--pdf is-active"[^>]*title="跳转到第 4 页"[^>]*data-active="true"[^>]*data-level="2"[^>]*>.*?1\.2 方法/)
  // Level-2 entries are indented deeper than top-level ones.
  assert.ok(html.includes('padding-left:14px') && html.includes('padding-left:28px'))
  // Unresolved destinations stay visible but disabled, never jumping to page 0.
  assert.match(html, /class="dshr-toc-item dshr-toc-item--pdf is-disabled"[^>]*title="这个目录项没有可定位的页码"[^>]*disabled=""/)
  assert.ok(html.includes('未定位书签'))
  assert.ok(html.includes('—'))
  assert.ok(html.includes('title="跳转到第 8 页"'))
})

test('TOC highlight follows the current PDF page across outline entries', () => {
  const atCover = renderToc(pdfBook(outline), 0)
  assert.match(atCover, /is-active"[^>]*title="跳转到第 1 页"[^>]*data-active="true"[^>]*data-level="1"[^>]*>.*?封面/)
  const atSecond = renderToc(pdfBook(outline), 5)
  assert.match(atSecond, /is-active"[^>]*title="跳转到第 4 页"[^>]*data-active="true"[^>]*data-level="2"[^>]*>.*?1\.2 方法/)
  const atSecondChapter = renderToc(pdfBook(outline), 7)
  assert.match(atSecondChapter, /is-active"[^>]*title="跳转到第 8 页"[^>]*data-active="true"[^>]*data-level="1"[^>]*>.*?第二章 实验/)
  // Before the first resolvable outline target nothing is highlighted.
  const beforeFirst = renderToc(pdfBook([{ title: 'Later', level: 1, pageIndex: 4 }]), 1)
  assert.equal(beforeFirst.includes('data-active="true"'), false)
})

test('PDF without an outline shows a page-count hint instead of invented chapters', () => {
  const html = renderToc(pdfBook([], 128), 4)
  assert.ok(html.includes('0 个目录项'))
  assert.ok(html.includes('这份 PDF 没有目录'))
  assert.ok(html.includes('共 128 页'))
  assert.equal(html.includes('dshr-toc-item'), false, 'no fake outline entries')
  assert.equal(html.includes('章'), false, 'no chapter wording for a PDF without outline')
  assert.ok(html.includes('dshr-toc-empty'))
})

test('truncated PDF outlines show the truncation note', () => {
  const html = renderToc(pdfBook(outline, 12, true), 0)
  assert.ok(html.includes('dshr-toc-note'))
  assert.ok(html.includes('目录较长，仅显示前 6 项。'))
  const complete = renderToc(pdfBook(outline, 12, false), 0)
  assert.equal(complete.includes('dshr-toc-note'), false)
})

test('EPUB/Markdown TOC keeps its chapter wording and item markup', () => {
  const toc: TocEntry[] = [
    { id: 'c1', title: '第一章 起点', level: 1, chapterIndex: 0, offset: 0, pageIndex: 0 },
    { id: 'c2', title: '第二章 继续', level: 1, chapterIndex: 1, offset: 0, pageIndex: 6 },
  ]
  const book: Book = {
    schemaVersion: 1,
    id: 'epub-1',
    title: '文字书',
    format: 'epub',
    sourceName: 'book.epub',
    addedAt: 1,
    chapters: [],
    toc,
    pages: [],
    totalChars: 0,
  }
  const html = renderToc(book, 2, 0)
  assert.ok(html.includes('2 章'))
  assert.equal(html.includes('dshr-toc-item--pdf'), false)
  assert.equal(html.includes('dshr-toc-list--pdf'), false)
  assert.ok(html.includes('第一章 起点'))
  assert.match(html, /class="dshr-toc-item is-active"[^>]*title="跳转到第 1 页"[^>]*data-active="true"[^>]*data-level="1"/)
  assert.ok(html.includes('title="跳转到第 7 页"'))
})

test('library cards label PDF books with a PDF badge and page-only metadata', () => {
  const books: BookSummary[] = [
    { id: 'pdf-1', title: '固定版式论文', author: '作者', format: 'pdf', sourceName: 'paper.pdf', addedAt: 1, chapterCount: 0, pageCount: 40, totalChars: 0 },
    { id: 'epub-1', title: '文字书', format: 'epub', sourceName: 'book.epub', addedAt: 2, chapterCount: 4, pageCount: 50, totalChars: 1000 },
    { id: 'md-1', title: '笔记', format: 'markdown', sourceName: 'notes.md', addedAt: 3, chapterCount: 1, pageCount: 3, totalChars: 500 },
  ]
  const html = renderToStaticMarkup(h(LibraryHome, {
    t,
    books,
    importing: false,
    openingId: null,
    deletingId: null,
    onImportClick: noop,
    onImportFiles: noop,
    onOpenBook: noop,
    onDeleteBook: async () => true,
  }))
  assert.ok(html.includes('dshr-book-card is-pdf'))
  assert.ok(html.includes('dshr-book-card is-epub'))
  assert.ok(html.includes('dshr-book-card is-md'))
  assert.equal(html.match(/>PDF</g)?.length, 1)
  assert.equal(html.match(/>EPUB</g)?.length, 1)
  assert.equal(html.match(/>MD</g)?.length, 1)
  assert.ok(html.includes('40 页'))
  assert.equal(html.includes('0 章 · 40 页'), false, 'PDF cards must not show a fake chapter count')
  assert.ok(html.includes('4 章 · 50 页'))
  // Import affordances mention PDF and no longer advertise the old EPUB/Markdown-only limit.
  assert.ok(html.includes('导入 EPUB / Markdown / PDF'))
  assert.ok(html.includes('PDF 不设大小上限'))
})

test('PdfReader first render is a safe loading view with the scroll/rotate toolbar and no text layer', () => {
  const originalError = console.error
  console.error = () => {}
  let html = ''
  try {
    html = renderToStaticMarkup(h(PdfReader, { t, bookId: 'pdf-1', pageIndex: 1, pageCount: 5 }))
  } finally {
    console.error = originalError
  }
  assert.ok(html.includes('dshr-pdf-viewer'))
  assert.ok(html.includes('dshr-pdf-toolbar'))
  assert.ok(html.includes('>PDF<'))
  assert.ok(html.includes('第 2 / 5 页'))
  assert.ok(html.includes('title="缩小"'))
  assert.ok(html.includes('title="放大"'))
  assert.ok(html.includes('title="重置为 100%"'))
  assert.ok(html.includes('适应宽度'))
  assert.ok(html.includes('aria-label="顺时针旋转 90°"'))
  assert.ok(html.includes('data-zoom-mode="fit-width"'))
  assert.ok(html.includes('data-rotation="0"'))
  // Before PDF.js loads there is only a skeleton, never a fake page or text layer.
  assert.ok(html.includes('dshr-pdf-skeleton'))
  assert.ok(html.includes('正在加载 PDF…'))
  assert.equal(html.includes('dshr-pdf-canvas'), false)
  assert.equal(html.includes('dshr-page'), false)
  assert.equal(html.includes('dshr-hl'), false)
  assert.equal(html.includes('<input'), false)
  assert.match(html, /class="dshr-pdf-tool"[^>]*disabled=""/)
})
