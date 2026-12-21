/**
 * Thin, typed client for the Host's authenticated reader RPC endpoint.
 * Only `fetch` and the shared contracts are used here.
 */
import {
  READER_RPC_PATH,
  type RpcErrorShape,
  type RpcMethods,
  type RpcOp,
  type RpcRequest,
  type RpcResponse,
} from '../shared/contracts'
import type { Translate } from './locales'

/** A structured failure from the RPC channel (transport, HTTP or Host `ok:false`). */
export class RPCError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message || code)
    this.name = 'RPCError'
    this.code = code
  }
}

export interface RpcCallOptions {
  signal?: AbortSignal
}

/** True when an error is an intentional/local abort rather than a service failure. */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const name = (error as { name?: unknown }).name
  return name === 'AbortError'
}

function isErrorShape(value: unknown): value is RpcErrorShape {
  if (typeof value !== 'object' || value === null) return false
  const shape = value as { code?: unknown; message?: unknown }
  return typeof shape.code === 'string' && typeof shape.message === 'string'
}

/**
 * Invoke one reader RPC operation. Resolves with the typed `value` of an `ok:true`
 * envelope; every other outcome rejects with an {@link RPCError} (aborts reject with
 * the original AbortError so callers can ignore them).
 */
export async function rpc<K extends RpcOp>(
  op: K,
  req: RpcMethods[K]['req'],
  options: RpcCallOptions = {},
): Promise<RpcMethods[K]['res']> {
  const payload = { op, ...(req as Record<string, unknown>) } as unknown as RpcRequest
  let response: Response
  try {
    response = await fetch(READER_RPC_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: options.signal,
      credentials: 'same-origin',
    })
  } catch (error) {
    if (isAbortError(error)) throw error
    const detail = error instanceof Error && error.message ? error.message : ''
    throw new RPCError('NETWORK', detail ? `Network error: ${detail}` : 'Network error')
  }

  const status = response.status
  let raw = ''
  try {
    raw = await response.text()
  } catch (error) {
    if (isAbortError(error)) throw error
    throw new RPCError('NETWORK', `Could not read the response (HTTP ${status})`)
  }

  let parsed: unknown
  let parsedOk = true
  try {
    parsed = raw.length > 0 ? JSON.parse(raw) as unknown : null
  } catch {
    parsed = null
    parsedOk = false
  }

  if (parsedOk && typeof parsed === 'object' && parsed !== null) {
    const envelope = parsed as Partial<RpcResponse<unknown>> & { ok?: unknown }
    if (envelope.ok === false) {
      const shape = (envelope as { error?: unknown }).error
      if (isErrorShape(shape)) throw new RPCError(shape.code, shape.message)
      throw new RPCError('BAD_RESPONSE', 'The reading service returned a malformed error')
    }
    if (!response.ok) {
      throw new RPCError(`HTTP_${status}`, `The reading service returned HTTP ${status}`)
    }
    if (envelope.ok !== true || !Object.prototype.hasOwnProperty.call(envelope, 'value')) {
      throw new RPCError('BAD_RESPONSE', 'The reading service returned an unexpected response')
    }
    return (envelope as { ok: true; value: RpcMethods[K]['res'] }).value
  }

  if (!response.ok) throw new RPCError(`HTTP_${status}`, `The reading service returned HTTP ${status}`)
  throw new RPCError('BAD_RESPONSE', 'The reading service returned a response that is not JSON')
}

/** Localize transport-level RPC failures; Host-originated messages are shown verbatim. */
export function rpcErrorText(error: unknown, t: Translate): string {
  if (error instanceof RPCError) {
    if (error.code === 'NETWORK') return t('error.network')
    if (error.code === 'BAD_RESPONSE') return t('error.badResponse')
    const http = /^HTTP_(\d+)$/.exec(error.code)
    if (http) return t('error.http', { status: http[1] })
    const message = error.message.trim()
    return message && message !== error.code ? message : t('common.unknownError')
  }
  if (error instanceof Error) {
    const message = error.message.trim()
    if (message) return message
  }
  return t('common.unknownError')
}
