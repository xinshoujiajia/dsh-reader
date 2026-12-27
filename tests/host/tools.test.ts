import assert from 'node:assert/strict'
import test from 'node:test'
import { READER_LIMITS, TITLE_PREFIX_SYNC } from '../../src/shared/contracts.ts'
import {
  READER_TOOL_NAMES,
  createReaderTools,
  registerReaderTools,
  type ToolDefinitionLike,
  type ToolRegistryLike,
} from '../../src/host/tools.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'

type Tools = Map<string, ToolDefinitionLike>

async function setup() {
  const t = await createTestService()
  const first = await t.service.importBook({ filename: 'tools.md', dataBase64: toBase64(markdownFixture()) })
  const second = await t.service.importBook({ filename: 'tools-two.md', dataBase64: toBase64(markdownFixture() + '\nAn extra closing line.') })
  const tools = new Map<string, ToolDefinitionLike>()
  for (const tool of createReaderTools(t.service)) tools.set(tool.name, tool)
  const call = async (name: string, args: unknown = {}): Promise<any> => {
    const tool = tools.get(name)
    assert.ok(tool, `tool ${name} exists`)
    const value = await tool.execute(args, { callId: 'test-call', name, arguments: args })
    const rendered = tool.output.render(args, value)
    assert.equal(rendered.length, 1)
    assert.equal(rendered[0]!.type, 'text')
    assert.deepEqual(JSON.parse(rendered[0]!.text), value, 'render must emit lossless JSON equal to the canonical value')
    return value
  }
  return { ...t, first, second, tools, call, firstId: first.book.id, secondId: second.book.id }
}

test('exactly ten tools are registered with DSH-compatible definitions and disposers clean them up', async () => {
  const t = await createTestService()
  try {
    const tools = createReaderTools(t.service)
    assert.deepEqual(tools.map(tool => tool.name), [...READER_TOOL_NAMES])
    assert.equal(new Set(tools.map(tool => tool.name)).size, 10)
    for (const tool of tools) {
      assert.ok(tool.description.length > 30, `${tool.name} has a useful description`)
      assert.equal(tool.host, 'independent')
      assert.equal(tool.parameters.type, 'object')
      assert.equal(tool.parameters.additionalProperties, false)
      assert.equal(typeof tool.parameters.properties, 'object')
      assert.deepEqual(tool.output.schema, { type: 'object', additionalProperties: true })
      assert.equal(typeof tool.output.render, 'function')
      assert.equal(typeof tool.execute, 'function')
      assert.ok(!('deferLoading' in tool), 'tools must not opt into deferLoading')
      assert.ok(!JSON.stringify(tool).includes('deferLoading'))
    }
    const byName = new Map(tools.map(tool => [tool.name, tool]))
    assert.deepEqual(byName.get('reader_read_chapter')!.parameters.required, ['chapterIndex'])
    assert.deepEqual(byName.get('reader_get_context')!.parameters.required, ['chapterIndex', 'start', 'end'])
    assert.deepEqual(byName.get('reader_search')!.parameters.required, ['query'])
    assert.deepEqual(byName.get('reader_turn_page')!.parameters.required, ['direction'])
    assert.equal(byName.get('reader_get_state')!.parameters.required, undefined)
    assert.equal(byName.get('reader_goto')!.parameters.required, undefined)

    const registered = new Map<string, ToolDefinitionLike>()
    const disposed: string[] = []
    const registry: ToolRegistryLike = {
      register(tool) {
        assert.ok(!registered.has(tool.name))
        registered.set(tool.name, tool)
        return () => {
          disposed.push(tool.name)
          registered.delete(tool.name)
        }
      },
    }
    const dispose = registerReaderTools(registry, t.service)
    assert.equal(registered.size, 10)
    dispose()
    assert.equal(registered.size, 0)
    assert.equal(disposed.length, 10)
    dispose()
    assert.equal(disposed.length, 10, 'combined disposer is idempotent')

    // A registration failure rolls back previously registered tools.
    const partial = new Map<string, ToolDefinitionLike>()
    const failing: ToolRegistryLike = {
      register(tool) {
        if (partial.size === 3) throw new Error('boom')
        partial.set(tool.name, tool)
        return () => { partial.delete(tool.name) }
      },
    }
    assert.throws(() => registerReaderTools(failing, t.service), /boom/)
    assert.equal(partial.size, 0, 'already registered tools are disposed on failure')
  } finally {
    await t.cleanup()
  }
})

