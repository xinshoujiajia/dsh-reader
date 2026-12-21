import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { READER_LIMITS, READER_RPC_PATH } from '../../src/shared/contracts.ts'
import { handleRpcRequest, createReaderRoute } from '../../src/host/routes.ts'
import { parseBase64Payload } from '../../src/host/service.ts'
import { createTestService, makeEpubBytes, markdownFixture, toBase64 } from './helpers.ts'

const URL = 'http://localhost/api/reader.rpc'

async function rpc(service: any, payload: unknown): Promise<{ status: number; body: any }> {
  const request = new Request(URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const response = await handleRpcRequest(request, service)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  return { status: response.status, body: await response.json() }
}

test('route advertises the exact DSH Fetch contract', async () => {
  const t = await createTestService()
  try {
    const route = createReaderRoute(t.service)
    assert.equal(route.path, READER_RPC_PATH)
    assert.equal(route.path, '/api/reader.rpc')
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    const response = await route.fetch(new Request('http://localhost/api/reader.rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'getState' }),
    }))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).ok, true)
  } finally {
    await t.cleanup()
  }
})

test('RPC protocol errors: invalid JSON, non-object body, missing op, unknown op, GET', async () => {
  const t = await createTestService()
  try {
    const invalidJson = await handleRpcRequest(new Request(URL, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
    }), t.service)
    assert.equal(invalidJson.status, 400)
    const invalidBody = await invalidJson.json()
    assert.equal(invalidBody.ok, false)
    assert.equal(invalidBody.error.code, 'invalid-json')

    const nonObject = await rpc(t.service, [1, 2, 3])
    assert.equal(nonObject.status, 400)
    assert.equal(nonObject.body.ok, false)
    assert.equal(nonObject.body.error.code, 'invalid-request')

    const missingOp = await rpc(t.service, {})
    assert.equal(missingOp.status, 200)
    assert.equal(missingOp.body.ok, false)
    assert.equal(missingOp.body.error.code, 'unknown-op')

    const unknownOp = await rpc(t.service, { op: 'noSuchOperation' })
    assert.equal(unknownOp.status, 200)
    assert.deepEqual(Object.keys(unknownOp.body).sort(), ['error', 'ok'])
    assert.equal(unknownOp.body.ok, false)
    assert.equal(unknownOp.body.error.code, 'unknown-op')
    assert.match(unknownOp.body.error.message, /noSuchOperation/)

    const get = await handleRpcRequest(new Request(URL, { method: 'GET' }), t.service)
    assert.equal(get.status, 405)
    assert.equal((await get.json()).ok, false)

    const huge = await handleRpcRequest(new Request(URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(500 * 1024 * 1024) },
      body: '{}',
    }), t.service)
    assert.equal(huge.status, 413)
    assert.equal((await huge.json()).error.code, 'request-too-large')
  } finally {
    await t.cleanup()
  }
})

test('bootstrap returns an empty reader snapshot, unbound chat, and session list', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-aaaaaaaa', title: 'Older chat', updatedAt: 100 })
    t.bridge.addSession({ id: 'session-bbbbbbbb', title: 'Newer chat', updatedAt: 300 })
    const { status, body } = await rpc(t.service, { op: 'bootstrap' })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    const { snapshot, chat, sessions } = body.value
    assert.equal(snapshot.revision, 0)
    assert.equal(snapshot.activeBookId, null)
    assert.equal(snapshot.pageIndex, 0)
    assert.equal(snapshot.pageCount, 0)
    assert.equal(snapshot.chapterIndex, null)
    assert.equal(snapshot.chapterTitle, '')
    assert.equal(snapshot.progress, 0)
    assert.equal(snapshot.mode, 'silent')
    assert.equal(snapshot.sessionId, null)
    assert.deepEqual(snapshot.pendingReferences, [])
    assert.deepEqual(snapshot.highlights, [])
    assert.equal(snapshot.lastSync, null)
    assert.deepEqual(snapshot.books, [])
    assert.deepEqual(chat, { sessionId: null, title: '', running: false, messages: [] })
    assert.deepEqual(sessions.map((s: any) => s.id), ['session-bbbbbbbb', 'session-aaaaaaaa'])
  } finally {
    await t.cleanup()
  }
})

