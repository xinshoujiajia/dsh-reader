/**
 * Durable reader storage.
 *
 * Layout under `dataDir`:
 *   state.json                     reader state and library summaries
 *   books/<bookId>.json            complete Book JSON
 *   books/<bookId>.source.<ext>    original imported bytes (audit / re-import)
 *   workspace/                     cwd for sessions created by the reader
 *
 * All writes replace the target through a temp file + rename. Mutations are
 * serialized through one internal promise chain so concurrent RPCs cannot
 * overwrite each other.
 */
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Book, BookSummary, ReadingMode, ReadingReference, SyncRecord } from '../shared/contracts.ts'
import { ReaderServiceError } from './errors.ts'

export interface PersistedState {
  schemaVersion: 1
  revision: number
  activeBookId: string | null
  pageIndex: number
  mode: ReadingMode
  sessionId: string | null
  pendingReferences: ReadingReference[]
  highlights: ReadingReference[]
  lastSync: SyncRecord | null
  books: BookSummary[]
}

export type BookSourceExt = 'md' | 'markdown' | 'epub'

const BOOK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

export function isValidBookId(value: unknown): value is string {
  return typeof value === 'string' && BOOK_ID_PATTERN.test(value)
}

function assertSafeBookId(bookId: string): asserts bookId is string {
  if (!isValidBookId(bookId)) {
    throw new ReaderServiceError('book-not-found', `书籍不存在：${String(bookId)}`)
  }
}

export function createEmptyState(): PersistedState {
  return {
    schemaVersion: 1,
    revision: 0,
    activeBookId: null,
    pageIndex: 0,
    mode: 'silent',
    sessionId: null,
    pendingReferences: [],
    highlights: [],
    lastSync: null,
    books: [],
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonNegInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function sanitizeReference(value: unknown, kind: ReadingReference['kind']): ReadingReference | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.id !== 'string' || value.id.length === 0
    || typeof value.bookId !== 'string' || value.bookId.length === 0
    || typeof value.chapterIndex !== 'number' || !Number.isSafeInteger(value.chapterIndex) || value.chapterIndex < 0
    || typeof value.start !== 'number' || !Number.isSafeInteger(value.start) || value.start < 0
    || typeof value.end !== 'number' || !Number.isSafeInteger(value.end) || value.end <= value.start
    || typeof value.quote !== 'string'
  ) return undefined
  return {
    id: value.id,
    kind,
    bookId: value.bookId,
    chapterIndex: value.chapterIndex,
    chapterTitle: typeof value.chapterTitle === 'string' ? value.chapterTitle : '',
    pageIndex: nonNegInt(value.pageIndex, 0),
    start: value.start,
    end: value.end,
    quote: value.quote,
    before: typeof value.before === 'string' ? value.before : '',
    after: typeof value.after === 'string' ? value.after : '',
    createdAt: nonNegInt(value.createdAt, 0),
  }
}

function sanitizeReferenceList(value: unknown, kind: ReadingReference['kind']): ReadingReference[] {
  if (!Array.isArray(value)) return []
  const out: ReadingReference[] = []
  for (const item of value) {
    const ref = sanitizeReference(item, kind)
    if (ref !== undefined) out.push(ref)
  }
  return out
}

function sanitizeSummary(value: unknown): BookSummary | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.id !== 'string' || !isValidBookId(value.id)) return undefined
  if (typeof value.title !== 'string') return undefined
  if (value.format !== 'epub' && value.format !== 'markdown') return undefined
  if (typeof value.pageCount !== 'number' || !Number.isSafeInteger(value.pageCount) || value.pageCount < 0) return undefined
  return {
    id: value.id,
    title: value.title,
    ...(typeof value.author === 'string' ? { author: value.author } : {}),
    format: value.format,
    sourceName: typeof value.sourceName === 'string' ? value.sourceName : '',
    addedAt: nonNegInt(value.addedAt, 0),
    chapterCount: nonNegInt(value.chapterCount, 0),
    pageCount: value.pageCount,
    totalChars: nonNegInt(value.totalChars, 0),
  }
}

function sanitizeSync(value: unknown): SyncRecord | null {
  if (!isRecord(value)) return null
  if (typeof value.pageIndex !== 'number' || !Number.isSafeInteger(value.pageIndex) || value.pageIndex < 0) return null
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return null
  if (value.status !== 'sent' && value.status !== 'failed') return null
  return {
    pageIndex: value.pageIndex,
    at: value.at,
    status: value.status,
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
  }
}

/** Repair a parsed state object into a valid shape, or return undefined when it is not a v1 state at all. */
export function sanitizeState(raw: unknown): PersistedState | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return undefined
  const books: BookSummary[] = []
  const seen = new Set<string>()
  if (Array.isArray(raw.books)) {
    for (const item of raw.books) {
      const summary = sanitizeSummary(item)
      if (summary !== undefined && !seen.has(summary.id)) {
        seen.add(summary.id)
        books.push(summary)
      }
    }
  }
  const activeBookId = typeof raw.activeBookId === 'string' && seen.has(raw.activeBookId) ? raw.activeBookId : null
  const pending = sanitizeReferenceList(raw.pendingReferences, 'quote').filter(ref => seen.has(ref.bookId))
  const highlights = sanitizeReferenceList(raw.highlights, 'highlight').filter(ref => seen.has(ref.bookId))
  return {
    schemaVersion: 1,
    revision: nonNegInt(raw.revision, 0),
    activeBookId,
    pageIndex: activeBookId === null ? 0 : nonNegInt(raw.pageIndex, 0),
    mode: raw.mode === 'sync' ? 'sync' : 'silent',
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : null,
    pendingReferences: pending,
    highlights,
    lastSync: sanitizeSync(raw.lastSync),
    books,
  }
}

