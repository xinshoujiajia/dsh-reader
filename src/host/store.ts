/**
 * Durable reader storage.
 *
 * Layout under `dataDir`:
 *   state.json                     reader state and library summaries
 *   books/<bookId>.json            complete Book JSON
 *   books/<bookId>.assets/<id>     binary image assets referenced by the Book
 *   books/<bookId>.source.<ext>    original imported bytes (audit / re-import)
 *   workspace/                     cwd for sessions created by the reader
 *
 * All writes replace the target through a temp file + rename. Mutations are
 * serialized through one internal promise chain so concurrent RPCs cannot
 * overwrite each other.
 */
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { Book, BookSummary, HighlightColor, ReadingMode, ReadingReference, SyncRecord } from '../shared/contracts.ts'
import { DEFAULT_HIGHLIGHT_COLOR, HIGHLIGHT_COLORS } from '../shared/contracts.ts'
import { ASSET_ID_PATTERN, type ExtractedAsset } from './core-adapter.ts'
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

export type BookSourceExt = 'md' | 'markdown' | 'epub' | 'pdf'

/** Raw bytes accepted by the streaming PDF import: a web stream, any async iterable, or a byte view. */
export type PdfByteSource = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | Iterable<Uint8Array>

const PDF_TEMP_PATTERN = /^\.import-\d+-\d+-[a-z0-9]+\.pdf\.tmp$/

function asBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk)
  throw new ReaderServiceError('import-failed', 'PDF 上传流返回了非字节数据')
}

/**
 * Normalize any supported byte source into an async generator of non-empty
 * Uint8Array chunks. Cancelling/returning early cancels a web ReadableStream.
 */
export async function* byteChunks(source: PdfByteSource, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) {
    if (source.byteLength > 0) yield source
    return
  }
  const asyncIterable = source as AsyncIterable<unknown>
  if (typeof asyncIterable[Symbol.asyncIterator] === 'function') {
    for await (const chunk of asyncIterable) {
      const bytes = asBytes(chunk)
      if (bytes.byteLength > 0) yield bytes
    }
    return
  }
  const syncIterable = source as Iterable<unknown>
  if (typeof syncIterable[Symbol.iterator] === 'function') {
    for (const chunk of syncIterable) {
      const bytes = asBytes(chunk)
      if (bytes.byteLength > 0) yield bytes
    }
    return
  }
  const reader = (source as ReadableStream<unknown>).getReader()
  let finished = false
  // A pending ReadableStream read() does not observe an AbortSignal by itself;
  // cancelling the reader resolves it so an aborted upload stops promptly.
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  if (signal !== undefined) {
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        finished = true
        return
      }
      const bytes = asBytes(value)
      if (bytes.byteLength > 0) yield bytes
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (!finished) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

const BOOK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

export function isValidBookId(value: unknown): value is string {
  return typeof value === 'string' && BOOK_ID_PATTERN.test(value)
}

/** Validate an opaque asset id used as a single filename segment under `books/<bookId>.assets/`. */
export function isValidAssetId(value: unknown): value is string {
  return typeof value === 'string' && ASSET_ID_PATTERN.test(value)
}

function assertSafeBookId(bookId: string): asserts bookId is string {
  if (!isValidBookId(bookId)) {
    throw new ReaderServiceError('book-not-found', `书籍不存在：${String(bookId)}`)
  }
}