test('reader_get_state returns snapshot plus current page detail (and omits currentPage without a book)', async () => {
  const t = await createTestService()
  try {
    const tools = new Map(createReaderTools(t.service).map(tool => [tool.name, tool]))
    const empty = await tools.get('reader_get_state')!.execute({}, {}) as any
    assert.equal(empty.snapshot.activeBookId, null)
    assert.equal(empty.snapshot.pageIndex, 0)
    assert.equal(empty.snapshot.pageCount, 0)
    assert.equal(empty.snapshot.chapterIndex, null)
    assert.equal(empty.snapshot.progress, 0)
    assert.ok(!('currentPage' in empty), 'currentPage is omitted when no book is open')
    const noBooks = await tools.get('reader_list_books')!.execute({}, {}) as any
    assert.deepEqual(noBooks, { activeBookId: null, books: [] })
    await assert.rejects(() => tools.get('reader_get_toc')!.execute({}, {}), /没有打开的书/)

    const imported = await t.service.importBook({ filename: 'state.md', dataBase64: toBase64(markdownFixture()) })
    const state = await tools.get('reader_get_state')!.execute({}, {}) as any
    const page = await t.service.readPage()
    if (!('startOffset' in page.page)) throw new Error('expected a text page detail')
    const current = state.currentPage
    assert.equal(current.bookId, imported.book.id)
    assert.equal(current.bookTitle, imported.book.title)
    assert.equal(current.pageIndex, 0)
    assert.equal(current.pageCount, imported.book.pageCount)
    assert.equal(current.chapterIndex, 0)
    assert.equal(current.chapterTitle, 'Alpha Chapter')
    assert.equal(current.chapterPageIndex, 0)
    assert.equal(current.chapterFirstPage, 0)
    assert.ok(current.chapterLastPage >= current.chapterFirstPage)
    assert.equal(current.startOffset, page.page.startOffset)
    assert.equal(current.endOffset, page.page.endOffset)
    assert.equal(current.text, page.page.text)
    assert.ok(current.text.length > 0)
    assert.equal(current.text, page.page.text)
    assert.equal(current.progress, state.snapshot.progress)
    assert.equal(state.snapshot.pageIndex, 0)
    assert.equal(state.snapshot.books.length, 1)

    await t.service.goto({ pageIndex: 2 })
    const moved = await tools.get('reader_get_state')!.execute({}, {}) as any
    const page2 = await t.service.readPage({ pageIndex: 2 })
    assert.equal(moved.currentPage.pageIndex, 2)
    assert.equal(moved.currentPage.text, page2.page.text)
    assert.equal(moved.snapshot.pageIndex, 2)

    const books = await tools.get('reader_list_books')!.execute({}, {}) as any
    assert.equal(books.activeBookId, imported.book.id)
    assert.equal(books.books.length, 1)
    assert.deepEqual(Object.keys(books.books[0]).sort(), ['addedAt', 'author', 'chapterCount', 'format', 'id', 'pageCount', 'sourceName', 'title', 'totalChars'].filter(key => key in books.books[0]).sort())
    assert.equal(books.books[0].pageCount, imported.book.pageCount)
  } finally {
    await t.cleanup()
  }
})

test('reader_get_toc returns the book TOC, defaults to the active book, and accepts an explicit bookId', async () => {
  const t = await setup()
  try {
    const toc = await t.call('reader_get_toc')
    assert.equal(toc.bookId, t.firstId)
    assert.equal(typeof toc.title, 'string')
    assert.equal(toc.toc.length, 2)
    for (const entry of toc.toc) {
      assert.equal(typeof entry.id, 'string')
      assert.equal(typeof entry.title, 'string')
      assert.equal(typeof entry.level, 'number')
      assert.equal(entry.chapterIndex, toc.toc.indexOf(entry))
      assert.equal(typeof entry.offset, 'number')
      assert.equal(typeof entry.pageIndex, 'number')
    }
    assert.deepEqual(toc.toc.map((e: any) => e.title), ['Alpha Chapter', 'Beta Chapter'])
    const other = await t.call('reader_get_toc', { bookId: t.secondId })
    assert.equal(other.bookId, t.secondId)
    assert.equal(other.toc.length, 2)
    await assert.rejects(() => t.call('reader_get_toc', { bookId: 'no-such-book' }), /书籍不存在/)
  } finally {
    await t.cleanup()
  }
})