test('importBook imports Markdown with server-generated id, persists source/book/state, and opens the first book', async () => {
  const t = await createTestService()
  try {
    const md = markdownFixture()
    const { status, body } = await rpc(t.service, { op: 'importBook', filename: 'Notes/My Book.md', dataBase64: toBase64(md) })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    const { book, snapshot } = body.value
    assert.match(book.id, /^[A-Za-z0-9_-]+$/)
    assert.equal(book.format, 'markdown')
    assert.equal(book.sourceName, 'My Book.md')
    assert.equal(book.chapterCount, 2)
    assert.ok(book.pageCount >= 3)
    assert.equal(snapshot.activeBookId, book.id)
    assert.equal(snapshot.pageIndex, 0)
    assert.equal(snapshot.pageCount, book.pageCount)
    assert.equal(snapshot.chapterIndex, 0)
    assert.equal(snapshot.chapterTitle, 'Alpha Chapter')
    assert.ok(snapshot.progress > 0 && snapshot.progress <= 1)
    assert.equal(snapshot.revision, 1)
    assert.equal(snapshot.books.length, 1)

    const full = await rpc(t.service, { op: 'getBook', bookId: book.id })
    assert.equal(full.body.ok, true)
    assert.equal(full.body.value.book.id, book.id)
    assert.equal(full.body.value.book.chapters.length, 2)
    assert.equal(full.body.value.book.pages.length, book.pageCount)

    const defaultBook = await rpc(t.service, { op: 'getBook' })
    assert.equal(defaultBook.body.ok, true)
    assert.equal(defaultBook.body.value.book.id, book.id)

    const stateOnDisk = JSON.parse(await readFile(path.join(t.dataDir, 'state.json'), 'utf8'))
    assert.equal(stateOnDisk.schemaVersion, 1)
    assert.equal(stateOnDisk.activeBookId, book.id)
    assert.equal(stateOnDisk.pageIndex, 0)
    assert.equal(stateOnDisk.revision, 1)

    const bookFiles = await readdir(path.join(t.dataDir, 'books'))
    assert.ok(bookFiles.includes(`${book.id}.json`))
    assert.ok(bookFiles.some(name => name.startsWith(`${book.id}.source.`)))
    assert.equal(await readFile(path.join(t.dataDir, 'books', `${book.id}.source.md`), 'utf8'), md)
  } finally {
    await t.cleanup()
  }
})

test('importBook imports a real EPUB archive through the core', async () => {
  const t = await createTestService()
  try {
    const bytes = await makeEpubBytes()
    const { body } = await rpc(t.service, { op: 'importBook', filename: 'epub-test.epub', dataBase64: toBase64(bytes) })
    assert.equal(body.ok, true, JSON.stringify(body))
    const { book, snapshot } = body.value
    assert.equal(book.format, 'epub')
    assert.equal(book.title, 'Epub Test Book')
    assert.equal(book.author, 'Test Author')
    assert.equal(book.chapterCount, 2)
    assert.ok(book.pageCount >= 2)
    assert.equal(snapshot.activeBookId, book.id)
    const full = await rpc(t.service, { op: 'getBook', bookId: book.id })
    assert.deepEqual(full.body.value.book.toc.map((entry: any) => entry.title), ['First Chapter', 'Second Chapter'])
    const read = await t.service.readChapter({ bookId: book.id, chapterIndex: 1, limit: 40 })
    assert.match(read.chapterTitle, /Second Chapter/)
    assert.match(read.text, /second EPUB chapter/)
    assert.equal(read.truncated, true)
    assert.equal(read.nextOffset, 40)
  } finally {
    await t.cleanup()
  }
})

