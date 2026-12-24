/**
 * Authenticated same-origin reader routes:
 *   POST     `/api/reader.rpc`    JSON RPC envelope
 *   GET/HEAD `/api/reader.asset`  stored image bytes by `?bookId=&assetId=`
 *   GET/HEAD `/api/reader.pdfjs`  allowlisted PDF.js runtime asset by `?path=`
 *   POST     `/api/reader.import-pdf?filename=...`  streamed PDF upload
 *   GET/HEAD `/api/reader.pdf`    stored PDF source with byte-range support by `?bookId=`
 *
 * The DSH Connection bridge admits only the owner peer on exact routes and
 * hands this handler a standard Fetch Request. Payloads are JSON RPC:
 * `{ op, ...args }` -> `{ ok: true, value }` or `{ ok: false, error }`.
 * Non-2xx statuses are reserved for transport/JSON protocol failures.
 */
import {
  READER_ASSET_PATH,
  READER_IMPORT_PDF_PATH,
  READER_LIMITS,
  READER_PDF_PATH,
  READER_PDFJS_PATH,
  READER_RPC_PATH,
} from '../shared/contracts.ts'
import type { BookAsset, HighlightColor, PdfPageImage } from '../shared/contracts.ts'
import { normalizeImageMediaType } from './core-adapter.ts'
import { ReaderServiceError, errorShape, isReaderServiceError } from './errors.ts'
import { validatePdfPageImage } from './pdf-image.ts'
import { parseByteRange } from './pdf-range.ts'
import { handlePdfjsRequest, resolvePdfjsAssetsDir } from './pdfjs-assets.ts'
import type { ReaderService } from './service.ts'
import { isRecord } from './session-bridge.ts'
import { isValidAssetId, isValidBookId } from './store.ts'

/** JSON envelope headroom over the largest permitted base64 payload. */
const MAX_RPC_BODY_BYTES = Math.ceil((READER_LIMITS.maxImportBytes * 4) / 3) + 2 * 1024 * 1024

type Body = Record<string, unknown>

function protocolError(status: number, code: string, message: string): Response {
  return Response.json({ ok: false, error: { code, message } }, { status })
}

function invalid(message: string): never {
  throw new ReaderServiceError('invalid-request', message)
}

function requiredString(body: Body, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.length === 0) invalid(`${key} 必须是非空字符串`)
  return value
}

function optionalString(body: Body, key: string): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) invalid(`${key} 必须是非空字符串`)
  return value
}

function requiredInt(body: Body, key: string): number {
  const value = body[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid(`${key} 必须是整数`)
  return value
}

function optionalStringArray(body: Body, key: string): string[] | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) invalid(`${key} 必须是字符串数组`)
  return value as string[]
}

/** Optional `pageImage` object; structure is validated before it reaches the service. */
function optionalPageImage(body: Body): PdfPageImage | undefined {
  const value = body.pageImage
  if (value === undefined) return undefined
  return validatePdfPageImage(value)
}

function rangeInput(body: Body): { bookId?: string; chapterIndex: number; start: number; end: number } {
  // Deliberately whitelist position fields only: any client-supplied quote/text is ignored.
  const bookId = optionalString(body, 'bookId')
  return {
    ...(bookId === undefined ? {} : { bookId }),
    chapterIndex: requiredInt(body, 'chapterIndex'),
    start: requiredInt(body, 'start'),
    end: requiredInt(body, 'end'),
  }
}

