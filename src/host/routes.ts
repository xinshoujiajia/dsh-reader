/**
 * Authenticated same-origin RPC route `/api/reader.rpc`.
 *
 * The DSH Connection bridge admits only the owner peer on exact routes and
 * hands this handler a standard Fetch Request. Payloads are JSON RPC:
 * `{ op, ...args }` -> `{ ok: true, value }` or `{ ok: false, error }`.
 * Non-2xx statuses are reserved for transport/JSON protocol failures.
 */
import { READER_LIMITS, READER_RPC_PATH } from '../shared/contracts.ts'
import { ReaderServiceError, errorShape } from './errors.ts'
import type { ReaderService } from './service.ts'
import { isRecord } from './session-bridge.ts'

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
      return service.page({ pageIndex, reason })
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
      return service.addHighlight(rangeInput(body))
    case 'removeHighlight':
      return service.removeHighlight(requiredString(body, 'id'))
    case 'sendMessage': {
      const text = requiredString(body, 'text')
      const referenceIds = optionalStringArray(body, 'referenceIds')
      return service.sendMessage({
        text,
        ...(referenceIds === undefined ? {} : { referenceIds }),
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
  methods: readonly 'POST'[]
  requestBody: 'buffered'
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

/** Register the RPC route on `ctx.connection.fetch`. Returns the bridge's disposer. */
export function registerReaderRoutes(
  connection: { fetch: { register: (route: ReaderFetchRoute) => () => Promise<void> | void } },
  service: ReaderService,
): () => Promise<void> | void {
  return connection.fetch.register(createReaderRoute(service))
}
