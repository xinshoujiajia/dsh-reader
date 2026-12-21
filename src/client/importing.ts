/**
 * File import helpers: validation against the shared limits and chunked base64 encoding
 * that never spreads a large byte array into a single function call.
 */
import { READER_LIMITS } from '../shared/contracts'
import type { ReaderKey } from './locales'

const SUPPORTED = ['.epub', '.md', '.markdown']

/** Return the locale key describing why a file cannot be imported, or null when it is acceptable. */
export function importRejectKey(
  filename: string,
  size: number,
  maxBytes: number = READER_LIMITS.maxImportBytes,
): ReaderKey | null {
  const lower = filename.trim().toLowerCase()
  if (!SUPPORTED.some(ext => lower.endsWith(ext))) return 'error.importType'
  if (!Number.isFinite(size) || size > maxBytes) return 'error.importTooLarge'
  return null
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
