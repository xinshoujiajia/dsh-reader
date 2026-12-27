import assert from 'node:assert/strict'
import test from 'node:test'
import type { Book, ReaderSnapshot, ResolvedRange } from '../../src/shared/contracts.ts'
import { TITLE_PREFIX_CHAT, TITLE_PREFIX_SYNC, TITLE_PREFIX_USER } from '../../src/shared/contracts.ts'
import {
  buildChatPrompt,
  buildSyncPrompt,
} from '../../src/host/prompt.ts'
import type { ReaderPageDetail } from '../../src/host/types.ts'

function fakeBook(overrides: Partial<Book> = {}): Book {
  return {
    schemaVersion: 1,
    id: 'book-1',
    title: 'A Book',
    format: 'markdown',
    sourceName: 'a.md',
    addedAt: 1,
    chapters: [],
    toc: [],
    pages: [],
    totalChars: 0,
    ...overrides,
  }
}

function fakePage(overrides: Partial<ReaderPageDetail> = {}): ReaderPageDetail {
  return {
    bookId: 'book-1',
    bookTitle: 'A Book',
    pageIndex: 0,
    pageCount: 10,
    chapterIndex: 0,
    chapterTitle: 'Chapter One',
    chapterPageIndex: 0,
    chapterFirstPage: 0,
    chapterLastPage: 2,
    startOffset: 0,
    endOffset: 100,
    progress: 0.1,
    text: 'PAGE TEXT BODY',
    ...overrides,
  }
}

function fakeSnapshot(overrides: Partial<ReaderSnapshot> = {}): ReaderSnapshot {
  return {
    revision: 1,
    activeBookId: 'book-1',
    books: [],
    pageIndex: 0,
    pageCount: 10,
    chapterIndex: 0,
    chapterTitle: 'Chapter One',
    progress: 0.1,
    mode: 'silent',
    sessionId: null,
    pendingReferences: [],
    highlights: [],
    lastSync: null,
    ...overrides,
  }
}

function fakeReference(overrides: Partial<ResolvedRange & { bookTitle?: string }> = {}): ResolvedRange & { bookTitle?: string } {
  return {
    bookId: 'book-1',
    chapterIndex: 1,
    chapterTitle: 'Chapter Two',
    pageIndex: 4,
    start: 20,
    end: 35,
    quote: 'QUOTED TEXT HERE',
    before: 'BEFORE CONTEXT',
    after: 'AFTER CONTEXT',
    ...overrides,
  }
}

