import assert from 'node:assert/strict'
import test from 'node:test'
import { TITLE_PREFIX_CHAT, TITLE_PREFIX_USER, READER_LIMITS } from '../../src/shared/contracts.ts'
import { createTestService, markdownFixture, toBase64 } from './helpers.ts'

async function withBook() {
  const t = await createTestService()
  const imported = await t.service.importBook({ filename: 'sessions.md', dataBase64: toBase64(markdownFixture()) })
  const book = await t.service.getBook(imported.book.id)
  return { ...t, bookId: imported.book.id, book }
}

test('listSessions returns the bridge rows sorted by updatedAt descending', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-old', title: 'Old', updatedAt: 100 })
    t.bridge.addSession({ id: 'session-new', title: 'New', updatedAt: 900 })
    t.bridge.addSession({ id: 'session-mid', title: 'Mid', updatedAt: 500, running: true })
    const sessions = await t.service.listSessions()
    assert.deepEqual(sessions.map(s => s.id), ['session-new', 'session-mid', 'session-old'])
    assert.equal(sessions[1]!.running, true)
    assert.equal(sessions[0]!.title, 'New')
  } finally {
    await t.cleanup()
  }
})

test('createSession creates and binds a real (fake-bridge) session without sending a prompt', async () => {
  const t = await createTestService()
  try {
    const created = await t.service.createSession()
    assert.equal(created.sessionId, 'session-fake-0001')
    assert.equal(t.bridge.createCalls, 1)
    assert.equal(created.snapshot.sessionId, 'session-fake-0001')
    assert.equal(created.chat.sessionId, 'session-fake-0001')
    assert.deepEqual(created.chat.messages, [])
    assert.ok(created.sessions.some(session => session.id === 'session-fake-0001'))
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.ok(created.snapshot.revision >= 1)
  } finally {
    await t.cleanup()
  }
})

test('bindSession validates existence, switches chat history, and null unbinds without messaging', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-aaa', title: 'A chat', updatedAt: 10, messages: [
      { role: 'user', text: 'question A', time: 1 },
      { role: 'assistant', text: 'answer A', time: 2 },
    ] })
    t.bridge.addSession({ id: 'session-bbb', title: 'B chat', updatedAt: 20, messages: [
      { role: 'assistant', text: 'only B', time: 3 },
    ] })
    await assert.rejects(() => t.service.bindSession('session-unknown'), (error: any) => error.code === 'session-not-found')
    assert.equal((await t.service.getSnapshot()).sessionId, null)

    const a = await t.service.bindSession('session-aaa')
    assert.equal(a.snapshot.sessionId, 'session-aaa')
    assert.equal(a.chat.sessionId, 'session-aaa')
    assert.equal(a.chat.title, 'A chat')
    assert.deepEqual(a.chat.messages.map(m => m.text), ['question A', 'answer A'])
    assert.equal(a.snapshot.revision, 1)

    // Re-binding the same session is a no-op for revision and still does not message it.
    const again = await t.service.bindSession('session-aaa')
    assert.equal(again.snapshot.revision, 1)

    const b = await t.service.bindSession('session-bbb')
    assert.equal(b.snapshot.sessionId, 'session-bbb')
    assert.deepEqual(b.chat.messages.map(m => m.text), ['only B'])
    assert.equal(b.snapshot.revision, 2)

    // Failed bind keeps the previous binding.
    await assert.rejects(() => t.service.bindSession('nope'), (error: any) => error.code === 'session-not-found')
    assert.equal((await t.service.getSnapshot()).sessionId, 'session-bbb')

    const unbound = await t.service.bindSession(null)
    assert.equal(unbound.snapshot.sessionId, null)
    assert.deepEqual(unbound.chat, { sessionId: null, title: '', running: false, messages: [] })
    assert.equal(unbound.snapshot.revision, 3)
    const unboundAgain = await t.service.bindSession(null)
    assert.equal(unboundAgain.snapshot.revision, 3)
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal(t.bridge.createCalls, 0)
  } finally {
    await t.cleanup()
  }
})

test('unbinding while in Sync returns to Silent, so a later binding cannot resume page sends unexpectedly', async () => {
  const t = await withBook()
  try {
    t.bridge.addSession({ id: 'session-sync-unbind', title: 'Sync unbind', updatedAt: 5 })
    await t.service.bindSession('session-sync-unbind')
    await t.service.setMode('sync')
    assert.equal((await t.service.getSnapshot()).mode, 'sync')

    const unbound = await t.service.bindSession(null)
    assert.equal(unbound.snapshot.sessionId, null)
    assert.equal(unbound.snapshot.mode, 'silent')
    assert.equal(unbound.snapshot.lastSync, null)

    // Turning pages without a recipient stays quiet; re-binding alone does not re-enable Sync.
    await t.service.page({ pageIndex: 1, reason: 'next' })
    const rebound = await t.service.bindSession('session-sync-unbind')
    assert.equal(rebound.snapshot.mode, 'silent')
    assert.equal(t.bridge.promptCalls.length, 0)
  } finally {
    await t.cleanup()
  }
})

