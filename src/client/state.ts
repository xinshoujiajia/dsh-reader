/**
 * Pure snapshot/chat reconciliation rules. Polling must never overwrite a newer local
 * RPC result, and identical poll payloads must keep the previous object identity so
 * React does not re-render the reading pane or lose DOM selection on every tick.
 */
import type {
  BookFormat,
  BookSummary,
  ChatMessage,
  ChatSessionSummary,
  ChatSnapshot,
  ReaderSnapshot,
  ReadingReference,
  SyncRecord,
} from '../shared/contracts'

/** Format of the book currently open in the reader, from the snapshot's book summaries. */
export function activeFormatOfSnapshot(
  snapshot: Pick<ReaderSnapshot, 'activeBookId' | 'books'> | null | undefined,
): BookFormat | null {
  if (!snapshot || snapshot.activeBookId === null) return null
  return snapshot.books.find(book => book.id === snapshot.activeBookId)?.format ?? null
}

function sameBookSummary(a: BookSummary, b: BookSummary): boolean {
  return a.id === b.id && a.title === b.title && a.author === b.author && a.format === b.format
    && a.sourceName === b.sourceName && a.addedAt === b.addedAt && a.chapterCount === b.chapterCount
    && a.pageCount === b.pageCount && a.totalChars === b.totalChars
}

function sameReadingReference(a: ReadingReference, b: ReadingReference): boolean {
  return a.id === b.id && a.bookId === b.bookId && a.chapterIndex === b.chapterIndex
    && a.start === b.start && a.end === b.end && a.chapterTitle === b.chapterTitle
    && a.pageIndex === b.pageIndex && a.quote === b.quote && a.before === b.before && a.after === b.after
    && a.kind === b.kind && a.createdAt === b.createdAt && (a.color ?? 'yellow') === (b.color ?? 'yellow')
}

function sameSyncRecord(a: SyncRecord | null, b: SyncRecord | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  return a.pageIndex === b.pageIndex && a.at === b.at && a.status === b.status && a.message === b.message
}

function sameList<T>(a: readonly T[], b: readonly T[], equals: (x: T, y: T) => boolean): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!equals(a[i], b[i])) return false
  }
  return true
}

/** Deep value equality for two reader snapshots (used to suppress no-op poll updates). */
export function sameSnapshot(a: ReaderSnapshot, b: ReaderSnapshot): boolean {
  return a.revision === b.revision
    && a.activeBookId === b.activeBookId
    && a.pageIndex === b.pageIndex
    && a.pageCount === b.pageCount
    && a.chapterIndex === b.chapterIndex
    && a.chapterTitle === b.chapterTitle
    && a.progress === b.progress
    && a.mode === b.mode
    && a.sessionId === b.sessionId
    && sameList(a.books, b.books, sameBookSummary)
    && sameList(a.pendingReferences, b.pendingReferences, sameReadingReference)
    && sameList(a.highlights, b.highlights, sameReadingReference)
    && sameSyncRecord(a.lastSync, b.lastSync)
}

function sameMessage(a: ChatMessage, b: ChatMessage): boolean {
  return a.id === b.id && a.seq === b.seq && a.role === b.role && a.text === b.text && a.time === b.time
    && a.toolName === b.toolName && a.isError === b.isError && a.pending === b.pending
}

/** Deep value equality for two chat snapshots. */
export function sameChat(a: ChatSnapshot, b: ChatSnapshot): boolean {
  return a.sessionId === b.sessionId && a.title === b.title && a.running === b.running
    && a.error === b.error && sameList(a.messages, b.messages, sameMessage)
}

/** Value equality for session dropdown entries. */
export function sameSessions(a: readonly ChatSessionSummary[], b: readonly ChatSessionSummary[]): boolean {
  return sameList(a, b, (x, y) => x.id === y.id && x.title === y.title && x.running === y.running
    && x.updatedAt === y.updatedAt && x.blank === y.blank)
}

export type SnapshotSource = 'local' | 'poll'

/**
 * Decide which snapshot state to keep.
 * - `local` results come straight from a mutation RPC and win unless strictly older
 *   than what is already displayed (out-of-order responses).
 * - `poll` results apply only when newer, or when the revision is equal but the payload
 *   actually differs (before the Host has bumped the revision). Stale revisions are dropped.
 */
export function nextSnapshot(
  previous: ReaderSnapshot | null,
  incoming: ReaderSnapshot,
  source: SnapshotSource,
): ReaderSnapshot {
  if (previous === null) return incoming
  if (source === 'local') return incoming.revision < previous.revision ? previous : incoming
  if (incoming.revision > previous.revision) return incoming
  if (incoming.revision < previous.revision) return previous
  return sameSnapshot(previous, incoming) ? previous : incoming
}

/** Keep the previous chat object when a poll delivered no actual change. */
export function nextChat(previous: ChatSnapshot | null, incoming: ChatSnapshot): ChatSnapshot {
  if (previous !== null && sameChat(previous, incoming)) return previous
  return incoming
}

/** Keep the previous sessions array when a refresh delivered no actual change. */
export function nextSessions(
  previous: readonly ChatSessionSummary[],
  incoming: readonly ChatSessionSummary[],
): readonly ChatSessionSummary[] {
  return sameSessions(previous, incoming) ? previous : incoming
}