test('buildChatPrompt includes compact metadata and resolved quotes, but not the current page text', () => {
  const prompt = buildChatPrompt({
    snapshot: fakeSnapshot({ pendingReferences: [] }),
    book: fakeBook(),
    page: fakePage(),
    references: [fakeReference()],
    userText: 'What does this mean?',
  })
  // User text comes first and verbatim, so DSH auto-titles derive from the question.
  assert.ok(prompt.startsWith(`What does this mean?\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(!prompt.includes(TITLE_PREFIX_USER), 'the legacy user marker is no longer written')
  assert.equal(prompt.split('What does this mean?').length - 1, 1, 'user text appears once, at the very start')
  assert.ok(prompt.includes('书名：《A Book》 · bookId：book-1'))
  assert.ok(prompt.includes('第 1 / 10 页（pageIndex 0）'))
  assert.ok(prompt.includes('章节：Chapter One'))
  assert.ok(prompt.includes('进度：10.0%'))
  assert.ok(prompt.includes('当前页字符范围：0–100'))
  assert.ok(prompt.includes('reader_read_page({ bookId: "book-1", pageIndex: 0 })'))
  assert.ok(!prompt.includes('PAGE TEXT BODY'), 'current page text is not embedded; the agent reads it with a tool')
  assert.ok(prompt.includes('[引用 1]'))
  assert.ok(prompt.includes('章节：Chapter Two'))
  assert.ok(prompt.includes('第 5 页'))
  assert.ok(prompt.includes('字符 20–35'))
  assert.ok(prompt.includes('原文：\nQUOTED TEXT HERE'))
  assert.ok(prompt.includes('前文：BEFORE CONTEXT'))
  assert.ok(prompt.includes('后文：AFTER CONTEXT'))
  // The client displays everything before the first reading-context marker as the user's message.
  const markerIndex = prompt.indexOf(TITLE_PREFIX_CHAT)
  assert.equal(prompt.slice(0, markerIndex).trim(), 'What does this mean?')
  assert.ok(prompt.indexOf('QUOTED TEXT HERE') > markerIndex, 'quotes live inside the context block after the marker')
  assert.ok(!prompt.includes(TITLE_PREFIX_USER))
})

test('buildChatPrompt never embeds large page text and still labels quotes from other books', () => {
  const pageText = 'lorem ipsum dolor sit amet '.repeat(1000)
  const prompt = buildChatPrompt({
    snapshot: fakeSnapshot(),
    book: fakeBook(),
    page: fakePage({ text: pageText }),
    references: [fakeReference({ bookId: 'other-book-1', bookTitle: 'Other Book' })],
    userText: 'question',
  })
  assert.ok(prompt.startsWith(`question\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(prompt.includes('书名：《Other Book》'))
  assert.ok(prompt.includes('reader_read_page({ bookId: "book-1", pageIndex: 0 })'))
  assert.ok(!prompt.includes('lorem ipsum'), 'no prefix of the page text is embedded either')
  assert.ok(!prompt.includes('已截断'), 'there is no page-text truncation notice to emit')
  assert.ok(prompt.length < 600, 'the context stays bounded by metadata and selected quotes')
})

test('buildChatPrompt without an active book is concise and carries only the note, any quotes, and the user text', () => {
  const plain = buildChatPrompt({
    snapshot: fakeSnapshot({ activeBookId: null, pageIndex: 0, pageCount: 0, chapterIndex: null, chapterTitle: '', progress: 0 }),
    book: null,
    page: null,
    references: [],
    userText: 'Just chatting',
  })
  assert.ok(plain.startsWith('Just chatting\n\n'), 'user text stays first')
  assert.ok(!plain.includes(TITLE_PREFIX_CHAT))
  assert.ok(!plain.includes(TITLE_PREFIX_USER), 'no legacy user marker')
  assert.ok(plain.includes('没有打开的书'))
  assert.ok(plain.length < 200)

  const withQuote = buildChatPrompt({
    snapshot: fakeSnapshot({ activeBookId: null }),
    book: null,
    page: null,
    references: [fakeReference({ bookTitle: 'Some Book' })],
    userText: 'Explain',
  })
  assert.ok(withQuote.startsWith(`Explain\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(withQuote.includes('没有打开的书'))
  assert.ok(withQuote.includes('QUOTED TEXT HERE'))
  assert.ok(withQuote.includes('书名：《Some Book》'))
  assert.ok(!withQuote.includes(TITLE_PREFIX_USER))
  assert.equal(withQuote.slice(0, withQuote.indexOf(TITLE_PREFIX_CHAT)).trim(), 'Explain')
})

test('buildSyncPrompt labels the automatic sync first, puts the sync marker on the second line, and points to the page tool instead of carrying page text', () => {
  const prompt = buildSyncPrompt({ book: fakeBook(), page: fakePage({ pageIndex: 2, progress: 0.3 }) })
  const lines = prompt.split('\n')
  // First line identifies automatic origin and page so a new session's auto title is readable.
  assert.equal(lines[0], 'DSH Reader 自动同步 · 第 3 / 10 页')
  assert.ok(!lines[0]!.includes('[DSH Reader Sync]'), 'the marker must not be on the first line')
  // Second line is the single-line machine-readable marker header.
  assert.equal(lines[1]!.startsWith(`${TITLE_PREFIX_SYNC} `), true, lines[1])
  assert.equal(lines[2], '')
  const header = lines[1]!
  assert.ok(header.includes('第 3 / 10 页'))
  assert.ok(header.includes('书名：《A Book》'))
  assert.ok(header.includes('章节：Chapter One'))
  assert.ok(header.includes('进度：30.0%'))
  const body = lines.slice(3).join('\n')
  assert.ok(!prompt.includes('PAGE TEXT BODY'), 'sync sends metadata only; the agent reads the page body itself')
  assert.ok(body.includes('当前页正文未随消息附带'))
  assert.ok(body.includes('reader_read_page({ bookId: "book-1", pageIndex: 2 })'))
  assert.ok(body.includes('读取第 3 页正文'))
  assert.ok(prompt.includes('自动发送'))
  assert.ok(prompt.includes('并非用户手写提问'))
  assert.ok(prompt.includes('不要复述整页'))
  assert.ok(prompt.includes('问题'))
  assert.ok(!prompt.includes(TITLE_PREFIX_CHAT))
  assert.ok(!prompt.includes(TITLE_PREFIX_USER))
  // The marker appears exactly once, in the header line.
  assert.equal(prompt.split(TITLE_PREFIX_SYNC).length - 1, 1)
})