test('reader_read_chapter paginates with nextOffset, defaults to 6000 chars, clamps limit to 20000, and validates input', async () => {
  const t = await setup()
  try {
    const book = await t.service.getBook(t.firstId)
    const chapter = book.chapters[0]!
    const slice1 = await t.call('reader_read_chapter', { chapterIndex: 0, limit: 50 })
    assert.equal(slice1.bookId, t.firstId)
    assert.equal(slice1.chapterIndex, 0)
    assert.equal(slice1.chapterTitle, 'Alpha Chapter')
    assert.equal(slice1.offset, 0)
    assert.equal(slice1.start, 0)
    assert.equal(slice1.end, 50)
    assert.equal(slice1.totalChars, chapter.text.length)
    assert.equal(slice1.text, chapter.text.slice(0, 50))
    assert.equal(slice1.truncated, true)
    assert.equal(slice1.nextOffset, 50)
    assert.equal(slice1.chapterFirstPage, 0)
    assert.ok(slice1.chapterLastPage >= 0)

    const slice2 = await t.call('reader_read_chapter', { chapterIndex: 0, offset: slice1.nextOffset, limit: 50 })
    assert.equal(slice2.offset, 50)
    assert.equal(slice2.start, 50)
    assert.equal(slice2.end, 100)
    assert.equal(slice2.text.length, 50)
    assert.equal(slice1.text + slice2.text, chapter.text.slice(0, 100))

    const whole = await t.call('reader_read_chapter', { chapterIndex: 0 })
    assert.equal(whole.offset, 0)
    assert.equal(whole.text, chapter.text)
    assert.equal(whole.truncated, false)
    assert.ok(!('nextOffset' in whole), 'nextOffset only appears when truncated')
    assert.equal(whole.text.length <= READER_LIMITS.defaultReadChars || whole.totalChars <= READER_LIMITS.defaultReadChars, true)

    const tail = await t.call('reader_read_chapter', { chapterIndex: 0, offset: chapter.text.length - 10, limit: 100 })
    assert.equal(tail.text, chapter.text.slice(-10))
    assert.equal(tail.truncated, false)
    assert.ok(!('nextOffset' in tail))

    // Build a chapter longer than the 20000-char hard cap and verify clamping.
    const bigMd = `# Big Chapter\n\n${'word '.repeat(6000)}`
    const big = await t.service.importBook({ filename: 'big.md', dataBase64: toBase64(bigMd) })
    const bigSlice = await t.call('reader_read_chapter', { bookId: big.book.id, chapterIndex: 0, limit: 999_999 })
    assert.equal(bigSlice.text.length, READER_LIMITS.maxReadChars)
    assert.equal(bigSlice.end, READER_LIMITS.maxReadChars)
    assert.equal(bigSlice.nextOffset, READER_LIMITS.maxReadChars)
    assert.equal(bigSlice.truncated, true)
    assert.ok(bigSlice.totalChars > READER_LIMITS.maxReadChars)
    assert.equal(bigSlice.nextOffset, bigSlice.start + bigSlice.text.length)

    await assert.rejects(() => t.call('reader_read_chapter', { chapterIndex: 99 }), /章节/)
    await assert.rejects(() => t.call('reader_read_chapter', { chapterIndex: -1 }), /chapterIndex/)
    await assert.rejects(() => t.call('reader_read_chapter', {}), /chapterIndex/)
    await assert.rejects(() => t.call('reader_read_chapter', { chapterIndex: 0, limit: 0 }), /limit/)
    await assert.rejects(() => t.call('reader_read_chapter', { chapterIndex: 0, offset: -1 }), /offset/)
    await assert.rejects(() => t.call('reader_read_chapter', 'bad' as any), /JSON 对象/)
  } finally {
    await t.cleanup()
  }
})

