import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { ReaderService } from '../../src/host/service.ts'
import { FakeSessionBridge, createTestService, makeTempDir, markdownFixture, toBase64 } from './helpers.ts'

test('mode, page, binding, pending references, highlights, lastSync and books survive service reconstruction', async () => {
  const t = await createTestService()
  try {
    const imported = await t.service.importBook({ filename: 'persist.md', dataBase64: toBase64(markdownFixture()) })
    const bookId = imported.book.id
    t.bridge.addSession({ id: 'session-persist-0001', title: 'Persisted chat', updatedAt: 77 })
    await t.service.bindSession('session-persist-0001')
    await t.service.setMode('sync')
    const ref = (await t.service.addReference({ chapterIndex: 0, start: 3, end: 33 })).reference
    const hl = (await t.service.addHighlight({ chapterIndex: 1, start: 60, end: 90 })).highlight
    t.setNow(1_850_000_000_000)
    const moved = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(moved.snapshot.lastSync?.status, 'sent')
    assert.equal(t.bridge.promptCalls.length, 1)

    const snapshotBefore = await t.service.getSnapshot()
    const bookBefore = await t.service.getBook(bookId)
    const stateBefore = await t.service.getState(true)
    assert.equal(snapshotBefore.mode, 'sync')
    assert.equal(snapshotBefore.pageIndex, 1)
    assert.equal(snapshotBefore.sessionId, 'session-persist-0001')
    assert.deepEqual(snapshotBefore.pendingReferences.map(r => r.id), [ref.id])
    assert.deepEqual(snapshotBefore.highlights.map(h => h.id), [hl.id])
    assert.deepEqual(snapshotBefore.lastSync, { pageIndex: 1, at: 1_850_000_000_000, status: 'sent' })

    // Fresh bridge + fresh service over the same directory: nothing is sent or created during restore.
    const clock = (): number => 1_800_000_000_000
    const bridge2 = new FakeSessionBridge(clock)
    bridge2.addSession({ id: 'session-persist-0001', title: 'Persisted chat', updatedAt: 77 })
    const service2 = new ReaderService({ dataDir: t.dataDir, bridge: bridge2, clock, randomId: () => 'other-id' })
    await service2.init()
    const snapshotAfter = await service2.getSnapshot()
    assert.deepEqual(snapshotAfter, snapshotBefore)
    assert.equal(snapshotAfter.mode, 'sync')
    assert.equal(snapshotAfter.pageIndex, 1)
    assert.equal(snapshotAfter.sessionId, 'session-persist-0001')
    assert.equal(snapshotAfter.activeBookId, bookId)
    assert.equal(snapshotAfter.pendingReferences[0]!.quote, ref.quote)
    assert.equal(snapshotAfter.highlights[0]!.quote, hl.quote)
    assert.deepEqual(snapshotAfter.lastSync, snapshotBefore.lastSync)
    assert.equal(snapshotAfter.revision, snapshotBefore.revision)
    assert.deepEqual(await service2.getBook(bookId), bookBefore)
    assert.deepEqual(await service2.getBook(), bookBefore)
    const stateAfter = await service2.getState(true)
    assert.deepEqual(stateAfter.snapshot, snapshotBefore)
    assert.equal(stateAfter.chat?.sessionId, 'session-persist-0001')
    assert.equal(stateAfter.chat?.title, 'Persisted chat')
    assert.equal(bridge2.promptCalls.length, 0)
    assert.equal(bridge2.createCalls, 0)
    assert.equal((await service2.getState(true)).chat?.messages.length, 0)

    // Continuing from the restored state keeps the same binding and page.
    bridge2.setRunning('session-persist-0001', true)
    const continued = await service2.sendMessage({ text: '继续读' })
    assert.equal(continued.sent, true)
    assert.equal(continued.snapshot.sessionId, 'session-persist-0001')
    assert.equal(bridge2.createCalls, 0)
    assert.equal(bridge2.promptCalls.length, 1)
    assert.ok(bridge2.promptCalls[0]!.text.includes(ref.quote))
    assert.ok(bridge2.promptCalls[0]!.text.includes('继续读'))
    assert.deepEqual(continued.snapshot.pendingReferences, [])
    assert.deepEqual(continued.snapshot.highlights.map(h => h.id), [hl.id])
  } finally {
    await t.cleanup()
  }
})

