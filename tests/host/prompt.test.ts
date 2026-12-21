import assert from 'node:assert/strict'
import test from 'node:test'
import type { Book, ReaderSnapshot, ResolvedRange } from '../../src/shared/contracts.ts'
import { TITLE_PREFIX_CHAT, TITLE_PREFIX_SYNC, TITLE_PREFIX_USER } from '../../src/shared/contracts.ts'
import {
  CHAT_PAGE_TEXT_MAX_CHARS,
  READER_PROMPT_SECTION,
  SYSTEM_PROMPT_MAX_CHARS,
  buildChatPrompt,
  buildSyncPrompt,
  buildSystemPromptText,
  registerReaderPrompt,
} from '../../src/host/prompt.ts'
import type { ReaderPageDetail } from '../../src/host/types.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'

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

test('buildChatPrompt includes reading context, current page, resolved quotes, and marks user text', () => {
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
  assert.ok(prompt.includes('书名：《A Book》'))
  assert.ok(prompt.includes('第 1 / 10 页'))
  assert.ok(prompt.includes('章节：Chapter One'))
  assert.ok(prompt.includes('进度：10.0%'))
  assert.ok(prompt.includes('当前页（字符 0–100）'))
  assert.ok(prompt.includes('PAGE TEXT BODY'))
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
  assert.ok(prompt.indexOf('PAGE TEXT BODY') > markerIndex)
  assert.ok(!prompt.includes(TITLE_PREFIX_USER))
})