test('reader_read_page returns a bounded page view without moving the reading position', async () => {
  const t = await setup()
  try {
    await t.service.goto({ pageIndex: 2 })
    const current = await t.call('reader_read_page')
    assert.equal(current.snapshot.pageIndex, 2)
    assert.equal(current.page.pageIndex, 2)
    assert.equal(current.page.bookId, t.firstId)
    assert.equal(typeof current.page.text, 'string')
    assert.ok(current.page.text.length > 0)
    assert.equal(current.page.startOffset < current.page.endOffset, true)
    assert.equal(current.page.chapterFirstPage <= current.page.pageIndex, true)
    assert.equal(current.page.chapterLastPage >= current.page.pageIndex, true)

    const other = await t.call('reader_read_page', { pageIndex: 1 })
    assert.equal(other.page.pageIndex, 1)
    assert.equal(other.snapshot.pageIndex, 2, 'reading another page does not move the shared position')

    const otherBook = await t.call('reader_read_page', { bookId: t.secondId })
    assert.equal(otherBook.page.bookId, t.secondId)
    assert.equal(otherBook.page.pageIndex, 0, 'another book without pageIndex defaults to its first page')
    assert.equal(otherBook.snapshot.activeBookId, t.firstId)

    await assert.rejects(() => t.call('reader_read_page', { pageIndex: 999 }), (error: any) => error.code === 'page-invalid')
    await assert.rejects(() => t.call('reader_read_page', { pageIndex: -1 }), (error: any) => error.code === 'page-invalid')
    await assert.rejects(() => t.call('reader_read_page', { bookId: 'missing' }), /书籍不存在/)
  } finally {
    await t.cleanup()
  }
})

test('reader_get_context resolves quote, before, after, page and chapter ranges with bounded context', async () => {
  const t = await setup()
  try {
    const book = await t.service.getBook(t.firstId)
    const chapter = book.chapters[0]!
    const start = 50
    const end = 80
    const resolved = await t.call('reader_get_context', { chapterIndex: 0, start, end })
    assert.equal(resolved.bookId, t.firstId)
    assert.equal(resolved.chapterIndex, 0)
    assert.equal(resolved.chapterTitle, 'Alpha Chapter')
    assert.equal(typeof resolved.pageIndex, 'number')
    assert.equal(resolved.start, start)
    assert.equal(resolved.end, end)
    assert.equal(resolved.quote, chapter.text.slice(start, end))
    assert.equal(resolved.before, chapter.text.slice(Math.max(0, start - READER_LIMITS.defaultContextChars), start))
    assert.equal(resolved.after, chapter.text.slice(end, end + READER_LIMITS.defaultContextChars))
    assert.equal(resolved.chapterFirstPage, 0)
    assert.ok(resolved.chapterLastPage >= resolved.chapterFirstPage)
    const pageView = await t.service.readPage({ pageIndex: resolved.pageIndex })
    if (!('chapterIndex' in pageView.page)) throw new Error('expected a text page detail')
    assert.equal(pageView.page.chapterIndex, 0)
    assert.ok(resolved.pageIndex >= resolved.chapterFirstPage && resolved.pageIndex <= resolved.chapterLastPage)

    const bounded = await t.call('reader_get_context', { chapterIndex: 0, start: 1500, end: 1520, before: 5, after: 7 })
    assert.equal(bounded.quote, chapter.text.slice(1500, 1520))
    assert.equal(bounded.before, chapter.text.slice(1495, 1500))
    assert.equal(bounded.after, chapter.text.slice(1520, 1527))

    const clamped = await t.call('reader_get_context', { chapterIndex: 0, start: 1500, end: 1520, before: 99999, after: 99999 })
    assert.equal(clamped.before.length, READER_LIMITS.maxContextChars)
    assert.equal(clamped.after.length, READER_LIMITS.maxContextChars)

    const otherChapter = await t.call('reader_get_context', { bookId: t.secondId, chapterIndex: 1, start: 70, end: 95 })
    assert.equal(otherChapter.bookId, t.secondId)
    assert.equal(otherChapter.chapterTitle, 'Beta Chapter')
    assert.equal(otherChapter.quote, (await t.service.getBook(t.secondId)).chapters[1]!.text.slice(70, 95))

    await assert.rejects(() => t.call('reader_get_context', { chapterIndex: 0, start: 10, end: 10 }), (error: any) => error.code === 'range-invalid')
    await assert.rejects(() => t.call('reader_get_context', { chapterIndex: 0, start: 0, end: 999999 }), (error: any) => error.code === 'range-invalid')
    await assert.rejects(() => t.call('reader_get_context', { chapterIndex: 0, start: 10, end: 20, before: -1 }), /before/)
    await assert.rejects(() => t.call('reader_get_context', { chapterIndex: 99, start: 0, end: 5 }), (error: any) => error.code === 'chapter-invalid')
  } finally {
    await t.cleanup()
  }
})