test('import validation rejects unsupported extensions, bad base64, empty payloads, and oversized estimates', async () => {
  const t = await createTestService()
  try {
    const cases: Array<{ payload: Record<string, unknown>; code: string }> = [
      { payload: { op: 'importBook', filename: 'book.txt', dataBase64: toBase64('hello') }, code: 'unsupported-format' },
      { payload: { op: 'importBook', filename: 'book.pdf', dataBase64: toBase64('hello') }, code: 'unsupported-format' },
      { payload: { op: 'importBook', filename: 'book.md', dataBase64: '***not base64***' }, code: 'invalid-base64' },
      { payload: { op: 'importBook', filename: 'book.md', dataBase64: '' }, code: 'import-empty' },
      { payload: { op: 'importBook', filename: 'book.md' }, code: 'invalid-request' },
      { payload: { op: 'importBook', filename: '', dataBase64: toBase64('x') }, code: 'invalid-request' },
    ]
    for (const item of cases) {
      const { status, body } = await rpc(t.service, item.payload)
      assert.equal(status, 200)
      assert.equal(body.ok, false, JSON.stringify(item.payload))
      assert.equal(body.error.code, item.code, JSON.stringify(body.error))
    }
    // Decoded-size estimate is checked before allocating decoded bytes.
    const oversized = 'A'.repeat(Math.ceil(READER_LIMITS.maxImportBytes * 4 / 3) + 8)
    assert.throws(() => parseBase64Payload(oversized), (error: any) => error.code === 'import-too-large')
    assert.equal((await t.service.listBooks()).books.length, 0)
    // A malformed EPUB reaches the core and fails cleanly without leaving files behind.
    const badEpub = await rpc(t.service, { op: 'importBook', filename: 'broken.epub', dataBase64: toBase64('not a zip') })
    assert.equal(badEpub.body.ok, false)
    assert.equal((await t.service.listBooks()).books.length, 0)
    const files = await readdir(path.join(t.dataDir, 'books')).catch(() => [] as string[])
    assert.deepEqual(files, [])
  } finally {
    await t.cleanup()
  }
})

test('second import keeps the current reading position; openBook switches and resets; delete clears active and annotations', async () => {
  const t = await createTestService()
  try {
    const first = (await rpc(t.service, { op: 'importBook', filename: 'one.md', dataBase64: toBase64(markdownFixture()) })).body.value
    await rpc(t.service, { op: 'page', pageIndex: 1, reason: 'next' })
    const second = (await rpc(t.service, { op: 'importBook', filename: 'two.markdown', dataBase64: toBase64(markdownFixture() + '\nExtra tail text.') })).body.value
    assert.equal(second.snapshot.activeBookId, first.book.id, 'a later import must not steal active reading')
    assert.equal(second.snapshot.pageIndex, 1)
    assert.equal(second.snapshot.books.length, 2)

    // Add a reference and a highlight in the active first book.
    const range = { chapterIndex: 0, start: 2, end: 16 }
    const added = await rpc(t.service, { op: 'addReference', ...range })
    assert.equal(added.body.ok, true)
    const hl = await rpc(t.service, { op: 'addHighlight', ...range })
    assert.equal(hl.body.ok, true)
    assert.equal(hl.body.value.highlight.kind, 'highlight')

    // openBook on the already active book is a no-op.
    const same = await rpc(t.service, { op: 'openBook', bookId: first.book.id })
    assert.equal(same.body.value.snapshot.pageIndex, 1)
    assert.equal(same.body.value.snapshot.revision, hl.body.value.snapshot.revision)

    const opened = await rpc(t.service, { op: 'openBook', bookId: second.book.id })
    assert.equal(opened.body.ok, true)
    assert.equal(opened.body.value.snapshot.activeBookId, second.book.id)
    assert.equal(opened.body.value.snapshot.pageIndex, 0)
    assert.equal(opened.body.value.snapshot.pendingReferences.length, 1, 'pending refs persist when switching books')

    const openedFirst = await rpc(t.service, { op: 'openBook', bookId: first.book.id })
    assert.equal(openedFirst.body.value.snapshot.activeBookId, first.book.id)
    assert.equal(openedFirst.body.value.snapshot.pageIndex, 0)

    const deleted = await rpc(t.service, { op: 'deleteBook', bookId: first.book.id })
    assert.equal(deleted.body.ok, true)
    assert.equal(deleted.body.value.snapshot.activeBookId, null)
    assert.equal(deleted.body.value.snapshot.pageIndex, 0)
    assert.equal(deleted.body.value.snapshot.pageCount, 0)
    assert.deepEqual(deleted.body.value.snapshot.pendingReferences, [])
    assert.deepEqual(deleted.body.value.snapshot.highlights, [])
    assert.deepEqual(deleted.body.value.snapshot.books.map((b: any) => b.id), [second.book.id])

    const files = await readdir(path.join(t.dataDir, 'books'))
    assert.ok(!files.some(name => name.startsWith(first.book.id)))
    const gone = await rpc(t.service, { op: 'getBook', bookId: first.book.id })
    assert.equal(gone.body.ok, false)
    assert.equal(gone.body.error.code, 'book-not-found')
    const goneDelete = await rpc(t.service, { op: 'deleteBook', bookId: first.book.id })
    assert.equal(goneDelete.body.ok, false)
    assert.equal(goneDelete.body.error.code, 'book-not-found')
  } finally {
    await t.cleanup()
  }
})