function tempPathFor(file: string): string {
  return `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}.tmp`
}

async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = tempPathFor(file)
  try {
    await writeFile(tmp, data)
    await rename(tmp, file)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw error
  }
}

export class ReaderStore {
  readonly dataDir: string
  readonly statePath: string
  readonly booksDir: string
  readonly workspaceDir: string

  private current: PersistedState | null = null
  private loading: Promise<PersistedState> | null = null
  private queue: Promise<void> = Promise.resolve()
  private readonly bookCache = new Map<string, Book>()
  private backupCounter = 0

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir)
    this.statePath = path.join(this.dataDir, 'state.json')
    this.booksDir = path.join(this.dataDir, 'books')
    this.workspaceDir = path.join(this.dataDir, 'workspace')
  }

  /** Load state lazily (first access). A damaged state file is renamed aside, never fatal. */
  async load(): Promise<PersistedState> {
    if (this.current !== null) return this.current
    if (this.loading === null) this.loading = this.loadState()
    return this.loading
  }

  /** Synchronous peek for hot paths (system-prompt text). Null before the first load. */
  peek(): PersistedState | null {
    return this.current
  }

  /** Synchronous cache lookup for already loaded books (system-prompt text). */
  getCachedBook(bookId: string): Book | undefined {
    return this.bookCache.get(bookId)
  }

  private async backupCorruptState(): Promise<void> {
    this.backupCounter += 1
    const target = `${this.statePath}.corrupt-${Date.now()}-${this.backupCounter}.bak`
    try {
      await rename(this.statePath, target)
    } catch {
      // If the backup itself fails we still start from an empty state.
    }
  }

  private async loadState(): Promise<PersistedState> {
    let text: string | null = null
    try {
      text = await readFile(this.statePath, 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code !== 'ENOENT') {
        // Unreadable state is treated like a damaged one; keep the original for inspection.
        await this.backupCorruptState()
      }
      this.current = createEmptyState()
      return this.current
    }
    try {
      const parsed = JSON.parse(text) as unknown
      const state = sanitizeState(parsed)
      if (state === undefined) {
        await this.backupCorruptState()
        this.current = createEmptyState()
      } else {
        this.current = state
      }
    } catch {
      await this.backupCorruptState()
      this.current = createEmptyState()
    }
    return this.current
  }

  /** Run one mutation exclusively. Rejections do not break the chain. */
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Wait until every previously enqueued mutation settled. */
  async idle(): Promise<void> {
    await this.queue
  }

  /** Atomically persist `next` and only then make it the in-memory state. */
  async commit(next: PersistedState): Promise<void> {
    await writeAtomic(this.statePath, `${JSON.stringify(next, null, 2)}\n`)
    this.current = next
  }

  async ensureWorkspace(): Promise<string> {
    await mkdir(this.workspaceDir, { recursive: true })
    return this.workspaceDir
  }

  bookPath(bookId: string): string {
    assertSafeBookId(bookId)
    return path.join(this.booksDir, `${bookId}.json`)
  }

  /** Load and cache a complete Book from `books/<id>.json`. */
  async getBook(bookId: string): Promise<Book> {
    assertSafeBookId(bookId)
    const cached = this.bookCache.get(bookId)
    if (cached !== undefined) return cached
    let text: string
    try {
      text = await readFile(this.bookPath(bookId), 'utf8')
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT') throw new ReaderServiceError('book-not-found', `书籍不存在：${bookId}`)
      throw new ReaderServiceError('book-corrupt', `无法读取书籍 ${bookId}：${String(error)}`)
    }
    let book: Book
    try {
      const parsed = JSON.parse(text) as unknown
      if (!isRecord(parsed) || parsed.id !== bookId || !Array.isArray(parsed.chapters) || !Array.isArray(parsed.pages) || !Array.isArray(parsed.toc)) {
        throw new Error('unexpected book shape')
      }
      book = parsed as unknown as Book
    } catch (error) {
      throw new ReaderServiceError('book-corrupt', `书籍 ${bookId} 的数据已损坏：${String(error)}`)
    }
    this.bookCache.set(bookId, book)
    return book
  }

  /** Write a complete book JSON and cache it. */
  async putBook(book: Book): Promise<void> {
    assertSafeBookId(book.id)
    await writeAtomic(this.bookPath(book.id), JSON.stringify(book))
    this.bookCache.set(book.id, book)
  }

  /** Keep the original import bytes beside the parsed book. */
  async putSource(bookId: string, ext: BookSourceExt, data: Uint8Array): Promise<void> {
    assertSafeBookId(bookId)
    await writeAtomic(path.join(this.booksDir, `${bookId}.source.${ext}`), data)
  }

  evictBook(bookId: string): void {
    this.bookCache.delete(bookId)
  }

  /** Remove the book JSON and every stored source copy of it. Missing files are ignored. */
  async removeBookFiles(bookId: string): Promise<void> {
    if (!isValidBookId(bookId)) return
    this.bookCache.delete(bookId)
    await rm(path.join(this.booksDir, `${bookId}.json`), { force: true }).catch(() => undefined)
    let entries: string[]
    try {
      entries = await readdir(this.booksDir)
    } catch {
      return
    }
    const prefix = `${bookId}.source.`
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        await rm(path.join(this.booksDir, entry), { force: true }).catch(() => undefined)
      }
    }
  }
}