test('reader_search returns bounded literal matches, supports chapter filtering, and reports empty results', async () => {
  const t = await setup()
  try {
    const result = await t.call('reader_search', { query: 'epsilon' })
    assert.equal(result.bookId, t.firstId)
    assert.equal(result.query, 'epsilon')
    assert.ok(result.matches.length > 0)
    for (const match of result.matches) {
      assert.equal(match.chapterIndex, 1)
      assert.equal(match.chapterTitle, 'Beta Chapter')
      assert.equal(typeof match.start, 'number')
      assert.equal(typeof match.end, 'number')
      assert.ok(match.end > match.start)
      assert.equal(typeof match.pageIndex, 'number')
      assert.equal(typeof match.snippet, 'string')
      assert.ok(match.snippet.length > 0)
    }
    const first = result.matches[0]!
    const context = await t.call('reader_get_context', { chapterIndex: first.chapterIndex, start: first.start, end: first.end })
    assert.match(context.quote.toLowerCase(), /epsilon/)

    const limited = await t.call('reader_search', { query: 'epsilon', limit: 1 })
    assert.equal(limited.matches.length, 1)
    assert.equal(limited.truncated, true)

    const capped = await t.call('reader_search', { query: 'delta', limit: 1000 })
    assert.equal(capped.matches.length, READER_LIMITS.maxSearchResults)
    assert.equal(capped.truncated, true)

    const chapterFilteredOut = await t.call('reader_search', { query: 'epsilon', chapterIndex: 0 })
    assert.deepEqual(chapterFilteredOut.matches, [])
    assert.equal(typeof chapterFilteredOut.hint, 'string')
    assert.ok(!('truncated' in chapterFilteredOut))
    const chapterFilteredIn = await t.call('reader_search', { query: 'epsilon', chapterIndex: 1, limit: 3 })
    assert.equal(chapterFilteredIn.matches.length, 3)
    assert.ok(chapterFilteredIn.matches.every((m: any) => m.chapterIndex === 1))

    const empty = await t.call('reader_search', { query: 'definitely-not-in-this-book-xyz' })
    assert.deepEqual(empty.matches, [])
    assert.equal(typeof empty.hint, 'string')

    const otherBook = await t.call('reader_search', { bookId: t.secondId, query: 'closing line' })
    assert.equal(otherBook.bookId, t.secondId)
    assert.ok(otherBook.matches.length >= 1)

    await assert.rejects(() => t.call('reader_search', { query: '   ' }), /query/)
    await assert.rejects(() => t.call('reader_search', {}), /query/)
    await assert.rejects(() => t.call('reader_search', { query: 'epsilon', limit: 0 }), /limit/)
    await assert.rejects(() => t.call('reader_search', { query: 'epsilon', chapterIndex: 99 }), (error: any) => error.code === 'chapter-invalid')
  } finally {
    await t.cleanup()
  }
})