test('sendMessage without a binding auto-creates and binds a real session, attaches pending quotes, and consumes them on success', async () => {
  const t = await withBook()
  try {
    const page = await t.service.readPage()
    assert.ok('chapterTitle' in page.page, 'the fixture is an EPUB/Markdown text page')
    const r1 = (await t.service.addReference({ chapterIndex: 0, start: 3, end: 33 })).reference
    const r2 = (await t.service.addReference({ chapterIndex: 1, start: 60, end: 90 })).reference
    assert.notEqual(r1.quote, r2.quote)

    const chatBefore = await t.service.getChat()
    assert.equal(chatBefore.sessionId, null)

    // Explicit subset: only r1 is attached and consumed.
    const first = await t.service.sendMessage({ text: '这句话是什么意思？', referenceIds: [r1.id] })
    assert.equal(first.sent, true)
    assert.equal(t.bridge.createCalls, 1, 'unbound sendMessage creates one real session')
    assert.equal(t.bridge.promptCalls.length, 1)
    const createdId = t.bridge.promptCalls[0]!.sessionId
    assert.equal(createdId, 'session-fake-0001')
    assert.equal(first.snapshot.sessionId, createdId)
    assert.equal(first.chat.sessionId, createdId)
    assert.equal(first.snapshot.pendingReferences.map(r => r.id).join(','), r2.id, 'only the sent reference is consumed')
    assert.equal(first.chat.messages.at(-1)?.role, 'user')
    assert.equal(first.chat.messages.at(-1)?.text, t.bridge.promptCalls[0]!.text)

    // User text comes first and verbatim; a blank line then the reading-context block starts with its marker.
    const prompt = t.bridge.promptCalls[0]!.text
    assert.ok(prompt.startsWith(`这句话是什么意思？\n\n${TITLE_PREFIX_CHAT}`), 'user text first, then the reading-context marker')
    assert.equal(prompt.split('这句话是什么意思？').length - 1, 1, 'user text appears once, at the very start')
    assert.ok(!prompt.includes(TITLE_PREFIX_USER), 'no legacy user marker is written in front of the question')
    assert.ok(prompt.indexOf(TITLE_PREFIX_CHAT) < prompt.indexOf(`书名：《${t.book.title}》`))
    assert.ok(prompt.includes(`第 1 / ${page.snapshot.pageCount} 页`))
    assert.ok(prompt.includes(`章节：${page.page.chapterTitle}`))
    assert.ok(prompt.includes('进度：'))
    assert.ok(prompt.includes(`当前页字符范围：${page.page.startOffset}–${page.page.endOffset}`))
    assert.ok(prompt.includes(`reader_read_page({ bookId: "${page.page.bookId}", pageIndex: 0 })`))
    assert.ok(!prompt.includes(page.page.text), 'current page text is not embedded; the agent reads it with a tool')
    assert.ok(prompt.includes('[引用 1]'))
    assert.ok(prompt.includes(`章节：${r1.chapterTitle}`))
    assert.ok(prompt.includes(`第 ${r1.pageIndex + 1} 页`))
    assert.ok(prompt.includes(`字符 ${r1.start}–${r1.end}`))
    assert.ok(prompt.includes('原文：'))
    assert.ok(prompt.includes(r1.quote), 'resolved quote is included')
    assert.ok(prompt.includes(`前文：${r1.before}`), 'before context is included')
    assert.ok(prompt.includes(`后文：${r1.after}`), 'after context is included')
    assert.ok(!prompt.includes(r2.quote), 'unselected pending quote is not attached')
    assert.ok(prompt.includes('【用户】') === false)
    const markerAt = prompt.indexOf(TITLE_PREFIX_CHAT)
    assert.ok(prompt.slice(0, markerAt).trim() === '这句话是什么意思？', 'text before the marker is exactly the user question')

    // Explicit empty subset: nothing attached, pending stays, still sends to the bound session.
    const emptySubset = await t.service.sendMessage({ text: '先不用引用', referenceIds: [] })
    assert.equal(emptySubset.sent, true)
    assert.equal(t.bridge.createCalls, 1, 'already bound: no second session')
    assert.equal(t.bridge.promptCalls.length, 2)
    const promptNoRefs = t.bridge.promptCalls[1]!.text
    assert.ok(!promptNoRefs.includes('[引用 '))
    assert.ok(promptNoRefs.startsWith(`先不用引用\n\n${TITLE_PREFIX_CHAT}`))
    assert.ok(!promptNoRefs.includes(TITLE_PREFIX_USER))
    assert.equal(emptySubset.snapshot.pendingReferences.length, 1)

    // Omitted referenceIds: all remaining pending references attach and are consumed.
    const second = await t.service.sendMessage({ text: '再看这一处' })
    assert.equal(t.bridge.promptCalls.length, 3)
    const promptAll = t.bridge.promptCalls[2]!.text
    assert.ok(promptAll.includes('[引用 1]'))
    assert.ok(promptAll.includes(r2.quote))
    assert.ok(promptAll.includes(`字符 ${r2.start}–${r2.end}`))
    assert.ok(promptAll.includes('前文：') && promptAll.includes('后文：'))
    assert.ok(promptAll.startsWith(`再看这一处\n\n${TITLE_PREFIX_CHAT}`))
    assert.ok(!promptAll.includes(TITLE_PREFIX_USER))
    assert.deepEqual(second.snapshot.pendingReferences, [])
    assert.equal(t.bridge.createCalls, 1)
    assert.equal(second.chat.sessionId, createdId)

    // Highlights are not consumed by sending.
    await t.service.removeHighlight('nope').catch(() => undefined)
  } finally {
    await t.cleanup()
  }
})

