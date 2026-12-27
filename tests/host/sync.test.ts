import assert from 'node:assert/strict'
import test from 'node:test'
import { TITLE_PREFIX_SYNC } from '../../src/shared/contracts.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'

async function setup(mode: 'sync' | 'silent' = 'sync', bind = true) {
  const t = await createTestService()
  const imported = await t.service.importBook({ filename: 'sync.md', dataBase64: toBase64(markdownFixture()) })
  const bookId = imported.book.id
  const pageCount = imported.book.pageCount
  let sessionId: string | null = null
  if (bind) {
    sessionId = 'session-sync-0001'
    t.bridge.addSession({ id: sessionId, title: 'Reading buddy', updatedAt: 10 })
    await t.service.bindSession(sessionId)
  }
  if (mode === 'sync') await t.service.setMode('sync')
  return { ...t, bookId, pageCount, sessionId }
}

test('sync + next + bound session sends exactly one real prompt with the sync header and page content', async () => {
  const t = await setup('sync', true)
  try {
    const page = await t.service.readPage({ pageIndex: 1 })
    assert.ok('chapterTitle' in page.page, 'the fixture is an EPUB/Markdown text page')
    const before = await t.service.getSnapshot()
    assert.equal(t.bridge.promptCalls.length, 0)
    const at = 1_800_000_123_456
    t.setNow(at)
    const { snapshot } = await t.service.page({ pageIndex: 1, reason: 'next' })

    assert.equal(t.bridge.promptCalls.length, 1)
    const call = t.bridge.promptCalls[0]!
    assert.equal(call.sessionId, t.sessionId)
    const lines = call.text.split('\n')
    // First line labels automatic origin and page so a first message in a new session yields a readable auto title.
    assert.equal(lines[0], `DSH Reader 自动同步 · 第 2 / ${t.pageCount} 页`)
    assert.ok(!lines[0]!.includes('[DSH Reader Sync]'), 'the tag marker must not be on the first line')
    // Second line carries the machine-readable sync marker with the single-line header.
    assert.equal(lines[1]!.startsWith(`${TITLE_PREFIX_SYNC} `), true, lines[1])
    assert.equal(lines[2], '')
    const header = lines[1]!
    assert.equal(header.split('[').length, 2, 'the header is one line with a single marker')
    assert.ok(header.includes(`第 2 / ${t.pageCount} 页`), header)
    assert.ok(header.includes(`《${page.snapshot.books[0]!.title}》`), header)
    assert.ok(header.includes(`章节：${page.page.chapterTitle}`), header)
    assert.ok(header.includes('进度：'), header)
    assert.ok(!call.text.includes(page.page.text), 'sync prompt must not carry the current page text')
    assert.ok(call.text.includes('当前页正文未随消息附带'))
    assert.ok(call.text.includes(`reader_read_page({ bookId: "${page.page.bookId}", pageIndex: 1 })`))
    assert.ok(call.text.includes('自动发送'), 'sync prompt explains it is an automatic page sync')
    assert.ok(call.text.includes('不要复述整页'))
    assert.ok(call.text.includes('提出'), 'sync prompt asks the agent to respond or ask a question')

    assert.equal(snapshot.pageIndex, 1)
    assert.equal(snapshot.pageCount, t.pageCount)
    assert.deepEqual(snapshot.lastSync, { pageIndex: 1, at, status: 'sent' })
    assert.ok(snapshot.revision > before.revision)
    assert.equal(snapshot.sessionId, t.sessionId)

    // The prompt is a real user message in the bound session's chat history.
    const chat = await t.service.getChat()
    assert.equal(chat.sessionId, t.sessionId)
    assert.equal(chat.messages.at(-1)?.role, 'user')
    assert.equal(chat.messages.at(-1)?.text, call.text)
  } finally {
    await t.cleanup()
  }
})

