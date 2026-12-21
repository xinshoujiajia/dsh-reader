/**
 * ReaderService: the single implementation of every reader operation.
 * RPC routes and agent tools both delegate here (one operation, two callers).
 */
import { randomUUID } from 'node:crypto'
import type {
  Book,
  BookFormat,
  BookSummary,
  ChatSessionSummary,
  ChatSnapshot,
  PageTurnReason,
  ReaderSnapshot,
  ReadingMode,
  ReadingReference,
  ReferenceKind,
} from '../shared/contracts.ts'
import { READER_LIMITS } from '../shared/contracts.ts'
import {
  DEFAULT_CHARS_PER_PAGE,
  ReaderError,
  chapterSliceOf,
  errorCodeOf,
  locateInBook,
  pageDetailOf,
  parseBook,
  resolveContextOf,
  resolveReferenceRange,
  searchInBook,
  summarize,
  tocOf,
} from './core-adapter.ts'
import { ReaderServiceError, errorShape } from './errors.ts'
import { buildChatPrompt, buildSyncPrompt, buildSystemPromptText, type PromptReference } from './prompt.ts'
import type { SessionBridge } from './session-bridge.ts'
import { clipText } from './session-bridge.ts'
import { ReaderStore, isValidBookId, type BookSourceExt, type PersistedState } from './store.ts'
import type {
  ReaderChapterSlice,
  ReaderContextResult,
  ReaderGotoResult,
  ReaderLocationQuery,
  ReaderPageDetail,
  ReaderRangeInput,
  ReaderSearchMatch,
  ReaderTurnPageResult,
} from './types.ts'

export interface ReaderServiceDeps {
  dataDir: string
  bridge: SessionBridge
  /** Injectable clock for deterministic tests. */
  clock?: () => number
  /** Injectable id source for deterministic tests. */
  randomId?: () => string
  /** Characters per page for newly imported books; defaults to 840. */
  charsPerPage?: number
}

const MAX_SYNC_ERROR_CHARS = 500

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function requireInt(value: unknown, name: string, min = 0): number {
  if (!isInt(value) || value < min) {
    throw new ReaderServiceError('invalid-argument', `${name} 必须是大于等于 ${min} 的整数`)
  }
  return value
}