test('sendMessage does not consume pending references or highlights on invalid ids or bridge failure', async () => {
  const t = await withBook()
  try {
    const session = t.bridge.addSession({ id: 'session-fail-0001', title: 'Existing', updatedAt: 5 })
    await t.service.bindSession(session.id)
    const ref = (await t.service.addReference({ chapterIndex: 0, start: 3, end: 33 })).reference
    const hl = (await t.service.addHighlight({ chapterIndex: 0, start: 3, end: 33 })).highlight
    const before = await t.service.getSnapshot()

    await assert.rejects(
      () => t.service.sendMessage({ text: 'hello', referenceIds: [ref.id, 'missing-id'] }),
      (error: any) => error.code === 'invalid-reference-id',
    )
    assert.equal(t.bridge.promptCalls.length, 0)
    assert.equal((await t.service.getSnapshot()).revision, before.revision)

    t.bridge.failNextPrompt = new Error('upstream unavailable')
    await assert.rejects(
      () => t.service.sendMessage({ text: '请解释', referenceIds: [ref.id] }),
      (error: any) => error.code === 'send-failed' && /upstream unavailable/.test(error.message),
    )
    assert.equal(t.bridge.promptCalls.length, 1, 'only the failed attempt reached the bridge')
    const afterFailure = await t.service.getSnapshot()
    assert.deepEqual(afterFailure.pendingReferences.map(r => r.id), [ref.id], 'pending quote survives a failed send')
    assert.deepEqual(afterFailure.highlights.map(h => h.id), [hl.id])
    assert.equal(afterFailure.revision, before.revision, 'a failed send with an existing binding changes no state')
    assert.equal((await t.service.getChat()).messages.length, 0, 'failed prompt is not in the session log')

    // Retry succeeds and now consumes the quote; the highlight remains.
    const retried = await t.service.sendMessage({ text: '请解释', referenceIds: [ref.id] })
    assert.equal(retried.sent, true)
    assert.equal(t.bridge.promptCalls.length, 2)
    assert.deepEqual(retried.snapshot.pendingReferences, [])
    assert.deepEqual(retried.snapshot.highlights.map(h => h.id), [hl.id])
    assert.ok(retried.snapshot.revision > before.revision)
    assert.equal(retried.chat.messages.length, 1)
    assert.equal(retried.chat.messages[0]!.role, 'user')
  } finally {
    await t.cleanup()
  }
})

test('a send failure on an unbound reader keeps the newly created session bound and preserves pending references', async () => {
  const t = await withBook()
  try {
    const ref = (await t.service.addReference({ chapterIndex: 0, start: 10, end: 40 })).reference
    const before = await t.service.getSnapshot()
    t.bridge.failNextPrompt = new Error('temporary failure')
    await assert.rejects(() => t.service.sendMessage({ text: 'hi' }), (error: any) => error.code === 'send-failed')
    assert.equal(t.bridge.createCalls, 1)
    const afterFailure = await t.service.getSnapshot()
    assert.equal(afterFailure.sessionId, 'session-fake-0001', 'the real session was created and stays bound')
    assert.ok(afterFailure.revision > before.revision)
    assert.deepEqual(afterFailure.pendingReferences.map(r => r.id), [ref.id])
    assert.equal((await t.service.getChat()).messages.length, 0)
    assert.equal(t.bridge.promptCalls.length, 1)

    const retried = await t.service.sendMessage({ text: 'hi' })
    assert.equal(t.bridge.createCalls, 1, 'rebinds to the existing created session instead of creating another')
    assert.equal(retried.snapshot.sessionId, 'session-fake-0001')
    assert.deepEqual(retried.snapshot.pendingReferences, [])
    assert.equal(t.bridge.promptCalls.length, 2)
    assert.equal(t.bridge.promptCalls[1]!.sessionId, 'session-fake-0001')
    assert.equal(retried.chat.messages.length, 1)
  } finally {
    await t.cleanup()
  }
})