test('a corrupt state.json is moved aside and never crashes the plugin; the next write replaces it', async () => {
  const dataDir = await makeTempDir()
  try {
    await mkdir(dataDir, { recursive: true })
    const garbage = '{ this is not valid json !!!'
    await writeFile(path.join(dataDir, 'state.json'), garbage, 'utf8')
    const clock = (): number => 1_800_000_000_000
    const bridge = new FakeSessionBridge(clock)
    const service = new ReaderService({ dataDir, bridge, clock, randomId: () => 'recovered-1' })
    await service.init()
    const snapshot = await service.getSnapshot()
    assert.equal(snapshot.revision, 0)
    assert.equal(snapshot.activeBookId, null)
    assert.deepEqual(snapshot.books, [])
    const files = await readdir(dataDir)
    const backups = files.filter(name => name.startsWith('state.json.corrupt-') && name.endsWith('.bak'))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(path.join(dataDir, backups[0]!), 'utf8'), garbage)

    const imported = await service.importBook({ filename: 'fresh.md', dataBase64: toBase64(markdownFixture()) })
    assert.equal(imported.snapshot.activeBookId, 'recovered-1')
    const rewritten = JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8'))
    assert.equal(rewritten.schemaVersion, 1)
    assert.equal(rewritten.activeBookId, 'recovered-1')
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(dataDir, { recursive: true, force: true }))
  }
})

test('a state.json with an unknown schema is also backed up and reset', async () => {
  const dataDir = await makeTempDir()
  try {
    await writeFile(path.join(dataDir, 'state.json'), JSON.stringify({ schemaVersion: 99, revision: 5, books: 'nope' }), 'utf8')
    const service = new ReaderService({ dataDir, bridge: new FakeSessionBridge(), clock: () => 1, randomId: () => 'x-1' })
    await service.init()
    const snapshot = await service.getSnapshot()
    assert.equal(snapshot.revision, 0)
    assert.equal(snapshot.activeBookId, null)
    const backups = (await readdir(dataDir)).filter(name => name.startsWith('state.json.corrupt-'))
    assert.equal(backups.length, 1)
  } finally {
    await import('node:fs/promises').then(fs => fs.rm(dataDir, { recursive: true, force: true }))
  }
})