async function dispatch(op: string, body: Body, service: ReaderService): Promise<unknown> {
  switch (op) {
    case 'bootstrap':
      return service.bootstrap()
    case 'getState': {
      const withChat = body.withChat
      if (withChat !== undefined && typeof withChat !== 'boolean') invalid('withChat 必须是布尔值')
      return service.getState(withChat === true)
    }
    case 'listSessions':
      return { sessions: await service.listSessions() }
    case 'bindSession': {
      const sessionId = body.sessionId
      if (sessionId !== null && typeof sessionId !== 'string') invalid('sessionId 必须是字符串或 null')
      return service.bindSession(sessionId)
    }
    case 'createSession': {
      const created = await service.createSession()
      return { snapshot: created.snapshot, chat: created.chat, sessions: created.sessions }
    }
    case 'importBook': {
      const filename = requiredString(body, 'filename')
      const dataBase64 = body.dataBase64
      if (typeof dataBase64 !== 'string') invalid('dataBase64 必须是字符串')
      // Fast decoded-size estimate before allocating or decoding anything.
      const compact = dataBase64.replace(/\s+/g, '')
      const estimated = Math.floor((compact.length * 3) / 4)
      if (estimated > READER_LIMITS.maxImportBytes + 2) {
        throw new ReaderServiceError(
          'import-too-large',
          `文件过大：解码后约 ${(estimated / 1024 / 1024).toFixed(1)} MB，上限为 ${READER_LIMITS.maxImportBytes / 1024 / 1024} MB`,
        )
      }
      return service.importBook({ filename, dataBase64 })
    }
    case 'deleteBook': {
      const snapshot = await service.deleteBook(requiredString(body, 'bookId'))
      return { snapshot }
    }
    case 'getBook': {
      const bookId = optionalString(body, 'bookId')
      return { book: await service.getBook(bookId) }
    }
    case 'openBook': {
      const snapshot = await service.openBook(requiredString(body, 'bookId'))
      return { snapshot }
    }
    case 'page': {
      const pageIndex = requiredInt(body, 'pageIndex')
      const reason = body.reason
      if (reason !== 'next' && reason !== 'prev' && reason !== 'jump') invalid('reason 必须是 "next"、"prev" 或 "jump"')
      const pageImage = optionalPageImage(body)
      return service.page({
        pageIndex,
        reason,
        ...(pageImage === undefined ? {} : { pageImage }),
      })
    }
    case 'setMode': {
      const mode = body.mode
      if (mode !== 'silent' && mode !== 'sync') invalid('mode 必须是 "silent" 或 "sync"')
      return { snapshot: await service.setMode(mode) }
    }
    case 'addReference':
      return service.addReference(rangeInput(body))
    case 'removeReference':
      return service.removeReference(requiredString(body, 'id'))
    case 'clearReferences':
      return service.clearReferences()
    case 'addHighlight':
      return service.addHighlight({
        ...rangeInput(body),
        ...(body.color === undefined ? {} : { color: body.color as HighlightColor }),
      })
    case 'setHighlightColor':
      return service.setHighlightColor({
        id: requiredString(body, 'id'),
        color: body.color as HighlightColor,
      })
    case 'removeHighlight':
      return service.removeHighlight(requiredString(body, 'id'))
    case 'sendMessage': {
      const text = requiredString(body, 'text')
      const referenceIds = optionalStringArray(body, 'referenceIds')
      const pageImage = optionalPageImage(body)
      return service.sendMessage({
        text,
        ...(referenceIds === undefined ? {} : { referenceIds }),
        ...(pageImage === undefined ? {} : { pageImage }),
      })
    }
    case 'cancelTurn':
      return service.cancelTurn()
    default:
      throw new ReaderServiceError('unknown-op', `未知操作：${op}`)
  }
}

/** Fetch handler for the reader RPC route. Exported for tests without a DSH server. */
export async function handleRpcRequest(request: Request, service: ReaderService): Promise<Response> {
  if (request.method !== 'POST') {
    return protocolError(405, 'method-not-allowed', '仅支持 POST 请求')
  }
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const length = Number(contentLength)
    if (Number.isFinite(length) && length > MAX_RPC_BODY_BYTES) {
      return protocolError(413, 'request-too-large', '请求体超过阅读器 RPC 的大小上限')
    }
  }
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return protocolError(400, 'invalid-json', '请求体不是有效的 JSON')
  }
  if (!isRecord(body)) {
    return protocolError(400, 'invalid-request', '请求体必须是 JSON 对象')
  }
  const op = body.op
  if (typeof op !== 'string' || op.length === 0) {
    return Response.json({ ok: false, error: { code: 'unknown-op', message: '缺少 op 字段' } })
  }
  try {
    const value = await dispatch(op, body, service)
    return Response.json({ ok: true, value })
  } catch (error) {
    return Response.json({ ok: false, error: errorShape(error) })
  }
}

/** Structure matches DSH's `ConnectionFetchRoute` without importing DSH runtime types. */
export interface ReaderFetchRoute {
  path: string
  methods: readonly ('GET' | 'HEAD' | 'POST')[]
  requestBody: 'buffered' | 'streaming'
  fetch: (request: Request) => Promise<Response>
}

export function createReaderRoute(service: ReaderService): ReaderFetchRoute {
  return {
    path: READER_RPC_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request: Request) => handleRpcRequest(request, service),
  }
}

/** Security headers shared by every asset response. Asset bytes are inert data, never a document. */
const ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "sandbox; default-src 'none'",
}

/** JSON error for the asset route. `head` keeps HEAD responses body-less as HTTP requires. */
function assetError(
  status: number,
  code: string,
  message: string,
  head: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const body = JSON.stringify({ ok: false, error: { code, message } })
  return new Response(head ? null : body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      // Never let a missing/failed asset be cached as immutable.
      'Cache-Control': 'no-store',
      ...ASSET_SECURITY_HEADERS,
      ...extraHeaders,
    },
  })
}