test('reader_goto navigates by page, tocId, or chapter+offset, can switch books, and never triggers sync', async () => {
  const t = await setup()
  try {
    // Sync mode plus a bound session: any accidental sync would be visible in promptCalls.
    t.bridge.addSession({ id: 'session-tools-0001', title: 'Bound', updatedAt: 1 })
    await t.service.bindSession('session-tools-0001')
    await t.service.setMode('sync')

    const byPage = await t.call('reader_goto', { pageIndex: 2 })
    assert.equal(byPage.snapshot.pageIndex, 2)
    assert.equal(byPage.snapshot.activeBookId, t.firstId)
    assert.equal(byPage.page.pageIndex, 2)
    assert.equal(byPage.page.bookId, t.firstId)
    assert.equal(t.bridge.promptCalls.length, 0)

    const toc = await t.call('reader_get_toc')
    const secondToc = toc.toc[1]!
    const byToc = await t.call('reader_goto', { tocId: secondToc.id })
    assert.equal(byToc.snapshot.pageIndex, secondToc.pageIndex)
    assert.equal(byToc.page.chapterIndex, 1)
    assert.equal(byToc.page.pageIndex, secondToc.pageIndex)
    assert.equal(t.bridge.promptCalls.length, 0)

    const byChapter = await t.call('reader_goto', { chapterIndex: 0, offset: 100 })
    assert.equal(byChapter.page.chapterIndex, 0)
    assert.ok(byChapter.page.startOffset <= 100 && byChapter.page.endOffset > 100)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Same location again is a no-op for revision.
    const again = await t.call('reader_goto', { pageIndex: byChapter.snapshot.pageIndex })
    assert.equal(again.snapshot.revision, byChapter.snapshot.revision)

    const switched = await t.call('reader_goto', { bookId: t.secondId, pageIndex: 1 })
    assert.equal(switched.snapshot.activeBookId, t.secondId)
    assert.equal(switched.snapshot.pageIndex, 1)
    assert.equal(switched.page.bookId, t.secondId)
    assert.equal(switched.page.pageIndex, 1)
    assert.equal(switched.snapshot.books.length, 2)
    assert.equal(t.bridge.promptCalls.length, 0)

    // Switch book back with chapter targeting only.
    const back = await t.call('reader_goto', { bookId: t.firstId, chapterIndex: 1 })
    assert.equal(back.snapshot.activeBookId, t.firstId)
    assert.equal(back.page.chapterIndex, 1)
    assert.equal(t.bridge.promptCalls.length, 0)

    const beforeInvalid = await t.service.getSnapshot()
    await assert.rejects(() => t.call('reader_goto', { pageIndex: 999 }), (error: any) => error.code === 'page-invalid')
    await assert.rejects(() => t.call('reader_goto', { tocId: 'toc-does-not-exist' }), (error: any) => error.code === 'location-invalid')
    await assert.rejects(() => t.call('reader_goto', { chapterIndex: 99 }), (error: any) => error.code === 'chapter-invalid')
    await assert.rejects(() => t.call('reader_goto', {}), /定位参数/)
    await assert.rejects(() => t.call('reader_goto', { offset: 10 }), /chapterIndex/)
    await assert.rejects(() => t.call('reader_goto', { pageIndex: -1 }), (error: any) => error.code === 'page-invalid')
    await assert.rejects(() => t.call('reader_goto', { bookId: 'missing-book', pageIndex: 0 }), /书籍不存在/)
    assert.equal((await t.service.getSnapshot()).activeBookId, beforeInvalid.activeBookId)
    assert.equal((await t.service.getSnapshot()).pageIndex, beforeInvalid.pageIndex)
    assert.equal((await t.service.getSnapshot()).revision, beforeInvalid.revision)
    assert.equal(t.bridge.promptCalls.length, 0)
  } finally {
    await t.cleanup()
  }
})