test('concurrent imports and annotations are serialized without lost updates or leftover temp files', async () => {
  const t = await createTestService()
  try {
    const md = toBase64(markdownFixture())
    const imported = await Promise.all([
      t.service.importBook({ filename: 'c1.md', dataBase64: md }),
      t.service.importBook({ filename: 'c2.md', dataBase64: md }),
      t.service.importBook({ filename: 'c3.md', dataBase64: md }),
    ])
    const ids = imported.map(item => item.book.id)
    assert.equal(new Set(ids).size, 3, 'every concurrent import gets a distinct id')
    const snapshotAfterImports = await t.service.getSnapshot()
    assert.deepEqual(snapshotAfterImports.books.map(b => b.id).sort(), [...ids].sort())
    assert.equal(snapshotAfterImports.activeBookId, ids[0], 'the first queued import owns the active slot')
    assert.equal(snapshotAfterImports.revision, 3)
    assert.equal(snapshotAfterImports.pageIndex, 0)

    const baseRevision = snapshotAfterImports.revision
    const refs = Array.from({ length: 12 }, (_, i) =>
      t.service.addReference({ chapterIndex: 0, start: i * 5, end: i * 5 + 4 }))
    const highlights = Array.from({ length: 5 }, (_, i) =>
      t.service.addHighlight({ chapterIndex: 1, start: i * 7, end: i * 7 + 6 }))
    const results = await Promise.all([...refs, ...highlights])
    assert.equal(results.length, 17)
    const snapshot = await t.service.getSnapshot()
    assert.equal(snapshot.pendingReferences.length, 12)
    assert.equal(snapshot.highlights.length, 5)
    assert.equal(snapshot.revision, baseRevision + 17)
    assert.equal(new Set(snapshot.pendingReferences.map(r => r.id)).size, 12)

    // Concurrent page moves are applied in call order; none are lost.
    const pagemoves = [1, 2, 3, 4, 5].map(pageIndex => t.service.page({ pageIndex, reason: 'jump' }))
    await Promise.all(pagemoves)
    const afterPages = await t.service.getSnapshot()
    assert.equal(afterPages.pageIndex, 5)
    assert.equal(afterPages.revision, snapshot.revision + 5)

    // The persisted file reflects the exact same final state.
    const disk = JSON.parse(await readFile(path.join(t.dataDir, 'state.json'), 'utf8'))
    assert.equal(disk.revision, afterPages.revision)
    assert.equal(disk.pageIndex, 5)
    assert.equal(disk.pendingReferences.length, 12)
    assert.equal(disk.highlights.length, 5)
    assert.equal(disk.books.length, 3)

    const rootFiles = await readdir(t.dataDir)
    assert.ok(!rootFiles.some(name => name.endsWith('.tmp')), `unexpected temp files: ${rootFiles.join(', ')}`)
    const bookFiles = await readdir(path.join(t.dataDir, 'books'))
    assert.ok(!bookFiles.some(name => name.endsWith('.tmp')), `unexpected temp files: ${bookFiles.join(', ')}`)
  } finally {
    await t.cleanup()
  }
})

test('new books use 840 chars per page by default (fits 1080p), and charsPerPage is configurable', async () => {
  const t = await createTestService()
  try {
    const md = `# Paging\n\n${'paging content words. '.repeat(400)}`
    const imported = await t.service.importBook({ filename: 'paging.md', dataBase64: toBase64(md) })
    const book = await t.service.getBook(imported.book.id)
    assert.ok(book.pages.length > 0)
    assert.ok(book.pages.every(page => page.text.length <= 840), 'no page exceeds the 840-char default page capacity')
    assert.ok(book.pages.some(page => page.text.length > 700), 'pages actually use the capacity')
    const totalChars = book.chapters[0]!.text.length
    assert.ok(book.pages.length >= Math.ceil(totalChars / 840), 'at least as many pages as the 840-char packing lower bound')
    assert.equal(imported.book.pageCount, book.pages.length)

    // A smaller configured capacity yields more, shorter pages.
    const dataDir2 = await makeTempDir()
    try {
      const serviceSmall = new ReaderService({
        dataDir: dataDir2,
        bridge: new FakeSessionBridge(() => 1),
        clock: () => 1,
        randomId: () => 'small-1',
        charsPerPage: 500,
      })
      await serviceSmall.init()
      const smallImport = await serviceSmall.importBook({ filename: 'paging.md', dataBase64: toBase64(md) })
      const smallBook = await serviceSmall.getBook(smallImport.book.id)
      assert.ok(smallBook.pages.every(page => page.text.length <= 500))
      assert.ok(smallBook.pages.length > book.pages.length, '500 chars per page produces more pages than 840')
    } finally {
      await import('node:fs/promises').then(fs => fs.rm(dataDir2, { recursive: true, force: true }))
    }

    // Invalid capacities are rejected at construction.
    assert.throws(() => new ReaderService({ dataDir: t.dataDir, bridge: t.bridge, charsPerPage: 0 }), /charsPerPage/)
    assert.throws(() => new ReaderService({ dataDir: t.dataDir, bridge: t.bridge, charsPerPage: 1.5 }), /charsPerPage/)
  } finally {
    await t.cleanup()
  }
})