test('sync matrix: silent+next never sends', async () => {
  const t = await setup('silent', true)
  try {
    const { snapshot } = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(snapshot.pageIndex, 1)
    assert.equal(snapshot.mode, 'silent')
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal(snapshot.lastSync, null)
    // Switching to sync afterwards must not retroactively send.
    await t.service.setMode('sync')
    assert.equal(t.bridge.promptCalls.length, 0)
    // Back to silent: next still must not send.
    await t.service.setMode('silent')
    await t.service.page({ pageIndex: 2, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 0)
  } finally {
    await t.cleanup()
  }
})

test('a synchronized page stays readable by its explicit bookId/pageIndex after the reader has moved on', async () => {
  const t = await setup('sync', true)
  try {
    const synced = await t.service.readPage({ pageIndex: 1 })
    await t.service.page({ pageIndex: 1, reason: 'next' })
    const call = t.bridge.promptCalls[0]!
    assert.ok(call.text.includes(`reader_read_page({ bookId: "${synced.page.bookId}", pageIndex: 1 })`))

    // The user turns further while the agent has not read the synced page yet.
    await t.service.goto({ pageIndex: 4 })
    const live = await t.service.readPage()
    assert.equal(live.page.pageIndex, 4)

    // The exact call advertised in the sync prompt still resolves to the page that triggered it.
    const supplied = await t.service.readPage({ bookId: synced.page.bookId, pageIndex: 1 })
    assert.equal(supplied.page.pageIndex, 1)
    assert.equal(supplied.page.text, synced.page.text)
  } finally {
    await t.cleanup()
  }
})

test('sync matrix: jump (including jump to old+1 and TOC jumps) and prev never send', async () => {
  const t = await setup('sync', true)
  try {
    await t.service.page({ pageIndex: 2, reason: 'jump' })
    assert.equal(t.bridge.promptCalls.length, 0)
    await t.service.page({ pageIndex: 3, reason: 'jump' }) // consecutive target, but reason is jump
    assert.equal(t.bridge.promptCalls.length, 0)
    await t.service.page({ pageIndex: 2, reason: 'prev' })
    assert.equal(t.bridge.promptCalls.length, 0)
    await t.service.page({ pageIndex: 1, reason: 'prev' })
    assert.equal(t.bridge.promptCalls.length, 0)
    await t.service.page({ pageIndex: 3, reason: 'next' }) // non-consecutive next (1 -> 3)
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal((await t.service.getSnapshot()).pageIndex, 3)
    assert.equal((await t.service.getSnapshot()).lastSync, null)
  } finally {
    await t.cleanup()
  }
})

test('sync matrix: next without a binding updates progress only and never auto-creates a session', async () => {
  const t = await setup('sync', false)
  try {
    const { snapshot } = await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(snapshot.pageIndex, 1)
    assert.equal(snapshot.sessionId, null)
    assert.equal(snapshot.lastSync, null)
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal(snapshot.revision, 3, 'import + setMode + page move only')
  } finally {
    await t.cleanup()
  }
})

test('sync matrix: next at the last page is a no-op with no prompt and no revision bump', async () => {
  const t = await setup('sync', true)
  try {
    const last = t.pageCount - 1
    await t.service.page({ pageIndex: last - 1, reason: 'jump' })
    const first = await t.service.page({ pageIndex: last, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.equal(first.snapshot.lastSync?.status, 'sent')
    const rev = first.snapshot.revision
    const second = await t.service.page({ pageIndex: last, reason: 'next' })
    assert.equal(second.snapshot.pageIndex, last)
    assert.equal(second.snapshot.revision, rev)
    assert.equal(t.bridge.promptCalls.length, 1, 'no sync at the end of the book')
    assert.equal(second.snapshot.lastSync?.status, 'sent')
  } finally {
    await t.cleanup()
  }
})

test('out-of-range page is rejected with page-invalid, never clamped and never sent', async () => {
  const t = await setup('sync', true)
  try {
    await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 1)
    const before = await t.service.getSnapshot()
    for (const pageIndex of [-1, t.pageCount, t.pageCount + 5]) {
      await assert.rejects(
        () => t.service.page({ pageIndex, reason: 'next' }),
        (error: any) => error.code === 'page-invalid',
      )
    }
    const after = await t.service.getSnapshot()
    assert.equal(after.pageIndex, before.pageIndex)
    assert.equal(after.revision, before.revision)
    assert.equal(t.bridge.promptCalls.length, 1)
  } finally {
    await t.cleanup()
  }
})

test('a failed sync keeps the new page and records lastSync failed; a later next can succeed', async () => {
  const t = await setup('sync', true)
  try {
    await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 1)
    t.setNow(1_900_000_000_000)
    t.bridge.failNextPrompt = new Error('bridge exploded')
    const { snapshot } = await t.service.page({ pageIndex: 2, reason: 'next' })
    assert.equal(snapshot.pageIndex, 2, 'sync failure must not roll back the page')
    assert.equal(snapshot.pageCount, t.pageCount)
    assert.equal(snapshot.lastSync?.status, 'failed')
    assert.equal(snapshot.lastSync?.pageIndex, 2)
    assert.equal(snapshot.lastSync?.at, 1_900_000_000_000)
    assert.match(snapshot.lastSync?.message ?? '', /bridge exploded/)
    assert.equal(t.bridge.promptCalls.length, 2, 'the failed attempt was made exactly once')
    // Persisted failure survives a fresh service instance.
    const reopened = await createTestService({ dataDir: t.dataDir })
    try {
      const restored = await reopened.service.getSnapshot()
      assert.equal(restored.pageIndex, 2)
      assert.equal(restored.lastSync?.status, 'failed')
    } finally {
      await reopened.cleanup()
    }
    const next = await t.service.page({ pageIndex: 3, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 3)
    assert.equal(next.snapshot.pageIndex, 3)
    assert.equal(next.snapshot.lastSync?.status, 'sent')
    assert.equal(next.snapshot.lastSync?.pageIndex, 3)
    assert.equal(next.snapshot.lastSync?.message, undefined)
  } finally {
    await t.cleanup()
  }
})

test('agent navigation via goto/turnPage never sends sync prompts, even in sync mode with a binding', async () => {
  const t = await setup('sync', true)
  try {
    assert.equal(t.bridge.promptCalls.length, 0)
    const gotoPage = await t.service.goto({ pageIndex: 2 })
    assert.equal(gotoPage.snapshot.pageIndex, 2)
    assert.equal(t.bridge.promptCalls.length, 0)
    const toc = await t.service.getToc()
    const target = toc.toc[1]!
    const gotoToc = await t.service.goto({ tocId: target.id })
    assert.equal(gotoToc.snapshot.pageIndex, target.pageIndex)
    assert.equal(t.bridge.promptCalls.length, 0)
    const gotoChapter = await t.service.goto({ chapterIndex: 1, offset: 25 })
    assert.equal(gotoChapter.snapshot.chapterIndex, 1)
    assert.equal(t.bridge.promptCalls.length, 0)

    const startPage = gotoChapter.snapshot.pageIndex
    const turned = await t.service.turnPage('next')
    assert.equal(turned.moved, true)
    assert.equal(turned.snapshot.pageIndex, startPage + 1)
    assert.equal(t.bridge.promptCalls.length, 0)
    const back = await t.service.turnPage('prev')
    assert.equal(back.moved, true)
    assert.equal(back.snapshot.pageIndex, startPage)
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal((await t.service.getSnapshot()).lastSync, null)
  } finally {
    await t.cleanup()
  }
})

test('sync goes to the currently bound session after rebinding', async () => {
  const t = await setup('sync', true)
  try {
    t.bridge.addSession({ id: 'session-sync-0002', title: 'Second chat', updatedAt: 20 })
    await t.service.bindSession('session-sync-0002')
    await t.service.page({ pageIndex: 1, reason: 'next' })
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.equal(t.bridge.promptCalls[0]!.sessionId, 'session-sync-0002')
    const chat = await t.service.getChat()
    assert.equal(chat.sessionId, 'session-sync-0002')
    assert.equal(chat.messages.length, 1)
    const lines = chat.messages[0]!.text.split('\n')
    assert.ok(lines[0]!.startsWith('DSH Reader 自动同步 · 第 2 /'))
    assert.ok(lines[1]!.startsWith(`${TITLE_PREFIX_SYNC} 第 2 / ${t.pageCount} 页`))
  } finally {
    await t.cleanup()
  }
})
