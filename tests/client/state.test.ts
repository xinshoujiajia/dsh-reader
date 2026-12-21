import test from 'node:test'
import assert from 'node:assert/strict'
import type {
  BookSummary,
  ChatMessage,
  ChatSessionSummary,
  ChatSnapshot,
  ReaderSnapshot,
  ReadingReference,
} from '../../src/shared/contracts'
import { nextChat, nextSessions, nextSnapshot, sameChat, sameSessions, sameSnapshot } from '../../src/client/state'

function book(overrides: Partial<BookSummary> = {}): BookSummary {
  return {
    id: 'book-1', title: '页间', author: '作者', format: 'epub', sourceName: 'book.epub',
    addedAt: 100, chapterCount: 3, pageCount: 12, totalChars: 5000, ...overrides,
  }
}

function reference(overrides: Partial<ReadingReference> = {}): ReadingReference {
  return {
    id: 'ref-1', bookId: 'book-1', chapterIndex: 0, start: 3, end: 9, chapterTitle: '第一章',
    pageIndex: 2, quote: '引用文字', before: '前', after: '后', kind: 'quote', createdAt: 50, ...overrides,
  }
}

function snapshot(overrides: Partial<ReaderSnapshot> = {}): ReaderSnapshot {
  return {
    revision: 5,
    activeBookId: 'book-1',
    books: [book()],
    pageIndex: 2,
    pageCount: 12,
    chapterIndex: 0,
    chapterTitle: '第一章',
    progress: 0.2,
    mode: 'silent',
    sessionId: null,
    pendingReferences: [reference()],
    highlights: [reference({ id: 'hl-1', kind: 'highlight', start: 20, end: 28 })],
    lastSync: { pageIndex: 1, at: 80, status: 'sent' },
    ...overrides,
  }
}

function message(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id: 'msg-1', seq: 1, role: 'assistant', text: '你好', time: 10, ...overrides }
}

function chat(overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return { sessionId: 's1', title: '共读', running: false, messages: [message()], ...overrides }
}

function session(overrides: Partial<ChatSessionSummary> = {}): ChatSessionSummary {
  return { id: 's1', title: '共读', running: false, updatedAt: 1, blank: false, ...overrides }
}

test('sameSnapshot detects value equality across cloned snapshots', () => {
  assert.equal(sameSnapshot(snapshot(), snapshot()), true)
  assert.equal(sameSnapshot(snapshot(), snapshot({ revision: 6 })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ activeBookId: null })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ pageIndex: 3 })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ pageCount: 13 })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ chapterIndex: null })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ chapterTitle: '第二章' })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ progress: 0.3 })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ mode: 'sync' })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ sessionId: 's9' })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ books: [book({ title: '别的书' })] })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ books: [book(), book({ id: 'book-2' })] })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ pendingReferences: [reference({ end: 10 })] })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ highlights: [reference({ id: 'hl-2', kind: 'highlight' })] })), false)
  assert.equal(sameSnapshot(snapshot(), snapshot({ lastSync: { pageIndex: 1, at: 80, status: 'failed' } })), false)
  assert.equal(sameSnapshot(snapshot({ lastSync: null }), snapshot({ lastSync: null })), true)
  assert.equal(sameSnapshot(snapshot({ lastSync: null }), snapshot({ lastSync: { pageIndex: 1, at: 80, status: 'sent' } })), false)
})

test('poll snapshots: newer revisions win and identical payloads keep object identity', () => {
  const previous = snapshot({ revision: 5 })
  const same = snapshot({ revision: 5 })
  assert.equal(nextSnapshot(previous, same, 'poll'), previous)
  assert.equal(nextSnapshot(previous, snapshot({ revision: 6 }), 'poll').revision, 6)
  // Older poll results are stale and must never overwrite newer local state.
  assert.equal(nextSnapshot(previous, snapshot({ revision: 4, pageIndex: 9 }), 'poll'), previous)
  // A change that arrived without a revision bump is still applied.
  const changedSameRevision = snapshot({ revision: 5, pageIndex: 4 })
  assert.equal(nextSnapshot(previous, changedSameRevision, 'poll'), changedSameRevision)
  // No previous state: the first snapshot is taken as-is.
  assert.equal(nextSnapshot(null, same, 'poll'), same)
})

test('local snapshots are applied directly unless they are strictly older', () => {
  const previous = snapshot({ revision: 5 })
  const equal = snapshot({ revision: 5, pageIndex: 6 })
  assert.equal(nextSnapshot(previous, equal, 'local'), equal)
  const newer = snapshot({ revision: 7, pageIndex: 7 })
  assert.equal(nextSnapshot(previous, newer, 'local'), newer)
  const older = snapshot({ revision: 4, pageIndex: 1 })
  assert.equal(nextSnapshot(previous, older, 'local'), previous)
  assert.equal(nextSnapshot(null, older, 'local'), older)
})

test('sameChat compares every field and nextChat suppresses no-op polls', () => {
  assert.equal(sameChat(chat(), chat()), true)
  assert.equal(sameChat(chat(), chat({ sessionId: 's2' })), false)
  assert.equal(sameChat(chat(), chat({ title: '新标题' })), false)
  assert.equal(sameChat(chat(), chat({ running: true })), false)
  assert.equal(sameChat(chat(), chat({ error: '出错了' })), false)
  assert.equal(sameChat(chat(), chat({ messages: [message({ text: '你好！' })] })), false)
  assert.equal(sameChat(chat(), chat({ messages: [message(), message({ id: 'msg-2', seq: 2 })] })), false)
  assert.equal(sameChat(chat(), chat({ messages: [message({ pending: true })] })), false)
  assert.equal(sameChat(chat(), chat({ messages: [message({ isError: true })] })), false)

  const previous = chat()
  assert.equal(nextChat(previous, chat()), previous)
  const changed = chat({ running: true })
  assert.equal(nextChat(previous, changed), changed)
  assert.equal(nextChat(null, changed), changed)
})

test('sameSessions and nextSessions keep the list reference when nothing changed', () => {
  const list = [session(), session({ id: 's2', title: '另一场', running: true })]
  assert.equal(sameSessions(list, list.map(item => ({ ...item }))), true)
  assert.equal(sameSessions(list, [session()]), false)
  assert.equal(sameSessions(list, [session({ title: '改名' }), list[1]]), false)
  assert.equal(sameSessions(list, [list[0], session({ id: 's2', title: '另一场', running: false })]), false)
  const previous = list.map(item => ({ ...item }))
  assert.equal(nextSessions(previous, list), previous)
  const changed = [session({ title: '新会话' })]
  assert.equal(nextSessions(previous, changed), changed)
})
