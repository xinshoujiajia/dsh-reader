/**
 * ReaderService: the single implementation of every reader operation.
 * RPC routes and agent tools both delegate here (one operation, two callers).
 */
import { randomUUID } from 'node:crypto'
import type {
  Book,
  BookAsset,
  BookFormat,
  BookSummary,
  ChatSessionSummary,
  ChatSnapshot,
  HighlightColor,
  PageTurnReason,
  PdfMetadata,
  PdfOutlineEntry,
  ReaderSnapshot,
  ReadingMode,
  ReadingReference,
  ReferenceKind,
} from '../shared/contracts.ts'
import { DEFAULT_HIGHLIGHT_COLOR, HIGHLIGHT_COLORS, PDF_LIMITS, READER_LIMITS } from '../shared/contracts.ts'
import {
  DEFAULT_CHARS_PER_PAGE,
  ReaderError,
  chapterSliceOf,
  errorCodeOf,
  locateInBook,
  pageDetailOf,
  pageCountOf,
  parseBook,
  resolveContextOf,
  resolveReferenceRange,
  searchInBook,
  summarize,
  tocOf,
  type ParsedBook,
} from './core-adapter.ts'
import { ReaderServiceError, errorShape } from './errors.ts'
import { buildChatPrompt, buildPdfChatPrompt, buildPdfSyncPrompt, buildSyncPrompt, type PromptReference } from './prompt.ts'
import { extractPdfMetadata, type ExtractedPdfMetadata } from './pdf-meta.ts'
import { extractPdfPageText } from './pdf-text.ts'
import type { SessionBridge } from './session-bridge.ts'
import { clipText } from './session-bridge.ts'
import {
  ReaderStore,
  byteChunks,
  isValidAssetId,
  isValidBookId,
  type BookSourceExt,
  type PdfByteSource,
  type PersistedState,
} from './store.ts'
import type {
  ReaderChapterSlice,
  ReaderContextResult,
  ReaderGotoResult,
  ReaderLocationQuery,
  ReaderPageDetail,
  ReaderReadablePage,
  ReaderRangeInput,
  ReaderSearchMatch,
  ReaderTurnPageResult,
  ReaderVisiblePage,
} from './types.ts'

/** Validate one of the five preset highlight colors; `undefined` means the default. */
function highlightColorOf(value: unknown): HighlightColor {
  if (value === undefined) return DEFAULT_HIGHLIGHT_COLOR
  if (typeof value === 'string' && (HIGHLIGHT_COLORS as readonly string[]).includes(value)) {
    return value as HighlightColor
  }
  throw new ReaderServiceError('highlight-color-invalid', `无效的标记颜色：${String(value)}（可选：${HIGHLIGHT_COLORS.join('、')}）`)
}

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
const PDF_NO_TEXT_MESSAGE = 'PDF 为固定版式页面，不支持此文本操作；请调用 reader_read_page({ bookId, pageIndex }) 按需读取指定页文本（扫描页可能没有文本层），导航可用 reader_get_toc / reader_goto / reader_turn_page。'

function throwPdfNoText(): never {
  throw new ReaderServiceError('pdf-no-text', PDF_NO_TEXT_MESSAGE)
}

/** Stable id for one PDF outline entry in tool results (`reader_get_toc` / `reader_goto`). */
function pdfOutlineTocId(index: number): string {
  return `pdf-toc-${index + 1}`
}

function pdfOutlineIndex(tocId: string): number | undefined {
  const match = /^pdf-toc-(\d+)$/.exec(tocId)
  if (!match) return undefined
  const oneBased = Number(match[1])
  return Number.isSafeInteger(oneBased) && oneBased >= 1 ? oneBased - 1 : undefined
}

function pdfPageDetail(book: Book, pageIndex: number): ReaderVisiblePage {
  const pageCount = pageCountOf(book)
  return {
    format: 'pdf',
    bookId: book.id,
    bookTitle: book.title,
    pageIndex,
    pageCount,
    progress: pageCount > 0 ? (pageIndex + 1) / pageCount : 0,
  }
}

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