function optionalInt(value: unknown, name: string, min = 0): number | undefined {
  if (value === undefined || value === null) return undefined
  return requireInt(value, name, min)
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * Validate and decode an import payload. The decoded-size estimate runs before
 * allocating the decoded bytes; the hard cap is READER_LIMITS.maxImportBytes.
 */
export function parseBase64Payload(value: unknown): { bytes: Uint8Array; estimatedBytes: number } {
  if (typeof value !== 'string') throw new ReaderServiceError('invalid-base64', 'dataBase64 必须是字符串')
  const compact = value.replace(/\s+/g, '')
  if (compact.length === 0) throw new ReaderServiceError('import-empty', '文件内容为空')
  if (compact.length % 4 === 1 || !BASE64_PATTERN.test(compact)) {
    throw new ReaderServiceError('invalid-base64', '文件数据不是有效的 Base64 编码')
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  if (padding > 0 && compact.length % 4 !== 0) {
    throw new ReaderServiceError('invalid-base64', '文件数据不是有效的 Base64 编码')
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4) - padding
  const max = READER_LIMITS.maxImportBytes
  if (estimatedBytes > max) {
    throw new ReaderServiceError(
      'import-too-large',
      `文件过大：解码后约 ${(estimatedBytes / 1024 / 1024).toFixed(1)} MB，上限为 ${max / 1024 / 1024} MB`,
    )
  }
  const bytes = new Uint8Array(Buffer.from(compact, 'base64'))
  if (bytes.byteLength === 0) throw new ReaderServiceError('import-empty', '文件内容为空')
  if (bytes.byteLength > max) {
    throw new ReaderServiceError(
      'import-too-large',
      `文件过大：解码后 ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB，上限为 ${max / 1024 / 1024} MB`,
    )
  }
  return { bytes, estimatedBytes }
}

/** Recognize `.epub`, `.md`, and `.markdown` and strip any directory part from the name. */
export function parseImportFilename(value: unknown): { sourceName: string; format: BookFormat; ext: BookSourceExt } {
  if (typeof value !== 'string') throw new ReaderServiceError('invalid-filename', 'filename 必须是字符串')
  const sourceName = (value.split(/[\\/]/).pop() ?? '').trim()
  if (sourceName.length === 0 || sourceName === '.' || sourceName === '..') {
    throw new ReaderServiceError('invalid-argument', 'filename 不能为空')
  }
  const dot = sourceName.lastIndexOf('.')
  const rawExt = dot >= 0 ? sourceName.slice(dot).toLowerCase() : ''
  if (rawExt === '.epub') return { sourceName, format: 'epub', ext: 'epub' }
  if (rawExt === '.md') return { sourceName, format: 'markdown', ext: 'md' }
  if (rawExt === '.markdown') return { sourceName, format: 'markdown', ext: 'markdown' }
  throw new ReaderServiceError(
    'unsupported-format',
    `不支持的文件类型「${rawExt || '无扩展名'}」，仅支持 .epub、.md、.markdown`,
  )
}

export class ReaderService {
  readonly deps: ReaderServiceDeps
  readonly store: ReaderStore
  readonly bridge: SessionBridge
  private readonly clock: () => number
  private readonly randomId: () => string
  private readonly charsPerPage: number

  constructor(deps: ReaderServiceDeps) {
    this.deps = deps
    this.bridge = deps.bridge
    this.store = new ReaderStore(deps.dataDir)
    this.clock = deps.clock ?? (() => Date.now())
    this.randomId = deps.randomId ?? (() => randomUUID())
    const charsPerPage = deps.charsPerPage ?? DEFAULT_CHARS_PER_PAGE
    if (!Number.isSafeInteger(charsPerPage) || charsPerPage <= 0) {
      throw new ReaderServiceError('invalid-argument', 'charsPerPage 必须是正整数')
    }
    this.charsPerPage = charsPerPage
  }

  get dataDir(): string {
    return this.store.dataDir
  }

  get workspaceDir(): string {
    return this.store.workspaceDir
  }

  /** Load persisted state and warm the active book cache. Safe to call repeatedly. */
  async init(): Promise<void> {
    const state = await this.store.load()
    if (state.activeBookId !== null) {
      try {
        await this.store.getBook(state.activeBookId)
      } catch {
        // A missing or corrupt book file is reported by snapshot/tools; it must not crash startup.
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private normalizeError(error: unknown): never {
    if (error instanceof ReaderServiceError) throw error
    if (error instanceof ReaderError) throw new ReaderServiceError(error.code, error.message || error.name)
    const code = errorCodeOf(error)
    if (code !== undefined && error instanceof Error) throw new ReaderServiceError(code, error.message)
    throw error
  }

  /** Serialized state mutation. `state` is the committed state before this task. */
  private mutate<T>(task: (state: PersistedState) => Promise<T>): Promise<T> {
    return this.store.enqueue(async () => {
      const state = await this.store.load()
      try {
        return await task(state)
      } catch (error) {
        this.normalizeError(error)
      }
    })
  }

  /** Read-only operation over the latest committed state. Never increments revision. */
  private async read<T>(task: (state: PersistedState) => Promise<T> | T): Promise<T> {
    const state = await this.store.load()
    try {
      return await task(state)
    } catch (error) {
      this.normalizeError(error)
    }
  }

  private resolveBookId(state: PersistedState, bookId?: string | null): string {
    if (bookId === undefined || bookId === null) {
      if (state.activeBookId === null) {
        throw new ReaderServiceError('no-active-book', '当前没有打开的书；请先导入或打开一本书。')
      }
      return state.activeBookId
    }
    if (typeof bookId !== 'string') throw new ReaderServiceError('book-not-found', '无效的 bookId')
    const id = bookId.trim()
    if (id.length === 0) throw new ReaderServiceError('book-not-found', 'bookId 不能为空')
    if (!state.books.some(book => book.id === id)) {
      throw new ReaderServiceError('book-not-found', `书籍不存在：${id}`)
    }
    return id
  }

  private baseSnapshot(state: PersistedState): ReaderSnapshot {
    const lastSync = state.lastSync
    return {
      revision: state.revision,
      activeBookId: state.activeBookId,
      books: state.books.map(book => ({ ...book })),
      pageIndex: 0,
      pageCount: 0,
      chapterIndex: null,
      chapterTitle: '',
      progress: 0,
      mode: state.mode,
      sessionId: state.sessionId,
      pendingReferences: state.pendingReferences.map(ref => ({ ...ref })),
      // Highlights are shown for the book currently being read; other books keep theirs on disk.
      highlights: state.highlights
        .filter(ref => state.activeBookId === null || ref.bookId === state.activeBookId)
        .map(ref => ({ ...ref })),
      lastSync: lastSync === null ? null : { ...lastSync },
    }
  }

  private async snapshotOf(state: PersistedState): Promise<ReaderSnapshot> {
    const base = this.baseSnapshot(state)
    if (state.activeBookId === null) return base
    let book: Book
    try {
      book = await this.store.getBook(state.activeBookId)
    } catch {
      return base
    }
    if (book.pages.length === 0) return base
    const pageIndex = Math.min(Math.max(state.pageIndex, 0), book.pages.length - 1)
    let page: ReaderPageDetail
    try {
      page = pageDetailOf(book, pageIndex)
    } catch {
      return base
    }
    return {
      ...base,
      pageIndex: page.pageIndex,
      pageCount: page.pageCount,
      chapterIndex: page.chapterIndex,
      chapterTitle: page.chapterTitle,
      progress: page.progress,
    }
  }

  private async requireActiveBook(state: PersistedState): Promise<{ book: Book; pageIndex: number }> {
    if (state.activeBookId === null) {
      throw new ReaderServiceError('no-active-book', '当前没有打开的书；请先导入或打开一本书。')
    }
    const book = await this.store.getBook(state.activeBookId)
    if (book.pages.length === 0) throw new ReaderServiceError('book-corrupt', '当前书籍没有任何页面')
    const pageIndex = Math.min(Math.max(state.pageIndex, 0), book.pages.length - 1)
    return { book, pageIndex }
  }

  private async readChatSnapshot(sessionId: string | null): Promise<ChatSnapshot> {
    if (sessionId === null) return { sessionId: null, title: '', running: false, messages: [] }
    try {
      const chat = await this.bridge.readChat(sessionId)
      return {
        sessionId,
        title: typeof chat.title === 'string' ? chat.title : '',
        running: chat.running === true,
        messages: Array.isArray(chat.messages) ? chat.messages : [],
        ...(chat.error !== undefined ? { error: chat.error } : {}),
      }
    } catch (error) {
      return {
        sessionId,
        title: '',
        running: false,
        messages: [],
        error: clipText(errorShape(error).message, 300),
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Snapshot / bootstrap / sessions
  // ---------------------------------------------------------------------------

  async getSnapshot(): Promise<ReaderSnapshot> {
    return this.read(state => this.snapshotOf(state))
  }

  async getState(withChat = false): Promise<{ snapshot: ReaderSnapshot; chat?: ChatSnapshot }> {
    const state = await this.store.load()
    const snapshot = await this.snapshotOf(state)
    if (!withChat) return { snapshot }
    return { snapshot, chat: await this.readChatSnapshot(state.sessionId) }
  }

  async bootstrap(): Promise<{ snapshot: ReaderSnapshot; chat: ChatSnapshot; sessions: ChatSessionSummary[] }> {
    const state = await this.store.load()
    const snapshot = await this.snapshotOf(state)
    const chat = await this.readChatSnapshot(state.sessionId)
    let sessions: ChatSessionSummary[] = []
    try {
      sessions = await this.bridge.listSessions()
    } catch {
      sessions = []
    }
    return { snapshot, chat, sessions }
  }

  async listSessions(): Promise<ChatSessionSummary[]> {
    const sessions = await this.bridge.listSessions()
    return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Bind (or unbind with null) the reader to a real DSH session. Validates
   * existence before persisting and never sends anything to the session.
   */
  async bindSession(sessionId: string | null): Promise<{ snapshot: ReaderSnapshot; chat: ChatSnapshot }> {
    return this.mutate(async state => {
      if (sessionId === null) {
        if (state.sessionId === null) {
          return { snapshot: await this.snapshotOf(state), chat: await this.readChatSnapshot(null) }
        }
        // Without a bound session Sync has no recipient; drop back to Silent so a later
        // binding does not unexpectedly start sending pages the user never opted into again.
        const next: PersistedState = {
          ...state,
          sessionId: null,
          mode: state.mode === 'sync' ? 'silent' : state.mode,
          revision: state.revision + 1,
        }
        await this.store.commit(next)
        return { snapshot: await this.snapshotOf(next), chat: await this.readChatSnapshot(null) }
      }
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
        throw new ReaderServiceError('session-not-found', 'sessionId 必须是非空字符串或 null')
      }
      const exists = await this.bridge.hasSession(sessionId)
      if (!exists) throw new ReaderServiceError('session-not-found', `会话不存在：${sessionId}`)
      if (state.sessionId === sessionId) {
        return { snapshot: await this.snapshotOf(state), chat: await this.readChatSnapshot(sessionId) }
      }
      const next: PersistedState = { ...state, sessionId, revision: state.revision + 1 }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next), chat: await this.readChatSnapshot(sessionId) }
    })
  }

  /** Create a real DSH session (cwd = reader workspace) and bind it to the reader. */
  async createSession(): Promise<{
    sessionId: string
    snapshot: ReaderSnapshot
    chat: ChatSnapshot
    sessions: ChatSessionSummary[]
  }> {
    return this.mutate(async state => {
      let sessionId: string
      try {
        sessionId = await this.bridge.createSession()
      } catch (error) {
        throw new ReaderServiceError('session-create-failed', `创建会话失败：${errorShape(error).message}`)
      }
      if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
        throw new ReaderServiceError('session-create-failed', 'DSH 未返回有效的会话 ID')
      }
      const next: PersistedState = { ...state, sessionId, revision: state.revision + 1 }
      await this.store.commit(next)
      const snapshot = await this.snapshotOf(next)
      const chat = await this.readChatSnapshot(sessionId)
      let sessions: ChatSessionSummary[] = []
      try {
        sessions = await this.listSessions()
      } catch {
        sessions = []
      }
      return { sessionId, snapshot, chat, sessions }
    })
  }

  /** Read the bound session's real chat log. Unbound returns an empty snapshot. */
  async getChat(): Promise<ChatSnapshot> {
    const state = await this.store.load()
    return this.readChatSnapshot(state.sessionId)
  }

  // ---------------------------------------------------------------------------
  // Library
  // ---------------------------------------------------------------------------

  async importBook(input: { filename: string; dataBase64: string }): Promise<{ book: BookSummary; snapshot: ReaderSnapshot }> {
    const { sourceName, format, ext } = parseImportFilename(input.filename)
    const { bytes } = parseBase64Payload(input.dataBase64)
    return this.mutate(async state => {
      let bookId = ''
      for (let attempt = 0; attempt < 5; attempt++) {
        const candidate = this.randomId()
        if (isValidBookId(candidate) && !state.books.some(book => book.id === candidate)) {
          bookId = candidate
          break
        }
      }
      if (bookId === '') throw new ReaderServiceError('import-failed', '无法生成有效的书籍 ID')
      const addedAt = this.clock()
      let book: Book
      try {
        book = await parseBook({ id: bookId, sourceName, addedAt, format, data: bytes, charsPerPage: this.charsPerPage })
      } catch (error) {
        if (error instanceof ReaderServiceError) throw error
        const shape = errorShape(error, 'parse-error')
        throw new ReaderServiceError(shape.code, `导入失败：${shape.message}`)
      }
      const summary = summarize(book)
      summary.id = bookId
      summary.sourceName = sourceName
      summary.addedAt = addedAt
      const hasActive = state.activeBookId !== null && state.books.some(book => book.id === state.activeBookId)
      const next: PersistedState = {
        ...state,
        books: [...state.books, summary],
        ...(hasActive ? {} : { activeBookId: bookId, pageIndex: 0 }),
        revision: state.revision + 1,
      }
      try {
        await this.store.putBook(book)
        await this.store.putSource(bookId, ext, bytes)
        await this.store.commit(next)
      } catch (error) {
        await this.store.removeBookFiles(bookId).catch(() => undefined)
        throw new ReaderServiceError('storage-error', `保存书籍失败：${errorShape(error).message}`)
      }
      return { book: { ...summary }, snapshot: await this.snapshotOf(next) }
    })
  }

  async deleteBook(bookId: string): Promise<ReaderSnapshot> {
    return this.mutate(async state => {
      const id = this.resolveBookId(state, bookId)
      const next: PersistedState = {
        ...state,
        books: state.books.filter(book => book.id !== id),
        pendingReferences: state.pendingReferences.filter(ref => ref.bookId !== id),
        highlights: state.highlights.filter(ref => ref.bookId !== id),
        activeBookId: state.activeBookId === id ? null : state.activeBookId,
        pageIndex: state.activeBookId === id ? 0 : state.pageIndex,
        lastSync: state.activeBookId === id ? null : state.lastSync,
        revision: state.revision + 1,
      }
      await this.store.commit(next)
      await this.store.removeBookFiles(id).catch(() => undefined)
      return this.snapshotOf(next)
    })
  }

  async getBook(bookId?: string): Promise<Book> {
    return this.read(async state => {
      const id = this.resolveBookId(state, bookId)
      return this.store.getBook(id)
    })
  }

  async openBook(bookId: string): Promise<ReaderSnapshot> {
    return this.mutate(async state => {
      if (typeof bookId !== 'string' || bookId.trim().length === 0) {
        throw new ReaderServiceError('book-not-found', 'bookId 不能为空')
      }
      const id = this.resolveBookId(state, bookId)
      const book = await this.store.getBook(id)
      if (book.pages.length === 0) throw new ReaderServiceError('book-corrupt', `书籍 ${id} 没有任何页面`)
      if (state.activeBookId === id) return this.snapshotOf(state)
      // A sync record belongs to the previous book's pagination; never show it under another book.
      const next: PersistedState = { ...state, activeBookId: id, pageIndex: 0, lastSync: null, revision: state.revision + 1 }
      await this.store.commit(next)
      return this.snapshotOf(next)
    })
  }

  async setMode(mode: ReadingMode): Promise<ReaderSnapshot> {
    if (mode !== 'silent' && mode !== 'sync') {
      throw new ReaderServiceError('mode-invalid', 'mode 必须是 "silent" 或 "sync"')
    }
    return this.mutate(async state => {
      if (state.mode === mode) return this.snapshotOf(state)
      const next: PersistedState = { ...state, mode, revision: state.revision + 1 }
      await this.store.commit(next)
      return this.snapshotOf(next)
    })
  }

  // ---------------------------------------------------------------------------
  // Reading position
  // ---------------------------------------------------------------------------

  /**
   * User page turn. Only `mode === 'sync'`, `reason === 'next'`, a consecutive
   * +1 page change, an active bound session, and a real page change trigger
   * the next-page sync prompt. Everything else only persists the position.
   */
  async page(input: { pageIndex: number; reason: PageTurnReason }): Promise<{ snapshot: ReaderSnapshot }> {
    const reason = input.reason
    if (reason !== 'next' && reason !== 'prev' && reason !== 'jump') {
      throw new ReaderServiceError('invalid-argument', 'reason 必须是 "next"、"prev" 或 "jump"')
    }
    if (!isInt(input.pageIndex)) {
      throw new ReaderServiceError('invalid-argument', 'pageIndex 必须是整数')
    }
    const pageIndex = input.pageIndex
    return this.mutate(async state => {
      const { book } = await this.requireActiveBook(state)
      const pageCount = book.pages.length
      if (pageIndex < 0 || pageIndex >= pageCount) {
        throw new ReaderServiceError('page-invalid', `页码 ${pageIndex} 超出范围：有效页码为 0–${pageCount - 1}`)
      }
      const oldPageIndex = state.pageIndex
      if (pageIndex === oldPageIndex) {
        return { snapshot: await this.snapshotOf(state) }
      }
      // Persist the new position first so a slow or failing sync never rolls it back.
      const moved: PersistedState = { ...state, pageIndex, revision: state.revision + 1 }
      await this.store.commit(moved)

      const shouldSync = moved.mode === 'sync'
        && reason === 'next'
        && pageIndex === oldPageIndex + 1
        && moved.sessionId !== null
      if (!shouldSync) {
        return { snapshot: await this.snapshotOf(moved) }
      }

      const sessionId = moved.sessionId as string
      let record: PersistedState['lastSync']
      try {
        const page = pageDetailOf(book, pageIndex)
        const prompt = buildSyncPrompt({ book, page })
        await this.bridge.sendPrompt(sessionId, prompt)
        record = { pageIndex, at: this.clock(), status: 'sent' }
      } catch (error) {
        record = {
          pageIndex,
          at: this.clock(),
          status: 'failed',
          message: clipText(errorShape(error).message, MAX_SYNC_ERROR_CHARS),
        }
      }
      const next: PersistedState = { ...moved, lastSync: record, revision: moved.revision + 1 }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next) }
    })
  }

  // ---------------------------------------------------------------------------
  // Annotations
  // ---------------------------------------------------------------------------

  private async addAnnotation(
    kind: ReferenceKind,
    input: ReaderRangeInput,
  ): Promise<{ reference: ReadingReference; snapshot: ReaderSnapshot }> {
    if (typeof input !== 'object' || input === null) {
      throw new ReaderServiceError('invalid-argument', '无效的引用参数')
    }
    const chapterIndex = requireInt(input.chapterIndex, 'chapterIndex', 0)
    const start = requireInt(input.start, 'start', 0)
    const end = requireInt(input.end, 'end', 0)
    if (end <= start) {
      throw new ReaderServiceError('range-invalid', 'end 必须大于 start')
    }
    if (end - start > READER_LIMITS.maxReferenceChars) {
      throw new ReaderServiceError(
        'reference-too-long',
        `引用范围过长（${end - start} 字符），上限为 ${READER_LIMITS.maxReferenceChars} 字符`,
      )
    }
    return this.mutate(async state => {
      const bookId = this.resolveBookId(state, input.bookId)
      const book = await this.store.getBook(bookId)
      const chapter = book.chapters[chapterIndex]
      if (chapter === undefined) {
        throw new ReaderServiceError('chapter-invalid', `章节 ${chapterIndex} 不存在：有效范围为 0–${book.chapters.length - 1}`)
      }
      if (end > chapter.text.length) {
        throw new ReaderServiceError('range-invalid', `范围 ${start}–${end} 超出章节长度 ${chapter.text.length}`)
      }
      const existing = kind === 'quote'
        ? state.pendingReferences.find(ref => ref.bookId === bookId && ref.chapterIndex === chapterIndex && ref.start === start && ref.end === end)
        : state.highlights.find(ref => ref.bookId === bookId && ref.chapterIndex === chapterIndex && ref.start === start && ref.end === end)
      if (existing !== undefined) {
        return { reference: { ...existing }, snapshot: await this.snapshotOf(state) }
      }
      // Quote text and surrounding context come only from the core's position-addressed resolution.
      const resolved = resolveContextOf(book, { chapterIndex, start, end }, {
        before: READER_LIMITS.defaultContextChars,
        after: READER_LIMITS.defaultContextChars,
      })
      const reference: ReadingReference = {
        id: `${kind === 'quote' ? 'ref' : 'hl'}-${this.randomId()}`,
        kind,
        createdAt: this.clock(),
        bookId: resolved.bookId,
        chapterIndex: resolved.chapterIndex,
        chapterTitle: resolved.chapterTitle,
        pageIndex: resolved.pageIndex,
        start: resolved.start,
        end: resolved.end,
        quote: resolved.quote,
        before: resolved.before,
        after: resolved.after,
      }
      const next: PersistedState = kind === 'quote'
        ? { ...state, pendingReferences: [...state.pendingReferences, reference], revision: state.revision + 1 }
        : { ...state, highlights: [...state.highlights, reference], revision: state.revision + 1 }
      await this.store.commit(next)
      return { reference: { ...reference }, snapshot: await this.snapshotOf(next) }
    })
  }

  async addReference(input: ReaderRangeInput): Promise<{ reference: ReadingReference; snapshot: ReaderSnapshot }> {
    // Copy only the four whitelisted position fields; client-supplied quote/text is never read.
    const whitelisted: ReaderRangeInput = {
      ...(typeof input?.bookId === 'string' ? { bookId: input.bookId } : {}),
      chapterIndex: input?.chapterIndex,
      start: input?.start,
      end: input?.end,
    }
    return this.addAnnotation('quote', whitelisted)
  }

  async addHighlight(input: ReaderRangeInput): Promise<{ highlight: ReadingReference; snapshot: ReaderSnapshot }> {
    const whitelisted: ReaderRangeInput = {
      ...(typeof input?.bookId === 'string' ? { bookId: input.bookId } : {}),
      chapterIndex: input?.chapterIndex,
      start: input?.start,
      end: input?.end,
    }
    const result = await this.addAnnotation('highlight', whitelisted)
    return { highlight: result.reference, snapshot: result.snapshot }
  }

  async removeReference(id: string): Promise<{ snapshot: ReaderSnapshot }> {
    if (typeof id !== 'string' || id.length === 0) throw new ReaderServiceError('reference-not-found', '引用 ID 不能为空')
    return this.mutate(async state => {
      if (!state.pendingReferences.some(ref => ref.id === id)) {
        throw new ReaderServiceError('reference-not-found', `引用不存在：${id}`)
      }
      const next: PersistedState = {
        ...state,
        pendingReferences: state.pendingReferences.filter(ref => ref.id !== id),
        revision: state.revision + 1,
      }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next) }
    })
  }

  async clearReferences(): Promise<{ snapshot: ReaderSnapshot }> {
    return this.mutate(async state => {
      if (state.pendingReferences.length === 0) return { snapshot: await this.snapshotOf(state) }
      const next: PersistedState = { ...state, pendingReferences: [], revision: state.revision + 1 }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next) }
    })
  }

  async removeHighlight(id: string): Promise<{ snapshot: ReaderSnapshot }> {
    if (typeof id !== 'string' || id.length === 0) throw new ReaderServiceError('highlight-not-found', '高亮 ID 不能为空')
    return this.mutate(async state => {
      if (!state.highlights.some(ref => ref.id === id)) {
        throw new ReaderServiceError('highlight-not-found', `高亮不存在：${id}`)
      }
      const next: PersistedState = {
        ...state,
        highlights: state.highlights.filter(ref => ref.id !== id),
        revision: state.revision + 1,
      }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next) }
    })
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  /**
   * Send a user reading question to the bound session (creating and binding a
   * real session first when unbound). Quotes are re-resolved from positions at
   * send time. Pending references are consumed only after the bridge accepts.
   */
  async sendMessage(input: { text: string; referenceIds?: string[] }): Promise<{
    snapshot: ReaderSnapshot
    chat: ChatSnapshot
    sent: boolean
  }> {
    const text = input?.text
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new ReaderServiceError('message-empty', '消息内容不能为空')
    }
    if (text.length > READER_LIMITS.maxMessageChars) {
      throw new ReaderServiceError(
        'message-too-long',
        `消息过长（${text.length} 字符），上限为 ${READER_LIMITS.maxMessageChars} 字符`,
      )
    }
    let requestedIds: string[] | undefined
    if (input.referenceIds !== undefined) {
      if (!Array.isArray(input.referenceIds) || input.referenceIds.some(id => typeof id !== 'string')) {
        throw new ReaderServiceError('invalid-reference-id', 'referenceIds 必须是引用 ID 字符串数组')
      }
      requestedIds = [...new Set(input.referenceIds)]
    }
    return this.mutate(async state => {
      const pending = state.pendingReferences
      let selected: ReadingReference[]
      if (requestedIds === undefined) {
        selected = [...pending]
      } else {
        const byId = new Map(pending.map(ref => [ref.id, ref]))
        selected = []
        for (const id of requestedIds) {
          const ref = byId.get(id)
          if (ref === undefined) {
            throw new ReaderServiceError('invalid-reference-id', `引用不存在或尚未加入待发送列表：${id}`)
          }
          selected.push(ref)
        }
      }

      // Re-resolve every selected quote from its book + position range right now.
      const promptReferences: PromptReference[] = []
      for (const ref of selected) {
        const refBook = await this.store.getBook(ref.bookId)
        let resolved
        try {
          resolved = resolveReferenceRange(
            refBook,
            { chapterIndex: ref.chapterIndex, start: ref.start, end: ref.end },
            { before: READER_LIMITS.defaultContextChars, after: READER_LIMITS.defaultContextChars },
          )
        } catch (error) {
          const shape = errorShape(error, 'range-invalid')
          throw new ReaderServiceError(shape.code, `无法解析引用 ${ref.id}：${shape.message}`)
        }
        promptReferences.push({ ...resolved, bookTitle: refBook.title })
      }

      const snapshotBefore = await this.snapshotOf(state)
      let activeBook: Book | null = null
      let activePage: ReaderPageDetail | null = null
      if (state.activeBookId !== null) {
        try {
          const { book, pageIndex } = await this.requireActiveBook(state)
          activeBook = book
          activePage = pageDetailOf(book, pageIndex)
        } catch {
          activeBook = null
          activePage = null
        }
      }
      const prompt = buildChatPrompt({
        snapshot: snapshotBefore,
        book: activeBook,
        page: activePage,
        references: promptReferences,
        userText: text,
      })

      let sessionId = state.sessionId
      let bindingChanged = false
      if (sessionId === null) {
        try {
          sessionId = await this.bridge.createSession()
        } catch (error) {
          throw new ReaderServiceError('session-create-failed', `创建会话失败：${errorShape(error).message}`)
        }
        if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
          throw new ReaderServiceError('session-create-failed', 'DSH 未返回有效的会话 ID')
        }
        bindingChanged = true
      }

      try {
        await this.bridge.sendPrompt(sessionId, prompt)
      } catch (error) {
        // Keep pending references untouched. If a new session was created, keep its binding durable.
        if (bindingChanged) {
          try {
            await this.store.commit({ ...state, sessionId, revision: state.revision + 1 })
          } catch {
            // The original send failure is the error the caller needs.
          }
        }
        throw new ReaderServiceError('send-failed', `发送消息失败：${errorShape(error).message}`)
      }

      const consumed = new Set(selected.map(ref => ref.id))
      const next: PersistedState = {
        ...state,
        sessionId,
        pendingReferences: state.pendingReferences.filter(ref => !consumed.has(ref.id)),
        revision: state.revision + 1,
      }
      await this.store.commit(next)
      const snapshot = await this.snapshotOf(next)
      const chat = await this.readChatSnapshot(sessionId)
      return { snapshot, chat, sent: true }
    })
  }

  /** Cancel the bound session's active turn, only when it is actually running. */
  async cancelTurn(): Promise<{ snapshot: ReaderSnapshot; cancelled: boolean }> {
    return this.mutate(async state => {
      if (state.sessionId === null) return { snapshot: await this.snapshotOf(state), cancelled: false }
      let running = false
      try {
        running = await this.bridge.isRunning(state.sessionId)
      } catch {
        running = false
      }
      if (!running) return { snapshot: await this.snapshotOf(state), cancelled: false }
      let cancelled = false
      try {
        cancelled = await this.bridge.cancel(state.sessionId)
      } catch (error) {
        throw new ReaderServiceError('cancel-failed', `取消回合失败：${errorShape(error).message}`)
      }
      return { snapshot: await this.snapshotOf(state), cancelled }
    })
  }

  // ---------------------------------------------------------------------------
  // Agent-facing operations (same service, same state)
  // ---------------------------------------------------------------------------

  /** Text for the dynamic system-prompt section; synchronous, evaluated per assembly. */
  getSystemPromptText(): string {
    const state = this.store.peek()
    if (state === null || state.activeBookId === null) return ''
    const book = this.store.getCachedBook(state.activeBookId)
    if (book === undefined || book.pages.length === 0) return ''
    try {
      const pageIndex = Math.min(Math.max(state.pageIndex, 0), book.pages.length - 1)
      const page = pageDetailOf(book, pageIndex)
      const base = this.baseSnapshot(state)
      const snapshot: ReaderSnapshot = {
        ...base,
        pageIndex: page.pageIndex,
        pageCount: page.pageCount,
        chapterIndex: page.chapterIndex,
        chapterTitle: page.chapterTitle,
        progress: page.progress,
      }
      return buildSystemPromptText({ snapshot, book, page })
    } catch {
      return ''
    }
  }

  async agentState(): Promise<{ snapshot: ReaderSnapshot; currentPage?: ReaderPageDetail }> {
    return this.read(async state => {
      const snapshot = await this.snapshotOf(state)
      if (state.activeBookId === null) return { snapshot }
      try {
        const { book, pageIndex } = await this.requireActiveBook(state)
        return { snapshot, currentPage: pageDetailOf(book, pageIndex) }
      } catch {
        return { snapshot }
      }
    })
  }

  async listBooks(): Promise<{ activeBookId: string | null; books: BookSummary[] }> {
    return this.read(state => ({
      activeBookId: state.activeBookId,
      books: state.books.map(book => ({ ...book })),
    }))
  }

  async getToc(bookId?: string): Promise<{ bookId: string; title: string; toc: ReturnType<typeof tocOf> }> {
    return this.read(async state => {
      const id = this.resolveBookId(state, bookId)
      const book = await this.store.getBook(id)
      return { bookId: id, title: book.title, toc: tocOf(book) }
    })
  }

  async readChapter(input: {
    bookId?: string
    chapterIndex: number
    offset?: number
    limit?: number
  }): Promise<ReaderChapterSlice> {
    const chapterIndex = requireInt(input?.chapterIndex, 'chapterIndex', 0)
    const offset = optionalInt(input.offset, 'offset', 0) ?? 0
    let limit = optionalInt(input.limit, 'limit', 1) ?? READER_LIMITS.defaultReadChars
    if (limit > READER_LIMITS.maxReadChars) limit = READER_LIMITS.maxReadChars
    return this.read(async state => {
      const id = this.resolveBookId(state, input.bookId)
      const book = await this.store.getBook(id)
      return chapterSliceOf(book, chapterIndex, offset, limit)
    })
  }

  async readPage(input: { bookId?: string; pageIndex?: number } = {}): Promise<{ snapshot: ReaderSnapshot; page: ReaderPageDetail }> {
    let requestedPage: number | undefined
    if (input?.pageIndex !== undefined && input.pageIndex !== null) {
      if (!isInt(input.pageIndex)) throw new ReaderServiceError('invalid-argument', 'pageIndex 必须是整数')
      requestedPage = input.pageIndex
    }
    return this.read(async state => {
      const id = this.resolveBookId(state, input?.bookId)
      const book = await this.store.getBook(id)
      if (book.pages.length === 0) throw new ReaderServiceError('book-corrupt', `书籍 ${id} 没有任何页面`)
      let pageIndex: number
      if (requestedPage === undefined) {
        pageIndex = id === state.activeBookId
          ? Math.min(Math.max(state.pageIndex, 0), book.pages.length - 1)
          : 0
      } else {
        pageIndex = requestedPage
      }
      if (pageIndex < 0 || pageIndex >= book.pages.length) {
        throw new ReaderServiceError('page-invalid', `页码 ${pageIndex} 超出范围：有效页码为 0–${book.pages.length - 1}`)
      }
      const page = pageDetailOf(book, pageIndex)
      const snapshot = await this.snapshotOf(state)
      return { snapshot, page }
    })
  }

  async getContext(input: {
    bookId?: string
    chapterIndex: number
    start: number
    end: number
    before?: number
    after?: number
  }): Promise<ReaderContextResult> {
    const chapterIndex = requireInt(input?.chapterIndex, 'chapterIndex', 0)
    const start = requireInt(input.start, 'start', 0)
    const end = requireInt(input.end, 'end', 0)
    if (end <= start) throw new ReaderServiceError('range-invalid', 'end 必须大于 start')
    let before = optionalInt(input.before, 'before', 0) ?? READER_LIMITS.defaultContextChars
    let after = optionalInt(input.after, 'after', 0) ?? READER_LIMITS.defaultContextChars
    if (before > READER_LIMITS.maxContextChars) before = READER_LIMITS.maxContextChars
    if (after > READER_LIMITS.maxContextChars) after = READER_LIMITS.maxContextChars
    return this.read(async state => {
      const id = this.resolveBookId(state, input.bookId)
      const book = await this.store.getBook(id)
      return resolveContextOf(book, { chapterIndex, start, end }, { before, after })
    })
  }

  async search(input: {
    query: string
    bookId?: string
    chapterIndex?: number
    limit?: number
  }): Promise<{
    bookId: string
    query: string
    matches: ReaderSearchMatch[]
    truncated?: boolean
    hint?: string
  }> {
    if (typeof input?.query !== 'string' || input.query.trim().length === 0) {
      throw new ReaderServiceError('invalid-argument', 'query 不能为空')
    }
    let limit = optionalInt(input.limit, 'limit', 1) ?? 10
    if (limit > READER_LIMITS.maxSearchResults) limit = READER_LIMITS.maxSearchResults
    const chapterIndex = optionalInt(input.chapterIndex, 'chapterIndex', 0)
    return this.read(async state => {
      const id = this.resolveBookId(state, input.bookId)
      const book = await this.store.getBook(id)
      const result = searchInBook(book, input.query, {
        limit,
        ...(chapterIndex === undefined ? {} : { chapterIndex }),
      })
      return {
        bookId: id,
        query: input.query,
        matches: result.matches,
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.matches.length === 0
          ? { hint: '未找到匹配内容；可以更换关键词，或省略 chapterIndex 搜索全书。' }
          : {}),
      }
    })
  }

  /**
   * Agent navigation: switch book / resolve a location and move the shared
   * reading position. Never sends a sync prompt.
   */
  async goto(location: ReaderLocationQuery): Promise<ReaderGotoResult> {
    if (typeof location !== 'object' || location === null) {
      throw new ReaderServiceError('location-invalid', '无效的定位参数')
    }
    let bookId: string | undefined
    if (location.bookId !== undefined) {
      if (typeof location.bookId !== 'string' || location.bookId.trim().length === 0) {
        throw new ReaderServiceError('book-not-found', 'bookId 必须是非空字符串')
      }
      bookId = location.bookId.trim()
    }
    let pageIndex: number | undefined
    if (location.pageIndex !== undefined) {
      if (!isInt(location.pageIndex)) throw new ReaderServiceError('invalid-argument', 'pageIndex 必须是整数')
      pageIndex = location.pageIndex
    }
    let tocId: string | undefined
    if (location.tocId !== undefined) {
      if (typeof location.tocId !== 'string' || location.tocId.length === 0) {
        throw new ReaderServiceError('location-invalid', 'tocId 必须是非空字符串')
      }
      tocId = location.tocId
    }
    const chapterIndex = optionalInt(location.chapterIndex, 'chapterIndex', 0)
    const offset = optionalInt(location.offset, 'offset', 0)
    if (pageIndex === undefined && tocId === undefined && chapterIndex === undefined && offset === undefined) {
      throw new ReaderServiceError('location-invalid', '至少需要一个定位参数：pageIndex、tocId 或 chapterIndex（可附 offset）')
    }
    if (offset !== undefined && chapterIndex === undefined) {
      throw new ReaderServiceError('location-invalid', '提供 offset 时必须同时提供 chapterIndex')
    }
    return this.mutate(async state => {
      const targetBookId = this.resolveBookId(state, bookId)
      const book = await this.store.getBook(targetBookId)
      if (book.pages.length === 0) throw new ReaderServiceError('book-corrupt', `书籍 ${targetBookId} 没有任何页面`)
      const resolved = locateInBook(book, {
        ...(pageIndex === undefined ? {} : { pageIndex }),
        ...(tocId === undefined ? {} : { tocId }),
        ...(chapterIndex === undefined ? {} : { chapterIndex }),
        ...(offset === undefined ? {} : { offset }),
      })
      const targetPage = resolved.pageIndex
      if (!isInt(targetPage) || targetPage < 0 || targetPage >= book.pages.length) {
        throw new ReaderServiceError('page-invalid', `定位结果页码 ${targetPage} 超出范围：有效页码为 0–${book.pages.length - 1}`)
      }
      const page = pageDetailOf(book, targetPage)
      const changed = state.activeBookId !== targetBookId || state.pageIndex !== targetPage
      if (!changed) {
        return { snapshot: await this.snapshotOf(state), page }
      }
      const next: PersistedState = {
        ...state,
        activeBookId: targetBookId,
        pageIndex: targetPage,
        revision: state.revision + 1,
      }
      await this.store.commit(next)
      return { snapshot: await this.snapshotOf(next), page }
    })
  }

  /** Agent page turn: moves the shared reading position only, never syncs. */
  async turnPage(direction: 'next' | 'prev'): Promise<ReaderTurnPageResult> {
    if (direction !== 'next' && direction !== 'prev') {
      throw new ReaderServiceError('invalid-argument', 'direction 必须是 "next" 或 "prev"')
    }
    return this.mutate(async state => {
      const { book, pageIndex: current } = await this.requireActiveBook(state)
      const pageCount = book.pages.length
      const target = direction === 'next' ? Math.min(current + 1, pageCount - 1) : Math.max(current - 1, 0)
      if (target === state.pageIndex) {
        return {
          snapshot: await this.snapshotOf(state),
          page: pageDetailOf(book, current),
          moved: false,
          message: direction === 'next' ? '已经是最后一页，页码保持不变。' : '已经是第一页，页码保持不变。',
        }
      }
      const next: PersistedState = { ...state, pageIndex: target, revision: state.revision + 1 }
      await this.store.commit(next)
      return {
        snapshot: await this.snapshotOf(next),
        page: pageDetailOf(book, target),
        moved: true,
      }
    })
  }

  async listAnnotations(bookId?: string): Promise<{
    activeBookId: string | null
    pendingReferences: ReadingReference[]
    highlights: ReadingReference[]
  }> {
    return this.read(state => {
      let filterId: string | undefined
      if (bookId !== undefined) {
        if (typeof bookId !== 'string' || bookId.trim().length === 0) {
          throw new ReaderServiceError('book-not-found', 'bookId 必须是非空字符串')
        }
        filterId = bookId.trim()
        if (!state.books.some(book => book.id === filterId)) {
          throw new ReaderServiceError('book-not-found', `书籍不存在：${filterId}`)
        }
      }
      const pick = (refs: ReadingReference[]): ReadingReference[] =>
        refs.filter(ref => filterId === undefined || ref.bookId === filterId).map(ref => ({ ...ref }))
      return {
        activeBookId: state.activeBookId,
        pendingReferences: pick(state.pendingReferences),
        highlights: pick(state.highlights),
      }
    })
  }
}

export function createReaderService(deps: ReaderServiceDeps): ReaderService {
  return new ReaderService(deps)
}