test('deleteBook removes the stored JSON and original source, and reopening reads the remaining library', async () => {
  const t = await createTestService()
  try {
    const a = await t.service.importBook({ filename: 'a.md', dataBase64: toBase64(markdownFixture()) })
    const b = await t.service.importBook({ filename: 'b.md', dataBase64: toBase64(markdownFixture() + '\nmore') })
    await t.service.addReference({ bookId: a.book.id, chapterIndex: 0, start: 2, end: 20 })
    await t.service.addReference({ bookId: b.book.id, chapterIndex: 0, start: 2, end: 20 })
    await t.service.addHighlight({ bookId: a.book.id, chapterIndex: 0, start: 2, end: 20 })
    await t.service.addHighlight({ bookId: b.book.id, chapterIndex: 0, start: 2, end: 20 })
    // Switch to b so deleting a is not deleting the active book.
    await t.service.openBook(b.book.id)
    const snapshot = await t.service.deleteBook(a.book.id)
    assert.equal(snapshot.activeBookId, b.book.id)
    assert.deepEqual(snapshot.pendingReferences.map(r => r.bookId), [b.book.id])
    assert.deepEqual(snapshot.highlights.map(r => r.bookId), [b.book.id])
    const files = await readdir(path.join(t.dataDir, 'books'))
    assert.ok(!files.some(name => name.includes(a.book.id)))
    assert.ok(files.includes(`${b.book.id}.json`))

    // Reopen: the deleted book stays gone, the remaining one is still readable.
    const service2 = new ReaderService({ dataDir: t.dataDir, bridge: new FakeSessionBridge(), clock: () => 1, randomId: () => 'z-1' })
    await service2.init()
    const restored = await service2.getSnapshot()
    assert.deepEqual(restored.books.map(item => item.id), [b.book.id])
    assert.equal(restored.activeBookId, b.book.id)
    assert.equal(restored.pendingReferences.length, 1)
    assert.equal(restored.highlights.length, 1)
    await assert.rejects(() => service2.getBook(a.book.id), (error: any) => error.code === 'book-not-found')
    assert.equal((await service2.getBook(b.book.id)).id, b.book.id)
  } finally {
    await t.cleanup()
  }
})

test('switching books clears the previous sync record and scopes highlights to the active book', async () => {
  const t = await createTestService()
  try {
    const a = await t.service.importBook({ filename: 'first.md', dataBase64: toBase64(markdownFixture()) })
    const b = await t.service.importBook({ filename: 'second.md', dataBase64: toBase64(markdownFixture() + '\n\n## 追加章节\n\n另一本书的正文。') })
    t.bridge.addSession({ id: 'session-switch-0001', title: '换书测试', updatedAt: 10 })
    await t.service.bindSession('session-switch-0001')
    await t.service.setMode('sync')
    const firstHighlight = (await t.service.addHighlight({ bookId: a.book.id, chapterIndex: 0, start: 2, end: 18 })).highlight
    const moved = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(moved.snapshot.lastSync?.status, 'sent')
    assert.deepEqual(moved.snapshot.highlights.map(item => item.id), [firstHighlight.id])

    // Opening another book must not show the previous book's sync record or highlights.
    const switched = await t.service.openBook(b.book.id)
    assert.equal(switched.activeBookId, b.book.id)
    assert.equal(switched.lastSync, null)
    assert.deepEqual(switched.highlights, [])

    const secondHighlight = (await t.service.addHighlight({ bookId: b.book.id, chapterIndex: 0, start: 2, end: 18 })).highlight
    assert.deepEqual((await t.service.getSnapshot()).highlights.map(item => item.id), [secondHighlight.id])
    // Switching back restores the first book's own highlight, still without a stale sync record.
    const back = await t.service.openBook(a.book.id)
    assert.equal(back.lastSync, null)
    assert.deepEqual(back.highlights.map(item => item.id), [firstHighlight.id])
    // The bridge received exactly the one real next-page sync above.
    assert.equal(t.bridge.promptCalls.length, 1)
  } finally {
    await t.cleanup()
  }
})