/** Validate a `.pdf` upload filename and strip any directory part from the name. */
export function parsePdfImportFilename(value: unknown): string {
  if (typeof value !== 'string') throw new ReaderServiceError('invalid-filename', 'filename 必须是字符串')
  const sourceName = (value.split(/[\\/]/).pop() ?? '').trim()
  if (sourceName.length === 0 || sourceName === '.' || sourceName === '..') {
    throw new ReaderServiceError('invalid-filename', 'filename 不能为空')
  }
  if (!/\.pdf$/i.test(sourceName)) {
    const dot = sourceName.lastIndexOf('.')
    const rawExt = dot >= 0 ? sourceName.slice(dot).toLowerCase() : ''
    throw new ReaderServiceError(
      'unsupported-format',
      `不支持的文件类型「${rawExt || '无扩展名'}」，PDF 导入仅支持 .pdf`,
    )
  }
  return sourceName
}

/** Selectable request body for `ReaderService.importPdf`: a web stream, async iterable, or bytes. */
export interface ImportPdfInput {
  filename: string
  body: PdfByteSource | null
  signal?: AbortSignal
}

const PDF_HEADER_SCAN_BYTES = 1024
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii')

function pdfHeadBytes(chunks: readonly Uint8Array[]): Buffer {
  const out = Buffer.allocUnsafe(PDF_HEADER_SCAN_BYTES)
  let written = 0
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, PDF_HEADER_SCAN_BYTES - written)
    if (take <= 0) break
    out.set(chunk.subarray(0, take), written)
    written += take
  }
  return out.subarray(0, written)
}

function ensurePdfMagic(head: Uint8Array): void {
  const slice = Buffer.from(head.buffer, head.byteOffset, head.byteLength)
  if (slice.indexOf(PDF_MAGIC) < 0) {
    throw new ReaderServiceError('pdf-invalid', '不是有效的 PDF 文件（缺少 %PDF- 文件头）')
  }
}

/**
 * Pass upload chunks through while verifying the PDF header in the first
 * 1024 bytes. At most 1024 bytes are held back until the header is decided.
 */
async function* validatePdfUpload(body: PdfByteSource, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const buffered: Uint8Array[] = []
  let bufferedBytes = 0
  let decided = false
  const iterator = byteChunks(body, signal)[Symbol.asyncIterator]()
  try {
    while (true) {
      const next = await nextUploadChunk(iterator, signal)
      if (next.done === true) break
      const chunk = next.value
      if (decided) {
        yield chunk
        continue
      }
      buffered.push(chunk)
      bufferedBytes += chunk.byteLength
      if (bufferedBytes >= PDF_HEADER_SCAN_BYTES) {
        ensurePdfMagic(pdfHeadBytes(buffered))
        decided = true
        for (const part of buffered) yield part
        buffered.length = 0
      }
    }
    if (!decided) {
      if (bufferedBytes === 0) throw new ReaderServiceError('import-empty', '文件内容为空')
      ensurePdfMagic(pdfHeadBytes(buffered))
      for (const part of buffered) yield part
    }
  } finally {
    // Do not block an abort on a stalled source; byteChunks cancels a web stream via the signal.
    void iterator.return?.(undefined).catch(() => undefined)
  }
}