/**
 * Fetch handler for the asset route. Query parameters are only ever used as
 * opaque ids looked up through the service; they never become filesystem paths.
 * Unknown, malformed, or non-image assets all answer 404.
 */
export async function handleAssetRequest(request: Request, service: ReaderService): Promise<Response> {
  const method = request.method.toUpperCase()
  const head = method === 'HEAD'
  if (method !== 'GET' && !head) {
    return assetError(405, 'method-not-allowed', '仅支持 GET/HEAD 请求', false, { Allow: 'GET, HEAD' })
  }
  let url: URL
  try {
    url = new URL(request.url, 'http://localhost')
  } catch {
    return assetError(404, 'asset-not-found', '图片资产不存在', head)
  }
  const bookId = url.searchParams.get('bookId') ?? ''
  const assetId = url.searchParams.get('assetId') ?? ''
  // Validate both ids as single opaque segments before asking the service.
  if (!isValidBookId(bookId) || !isValidAssetId(assetId)) {
    return assetError(404, 'asset-not-found', '图片资产不存在', head)
  }
  let found: { asset: BookAsset; bytes: Uint8Array } | undefined
  try {
    found = await service.getAsset(bookId, assetId)
  } catch (error) {
    if (isReaderServiceError(error) && ['book-not-found', 'asset-not-found', 'not-found'].includes(error.code)) {
      return assetError(404, 'asset-not-found', '图片资产不存在', head)
    }
    // Never expose storage paths or internal failure details through a fetch response.
    return assetError(500, 'asset-unavailable', '图片资产暂时不可用', head)
  }
  if (found === undefined) return assetError(404, 'asset-not-found', '图片资产不存在', head)
  // Only the image media types accepted by the core whitelist may be served inline.
  const mediaType = normalizeImageMediaType(found.asset.mediaType)
  if (mediaType === undefined) return assetError(404, 'asset-not-found', '图片资产不存在', head)
  const bytes = found.bytes
  const headers: Record<string, string> = {
    'Content-Type': mediaType,
    'Content-Length': String(bytes.byteLength),
    // Asset ids are immutable: the bytes for one id never change after import.
    'Cache-Control': 'private, max-age=31536000, immutable',
    ...ASSET_SECURITY_HEADERS,
  }
  return new Response(head ? null : (bytes as unknown as BodyInit), { status: 200, headers })
}

/** Exact GET/HEAD route serving stored image assets for one book. */
export function createAssetRoute(service: ReaderService): ReaderFetchRoute {
  return {
    path: READER_ASSET_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request) => handleAssetRequest(request, service),
  }
}

/** Common response headers for the JSON import envelope. */
const IMPORT_ENVELOPE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
}

function importEnvelope(status: number, payload: unknown, extraHeaders: Readonly<Record<string, string>> = {}): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...IMPORT_ENVELOPE_HEADERS,
      ...extraHeaders,
    },
  })
}

/**
 * Fetch handler for the streamed PDF import route. The request body is read
 * incrementally by the service (never as one in-memory buffer). Application
 * outcomes use the same `{ ok, value | error }` envelope as the RPC route with
 * HTTP 200; only transport-level method failures use a non-200 status.
 */
export async function handleImportPdfRequest(request: Request, service: ReaderService): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST') {
    return importEnvelope(405, {
      ok: false,
      error: { code: 'method-not-allowed', message: '仅支持 POST 请求' },
    }, { Allow: 'POST' })
  }
  let filename: string | null = null
  try {
    filename = new URL(request.url, 'http://localhost').searchParams.get('filename')
  } catch {
    filename = null
  }
  if (filename === null) {
    return importEnvelope(200, {
      ok: false,
      error: { code: 'invalid-filename', message: '缺少 filename 查询参数' },
    })
  }
  try {
    const value = await service.importPdf({ filename, body: request.body, signal: request.signal })
    return importEnvelope(200, { ok: true, value })
  } catch (error) {
    return importEnvelope(200, { ok: false, error: errorShape(error, 'import-failed') })
  }
}

/** Streamed upload route (`requestBody: 'streaming'`, no aggregate body cap). */
export function createImportPdfRoute(service: ReaderService): ReaderFetchRoute {
  return {
    path: READER_IMPORT_PDF_PATH,
    methods: ['POST'],
    requestBody: 'streaming',
    fetch: async (request: Request) => handleImportPdfRequest(request, service),
  }
}

/** JSON error for the PDF route. `head` keeps HEAD responses body-less as HTTP requires. */
function pdfError(
  status: number,
  code: string,
  message: string,
  head: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response {
  const body = JSON.stringify({ ok: false, error: { code, message } })
  return new Response(head ? null : body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  })
}