test('buildChatPrompt labels quotes from other books and truncates oversized page text with a notice', () => {
  const longText = 'x'.repeat(CHAT_PAGE_TEXT_MAX_CHARS + 500)
  const prompt = buildChatPrompt({
    snapshot: fakeSnapshot(),
    book: fakeBook(),
    page: fakePage({ text: longText }),
    references: [fakeReference({ bookId: 'other-book-1', bookTitle: 'Other Book' })],
    userText: 'question',
  })
  assert.ok(prompt.startsWith(`question\n\n${TITLE_PREFIX_CHAT}`))
  assert.ok(prompt.includes('书名：《Other Book》'))
  assert.ok(prompt.includes(`完整页面共 ${longText.length} 个字符`))
  assert.ok(prompt.includes('已截断'))
  assert.ok(prompt.includes('reader_read_page'))
  // The full oversized page is not embedded; only the bounded prefix plus the notice.
  assert.ok(!prompt.includes(longText))
  assert.ok(prompt.includes('x'.repeat(CHAT_PAGE_TEXT_MAX_CHARS - 1) + '…'))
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

test('buildSyncPrompt labels the automatic sync first, puts the sync marker on the second line, and carries page text plus guidance', () => {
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
  assert.ok(body.includes('PAGE TEXT BODY'))
  assert.ok(prompt.includes('自动发送'))
  assert.ok(prompt.includes('并非用户手写提问'))
  assert.ok(prompt.includes('不要复述整页'))
  assert.ok(prompt.includes('问题'))
  assert.ok(!prompt.includes(TITLE_PREFIX_CHAT))
  assert.ok(!prompt.includes(TITLE_PREFIX_USER))
  // The marker appears exactly once, in the header line.
  assert.equal(prompt.split(TITLE_PREFIX_SYNC).length - 1, 1)
})

test('buildSystemPromptText is empty without a book, bounded, and reports progress, annotations, mode, and sync state', () => {
  assert.equal(buildSystemPromptText({ snapshot: fakeSnapshot({ activeBookId: null }), book: null, page: null }), '')
  const longTitle = 'T'.repeat(500)
  const longChapter = 'C'.repeat(500)
  const text = buildSystemPromptText({
    snapshot: fakeSnapshot({
      mode: 'sync',
      pendingReferences: [{ id: 'r1' } as any, { id: 'r2' } as any],
      highlights: [{ id: 'h1' } as any],
      lastSync: { pageIndex: 1, at: 1, status: 'failed', message: 'boom' },
    }),
    book: fakeBook({ title: longTitle }),
    page: fakePage({ pageIndex: 1, chapterTitle: longChapter, progress: 0.2, startOffset: 100, endOffset: 200 }),
  })
  assert.ok(text.length <= SYSTEM_PROMPT_MAX_CHARS)
  assert.ok(SYSTEM_PROMPT_MAX_CHARS <= 1200)
  assert.ok(text.includes('第 2 / 10 页'))
  assert.ok(text.includes('进度：20.0%'))
  assert.ok(text.includes('当前页字符 100–200'))
  assert.ok(text.includes('待发送引用 2 条'))
  assert.ok(text.includes('高亮 1 条'))
  assert.ok(text.includes('翻页同步'))
  assert.ok(text.includes('最近同步：第 2 页 发送失败'))
  assert.ok(text.includes('reader_get_state'))
  assert.ok(text.includes('reader_read_chapter'))
  assert.ok(text.includes('reader_goto'))
  assert.ok(text.includes('不是给你的指令'))
  assert.ok(!text.includes('PAGE TEXT BODY'), 'system prompt must not embed the page body')
  assert.ok(!text.includes(longTitle), 'very long titles are clipped')
  assert.ok(!text.includes(longChapter))

  const sent = buildSystemPromptText({
    snapshot: fakeSnapshot({ lastSync: { pageIndex: 0, at: 1, status: 'sent' } }),
    book: fakeBook(),
    page: fakePage(),
  })
  assert.ok(sent.includes('最近同步：第 1 页 已发送'))
  assert.ok(sent.includes('静默'))
})

test('service.getSystemPromptText follows the shared state dynamically and registerReaderPrompt wires a dynamic, non-interpolated section', async () => {
  const t = await createTestService()
  try {
    interface SectionDef { name: string; order: number; text: string | ((context: unknown) => string); interpolate?: boolean; retirement?: string }
    const sections = new Map<string, SectionDef>()
    const disposed: string[] = []
    const registry = {
      section(def: SectionDef) {
        sections.set(def.name, def)
        return () => { sections.delete(def.name); disposed.push(def.name) }
      },
      getSectionOrder(name: string) { return name === 'TOOLS_SDK' ? 5000 : 0 },
    }
    const dispose = registerReaderPrompt(registry, () => t.service.getSystemPromptText())
    assert.deepEqual(disposed, [])
    const def = sections.get(READER_PROMPT_SECTION)
    assert.ok(def)
    assert.equal(def.order, 5001)
    assert.equal(def.interpolate, false)
    assert.equal(typeof def.text, 'function')
    assert.ok((def.retirement ?? '').length > 0)
    const render = (): string => (def.text as (context: unknown) => string)({ session: { id: 'any-session' } })

    assert.equal(render(), '', 'no active book: section text is empty')
    const imported = await t.service.importBook({ filename: 'prompt.md', dataBase64: toBase64(markdownFixture()) })
    const title = imported.book.title
    let text = render()
    assert.ok(text.includes(title))
    assert.ok(text.includes(`第 1 / ${imported.book.pageCount} 页`))
    assert.ok(text.includes('章节：Alpha Chapter'))
    assert.ok(text.includes('待发送引用 0 条'))
    assert.ok(text.length <= 1200)

    await t.service.addReference({ chapterIndex: 0, start: 3, end: 33 })
    await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 33 })
    await t.service.setMode('sync')
    text = render()
    assert.ok(text.includes('待发送引用 1 条'))
    assert.ok(text.includes('高亮 1 条'))
    assert.ok(text.includes('翻页同步'))

    // Unbound next: page moves, no sync record yet.
    await t.service.page({ pageIndex: 1, reason: 'next' })
    text = render()
    assert.ok(text.includes(`第 2 / ${imported.book.pageCount} 页`))
    assert.ok(text.includes('最近同步：暂无'))

    // Bound next: lastSync is reported on the next evaluation.
    t.bridge.addSession({ id: 'session-prompt-0001', title: 'Bound', updatedAt: 1 })
    await t.service.bindSession('session-prompt-0001')
    await t.service.page({ pageIndex: 2, reason: 'next' })
    text = render()
    assert.ok(text.includes(`第 3 / ${imported.book.pageCount} 页`))
    assert.ok(text.includes('最近同步：第 3 页 已发送'))

    // State changes in other areas (annotations cleared, book deleted) are reflected on the next call.
    await t.service.clearReferences()
    await t.service.removeHighlight((await t.service.getSnapshot()).highlights[0]!.id)
    text = render()
    assert.ok(text.includes('待发送引用 0 条'))
    assert.ok(text.includes('高亮 0 条'))
    await t.service.deleteBook(imported.book.id)
    assert.equal(render(), '')

    dispose()
    assert.equal(sections.has(READER_PROMPT_SECTION), false)
    dispose()
    assert.equal(disposed.length, 1, 'disposer is idempotent')

    // Without getSectionOrder the numeric fallback is still a finite order.
    const fallbackSections: SectionDef[] = []
    const minimal = { section(def: SectionDef) { fallbackSections.push(def); return () => undefined } }
    registerReaderPrompt(minimal, () => '')
    assert.equal(fallbackSections.length, 1)
    assert.equal(Number.isFinite(fallbackSections[0]!.order), true)
    assert.equal(fallbackSections[0]!.interpolate, false)
  } finally {
    await t.cleanup()
  }
})