/** Await the next upload chunk, but stop promptly when the request signal aborts mid-stream. */
function nextUploadChunk(
  iterator: AsyncIterator<Uint8Array>,
  signal?: AbortSignal,
): Promise<IteratorResult<Uint8Array>> {
  if (signal === undefined) return iterator.next()
  if (signal.aborted) {
    return Promise.reject(new ReaderServiceError('import-aborted', 'PDF 上传已取消'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      reject(new ReaderServiceError('import-aborted', 'PDF 上传已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    iterator.next().then(
      result => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        resolve(result)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        if (settled) return
        settled = true
        reject(error)
      },
    )
  })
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

  /** Load persisted state. Safe to call repeatedly. */
  async init(): Promise<void> {
    await this.store.load()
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
    if (book.format === 'pdf') {
      const pageCount = pageCountOf(book)
      if (pageCount <= 0) return base
      const pageIndex = Math.min(Math.max(state.pageIndex, 0), pageCount - 1)
      return {
        ...base,
        pageIndex,
        pageCount,
        chapterIndex: null,
        chapterTitle: book.title || '',
        progress: (pageIndex + 1) / pageCount,
      }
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
    if (book.pages.length === 0) {
      if (book.format === 'pdf') throwPdfNoText()
      throw new ReaderServiceError('book-corrupt', '当前书籍没有任何页面')
    }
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
      let parsed: ParsedBook
      try {
        parsed = await parseBook({ id: bookId, sourceName, addedAt, format, data: bytes, charsPerPage: this.charsPerPage })
      } catch (error) {
        if (error instanceof ReaderServiceError) throw error
        const shape = errorShape(error, 'parse-error')
        throw new ReaderServiceError(shape.code, `导入失败：${shape.message}`)
      }
      const { book, assets } = parsed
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
        // Book metadata first, then its asset bytes, source copy, and finally the committed state.
        // Any failure removes everything already written for this id; state.json was not touched yet.
        await this.store.putBook(book)
        await this.store.putAssets(bookId, assets)
        await this.store.putSource(bookId, ext, bytes)
        await this.store.commit(next)
      } catch (error) {
        await this.store.removeBookFiles(bookId).catch(() => undefined)
        throw new ReaderServiceError('storage-error', `保存书籍失败：${errorShape(error).message}`)
      }
      return { book: { ...summary }, snapshot: await this.snapshotOf(next) }
    })
  }

  private normalizePdfUploadError(error: unknown, signal?: AbortSignal): never {
    if (error instanceof ReaderServiceError) throw error
    const name = error instanceof Error ? error.name : ''
    if (signal?.aborted === true || name === 'AbortError') {
      throw new ReaderServiceError('import-aborted', 'PDF 上传已取消')
    }
    const code = (error as { code?: unknown } | null)?.code
    const filesystemCodes = new Set([
      'EACCES', 'EDQUOT', 'EIO', 'EMFILE', 'ENAMETOOLONG', 'ENFILE', 'ENOENT', 'ENOSPC', 'EROFS',
    ])
    if (typeof code === 'string' && filesystemCodes.has(code)) {
      throw new ReaderServiceError('storage-error', `保存 PDF 上传内容失败：${errorShape(error, 'storage-error').message}`)
    }
    throw new ReaderServiceError('import-failed', `PDF 上传失败：${errorShape(error, 'import-failed').message}`)
  }

  /**
   * Stream one uploaded PDF into the reader data directory, extract metadata
   * with pdfjs-dist, and commit it as a fixed-layout book. The upload is never
   * buffered as a whole in this service and there is no product file-size cap.
   * Any failure (invalid/encrypted PDF, aborted upload, storage error) removes
   * the temporary file and leaves state untouched.
   */
  async importPdf(input: ImportPdfInput): Promise<{ book: BookSummary; snapshot: ReaderSnapshot }> {
    const sourceName = parsePdfImportFilename(input?.filename)
    if (input?.body === null || input?.body === undefined) {
      throw new ReaderServiceError('import-empty', '文件内容为空')
    }
    let tempPath: string | null = null
    try {
      let uploaded: { tempPath: string; bytes: number }
      try {
        uploaded = await this.store.writePdfTempStream(validatePdfUpload(input.body, input.signal), {
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        this.normalizePdfUploadError(error, input.signal)
      }
      tempPath = uploaded.tempPath
      let metadata: ExtractedPdfMetadata
      try {
        metadata = await extractPdfMetadata(tempPath)
      } catch (error) {
        if (error instanceof ReaderServiceError) throw error
        throw new ReaderServiceError('pdf-invalid', `无法解析 PDF 文件：${errorShape(error, 'pdf-invalid').message}`)
      }
      const pdf: PdfMetadata = {
        pageCount: metadata.pageCount,
        outline: metadata.outline,
        ...(metadata.outlineTruncated === true ? { outlineTruncated: true } : {}),
      }
      const fallbackTitle = sourceName.replace(/\.pdf$/i, '').trim().slice(0, PDF_LIMITS.maxTitleChars) || 'PDF'
      const title = metadata.title ?? fallbackTitle
      const author = metadata.author
      const pathBeforeCommit = tempPath
      return await this.mutate(async state => {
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
        const book: Book = {
          schemaVersion: 1,
          id: bookId,
          title,
          ...(author === undefined ? {} : { author }),
          format: 'pdf',
          sourceName,
          addedAt,
          chapters: [],
          toc: [],
          pages: [],
          totalChars: 0,
          pdf,
        }
        const summary = summarize(book)
        summary.id = bookId
        summary.sourceName = sourceName
        summary.addedAt = addedAt
        const hasActive = state.activeBookId !== null && state.books.some(entry => entry.id === state.activeBookId)
        const next: PersistedState = {
          ...state,
          books: [...state.books, summary],
          ...(hasActive ? {} : { activeBookId: bookId, pageIndex: 0 }),
          revision: state.revision + 1,
        }
        try {
          // Source PDF first (atomic rename from the upload temp), then its small Book JSON, then state.
          // Any failure removes everything already written for this id; state.json was not touched yet.
          await this.store.commitPdfSource(bookId, pathBeforeCommit)
          tempPath = null
          await this.store.putBook(book)
          await this.store.commit(next)
        } catch (error) {
          await this.store.removeBookFiles(bookId).catch(() => undefined)
          throw new ReaderServiceError('storage-error', `保存 PDF 书籍失败：${errorShape(error).message}`)
        }
        return { book: { ...summary }, snapshot: await this.snapshotOf(next) }
      })
    } finally {
      if (tempPath !== null) await this.store.discardTempSource(tempPath).catch(() => undefined)
    }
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

  /** Bounded PDF metadata (page count + outline) for one PDF book. */
  async getPdfMeta(bookId?: string): Promise<{
    bookId: string
    title: string
    pageCount: number
    outline: PdfOutlineEntry[]
    outlineTruncated?: boolean
  }> {
    return this.read(async state => {
      const id = this.resolveBookId(state, bookId)
      const book = await this.store.getBook(id)
      if (book.format !== 'pdf' || book.pdf === undefined) {
        throw new ReaderServiceError('not-pdf-book', `书籍 ${id} 不是 PDF`)
      }
      return {
        bookId: id,
        title: book.title,
        pageCount: book.pdf.pageCount,
        outline: book.pdf.outline.map(entry => ({ ...entry })),
        ...(book.pdf.outlineTruncated === true ? { outlineTruncated: true } : {}),
      }
    })
  }

  /**
   * Size of one tracked PDF book's stored source. Unknown ids, non-PDF books
   * and missing/empty source files all resolve to undefined (the route answers 404).
   */
  async getPdfSourceInfo(bookId: string): Promise<{ bookId: string; size: number } | undefined> {
    if (!isValidBookId(bookId)) return undefined
    return this.read(async state => {
      if (!state.books.some(entry => entry.id === bookId)) return undefined
      let book: Book
      try {
        book = await this.store.getBook(bookId)
      } catch (error) {
        if (error instanceof ReaderServiceError && (error.code === 'book-not-found' || error.code === 'book-corrupt')) {
          return undefined
        }
        throw error
      }
      if (book.format !== 'pdf' || book.pdf === undefined) return undefined
      const info = await this.store.statPdfSource(bookId)
      if (info === undefined) return undefined
      return { bookId, size: info.size }
    })
  }

  /**
   * Open an inclusive byte range `[start, end]` of a tracked PDF book's source
   * as a web ReadableStream. The route has already parsed and clamped the range.
   */
  async getPdfRange(bookId: string, start: number, end: number): Promise<ReadableStream<Uint8Array>> {
    if (!isValidBookId(bookId) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new ReaderServiceError('range-not-satisfiable', '无效的字节范围')
    }
    await this.read(async state => {
      const summary = state.books.find(entry => entry.id === bookId)
      if (summary === undefined || summary.format !== 'pdf') {
        throw new ReaderServiceError('pdf-not-found', 'PDF 文件不存在')
      }
    })
    try {
      return await this.store.createPdfReadStream(bookId, start, end)
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new ReaderServiceError('pdf-not-found', 'PDF 文件不存在')
      }
      throw new ReaderServiceError('storage-error', `无法读取 PDF 文件：${errorShape(error).message}`)
    }
  }

  /**
   * Resolve one image asset of a known book for the static asset route.
   * The id must be listed in `book.assets`; bytes are read from the store's own
   * asset directory, never from a caller-supplied path. Unknown or malformed
   * books/assets resolve to undefined (the route answers 404).
   */
  async getAsset(bookId: string, assetId: string): Promise<{ asset: BookAsset; bytes: Uint8Array } | undefined> {
    if (!isValidBookId(bookId) || !isValidAssetId(assetId)) return undefined
    return this.read(async state => {
      if (!state.books.some(book => book.id === bookId)) return undefined
      let book: Book
      try {
        book = await this.store.getBook(bookId)
      } catch (error) {
        if (error instanceof ReaderServiceError && error.code === 'book-not-found') return undefined
        throw error
      }
      // Books imported before image support have no `assets` field at all.
      const asset = (book.assets ?? []).find(item => item.id === assetId)
      if (asset === undefined) return undefined
      const bytes = await this.store.readAsset(bookId, assetId)
      if (bytes === undefined) return undefined
      return { asset: { ...asset }, bytes }
    })
  }

  async openBook(bookId: string): Promise<ReaderSnapshot> {
    return this.mutate(async state => {
      if (typeof bookId !== 'string' || bookId.trim().length === 0) {
        throw new ReaderServiceError('book-not-found', 'bookId 不能为空')
      }
      const id = this.resolveBookId(state, bookId)
      const book = await this.store.getBook(id)
      if (pageCountOf(book) === 0) throw new ReaderServiceError('book-corrupt', `书籍 ${id} 没有任何页面`)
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
      if (state.activeBookId === null) {
        throw new ReaderServiceError('no-active-book', '当前没有打开的书；请先导入或打开一本书。')
      }
      const activeBook = await this.store.getBook(state.activeBookId)
      if (activeBook.format === 'pdf') {
        const pdfPageCount = pageCountOf(activeBook)
        if (pdfPageCount <= 0) throw new ReaderServiceError('book-corrupt', '当前 PDF 没有任何页面')
        if (pageIndex < 0 || pageIndex >= pdfPageCount) {
          throw new ReaderServiceError('page-invalid', `页码 ${pageIndex} 超出范围：有效页码为 0–${pdfPageCount - 1}`)
        }
        if (pageIndex === state.pageIndex) {
          return { snapshot: await this.snapshotOf(state) }
        }
        const oldPageIndex = state.pageIndex
        // Persist the new position first so a slow or failing sync never rolls it back.
        // Non-sync moves keep the previous lastSync record, matching the text-book behavior.
        const moved: PersistedState = { ...state, pageIndex, revision: state.revision + 1 }
        await this.store.commit(moved)

        const shouldSync = moved.mode === 'sync'
          && reason === 'next'
          && pageIndex === oldPageIndex + 1
          && moved.sessionId !== null
        if (!shouldSync) {
          return { snapshot: await this.snapshotOf(moved) }
        }

        // Fixed-layout PDF sync: send the target page metadata only, never text or an image.
        const sessionId = moved.sessionId as string
        let record: PersistedState['lastSync']
        try {
          const prompt = buildPdfSyncPrompt({
            bookId: activeBook.id,
            bookTitle: activeBook.title,
            pageIndex,
            pageCount: pdfPageCount,
          })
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
      }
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
    input: ReaderRangeInput & { color?: HighlightColor },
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
    // Only highlights carry a color. Reject anything outside the five presets.
    const color = kind === 'highlight' ? highlightColorOf(input.color) : undefined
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
        ...(color === undefined ? {} : { color }),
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

  async addHighlight(input: ReaderRangeInput & { color?: HighlightColor }): Promise<{ highlight: ReadingReference; snapshot: ReaderSnapshot }> {
    const whitelisted: ReaderRangeInput & { color?: HighlightColor } = {
      ...(typeof input?.bookId === 'string' ? { bookId: input.bookId } : {}),
      chapterIndex: input?.chapterIndex,
      start: input?.start,
      end: input?.end,
      ...(input?.color === undefined ? {} : { color: input.color }),
    }
    const result = await this.addAnnotation('highlight', whitelisted)
    return { highlight: result.reference, snapshot: result.snapshot }
  }

  /** Recolor one existing highlight. Unknown IDs and non-preset colors are rejected. */
  async setHighlightColor(input: { id: string; color: HighlightColor }): Promise<{ highlight: ReadingReference; snapshot: ReaderSnapshot }> {
    if (typeof input?.id !== 'string' || input.id.length === 0) {
      throw new ReaderServiceError('highlight-not-found', '高亮 ID 不能为空')
    }
    const color = highlightColorOf(input?.color)
    return this.mutate(async state => {
      const index = state.highlights.findIndex(ref => ref.id === input.id)
      if (index < 0) {
        throw new ReaderServiceError('highlight-not-found', `高亮不存在：${input.id}`)
      }
      const existing = state.highlights[index]!
      if ((existing.color ?? DEFAULT_HIGHLIGHT_COLOR) === color) {
        return { highlight: { ...existing, color }, snapshot: await this.snapshotOf(state) }
      }
      const updated: ReadingReference = { ...existing, color }
      const highlights = state.highlights.map((ref, at) => (at === index ? updated : ref))
      const next: PersistedState = { ...state, highlights, revision: state.revision + 1 }
      await this.store.commit(next)
      return { highlight: { ...updated }, snapshot: await this.snapshotOf(next) }
    })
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
      let activeBook: Book | null = null
      if (state.activeBookId !== null) {
        try {
          activeBook = await this.store.getBook(state.activeBookId)
        } catch {
          activeBook = null
        }
      }
      const isPdf = activeBook !== null && activeBook.format === 'pdf'
      let selected: ReadingReference[] = []
      let prompt: string

      if (isPdf) {
        const book = activeBook as Book
        const pdfPageCount = pageCountOf(book)
        if (pdfPageCount <= 0) throw new ReaderServiceError('book-corrupt', '当前 PDF 没有任何页面')
        // PDF is fixed-layout: metadata only. Pending text quotes stay untouched.
        const pageIndex = Math.min(Math.max(state.pageIndex, 0), pdfPageCount - 1)
        prompt = buildPdfChatPrompt({
          bookId: book.id,
          bookTitle: book.title,
          pageIndex,
          pageCount: pdfPageCount,
          userText: text,
        })
      } else {
        const pending = state.pendingReferences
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
        let activeBookForPrompt: Book | null = null
        let activePage: ReaderPageDetail | null = null
        if (state.activeBookId !== null) {
          try {
            const { book, pageIndex } = await this.requireActiveBook(state)
            activeBookForPrompt = book
            activePage = pageDetailOf(book, pageIndex)
          } catch {
            activeBookForPrompt = null
            activePage = null
          }
        }
        prompt = buildChatPrompt({
          snapshot: snapshotBefore,
          book: activeBookForPrompt,
          page: activePage,
          references: promptReferences,
          userText: text,
        })
      }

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
        const shape = errorShape(error)
        throw new ReaderServiceError('send-failed', `发送消息失败：${shape.message}`)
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

  async agentState(): Promise<{ snapshot: ReaderSnapshot; currentPage?: ReaderPageDetail }> {
    return this.read(async state => {
      const snapshot = await this.snapshotOf(state)
      if (state.activeBookId === null) return { snapshot }
      try {
        const book = await this.store.getBook(state.activeBookId)
        // Fixed-layout PDFs have no page text; the snapshot carries page metadata only.
        if (book.format === 'pdf') return { snapshot }
        const { pageIndex } = await this.requireActiveBook(state)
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
      if (book.format === 'pdf') {
        // Existing TocEntry shape for PDF outlines: no text chapters (chapterIndex -1)
        // and the resolved pageIndex; unresolved entries keep pageIndex -1.
        const toc = (book.pdf?.outline ?? []).map((entry, index) => ({
          id: pdfOutlineTocId(index),
          title: entry.title,
          level: entry.level,
          chapterIndex: -1,
          offset: 0,
          pageIndex: entry.pageIndex,
        }))
        return { bookId: id, title: book.title, toc }
      }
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
      if (book.format === 'pdf') throwPdfNoText()
      return chapterSliceOf(book, chapterIndex, offset, limit)
    })
  }

  async readPage(input: { bookId?: string; pageIndex?: number } = {}): Promise<{ snapshot: ReaderSnapshot; page: ReaderReadablePage }> {
    let requestedPage: number | undefined
    if (input?.pageIndex !== undefined && input.pageIndex !== null) {
      if (!isInt(input.pageIndex)) throw new ReaderServiceError('invalid-argument', 'pageIndex 必须是整数')
      requestedPage = input.pageIndex
    }
    return this.read(async state => {
      const id = this.resolveBookId(state, input?.bookId)
      const book = await this.store.getBook(id)
      if (book.format === 'pdf') {
        const pdfPageCount = pageCountOf(book)
        if (pdfPageCount <= 0) throw new ReaderServiceError('book-corrupt', `书籍 ${id} 没有任何页面`)
        const pageIndex = requestedPage === undefined
          ? (id === state.activeBookId ? Math.min(Math.max(state.pageIndex, 0), pdfPageCount - 1) : 0)
          : requestedPage
        if (pageIndex < 0 || pageIndex >= pdfPageCount) {
          throw new ReaderServiceError('page-invalid', `页码 ${pageIndex} 超出范围：有效页码为 0–${pdfPageCount - 1}`)
        }
        const extracted = await extractPdfPageText(this.store.pdfSourcePath(id), pageIndex)
        const snapshot = await this.snapshotOf(state)
        return {
          snapshot,
          page: {
            format: 'pdf',
            bookId: id,
            bookTitle: book.title,
            pageIndex,
            pageCount: pdfPageCount,
            progress: (pageIndex + 1) / pdfPageCount,
            ...extracted,
            ...(extracted.hasTextLayer
              ? {}
              : { note: '该页没有可提取的文本层（可能是扫描页或纯图像页）；本插件不做 OCR。' }),
          },
        }
      }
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
      if (book.format === 'pdf') throwPdfNoText()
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
      if (book.format === 'pdf') throwPdfNoText()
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
      if (book.format === 'pdf') {
        const pdfPageCount = pageCountOf(book)
        if (pdfPageCount <= 0) throw new ReaderServiceError('book-corrupt', `书籍 ${targetBookId} 没有任何页面`)
        let targetPage: number
        if (pageIndex !== undefined) {
          targetPage = pageIndex
        } else if (tocId !== undefined) {
          const outline = book.pdf?.outline ?? []
          const outlineIndex = pdfOutlineIndex(tocId)
          const entry = outlineIndex === undefined ? undefined : outline[outlineIndex]
          if (entry === undefined) {
            throw new ReaderServiceError('location-invalid', `PDF 目录项不存在：${tocId}（请使用 reader_get_toc 返回的 id）`)
          }
          if (entry.pageIndex < 0) {
            throw new ReaderServiceError('location-invalid', `该 PDF 目录项没有可定位的页码：${tocId}`)
          }
          targetPage = entry.pageIndex
        } else {
          // chapterIndex / offset describe text positions that a fixed-layout PDF does not have.
          throwPdfNoText()
        }
        if (!isInt(targetPage) || targetPage < 0 || targetPage >= pdfPageCount) {
          throw new ReaderServiceError('page-invalid', `定位结果页码 ${targetPage} 超出范围：有效页码为 0–${pdfPageCount - 1}`)
        }
        const pdfPage = pdfPageDetail(book, targetPage)
        const pdfChanged = state.activeBookId !== targetBookId || state.pageIndex !== targetPage
        if (!pdfChanged) {
          return { snapshot: await this.snapshotOf(state), page: pdfPage }
        }
        const next: PersistedState = {
          ...state,
          activeBookId: targetBookId,
          pageIndex: targetPage,
          revision: state.revision + 1,
        }
        await this.store.commit(next)
        return { snapshot: await this.snapshotOf(next), page: pdfPage }
      }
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
      if (state.activeBookId === null) {
        throw new ReaderServiceError('no-active-book', '当前没有打开的书；请先导入或打开一本书。')
      }
      const activeBook = await this.store.getBook(state.activeBookId)
      if (activeBook.format === 'pdf') {
        const pdfPageCount = pageCountOf(activeBook)
        if (pdfPageCount <= 0) throw new ReaderServiceError('book-corrupt', '当前 PDF 没有任何页面')
        const current = Math.min(Math.max(state.pageIndex, 0), pdfPageCount - 1)
        const target = direction === 'next' ? Math.min(current + 1, pdfPageCount - 1) : Math.max(current - 1, 0)
        if (target === current) {
          return {
            snapshot: await this.snapshotOf(state),
            page: pdfPageDetail(activeBook, current),
            moved: false,
            message: direction === 'next' ? '已经是最后一页，页码保持不变。' : '已经是第一页，页码保持不变。',
          }
        }
        const next: PersistedState = { ...state, pageIndex: target, revision: state.revision + 1 }
        await this.store.commit(next)
        return {
          snapshot: await this.snapshotOf(next),
          page: pdfPageDetail(activeBook, target),
          moved: true,
        }
      }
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
      // Fixed-layout PDFs have no text quotes or highlights; never surface text
      // annotations from other books as if they belonged to the PDF being read.
      const targetId = filterId ?? state.activeBookId ?? undefined
      const targetFormat = targetId === undefined ? undefined : state.books.find(book => book.id === targetId)?.format
      if (targetFormat === 'pdf') {
        return { activeBookId: state.activeBookId, pendingReferences: [], highlights: [] }
      }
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