test('reader_turn_page moves the shared page, reports boundaries without error, and never triggers sync', async () => {
  const t = await setup()
  try {
    t.bridge.addSession({ id: 'session-tools-0002', title: 'Bound', updatedAt: 1 })
    await t.service.bindSession('session-tools-0002')
    await t.service.setMode('sync')
    await t.call('reader_goto', { pageIndex: 1 })

    const next = await t.call('reader_turn_page', { direction: 'next' })
    assert.equal(next.moved, true)
    assert.equal(next.snapshot.pageIndex, 2)
    assert.equal(next.page.pageIndex, 2)
    assert.equal(t.bridge.promptCalls.length, 0)

    const prev = await t.call('reader_turn_page', { direction: 'prev' })
    assert.equal(prev.moved, true)
    assert.equal(prev.snapshot.pageIndex, 1)
    assert.equal(prev.page.pageIndex, 1)
    assert.equal(t.bridge.promptCalls.length, 0)

    await t.call('reader_goto', { pageIndex: 0 })
    const atStart = await t.call('reader_turn_page', { direction: 'prev' })
    assert.equal(atStart.moved, false)
    assert.equal(atStart.snapshot.pageIndex, 0)
    assert.equal(atStart.page.pageIndex, 0)
    assert.match(atStart.message, /第一页/)

    const last = t.first.book.pageCount - 1
    await t.call('reader_goto', { pageIndex: last })
    const revAtLast = (await t.service.getSnapshot()).revision
    const atEnd = await t.call('reader_turn_page', { direction: 'next' })
    assert.equal(atEnd.moved, false)
    assert.equal(atEnd.snapshot.pageIndex, last)
    assert.equal(atEnd.page.pageIndex, last)
    assert.equal(atEnd.snapshot.revision, revAtLast)
    assert.match(atEnd.message, /最后一页/)
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal((await t.service.getSnapshot()).lastSync, null)

    await assert.rejects(() => t.call('reader_turn_page', { direction: 'sideways' }), /direction/)
    await assert.rejects(() => t.call('reader_turn_page', {}), /direction/)

    await t.service.deleteBook(t.firstId)
    await t.service.deleteBook(t.secondId)
    await assert.rejects(() => t.call('reader_turn_page', { direction: 'next' }), (error: any) => error.code === 'no-active-book')
  } finally {
    await t.cleanup()
  }
})

test('reader_list_annotations returns pending quotes and highlights, optionally filtered by bookId', async () => {
  const t = await setup()
  try {
    const empty = await t.call('reader_list_annotations')
    assert.deepEqual(empty, { activeBookId: t.firstId, pendingReferences: [], highlights: [] })

    const refA = (await t.service.addReference({ chapterIndex: 0, start: 3, end: 33 })).reference
    const hlA = (await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 33 })).highlight
    const refB = (await t.service.addReference({ bookId: t.secondId, chapterIndex: 1, start: 60, end: 90 })).reference
    const hlB = (await t.service.addHighlight({ bookId: t.secondId, chapterIndex: 1, start: 60, end: 90 })).highlight

    const all = await t.call('reader_list_annotations')
    assert.equal(all.activeBookId, t.firstId)
    assert.deepEqual(all.pendingReferences.map((r: any) => r.id), [refA.id, refB.id])
    assert.deepEqual(all.highlights.map((h: any) => h.id), [hlA.id, hlB.id])
    for (const item of all.pendingReferences) {
      assert.deepEqual(Object.keys(item).sort(), ['after', 'before', 'bookId', 'chapterIndex', 'chapterTitle', 'createdAt', 'end', 'id', 'kind', 'pageIndex', 'quote', 'start'].sort())
    }
    for (const item of all.highlights) {
      assert.deepEqual(Object.keys(item).sort(), ['after', 'before', 'bookId', 'chapterIndex', 'chapterTitle', 'color', 'createdAt', 'end', 'id', 'kind', 'pageIndex', 'quote', 'start'].sort())
      assert.equal(item.color, 'yellow')
    }
    assert.equal(all.pendingReferences[0].kind, 'quote')
    assert.equal(all.highlights[0].kind, 'highlight')

    const onlyFirst = await t.call('reader_list_annotations', { bookId: t.firstId })
    assert.deepEqual(onlyFirst.pendingReferences.map((r: any) => r.id), [refA.id])
    assert.deepEqual(onlyFirst.highlights.map((h: any) => h.id), [hlA.id])
    const onlySecond = await t.call('reader_list_annotations', { bookId: t.secondId })
    assert.deepEqual(onlySecond.pendingReferences.map((r: any) => r.id), [refB.id])
    assert.deepEqual(onlySecond.highlights.map((h: any) => h.id), [hlB.id])

    // Returned objects are copies.
    onlyFirst.pendingReferences[0].quote = 'tampered'
    assert.notEqual((await t.call('reader_list_annotations')).pendingReferences[0].quote, 'tampered')

    await assert.rejects(() => t.call('reader_list_annotations', { bookId: 'missing-book' }), /书籍不存在/)
    assert.ok(TITLE_PREFIX_SYNC.length > 0)
  } finally {
    await t.cleanup()
  }
})