test('page rejects out-of-range indices with page-invalid and never clamps', async () => {
  const t = await createTestService()
  try {
    await t.service.importBook({ filename: 'x.md', dataBase64: toBase64(markdownFixture()) })
    const before = (await t.service.getSnapshot())
    for (const pageIndex of [-1, before.pageCount, before.pageCount + 10]) {
      const { body } = await rpc(t.service, { op: 'page', pageIndex, reason: 'jump' })
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'page-invalid', `pageIndex=${pageIndex}`)
    }
    const fractional = await rpc(t.service, { op: 'page', pageIndex: 1.5, reason: 'jump' })
    assert.equal(fractional.body.ok, false)
    assert.equal(fractional.body.error.code, 'invalid-request')
    const badReason = await rpc(t.service, { op: 'page', pageIndex: 0, reason: 'sideways' })
    assert.equal(badReason.body.ok, false)
    assert.equal((await t.service.getSnapshot()).revision, before.revision)
    assert.equal((await t.service.getSnapshot()).pageIndex, 0)
  } finally {
    await t.cleanup()
  }
})

test('setMode persists valid modes and rejects unknown ones; getState honors withChat', async () => {
  const t = await createTestService()
  try {
    const invalid = await rpc(t.service, { op: 'setMode', mode: 'turbo' })
    assert.equal(invalid.body.ok, false)
    assert.equal(invalid.body.error.code, 'invalid-request')
    const sync = await rpc(t.service, { op: 'setMode', mode: 'sync' })
    assert.equal(sync.body.ok, true)
    assert.equal(sync.body.value.snapshot.mode, 'sync')
    const rev = sync.body.value.snapshot.revision
    const again = await rpc(t.service, { op: 'setMode', mode: 'sync' })
    assert.equal(again.body.value.snapshot.revision, rev, 'no-op mode change must not bump revision')
    const state = await rpc(t.service, { op: 'getState', withChat: true })
    assert.equal(state.body.ok, true)
    assert.ok('chat' in state.body.value)
    assert.equal(state.body.value.chat.sessionId, null)
    const plain = await rpc(t.service, { op: 'getState' })
    assert.ok(!('chat' in plain.body.value))
    const silent = await rpc(t.service, { op: 'setMode', mode: 'silent' })
    assert.equal(silent.body.value.snapshot.mode, 'silent')
  } finally {
    await t.cleanup()
  }
})