/**
 * Fetch handler for the stored PDF source route. Whole-file GETs and matched
 * byte ranges stream from disk (never through one in-memory buffer); HEAD
 * returns the same status/headers without a body. Unknown ids, non-PDF books
 * and missing files answer 404; malformed or unsatisfiable ranges answer 416.
 */
export async function handlePdfRequest(request: Request, service: ReaderService): Promise<Response> {
  const method = request.method.toUpperCase()
  const head = method === 'HEAD'
  if (method !== 'GET' && !head) {
    return pdfError(405, 'method-not-allowed', '仅支持 GET/HEAD 请求', false, { Allow: 'GET, HEAD' })
  }
  let url: URL
  try {
    url = new URL(request.url, 'http://localhost')
  } catch {
    return pdfError(404, 'pdf-not-found', 'PDF 文件不存在', head)
  }
  const bookId = url.searchParams.get('bookId') ?? ''
  if (!isValidBookId(bookId)) return pdfError(404, 'pdf-not-found', 'PDF 文件不存在', head)
  let info: { bookId: string; size: number } | undefined
  try {
    info = await service.getPdfSourceInfo(bookId)
  } catch {
    // Never expose storage paths or internal failure details through a fetch response.
    return pdfError(500, 'pdf-unavailable', 'PDF 文件暂时不可用', head)
  }
  if (info === undefined) return pdfError(404, 'pdf-not-found', 'PDF 文件不存在', head)
  const range = parseByteRange(request.headers.get('range'), info.size)
  if (!range.ok) {
    return pdfError(416, 'range-not-satisfiable', 'Range 请求范围无效或不可满足', head, {
      'Content-Range': `bytes */${info.size}`,
      'Accept-Ranges': 'bytes',
    })
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/pdf',
    'Content-Length': String(range.end - range.start + 1),
    'Accept-Ranges': 'bytes',
    ...(range.partial ? { 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` } : {}),
    'Cache-Control': 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  }
  const status = range.partial ? 206 : 200
  if (head) return new Response(null, { status, headers })
  try {
    const stream = await service.getPdfRange(bookId, range.start, range.end)
    return new Response(stream as unknown as BodyInit, { status, headers })
  } catch (error) {
    if (isReaderServiceError(error) && error.code === 'pdf-not-found') {
      return pdfError(404, 'pdf-not-found', 'PDF 文件不存在', false)
    }
    return pdfError(500, 'pdf-unavailable', 'PDF 文件暂时不可用', false)
  }
}

/** Whole-file + byte-range route for one stored PDF source. */
export function createPdfRoute(service: ReaderService): ReaderFetchRoute {
  return {
    path: READER_PDF_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request) => handlePdfRequest(request, service),
  }
}

/** Static PDF.js asset route. DSH matches exact paths, so the asset is selected by `?path=`. */
export function createPdfjsRoute(options: { root?: string } = {}): ReaderFetchRoute {
  const root = options.root ?? resolvePdfjsAssetsDir()
  return {
    path: READER_PDFJS_PATH,
    methods: ['GET', 'HEAD'],
    requestBody: 'buffered',
    fetch: async (request: Request) => handlePdfjsRequest(request, root),
  }
}

/**
 * Register all exact routes (RPC, asset, PDF.js assets, PDF import, PDF source)
 * on `ctx.connection.fetch`. Returns one idempotent disposer that releases every
 * registration; a failure while registering any route rolls earlier ones back.
 */
export function registerReaderRoutes(
  connection: { fetch: { register: (route: ReaderFetchRoute) => () => Promise<void> | void } },
  service: ReaderService,
  options: { pdfjsDir?: string } = {},
): () => Promise<void> {
  const disposers: Array<() => Promise<void> | void> = []
  try {
    disposers.push(connection.fetch.register(createReaderRoute(service)))
    disposers.push(connection.fetch.register(createAssetRoute(service)))
    disposers.push(connection.fetch.register(createPdfjsRoute(options.pdfjsDir === undefined ? {} : { root: options.pdfjsDir })))
    disposers.push(connection.fetch.register(createImportPdfRoute(service)))
    disposers.push(connection.fetch.register(createPdfRoute(service)))
  } catch (error) {
    // This function stays synchronous for `cleanups.push`; release already
    // registered routes without blocking the caller and keep the original error.
    for (const dispose of disposers.reverse()) {
      try {
        void Promise.resolve(dispose()).catch(() => undefined)
      } catch {
        // Keep the original registration error; release whatever remains.
      }
    }
    throw error
  }
  let disposed = false
  return async (): Promise<void> => {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const dispose = disposers.pop()!
      try {
        await dispose()
      } catch {
        // Release the remaining registration even if one disposer fails.
      }
    }
  }
}
