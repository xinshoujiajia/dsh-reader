/**
 * File import helpers: validation against the shared limits, chunked base64 encoding
 * for the legacy EPUB/Markdown RPC, and the streamed PDF upload client.
 */
import {
  READER_IMPORT_PDF_PATH,
  READER_LIMITS,
  type BookSummary,
  type ReaderSnapshot,
} from '../shared/contracts'
import { RPCError, isAbortError, rpcErrorText } from './api'
import type { ReaderKey, Translate } from './locales'

const LEGACY_SUPPORTED = ['.epub', '.md', '.markdown']

/** True when the filename ends in `.pdf` (case-insensitive, surrounding whitespace ignored). */
export function isPdfFilename(filename: string): boolean {
  return filename.trim().toLowerCase().endsWith('.pdf')
}

/**
 * Return the locale key describing why a file cannot be imported, or null when it is acceptable.
 * PDF files are streamed to the Host without a client-side size limit; EPUB/Markdown keep the
 * existing 64 MB base64 RPC limit.
 */
export function importRejectKey(
  filename: string,
  size: number,
  maxBytes: number = READER_LIMITS.maxImportBytes,
): ReaderKey | null {
  const lower = filename.trim().toLowerCase()
  if (LEGACY_SUPPORTED.some(ext => lower.endsWith(ext))) {
    if (!Number.isFinite(size) || size > maxBytes) return 'error.importTooLarge'
    return null
  }
  if (lower.endsWith('.pdf')) return null
  return 'error.importType'
}

/** Convert raw bytes to base64 in bounded chunks (safe for files up to the 64 MB import cap). */
export function arrayBufferToBase64(buffer: ArrayBuffer | ArrayBufferView): string {
  const bytes = buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer)
    : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length))
    binary += String.fromCharCode.apply(null, chunk as unknown as number[])
  }
  return btoa(binary)
}

/** Normalize a dropped/selected file list into plain files we can import. */
export function collectImportableFiles(files: ArrayLike<File> | null | undefined): File[] {
  if (!files) return []
  const result: File[] = []
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    if (file && typeof file.name === 'string') result.push(file)
  }
  return result
}

export interface ImportPdfOptions {
  signal?: AbortSignal
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch
}

function isErrorShape(value: unknown): value is { code: string; message: string } {
  if (typeof value !== 'object' || value === null) return false
  const shape = value as { code?: unknown; message?: unknown }
  return typeof shape.code === 'string' && typeof shape.message === 'string'
}

function isImportResult(value: unknown): value is { book: BookSummary; snapshot: ReaderSnapshot } {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { book?: unknown; snapshot?: unknown }
  return typeof candidate.book === 'object' && candidate.book !== null && typeof candidate.snapshot === 'object' && candidate.snapshot !== null
}

/**
 * Stream one PDF file to the Host's import route. The File/Blob is passed directly as the
 * request body (never base64 or fully copied into a JS string), so arbitrarily large PDFs
 * upload without a client-side size limit. The route answers with the shared
 * `{ ok, value | error }` envelope; failures reject with an {@link RPCError}.
 */
export async function importPdfFile(
  file: File,
  options: ImportPdfOptions = {},
): Promise<{ book: BookSummary; snapshot: ReaderSnapshot }> {
  const doFetch = options.fetchImpl ?? fetch
  const url = `${READER_IMPORT_PDF_PATH}?filename=${encodeURIComponent(file.name)}`
  let response: Response
  try {
    response = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: file,
      credentials: 'same-origin',
      ...(options.signal ? { signal: options.signal } : {}),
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

  let parsed: unknown = null
  let parsedOk = true
  try {
    parsed = raw.length > 0 ? JSON.parse(raw) as unknown : null
  } catch {
    parsed = null
    parsedOk = false
  }

  if (parsedOk && typeof parsed === 'object' && parsed !== null) {
    const envelope = parsed as { ok?: unknown; value?: unknown; error?: unknown }
    if (envelope.ok === false) {
      if (isErrorShape(envelope.error)) throw new RPCError(envelope.error.code, envelope.error.message)
      throw new RPCError('BAD_RESPONSE', 'The reading service returned a malformed error')
    }
    if (!response.ok) throw new RPCError(`HTTP_${status}`, `The reading service returned HTTP ${status}`)
    if (envelope.ok === true && isImportResult(envelope.value)) return envelope.value
    throw new RPCError('BAD_RESPONSE', 'The reading service returned an unexpected response')
  }

  if (!response.ok) throw new RPCError(`HTTP_${status}`, `The reading service returned HTTP ${status}`)
  throw new RPCError('BAD_RESPONSE', 'The reading service returned a response that is not JSON')
}

/**
 * Map Host PDF-import error codes to localizable copy. Returns null for errors that
 * should fall through to the generic transport/RPC message mapper.
 */
export function pdfImportErrorCopy(error: unknown): { key: ReaderKey; params?: Record<string, unknown> } | null {
  if (!(error instanceof RPCError)) return null
  switch (error.code) {
    case 'pdf-encrypted':
      return { key: 'error.pdfEncrypted' }
    case 'pdf-invalid':
      return { key: 'error.pdfInvalid' }
    case 'import-empty':
      return { key: 'error.importEmpty' }
    case 'invalid-filename':
      return { key: 'error.invalidFilename' }
    case 'unsupported-format':
      return { key: 'error.importType' }
    default:
      return null
  }
}

/** Human-readable import failure: known PDF codes are localized, others use the RPC mapper. */
export function importErrorText(error: unknown, t: Translate, name = ''): string {
  const copy = pdfImportErrorCopy(error)
  if (copy) return t(copy.key, { name, ...(copy.params ?? {}) })
  return rpcErrorText(error, t)
}