test('references ignore client-supplied quote/text and are resolved only from position ranges', async () => {
  const t = await createTestService()
  try {
    const imported = await t.service.importBook({ filename: 'ref.md', dataBase64: toBase64(markdownFixture()) })
    const book = await t.service.getBook(imported.book.id)
    const chapter = book.chapters[0]!
    const start = 3
    const end = 33
    const expected = chapter.text.slice(start, end)
    const { body } = await rpc(t.service, {
      op: 'addReference',
      chapterIndex: 0,
      start,
      end,
      quote: 'CLIENT INJECTED QUOTE',
      text: 'CLIENT INJECTED TEXT',
      before: 'CLIENT BEFORE',
      after: 'CLIENT AFTER',
      id: 'client-chosen-id',
    })
    assert.equal(body.ok, true)
    const ref = body.value.reference
    assert.equal(ref.quote, expected)
    assert.notEqual(ref.quote, 'CLIENT INJECTED QUOTE')
    assert.notEqual(ref.before, 'CLIENT BEFORE')
    assert.notEqual(ref.after, 'CLIENT AFTER')
    assert.notEqual(ref.id, 'client-chosen-id')
    assert.equal(ref.kind, 'quote')
    assert.equal(ref.bookId, imported.book.id)
    assert.equal(ref.chapterIndex, 0)
    assert.equal(ref.chapterTitle, 'Alpha Chapter')
    assert.equal(ref.start, start)
    assert.equal(ref.end, end)
    assert.equal(ref.quote.length, end - start)
    assert.ok(ref.before.endsWith(chapter.text.slice(Math.max(0, start - 220), start)))
    assert.ok(ref.after.startsWith(chapter.text.slice(end, end + 220)))
    assert.equal(ref.createdAt, t.now())
    assert.deepEqual(body.value.snapshot.pendingReferences, [ref])

    // Duplicate range dedupes to the existing reference without changing revision.
    const again = await rpc(t.service, { op: 'addReference', chapterIndex: 0, start, end })
    assert.equal(again.body.value.reference.id, ref.id)
    assert.equal(again.body.value.snapshot.revision, body.value.snapshot.revision)
    assert.equal(again.body.value.snapshot.pendingReferences.length, 1)

    // Highlight at the same range is a separate durable annotation.
    const hl = await rpc(t.service, { op: 'addHighlight', chapterIndex: 0, start, end, quote: 'FAKE' })
    assert.equal(hl.body.ok, true)
    assert.equal(hl.body.value.highlight.kind, 'highlight')
    assert.equal(hl.body.value.highlight.quote, expected)
    assert.equal(hl.body.value.snapshot.highlights.length, 1)
    assert.equal(hl.body.value.snapshot.pendingReferences.length, 1)

    // Invalid ranges are rejected by validation / the core and never stored.
    const inverted = await rpc(t.service, { op: 'addReference', chapterIndex: 0, start: 20, end: 20 })
    assert.equal(inverted.body.ok, false)
    const tooFar = await rpc(t.service, { op: 'addReference', chapterIndex: 0, start: 0, end: chapter.text.length + 1 })
    assert.equal(tooFar.body.ok, false)
    const badChapter = await rpc(t.service, { op: 'addReference', chapterIndex: 99, start: 0, end: 5 })
    assert.equal(badChapter.body.ok, false)
    assert.equal(badChapter.body.error.code, 'chapter-invalid')
    const tooLong = await rpc(t.service, { op: 'addReference', chapterIndex: 1, start: 0, end: READER_LIMITS.maxReferenceChars + 1 })
    assert.equal(tooLong.body.ok, false)
    assert.equal(tooLong.body.error.code, 'reference-too-long')
    const blankOnly = await rpc(t.service, { op: 'addReference', chapterIndex: 0, start: 0, end: 1 })
    assert.equal(blankOnly.body.ok, true, 'single-char range resolves through the core')

    // Removal.
    const removed = await rpc(t.service, { op: 'removeReference', id: ref.id })
    assert.equal(removed.body.ok, true)
    assert.ok(!removed.body.value.snapshot.pendingReferences.some((r: any) => r.id === ref.id))
    assert.equal((await rpc(t.service, { op: 'removeReference', id: ref.id })).body.error.code, 'reference-not-found')
    const cleared = await rpc(t.service, { op: 'clearReferences' })
    assert.equal(cleared.body.ok, true)
    assert.deepEqual(cleared.body.value.snapshot.pendingReferences, [])
    const revAfterClear = cleared.body.value.snapshot.revision
    const clearedAgain = await rpc(t.service, { op: 'clearReferences' })
    assert.equal(clearedAgain.body.value.snapshot.revision, revAfterClear)
    const removedHl = await rpc(t.service, { op: 'removeHighlight', id: hl.body.value.highlight.id })
    assert.equal(removedHl.body.ok, true)
    assert.deepEqual(removedHl.body.value.snapshot.highlights, [])
    assert.equal((await rpc(t.service, { op: 'removeHighlight', id: 'missing' })).body.error.code, 'highlight-not-found')
  } finally {
    await t.cleanup()
  }
})