function assertSafeAssetId(assetId: string): asserts assetId is string {
  if (!isValidAssetId(assetId)) {
    throw new ReaderServiceError('asset-not-found', `图片资产不存在：${String(assetId)}`)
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
  // States written before colored highlights existed simply lack `color`; load them as yellow.
  const color: HighlightColor = typeof value.color === 'string' && (HIGHLIGHT_COLORS as readonly string[]).includes(value.color)
    ? value.color as HighlightColor
    : DEFAULT_HIGHLIGHT_COLOR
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
    ...(kind === 'highlight' ? { color } : {}),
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
  if (value.format !== 'epub' && value.format !== 'markdown' && value.format !== 'pdf') return undefined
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

  /** Absolute path of a stored PDF source file. */
  pdfSourcePath(bookId: string): string {
    assertSafeBookId(bookId)
    return path.join(this.booksDir, `${bookId}.source.pdf`)
  }

  private assertOwnTempPath(tempPath: string): string {
    const resolved = path.resolve(tempPath)
    if (path.dirname(resolved) !== this.booksDir || !PDF_TEMP_PATTERN.test(path.basename(resolved))) {
      throw new ReaderServiceError('storage-error', '无效的 PDF 临时文件路径')
    }
    return resolved
  }

  /**
   * Stream upload bytes into a private temporary file under `books/` with
   * write backpressure. There is no byte cap here. On any failure (including
   * an aborted signal) the partial temp file is removed and the error is
   * rethrown for the service to classify.
   */
  async writePdfTempStream(source: PdfByteSource, options: { signal?: AbortSignal } = {}): Promise<{ tempPath: string; bytes: number }> {
    await mkdir(this.booksDir, { recursive: true })
    const tempPath = path.join(
      this.booksDir,
      `.import-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.pdf.tmp`,
    )
    let handle: FileHandle | null = null
    let bytes = 0
    try {
      handle = await open(tempPath, 'wx')
      for await (const chunk of byteChunks(source, options.signal)) {
        if (options.signal?.aborted) {
          throw new ReaderServiceError('import-aborted', 'PDF 上传已取消')
        }
        let offset = 0
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset)
          if (!(bytesWritten > 0)) throw new Error('写入 PDF 临时文件失败')
          offset += bytesWritten
        }
        bytes += chunk.byteLength
      }
      if (options.signal?.aborted) {
        throw new ReaderServiceError('import-aborted', 'PDF 上传已取消')
      }
      await handle.close()
      handle = null
      return { tempPath, bytes }
    } catch (error) {
      if (handle !== null) await handle.close().catch(() => undefined)
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  /** Atomically move a completed upload temp file to `books/<bookId>.source.pdf`. */
  async commitPdfSource(bookId: string, tempPath: string): Promise<void> {
    assertSafeBookId(bookId)
    const resolved = this.assertOwnTempPath(tempPath)
    await rename(resolved, this.pdfSourcePath(bookId))
  }

  /** Best-effort removal of a temp upload file; paths outside the store's temp pattern are ignored. */
  async discardTempSource(tempPath: string): Promise<void> {
    let resolved: string
    try {
      resolved = this.assertOwnTempPath(tempPath)
    } catch {
      return
    }
    await rm(resolved, { force: true }).catch(() => undefined)
  }

  /** Size of the stored PDF source, or undefined when it is missing/empty. */
  async statPdfSource(bookId: string): Promise<{ size: number } | undefined> {
    if (!isValidBookId(bookId)) return undefined
    try {
      const info = await stat(this.pdfSourcePath(bookId))
      if (!info.isFile() || info.size <= 0) return undefined
      return { size: info.size }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw new ReaderServiceError('storage-error', `无法读取 PDF 源文件：${String(error)}`)
    }
  }

  /**
   * Open an inclusive byte range `[start, end]` of the stored PDF as a web
   * ReadableStream. The file handle is opened before returning, so a missing
   * file rejects here rather than surfacing as a stream error after headers.
   */
  async createPdfReadStream(bookId: string, start: number, end: number): Promise<ReadableStream<Uint8Array>> {
    assertSafeBookId(bookId)
    const handle = await open(this.pdfSourcePath(bookId), 'r')
    try {
      const stream = handle.createReadStream({ start, end, autoClose: true })
      return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
    } catch (error) {
      await handle.close().catch(() => undefined)
      throw error
    }
  }

  /** Directory holding the binary image assets of one book. */
  assetsDirFor(bookId: string): string {
    assertSafeBookId(bookId)
    return path.join(this.booksDir, `${bookId}.assets`)
  }

  /** Path of one asset file. Both ids are validated as single filename segments, never joined raw. */
  assetPath(bookId: string, assetId: string): string {
    assertSafeBookId(bookId)
    assertSafeAssetId(assetId)
    return path.join(this.assetsDirFor(bookId), assetId)
  }

  /**
   * Persist the extracted asset bytes under `books/<bookId>.assets/<assetId>`.
   * Every id is validated before anything is written; an empty asset list never
   * creates the directory. Each file is written through the atomic temp+rename path.
   */
  async putAssets(bookId: string, assets: ExtractedAsset[]): Promise<void> {
    assertSafeBookId(bookId)
    if (!Array.isArray(assets) || assets.length === 0) return
    const seen = new Set<string>()
    for (const asset of assets) {
      if (asset === null || typeof asset !== 'object' || !isValidAssetId(asset.id)) {
        throw new ReaderServiceError('storage-error', `无效的图片资产 ID：${String((asset as { id?: unknown } | null)?.id)}`)
      }
      if (seen.has(asset.id)) {
        throw new ReaderServiceError('storage-error', `重复的图片资产 ID：${asset.id}`)
      }
      if (!(asset.data instanceof Uint8Array)) {
        throw new ReaderServiceError('storage-error', `图片资产 ${asset.id} 的数据无效`)
      }
      seen.add(asset.id)
    }
    const dir = this.assetsDirFor(bookId)
    await mkdir(dir, { recursive: true })
    for (const asset of assets) {
      await writeAtomic(path.join(dir, asset.id), asset.data)
    }
  }

  /**
   * Read one stored asset. Malformed ids and a missing file resolve to undefined;
   * other filesystem failures surface as `storage-error`.
   */
  async readAsset(bookId: string, assetId: string): Promise<Uint8Array | undefined> {
    if (!isValidBookId(bookId) || !isValidAssetId(assetId)) return undefined
    let data: Buffer
    try {
      data = await readFile(this.assetPath(bookId, assetId))
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
      throw new ReaderServiceError('storage-error', `无法读取图片资产：${String(error)}`)
    }
    return new Uint8Array(data)
  }

  evictBook(bookId: string): void {
    this.bookCache.delete(bookId)
  }

  /** Remove the book JSON, its asset directory, and every stored source copy. Missing files are ignored. */
  async removeBookFiles(bookId: string): Promise<void> {
    if (!isValidBookId(bookId)) return
    this.bookCache.delete(bookId)
    await rm(path.join(this.booksDir, `${bookId}.json`), { force: true }).catch(() => undefined)
    await rm(path.join(this.booksDir, `${bookId}.assets`), { recursive: true, force: true }).catch(() => undefined)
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