test('sendMessage with no active book sends the user body first plus a concise note', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-nobook-0001', title: 'General chat', updatedAt: 1 })
    await t.service.bindSession('session-nobook-0001')
    const result = await t.service.sendMessage({ text: '你好，今天读什么？' })
    assert.equal(result.sent, true)
    const prompt = t.bridge.promptCalls[0]!.text
    assert.ok(prompt.startsWith('你好，今天读什么？\n\n'), 'user text still comes first without a book')
    assert.ok(!prompt.includes(TITLE_PREFIX_CHAT), 'no reading-context block without an active book')
    assert.ok(prompt.includes('没有打开的书'))
    assert.ok(!prompt.includes(TITLE_PREFIX_USER), 'no legacy user marker')
    assert.ok(prompt.length < 200, 'no-book prompt stays concise')
    assert.equal(result.snapshot.activeBookId, null)
    assert.equal(result.snapshot.sessionId, 'session-nobook-0001')
    assert.equal(result.chat.title, 'General chat')
  } finally {
    await t.cleanup()
  }
})

test('sendMessage enforces non-empty text and the maxMessageChars limit without touching the bridge', async () => {
  const t = await withBook()
  try {
    for (const text of ['', '   ', '\n\t ']) {
      await assert.rejects(() => t.service.sendMessage({ text }), (error: any) => error.code === 'message-empty')
    }
    await assert.rejects(
      () => t.service.sendMessage({ text: 'a'.repeat(READER_LIMITS.maxMessageChars + 1) }),
      (error: any) => error.code === 'message-too-long',
    )
    await assert.rejects(
      () => t.service.sendMessage({ text: 'hi', referenceIds: 'not-an-array' as any }),
      (error: any) => error.code === 'invalid-reference-id',
    )
    assert.equal(t.bridge.createCalls, 0)
    assert.equal(t.bridge.promptCalls.length, 0)
    // Exactly at the limit is accepted.
    const ok = await t.service.sendMessage({ text: 'a'.repeat(READER_LIMITS.maxMessageChars) })
    assert.equal(ok.sent, true)
    assert.equal(t.bridge.promptCalls.length, 1)
    assert.ok(t.bridge.promptCalls[0]!.text.startsWith(`${'a'.repeat(READER_LIMITS.maxMessageChars)}\n\n${TITLE_PREFIX_CHAT}`))
  } finally {
    await t.cleanup()
  }
})

test('cancelTurn only calls the real cancel for a bound, running session', async () => {
  const t = await createTestService()
  try {
    assert.deepEqual(await t.service.cancelTurn(), { snapshot: await t.service.getSnapshot(), cancelled: false })
    assert.equal(t.bridge.cancelCalls.length, 0)

    t.bridge.addSession({ id: 'session-cancel-0001', title: 'Running chat', updatedAt: 1, running: false })
    await t.service.bindSession('session-cancel-0001')
    const idle = await t.service.cancelTurn()
    assert.equal(idle.cancelled, false)
    assert.equal(t.bridge.cancelCalls.length, 0)

    t.bridge.setRunning('session-cancel-0001', true)
    const running = await t.service.cancelTurn()
    assert.equal(running.cancelled, true)
    assert.deepEqual(t.bridge.cancelCalls, ['session-cancel-0001'])
    assert.equal((await t.service.getChat()).running, false)

    t.bridge.setRunning('session-cancel-0001', true)
    t.bridge.failNextCancel = new Error('cancel rejected')
    await assert.rejects(() => t.service.cancelTurn(), (error: any) => error.code === 'cancel-failed')
  } finally {
    await t.cleanup()
  }
})

test('getChat maps bridge read failures to an error snapshot instead of throwing', async () => {
  const t = await createTestService()
  try {
    t.bridge.addSession({ id: 'session-gone', title: 'Gone', updatedAt: 2 })
    await t.service.bindSession('session-gone')
    t.bridge.sessions.delete('session-gone')
    const chat = await t.service.getChat()
    assert.equal(chat.sessionId, 'session-gone')
    assert.deepEqual(chat.messages, [])
    assert.match(chat.error ?? '', /not found/)
    const state = await t.service.getState(true)
    assert.equal(state.snapshot.sessionId, 'session-gone')
    assert.match(state.chat?.error ?? '', /not found/)
  } finally {
    await t.cleanup()
  }
})