test('RPC sessions: bind validates existence, createSession binds a real session, cancel only when running', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-exists-0001', title: 'Existing', updatedAt: 50, messages: [
      { role: 'user', text: 'hello there', time: 10 },
      { role: 'assistant', text: 'hi back', time: 20 },
    ] })
    const badBind = await rpc(t.service, { op: 'bindSession', sessionId: 'session-missing' })
    assert.equal(badBind.body.ok, false)
    assert.equal(badBind.body.error.code, 'session-not-found')
    assert.equal((await rpc(t.service, { op: 'bindSession', sessionId: '' })).body.error.code, 'session-not-found')

    const bound = await rpc(t.service, { op: 'bindSession', sessionId: 'session-exists-0001' })
    assert.equal(bound.body.ok, true)
    assert.equal(bound.body.value.snapshot.sessionId, 'session-exists-0001')
    assert.equal(bound.body.value.chat.sessionId, 'session-exists-0001')
    assert.equal(bound.body.value.chat.title, 'Existing')
    assert.deepEqual(bound.body.value.chat.messages.map((m: any) => [m.role, m.text]), [['user', 'hello there'], ['assistant', 'hi back']])
    assert.equal(t.bridge.promptCalls.length, 0, 'binding never messages the session')

    const cancelIdle = await rpc(t.service, { op: 'cancelTurn' })
    assert.equal(cancelIdle.body.value.cancelled, false)
    assert.equal(t.bridge.cancelCalls.length, 0)
    t.bridge.setRunning('session-exists-0001', true)
    const cancelRunning = await rpc(t.service, { op: 'cancelTurn' })
    assert.equal(cancelRunning.body.value.cancelled, true)
    assert.deepEqual(t.bridge.cancelCalls, ['session-exists-0001'])

    const listed = await rpc(t.service, { op: 'listSessions' })
    assert.equal(listed.body.ok, true)
    assert.deepEqual(listed.body.value.sessions.map((s: any) => s.id), ['session-exists-0001'])

    const created = await rpc(t.service, { op: 'createSession' })
    assert.equal(created.body.ok, true)
    assert.equal(created.body.value.snapshot.sessionId, 'session-fake-0001')
    assert.equal(created.body.value.chat.sessionId, 'session-fake-0001')
    assert.deepEqual(created.body.value.chat.messages, [])
    assert.equal(t.bridge.createCalls, 1)
    assert.ok(created.body.value.sessions.some((s: any) => s.id === 'session-fake-0001'))
    assert.equal(t.bridge.promptCalls.length, 0)

    const unbound = await rpc(t.service, { op: 'bindSession', sessionId: null })
    assert.equal(unbound.body.ok, true)
    assert.equal(unbound.body.value.snapshot.sessionId, null)
    assert.equal(unbound.body.value.chat.sessionId, null)
    assert.deepEqual(unbound.body.value.chat.messages, [])
    const cancelUnbound = await rpc(t.service, { op: 'cancelTurn' })
    assert.equal(cancelUnbound.body.value.cancelled, false)
  } finally {
    await t.cleanup()
  }
})

test('RPC sendMessage validates text/reference ids and empty validation never reaches the bridge', async () => {
  const t = await createTestService()
  try {
    await t.service.importBook({ filename: 'x.md', dataBase64: toBase64(markdownFixture()) })
    const empty = await rpc(t.service, { op: 'sendMessage', text: '   ' })
    assert.equal(empty.body.ok, false)
    assert.equal(empty.body.error.code, 'message-empty')
    const tooLong = await rpc(t.service, { op: 'sendMessage', text: 'x'.repeat(READER_LIMITS.maxMessageChars + 1) })
    assert.equal(tooLong.body.ok, false)
    assert.equal(tooLong.body.error.code, 'message-too-long')
    const badRefs = await rpc(t.service, { op: 'sendMessage', text: 'hi', referenceIds: 'ref-1' })
    assert.equal(badRefs.body.ok, false)
    const unknownRef = await rpc(t.service, { op: 'sendMessage', text: 'hi', referenceIds: ['nope'] })
    assert.equal(unknownRef.body.ok, false)
    assert.equal(unknownRef.body.error.code, 'invalid-reference-id')
    const nonStringRefs = await rpc(t.service, { op: 'sendMessage', text: 'hi', referenceIds: [42] })
    assert.equal(nonStringRefs.body.ok, false)
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)
  } finally {
    await t.cleanup()
  }
})
